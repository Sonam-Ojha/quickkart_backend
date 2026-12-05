const Order         = require('../../models/order.model');
const OrderItem     = require('../../models/order-item.model');
const OrderTimeline = require('../../models/order-timeline.model');
const Payment       = require('../../models/payment.model');
const Product       = require('../../models/product.model');
const DarkStore     = require('../../models/darkstore.model');
const Inventory     = require('../../models/inventory.model');
const Rider         = require('../../models/rider.model');
const Address       = require('../../models/address.model');
const Restaurant    = require('../../models/restaurant.model');
const User          = require('../../models/user.model');
const couponService = require('../../services/coupon.service');
const { Op }        = require('sequelize');
const sequelize     = require('../../../src/config/db');
const { sendSms }   = require('../../services/otp.service');
const { notifyAdminNewOrder } = require('../../services/notification.service');
const { storeForDelivery, storeCatalog, NOT_SERVICEABLE } = require('../../services/storefront.service');

const checkout = require('../../services/checkout-payment.service');
const walletCheckout = require('../../services/wallet-checkout.service');

const CUSTOMER_CANCELLATION_WINDOW_MS = 24 * 60 * 60 * 1000;
const CUSTOMER_CANCELLABLE_STATUSES = ['pending', 'confirmed', 'preparing'];

function customerCancellationDeadline(order) {
  if (!order.created_at || !CUSTOMER_CANCELLABLE_STATUSES.includes(order.status) || order.pickedAt) return null;
  const deadline = new Date(order.created_at).getTime() + CUSTOMER_CANCELLATION_WINDOW_MS;
  return deadline > Date.now() ? new Date(deadline).toISOString() : null;
}

const list = async (req, res) => {
  try {
    const orders = await Order.findAll({
      where: { customerId: req.user.id },
      include: [
        { model: OrderItem, as: 'items', include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'imageUrl'] }] },
        // Food orders: which restaurant (items carry itemName instead of a product)
        { model: Restaurant, as: 'restaurant', attributes: ['id', 'name', 'imageUrl'], required: false },
      ],
      order: [['created_at', 'DESC']],
      limit: 100,
    });
    return res.json(orders);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const place = async (req, res) => {
  try {
    if (!['cod', 'wallet'].includes(req.body.payment_method ?? 'cod')) throw checkout.fail('Use verified online checkout for online payments');
    req.body.items = checkout.normalizeItems(req.body.items);
  } catch (err) { return res.status(err.status ?? 400).json({ message: err.message }); }
  let t;
  try {
    t = await sequelize.transaction();
    const { items, address_id, payment_method = 'cod', lat, lng } = req.body;
    const coupon_code = req.body.coupon_code ?? req.body.couponCode;

    if (!items || items.length === 0) {
      await t.rollback();
      return res.status(400).json({ message: 'No items in order' });
    }

    const walletState = payment_method === 'wallet' ? await walletCheckout.begin(req.user.id, req.body, 'grocery', t) : null;
    if (walletState?.existing) {
      await t.commit();
      return res.json({ ...walletState.existing.toJSON(), payment_method: 'wallet' });
    }

    // ── Server-side price computation ─────────────────────────────────────────
    const productIds = [...new Set(items.map(i => i.product_id ?? i.id))];
    const products = await Product.findAll({ where: { id: { [Op.in]: productIds } }, attributes: ['id', 'name', 'price'], transaction: t });
    // Product.price is stored in paise; convert to rupees to match the rest of the system.
    const priceMap = Object.fromEntries(products.map(p => [p.id, Math.round(p.price / 100)]));

    let subtotal = 0;
    for (const item of items) {
      const pid = item.product_id ?? item.id;
      const serverPrice = priceMap[pid];
      if (serverPrice == null) {
        await t.rollback();
        return res.status(400).json({ message: `Product #${pid} not found` });
      }
      subtotal += serverPrice * (item.qty ?? 1);
    }

    // ── Server-side coupon validation (locks the coupon row until commit) ──────
    let discount = 0;
    let appliedCoupon = null;
    if (couponService.normalizeCode(coupon_code)) {
      ({ coupon: appliedCoupon, discount } = await couponService.evaluate({
        code: coupon_code, userId: req.user.id, subtotal, transaction: t,
      }));
    }

    const delivery_fee    = subtotal >= 99 ? 0 : 25;
    const handling_charge = 5;
    const total           = subtotal - discount + delivery_fee + handling_charge;

    // Only the customer's own saved address can be attached to the order.
    if (address_id != null) {
      const owned = await Address.findOne({ where: { id: address_id, userId: req.user.id }, attributes: ['id'], transaction: t });
      if (!owned) {
        await t.rollback();
        return res.status(400).json({ message: 'Delivery address not found' });
      }
    }

    // Fulfil from the store whose radius covers the delivery location.
    const { store, located } = await storeForDelivery(lat, lng);
    if (located && !store) {
      await t.rollback();
      return res.status(400).json({ message: NOT_SERVICEABLE });
    }

    // Products the admin switched OFF for this store can't be ordered from it.
    const { hidden } = await storeCatalog(store?.id);

    // Validate all products exist in one query (N+1 → 1 query)
    const existingProducts = await Product.findAll({
      where: { id: { [Op.in]: productIds } },
      attributes: ['id', 'name'],
      transaction: t,
    });
    if (existingProducts.length !== productIds.length) {
      await t.rollback();
      return res.status(400).json({ message: 'Some items in your cart are no longer available. Please clear your cart and add items again.' });
    }
    const productNameMap = new Map(existingProducts.map(p => [p.id, p.name]));

    // Fetch + lock all inventory rows in one query (N+1 → 1 query)
    const invRows = await Inventory.findAll({
      where: { productId: { [Op.in]: productIds }, ...(store ? { storeId: store.id } : {}) },
      lock: t.LOCK.UPDATE,
      transaction: t,
    });
    const invMap = new Map(invRows.map(r => [r.productId, r]));

    for (const item of items) {
      const productId = item.product_id ?? item.id;
      const qty       = item.qty ?? 1;
      const inv       = invMap.get(productId);
      if (hidden.includes(Number(productId)) || (inv && inv.stockQty < qty)) {
        const name = productNameMap.get(productId) ?? `Product #${productId}`;
        const err  = new Error(`${name} is not available at your nearest store. Please remove it from your cart.`);
        err.status = 409;
        throw err;
      }
    }

    // Code the customer reads out to the rider at handover. Minted here so it
    // exists for the whole life of the order, not just once a rider is assigned.
    const deliveryOtp = String(require('crypto').randomInt(100000, 1000000));

    const order = await Order.create({
      customerId: req.user.id,
      storeId:    store?.id ?? null,
      addressId:  address_id ?? null,
      couponId:   appliedCoupon?.id ?? null,
      status:     'pending',
      subtotal,
      deliveryFee: delivery_fee,
      discount:    Number(discount),
      total,
      deliveryOtp,
    }, { transaction: t });

    await OrderItem.bulkCreate(
      items.map((i) => {
        const pid   = i.product_id ?? i.id;
        const price = priceMap[pid];
        const qty   = i.qty ?? 1;
        return { orderId: order.id, productId: pid, itemName: productNameMap.get(Number(pid))?.slice(0, 120), quantity: qty, unitPrice: price, total: price * qty }; // price already in rupees
      }),
      { transaction: t },
    );

    await OrderTimeline.create({
      orderId: order.id,
      status:  'pending',
      note:    'Order placed',
    }, { transaction: t });

    // Record coupon usage so it can't be reused beyond its limit
    if (appliedCoupon) {
      await couponService.recordUsage({ coupon: appliedCoupon, userId: req.user.id, orderId: order.id, discount, transaction: t });
    }

    // Quick-commerce: confirm immediately so the order can reach riders.
    await order.update({ status: 'confirmed' }, { transaction: t });
    await OrderTimeline.create({
      orderId: order.id,
      status:  'confirmed',
      note:    'Auto-confirmed on placement',
    }, { transaction: t });

    // Deduct inventory — reuse invMap from the validation step above (no extra queries)
    for (const item of items) {
      const productId = item.product_id ?? item.id;
      const qty       = item.qty ?? 1;
      if (invMap.has(productId)) {
        await Inventory.decrement('stockQty', {
          by: qty,
          where: { productId, ...(store ? { storeId: store.id } : {}) },
          transaction: t,
        });
      }
    }

    if (walletState) await walletCheckout.debit(walletState, order, total, t);
    else await Payment.create({ orderId: order.id, gateway: 'cod', amount: total, status: 'pending' }, { transaction: t });

    await t.commit();

    // Send order confirmation SMS
    const customer = await User.findByPk(req.user.id, { attributes: ['mobile', 'name'] }).catch(() => null);
    if (customer?.mobile) {
      const payLabel = payment_method === 'cod' ? 'Cash on Delivery' : 'Online Payment';
      sendSms(customer.mobile,
        `Hi ${customer.name || 'there'}! Your Jhatpats order #${order.id} is placed. Total: Rs.${total}. Payment: ${payLabel}. Delivery OTP: ${deliveryOtp}. Share it only with your rider.`
      ).catch(() => {});
    }

    // Notify admin of new order (best-effort)
    notifyAdminNewOrder({ id: order.id, total }).catch(err => console.error('[ADMIN NOTIF] failed:', err.message));

    // Fan out to riders. Best-effort: if nobody is online the sweeper retries,
    // and a dispatch failure must never fail an order the customer already paid for.
    require('../../services/rider-dispatch.service')
      .offerOrder(order.id)
      .catch(err => console.error('[dispatch] on placement:', err.message));

    return res.status(201).json({ ...order.toJSON(), payment_method });
  } catch (err) {
    if (t && !t.finished) await t.rollback();
    console.error('[ORDER ERROR]', err.message, err.errors ?? '');
    const isClientError = err.status && err.status < 500;
    return res.status(err.status ?? 500).json({ message: isClientError ? err.message : 'Failed to place order' });
  }
};

const getById = async (req, res) => {
  try {
    const order = await Order.findOne({
      where: { id: req.params.id, customerId: req.user.id },
      include: [
        { model: OrderItem, as: 'items', include: [{ model: Product, as: 'product', attributes: ['id', 'name', 'imageUrl', 'unit'], required: false }] },
        { model: Restaurant, as: 'restaurant', attributes: ['id', 'name', 'imageUrl'], required: false },
        { model: OrderTimeline, as: 'timeline' },
        { model: Rider, as: 'rider', attributes: ['id', 'name', 'mobile', 'vehicleType', 'vehicleNumber', 'rating', 'currentLat', 'currentLng', 'locationUpdatedAt'], required: false },
        { model: Address, as: 'address', attributes: ['id', 'label', 'line1', 'line2', 'city', 'pincode', 'lat', 'lng'], required: false },
      ],
    });
    if (!order) return res.status(404).json({ message: 'Order not found' });
    return res.json({ ...order.toJSON(), cancelAvailableUntil: customerCancellationDeadline(order) });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const cancel = async (req, res) => {
  try {
    const order = await sequelize.transaction(async transaction => {
      const current = await Order.findOne({
        where: { id: req.params.id, customerId: req.user.id },
        transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!current) throw checkout.fail('Order not found', 404);
      if (current.status === 'cancelled') return current;
      if (!customerCancellationDeadline(current))
        throw checkout.fail('Order cannot be cancelled at this stage');
      await walletCheckout.refund(current, transaction);
      await couponService.releaseForOrder(current.id, transaction);
      await current.update({ status: 'cancelled' }, { transaction });
      await OrderTimeline.create({ orderId: current.id, status: 'cancelled', note: req.body.reason || 'Cancelled by customer' }, { transaction });
      const items = await OrderItem.findAll({ where: { orderId: current.id }, transaction });
      for (const item of items) {
        if (item.productId != null) await Inventory.increment('stockQty', {
          by: item.quantity, where: { productId: item.productId, ...(current.storeId ? { storeId: current.storeId } : {}) }, transaction,
        });
      }
      return current;
    });
    require('../../services/realtime.service').orderChanged(order);
    require('../../services/rider-dispatch.service').withdrawOffers(order.id).catch(() => {});
    return res.json({ message: 'Order cancelled successfully' });
  } catch (err) {
    return res.status(err.status ?? 500).json({ message: err.status ? err.message : 'Failed to cancel order' });
  }
};

module.exports = { list, place, getById, cancel };

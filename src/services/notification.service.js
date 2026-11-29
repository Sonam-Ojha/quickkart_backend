const admin  = require('../config/firebase');
const User   = require('../models/user.model');
const Rider  = require('../models/rider.model');
const AdminNotification = require('../models/admin-notification.model');

// Save notification to DB for admin notification center
const saveAdminNotification = async ({ title, body, type = 'system', sourceId = null, icon = null }) => {
  try {
    await AdminNotification.create({ title, body, type, sourceId, icon });
  } catch (e) {
    console.error('[AdminNotif] save failed:', e.message);
  }
};

const fcmReady = () => admin.apps && admin.apps.length > 0;

// ─── Core send ───────────────────────────────────────────────────────────────

const sendToToken = async (token, { title, body, data = {} }) => {
  if (!fcmReady() || !token) return null;
  try {
    const result = await admin.messaging().send({
      token,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
      android: { priority: 'high' },
      apns:    { payload: { aps: { sound: 'default' } } },
    });
    return result;
  } catch (err) {
    // Invalid / expired token — clear it so we stop sending to it
    if (err.code === 'messaging/registration-token-not-registered' ||
        err.code === 'messaging/invalid-registration-token') {
      return { stale: true };
    }
    console.error('[FCM] sendToToken error:', err.message);
    return null;
  }
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const sendToUser = async (userId, payload) => {
  console.log(`[FCM] sendToUser → userId=${userId} fcmReady=${fcmReady()}`);
  const user = await User.findByPk(userId, { attributes: ['id', 'fcmToken'] });
  console.log(`[FCM] user fcmToken=${user?.fcmToken ? 'SET' : 'NULL'}`);
  if (!user?.fcmToken) return;
  const res = await sendToToken(user.fcmToken, payload);
  console.log(`[FCM] sendToToken result=`, res);
  if (res?.stale) await User.update({ fcmToken: null }, { where: { id: userId } });
};

const sendToRider = async (riderId, payload) => {
  const rider = await Rider.findByPk(riderId, { attributes: ['id', 'fcmToken'] });
  if (!rider?.fcmToken) return;
  const res = await sendToToken(rider.fcmToken, payload);
  if (res?.stale) await Rider.update({ fcmToken: null }, { where: { id: riderId } });
};

// Send to many rider ids
const sendToManyRiders = async (riderIds, payload) => {
  const riders = await Rider.findAll({
    where: { id: riderIds },
    attributes: ['id', 'fcmToken'],
  });
  const sends = riders
    .filter(r => r.fcmToken)
    .map(r => sendToToken(r.fcmToken, payload));
  return Promise.allSettled(sends);
};

// Send to many user ids (e.g. broadcast)
const sendToUsers = async (userIds, payload) => {
  const users = await User.findAll({
    where: { id: userIds },
    attributes: ['id', 'fcmToken'],
  });
  const tokens = users.map(u => u.fcmToken).filter(Boolean);
  if (!tokens.length || !fcmReady()) return;
  const messages = tokens.map(token => ({
    token,
    notification: { title: payload.title, body: payload.body },
    data: payload.data
      ? Object.fromEntries(Object.entries(payload.data).map(([k, v]) => [k, String(v)]))
      : {},
    android: { priority: 'high' },
    apns: { payload: { aps: { sound: 'default' } } },
  }));
  return admin.messaging().sendEach(messages);
};

// ─── Pre-built messages ───────────────────────────────────────────────────────

const ORDER_NOTIFICATIONS = {
  confirmed:        (id) => ({ title: 'Order Confirmed ✅', body: 'Your order has been accepted and is being processed.', data: { orderId: id, type: 'order_status', screen: 'OrderTracking' } }),
  preparing:        (id) => ({ title: 'Order Being Prepared 🍱', body: "We're packing your order right now!", data: { orderId: id, type: 'order_status', screen: 'OrderTracking' } }),
  out_for_delivery: (id) => ({ title: 'Out for Delivery 🛵', body: 'Your order is on its way! Track it live.', data: { orderId: id, type: 'order_status', screen: 'OrderTracking' } }),
  delivered:        (id) => ({ title: 'Order Delivered 🎉', body: 'Your order has been delivered. Enjoy!', data: { orderId: id, type: 'order_status', screen: 'OrderTracking' } }),
  cancelled:        (id) => ({ title: 'Order Cancelled', body: 'Your order has been cancelled. Refund will be processed shortly.', data: { orderId: id, type: 'order_status', screen: 'Orders' } }),
};

const notifyOrderStatus = async (order, newStatus) => {
  const builder = ORDER_NOTIFICATIONS[newStatus];
  if (!builder || !order.customerId) return;
  await sendToUser(order.customerId, builder(String(order.id)));
};

const notifyAdminNewOrder = async (order) => {
  // Food orders name the restaurant ops has to call to relay the order.
  const title = order.restaurantName
    ? `🍱 New Food Order #${order.id} — ₹${Math.round(order.total ?? 0)}`
    : order.kind === 'print'
    ? `🖨️ New Print Order #${order.id} — ₹${Math.round(order.total ?? 0)}`
    : `🛒 New Order #${order.id} — ₹${Math.round(order.total ?? 0)}`;
  const body  = order.kind === 'print'
    ? 'A print order has been placed (Cash on Delivery).'
    : order.restaurantName
    ? (order.partnerHandles
        ? `Waiting for ${order.restaurantName} to accept in their partner panel.`
        : `Call ${order.restaurantName} to confirm, then mark it Confirmed.`)
    : `A new order has been placed. Tap to review.`;
  // Save to DB first (always, even if FCM fails)
  console.log('[ADMIN NOTIF] saving to DB…');
  await saveAdminNotification({ title, body, type: 'order', sourceId: order.id, icon: '🛒' });
  console.log('[ADMIN NOTIF] DB saved ✓');
  try {
    const { Op } = require('sequelize');
    const admins = await User.findAll({
      where: {
        role: { [Op.in]: ['super_admin', 'ops_manager'] },
        fcmToken: { [Op.ne]: null },
      },
      attributes: ['id'],
    });
    if (!admins.length) return;
    await sendToUsers(admins.map(a => a.id), { title, body, data: { orderId: String(order.id), type: 'new_order' } });
  } catch (err) {
    console.error('[FCM] notifyAdminNewOrder:', err.message);
  }
};

const notifyRiderNewOrder = async (riderId, order) => {
  // Build location line from address if available.
  const addr = order.address;
  const location = addr
    ? [addr.area, addr.city].filter(Boolean).join(', ') || addr.line1 || 'Customer location'
    : 'Customer location';

  // Build items summary: "Milk, Bread, Eggs" or "Milk, Bread (+3 more)"
  const items = (order.items ?? []).map(i => i.product?.name ?? i.itemName).filter(Boolean);
  const MAX_SHOW = 3;
  const itemsLine = items.length === 0
    ? `${order.itemCount ?? '?'} items`
    : items.length <= MAX_SHOW
      ? items.join(', ')
      : `${items.slice(0, MAX_SHOW).join(', ')} (+${items.length - MAX_SHOW} more)`;

  const job = order.orderType === 'print' ? order.printJob : null;
  const whatLine = job
    ? `🖨️ Print order · ${job.files?.length ?? 0} file(s), ${job.totalPages ?? 0} page(s) × ${job.copies ?? 1}`
    : `🛒 ${itemsLine}`;

  await sendToRider(riderId, {
    title: `🛵 New ${job ? 'Print ' : ''}Order — ₹${Math.round(order.total ?? 0)}`,
    body:  `📍 ${location}\n${whatLine}`,
    data:  { orderId: String(order.id), type: 'new_order', screen: 'OrderOffer' },
  });
};

module.exports = {
  sendToToken,
  sendToUser,
  sendToRider,
  notifyAdminNewOrder,
  saveAdminNotification,
  sendToManyRiders,
  sendToUsers,
  notifyOrderStatus,
  notifyRiderNewOrder,
};

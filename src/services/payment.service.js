const { Op } = require('sequelize');
const Payment = require('../models/payment.model');
const Order   = require('../models/order.model');
const User    = require('../models/user.model');

// Cancelled is a reporting status for pending payments on cancelled orders.
// Keep the gateway status intact so a later payment event can be reconciled.
function paymentStatusWhere(status) {
  if (status === 'cancelled') return { status: 'pending', '$order.status$': 'cancelled' };
  if (status === 'pending') {
    return {
      status: 'pending',
      [Op.or]: [
        { '$order.status$': { [Op.ne]: 'cancelled' } },
        { '$order.status$': { [Op.is]: null } },
      ],
    };
  }
  return status && status !== 'all' ? { status } : {};
}

const getStats = async () => {
  const order = { model: Order, as: 'order', attributes: [] };
  const [total, paid, failed, refunded, pending, cancelled] = await Promise.all([
    Payment.count(),
    Payment.count({ where: { status: 'paid' } }),
    Payment.count({ where: { status: 'failed' } }),
    Payment.count({ where: { status: 'refunded' } }),
    Payment.count({ where: paymentStatusWhere('pending'), include: [order] }),
    Payment.count({ where: paymentStatusWhere('cancelled'), include: [order] }),
  ]);
  const revenue = await Payment.sum('amount', { where: { status: 'paid' } });
  return { total, paid, failed, refunded, pending, cancelled, revenue: revenue || 0 };
};

const list = async ({ status, gateway, search, page = 1, limit = 15 } = {}) => {
  page  = parseInt(page)  || 1;
  limit = parseInt(limit) || 15;
  const where = paymentStatusWhere(status);
  if (gateway && gateway !== 'all') where.gateway = gateway;

  const offset = (page - 1) * limit;
  const { count, rows } = await Payment.findAndCountAll({
    where,
    include: [{
      model: Order, as: 'order',
      attributes: ['id', 'total', 'status'],
      include: [{ model: User, as: 'customer', attributes: ['id', 'name', 'email'] }],
    }],
    order: [['created_at', 'DESC']],
    limit: Number(limit),
    offset: Number(offset),
  });

  let payments = rows.map(row => {
    const payment = row.toJSON();
    if (payment.status === 'pending' && payment.order?.status === 'cancelled') {
      payment.status = 'cancelled';
    }
    return payment;
  });
  if (search) {
    const q = search.toLowerCase();
    payments = payments.filter(p =>
      p.txnId?.toLowerCase().includes(q) ||
      String(p.orderId).includes(q) ||
      p.order?.customer?.name?.toLowerCase().includes(q)
    );
  }

  return { payments, total: count, page: Number(page), pages: Math.ceil(count / limit) };
};

module.exports = { getStats, list };

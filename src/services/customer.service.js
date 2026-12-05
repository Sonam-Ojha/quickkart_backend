const { Op, fn, col } = require('sequelize');
const User = require('../models/user.model');
const AccountDeletion = require('../models/account-deletion.model');

const listCustomers = async ({ search, status, page = 1, limit = 20 } = {}) => {
  page  = parseInt(page)  || 1;
  limit = parseInt(limit) || 20;
  const where = { role: 'user' };

  if (search) {
    where[Op.or] = [
      { name:   { [Op.like]: `%${search}%` } },
      { email:  { [Op.like]: `%${search}%` } },
      { mobile: { [Op.like]: `%${search}%` } },
    ];
  }

  if (status === 'active')  where.isActive = true;
  if (status === 'blocked') where.isActive = { [Op.or]: [false, null] };

  const offset = (page - 1) * limit;

  const [{ count, rows }, statusCounts] = await Promise.all([User.findAndCountAll({
    where,
    attributes: ['id', 'name', 'email', 'mobile', 'avatar', 'walletBalance', 'referralCode', 'isActive', 'created_at'],
    order: [['created_at', 'DESC']],
    limit,
    offset,
  }), User.findAll({
    where: { role: 'user' },
    attributes: ['isActive', [fn('COUNT', col('id')), 'count']],
    group: ['is_active'],
    raw: true,
  })]);
  const stats = { total: 0, active: 0, blocked: 0 };
  for (const bucket of statusCounts) {
    const size = Number(bucket.count);
    stats.total += size;
    stats[Number(bucket.isActive) === 1 ? 'active' : 'blocked'] += size;
  }

  // Fetch deletion requests for this page of customers in one query
  const userIds = rows.map(r => r.id);
  const deletions = userIds.length
    ? await AccountDeletion.findAll({
        where: { userId: { [Op.in]: userIds }, userType: 'customer' },
        attributes: ['userId', 'status'],
      })
    : [];
  const deletionMap = new Map(deletions.map(d => [d.userId, d.status]));

  const customers = rows.map(r => ({
    ...r.toJSON(),
    hasDeletionRequest: deletionMap.has(r.id),
    deletionStatus: deletionMap.get(r.id) ?? null,
  }));

  return { customers, total: count, page: Number(page), pages: Math.ceil(count / limit), stats };
};

const getCustomer = async (id) => {
  const customer = await User.findOne({
    where: { id, role: 'user' },
    attributes: ['id', 'name', 'email', 'mobile', 'avatar', 'walletBalance', 'referralCode', 'dob', 'isActive', 'created_at'],
  });
  if (!customer) throw new Error('Customer not found');
  return customer;
};

const toggleBlock = async (id) => {
  const customer = await User.findOne({ where: { id, role: 'user' } });
  if (!customer) throw new Error('Customer not found');
  await customer.update({ isActive: !customer.isActive });
  return { id: customer.id, isActive: customer.isActive };
};

module.exports = { listCustomers, getCustomer, toggleBlock };

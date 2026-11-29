const SupportTicket  = require('../../models/support-ticket.model');
const SupportMessage = require('../../models/support-message.model');
const User           = require('../../models/user.model');
const { Op }         = require('sequelize');
const { sendToUser, saveAdminNotification, sendToToken } = require('../../services/notification.service');

const ADMIN_ROLES = ['super_admin','ops_manager','support'];

// Notify all admin users who have an FCM token
const notifyAdmins = async ({ title, body, data = {} }) => {
  try {
    await saveAdminNotification({ title, body, type: 'support', sourceId: data.ticketId ?? null });
    const admins = await User.findAll({
      where: { role: { [Op.in]: ADMIN_ROLES }, fcmToken: { [Op.ne]: null } },
      attributes: ['id', 'fcmToken'],
    });
    await Promise.allSettled(admins.map(a => sendToToken(a.fcmToken, { title, body, data })));
  } catch (e) { console.error('[Support notify admins]', e.message); }
};

const createTicket = async (req, res) => {
  try {
    const { subject, category = 'other', message, orderId } = req.body;
    if (!message?.trim()) return res.status(400).json({ message: 'Message is required' });
    const ticket = await SupportTicket.create({
      customerId: req.user.id,
      orderId: orderId || null,
      subject: subject?.trim() || null,
      category,
      status: 'open',
    });
    await SupportMessage.create({
      ticketId: ticket.id,
      senderType: 'user',
      senderId: req.user.id,
      message: message.trim(),
    });
    res.status(201).json({ ticket });
    // Notify admins async (don't block response)
    const user = await User.findByPk(req.user.id, { attributes: ['name', 'mobile'] });
    const name = user?.name || user?.mobile || 'A customer';
    notifyAdmins({
      title: `New support request`,
      body:  `${name}: ${message.trim().slice(0, 80)}`,
      data:  { ticketId: String(ticket.id), screen: 'support' },
    });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

const listTickets = async (req, res) => {
  try {
    const tickets = await SupportTicket.findAll({
      where: { customerId: req.user.id },
      order: [['created_at', 'DESC']],
    });
    res.json({ tickets });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

const getTicket = async (req, res) => {
  try {
    const ticket = await SupportTicket.findOne({
      where: { id: req.params.id, customerId: req.user.id },
      include: [{ model: SupportMessage, as: 'messages', order: [['created_at', 'ASC']] }],
    });
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    res.json({ ticket });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

const sendMessage = async (req, res) => {
  try {
    const { message } = req.body;
    if (!message?.trim()) return res.status(400).json({ message: 'Message is required' });
    const ticket = await SupportTicket.findOne({ where: { id: req.params.id, customerId: req.user.id } });
    if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
    // Closed is final — ops shut it. Resolved only means we answered, so a customer
    // writing back reopens the ticket instead of hitting a dead end.
    if (ticket.status === 'closed') return res.status(400).json({ message: 'This ticket is closed. Please raise a new one.' });
    const msg = await SupportMessage.create({
      ticketId: ticket.id,
      senderType: 'user',
      senderId: req.user.id,
      message: message.trim(),
    });
    if (ticket.status === 'resolved') await ticket.update({ status: 'in_progress' });
    res.status(201).json({ message: msg });
    // Notify admins async
    const user = await User.findByPk(req.user.id, { attributes: ['name', 'mobile'] });
    const name = user?.name || user?.mobile || 'A customer';
    notifyAdmins({
      title: `New message — Ticket #${ticket.id}`,
      body:  `${name}: ${message.trim().slice(0, 80)}`,
      data:  { ticketId: String(ticket.id), screen: 'support' },
    });
  } catch (e) { res.status(500).json({ message: e.message }); }
};

module.exports = { createTicket, listTickets, getTicket, sendMessage };

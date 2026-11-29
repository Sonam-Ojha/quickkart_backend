const express = require('express');
const router  = express.Router();
const { Op }  = require('sequelize');
const { authenticate } = require('../../middlewares/auth.middleware');
const { requireAdmin }  = require('../../middlewares/admin.middleware');
const { sendToUsers }   = require('../../services/notification.service');
const mail           = require('../../services/mail.service');
const User           = require('../../models/user.model');
const AdminBroadcast = require('../../models/admin-broadcast.model');

// Who the segment buttons in the composer mean. Push needs a device token,
// email needs an address — so the reachable audience differs per channel.
const buildWhere = (segment, channel) => {
  const where = channel === 'email'
    ? { email: { [Op.ne]: null } }
    : { fcmToken: { [Op.ne]: null } };
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  if (segment === 'active')   where.updatedAt = { [Op.gte]: since };
  if (segment === 'inactive') where.updatedAt = { [Op.lt]:  since };
  return where;
};

// GET /api/admin/notifications/recipients — everyone the admin can pick by hand.
// Lists all accounts with what each one can receive, so the picker can grey out
// people who have no app (push) or no email address.
router.get('/recipients', authenticate, requireAdmin, async (req, res) => {
  try {
    const users = await User.findAll({
      where: { isActive: true },
      attributes: ['id', 'name', 'mobile', 'email', 'role', 'fcmToken'],
      order: [['name', 'ASC']],
      limit: 2000,
    });
    res.json({
      recipients: users.map(u => ({
        id: u.id, name: u.name, mobile: u.mobile, email: u.email, role: u.role,
        hasApp: Boolean(u.fcmToken),
      })),
    });
  } catch (err) {
    console.error('[ADMIN NOTIFY RECIPIENTS]', err.message);
    res.status(500).json({ message: err.message });
  }
});

// GET /api/admin/notifications  — the log of what was sent or scheduled
router.get('/', authenticate, requireAdmin, async (req, res) => {
  try {
    const page  = Math.max(parseInt(req.query.page)  || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 15, 50);
    const where = {};
    if (req.query.status && req.query.status !== 'all') where.status = req.query.status;

    const { count, rows } = await AdminBroadcast.findAndCountAll({
      where,
      order: [['created_at', 'DESC']],
      limit,
      offset: (page - 1) * limit,
    });
    res.json({ broadcasts: rows, total: count, page, pages: Math.ceil(count / limit) || 1 });
  } catch (err) {
    console.error('[ADMIN NOTIFY LIST]', err.message);
    res.status(500).json({ message: err.message });
  }
});

// POST /api/admin/notifications/send
router.post('/send', authenticate, requireAdmin, async (req, res) => {
  const { title, body, segment = 'all', deepLink = null, schedule = null, channel = 'push' } = req.body;
  if (!title || !body) return res.status(400).json({ message: 'title and body are required' });
  if (!['all', 'active', 'inactive', 'custom'].includes(segment)) {
    return res.status(400).json({ message: 'Unknown segment' });
  }
  // segment 'custom' = the admin ticked people by hand.
  const pickedIds = segment === 'custom'
    ? [...new Set((Array.isArray(req.body.userIds) ? req.body.userIds : []).map(Number).filter(Number.isInteger))]
    : [];
  if (segment === 'custom' && !pickedIds.length) {
    return res.status(400).json({ message: 'Pick at least one customer' });
  }
  if (!['push', 'email'].includes(channel)) {
    return res.status(400).json({ message: 'Only push and email can be sent right now' });
  }
  if (channel === 'email' && !mail.isConfigured()) {
    return res.status(503).json({ message: 'Email is not set up on the server (SMTP_USER / SMTP_PASS missing)' });
  }

  // The JWT only carries id/role/mobile, so read the display name once.
  const me = req.user?.id
    ? await User.findByPk(req.user.id, { attributes: ['name', 'mobile'] }).catch(() => null)
    : null;
  const author = { sentById: req.user?.id ?? null, sentByName: me?.name || me?.mobile || null };

  const base = { title, body, channel, segment, deepLink, ...author };

  const where = segment === 'custom'
    ? { ...buildWhere('all', channel), id: { [Op.in]: pickedIds } }
    : buildWhere(segment, channel);

  try {
    const users = await User.findAll({
      where,
      attributes: ['id', 'name', 'mobile', 'email'],
    });

    // Remember who a hand-picked send went to, so the log can name them.
    if (segment === 'custom') {
      base.recipients = users.map(u => ({ id: u.id, name: u.name || u.mobile || u.email }));
    }

    // Scheduled sends are only recorded here; the scheduler picks them up later.
    if (schedule) {
      const row = await AdminBroadcast.create({
        ...base, schedule, status: 'scheduled', totalTargets: users.length, sentCount: 0,
      });
      return res.json({ sent: 0, total: users.length, scheduled: true, broadcast: row });
    }

    if (!users.length) {
      const why = segment === 'custom'
        ? (channel === 'email' ? 'None of the picked customers has an email address' : 'None of the picked customers has the app installed')
        : channel === 'email'
        ? 'No customer in this segment has an email address'
        : 'No customer in this segment has the app installed';
      const row = await AdminBroadcast.create({
        ...base, status: 'failed', totalTargets: 0, sentCount: 0, error: why,
      });
      return res.json({ sent: 0, total: 0, message: why, broadcast: row });
    }

    let sent = 0;
    let error = null;

    if (channel === 'email') {
      const addresses = [...new Set(users.map(u => u.email).filter(Boolean))];
      const result = await mail.sendBulk(addresses, { title, body, ctaUrl: deepLink || undefined });
      sent  = result.sent;
      error = result.sent ? null : (result.error ?? 'No email was accepted by the mail server');
    } else {
      const ids = users.map(u => u.id);
      const result = await sendToUsers(ids, { title, body, data: deepLink ? { deepLink } : undefined });
      sent  = result?.responses?.filter(r => r.success).length ?? ids.length;
      error = sent ? null : 'No device accepted the message';
    }

    const row = await AdminBroadcast.create({
      ...base,
      status: sent > 0 ? 'sent' : 'failed',
      totalTargets: users.length, sentCount: sent, error,
    });
    return res.json({ sent, total: users.length, broadcast: row });
  } catch (err) {
    console.error('[ADMIN NOTIFY]', err.message);
    // Record the failure too, so the log tells the whole story.
    await AdminBroadcast.create({
      ...base, status: 'failed', totalTargets: 0, sentCount: 0, error: err.message.slice(0, 300),
    }).catch(() => {});
    return res.status(500).json({ message: err.message });
  }
});

// DELETE /api/admin/notifications/:id — remove a log row (or cancel a schedule)
router.delete('/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const row = await AdminBroadcast.findByPk(req.params.id);
    if (!row) return res.status(404).json({ message: 'Not found' });
    await row.destroy();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;

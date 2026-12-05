const User = require('../../models/user.model');

const get = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: ['id', 'name', 'mobile', 'email', 'wallet_balance', 'referral_code', 'created_at'],
    });
    if (!user) return res.status(404).json({ message: 'User not found' });
    // Expose mobile as "phone" so the frontend field name is consistent
    const data = user.toJSON();
    data.phone = data.mobile;
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const update = async (req, res) => {
  try {
    const { name, email } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ message: 'Name is required' });

    // Email is optional: blank clears it, anything else must look like an email.
    const cleanEmail = email?.trim().toLowerCase() || null;
    if (cleanEmail && !EMAIL_RE.test(cleanEmail)) return res.status(400).json({ message: 'Enter a valid email address' });

    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    // Pass fields array so Sequelize only validates name & email,
    // not password (OTP users have password: null)
    // Email left out of the request → keep whatever is saved.
    const fields = email === undefined ? ['name'] : ['name', 'email'];
    await user.update(
      { name: name.trim(), email: cleanEmail },
      { fields, validate: false },
    );
    return res.json({ id: user.id, name: user.name, email: user.email, phone: user.mobile });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ message: 'This email is already used by another account' });
    }
    return res.status(500).json({ message: err.message });
  }
};

const saveFcmToken = async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ message: 'token is required' });
    await User.update({ fcmToken: token }, { where: { id: req.user.id } });
    return res.json({ ok: true });
  } catch (err) {
    console.error(`[FCM TOKEN] error for userId=${req.user.id}:`, err.message);
    return res.status(500).json({ message: err.message });
  }
};

module.exports = { get, update, saveFcmToken };

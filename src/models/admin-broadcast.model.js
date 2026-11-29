const { DataTypes } = require('sequelize');
const sequelize = require('../config/db');

// One row per notification the admin team sends (or schedules) to app users.
// AdminNotification is the opposite direction — alerts shown TO admins.
const AdminBroadcast = sequelize.define('AdminBroadcast', {
  id:           { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  title:        { type: DataTypes.STRING(200), allowNull: false },
  body:         { type: DataTypes.TEXT, allowNull: false },
  channel:      { type: DataTypes.ENUM('push', 'email', 'sms'), defaultValue: 'push' },
  // custom = people ticked by hand; who they were is kept in `recipients`.
  segment:      { type: DataTypes.ENUM('all', 'active', 'inactive', 'custom'), defaultValue: 'all' },
  recipients:   { type: DataTypes.JSON, allowNull: true },
  deepLink:     { type: DataTypes.STRING(300), allowNull: true, field: 'deep_link' },
  status:       { type: DataTypes.ENUM('sent', 'scheduled', 'failed'), defaultValue: 'sent' },
  // How many devices we aimed at, and how many FCM actually accepted.
  totalTargets: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, field: 'total_targets' },
  sentCount:    { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0, field: 'sent_count' },
  // Recurring/scheduled config exactly as the composer sent it.
  schedule:     { type: DataTypes.JSON, allowNull: true },
  error:        { type: DataTypes.STRING(300), allowNull: true },
  sentById:     { type: DataTypes.INTEGER, allowNull: true, field: 'sent_by_id' },
  sentByName:   { type: DataTypes.STRING(100), allowNull: true, field: 'sent_by_name' },
}, {
  tableName: 'admin_broadcasts',
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  indexes: [{ fields: ['status'] }, { fields: ['created_at'] }],
});

module.exports = AdminBroadcast;

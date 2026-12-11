const { DataTypes } = require('sequelize');
const sequelize = require('../config/db');

const Banner = sequelize.define('Banner', {
  id:          { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  title:       { type: DataTypes.STRING(120), allowNull: true },
  subtitle:    { type: DataTypes.STRING(255), allowNull: true },
  bannerImage: { type: DataTypes.STRING(500), allowNull: false, field: 'banner_image' },
  // Optional phone-shaped artwork (12:5); phones fall back to bannerImage.
  mobileImage: { type: DataTypes.STRING(500), allowNull: true, field: 'mobile_image' },
  // Where the banner is shown: customer website, mobile app, or both.
  platform:    { type: DataTypes.ENUM('both', 'web', 'app'), allowNull: false, defaultValue: 'both' },
  section:     { type: DataTypes.ENUM('hero', 'promo', 'order_tracking'), defaultValue: 'hero' },
  emoji:       { type: DataTypes.STRING(20), allowNull: true },
  bgType: {
    type: DataTypes.ENUM(
      'orange-tint', 'teal-tint', 'blue-tint',
      'emerald-tint', 'rose-tint', 'purple-tint'
    ),
    allowNull: true,          // null = no colour theme, image shown on its own
    defaultValue: 'orange-tint',
    field: 'bg_type',
  },
  deeplink:  { type: DataTypes.STRING(255), allowNull: true },
  sortOrder: { type: DataTypes.INTEGER, defaultValue: 0, field: 'sort_order' },
  validTo:   { type: DataTypes.DATE, allowNull: true, field: 'valid_to' },
  isActive:  { type: DataTypes.BOOLEAN, defaultValue: true, field: 'is_active' },
}, {
  tableName: 'banners',
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
});

module.exports = Banner;

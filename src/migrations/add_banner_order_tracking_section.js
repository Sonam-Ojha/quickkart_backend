/**
 * Run once: node src/migrations/add_banner_order_tracking_section.js
 * Adds 'order_tracking' to banners.section (promotional posters shown on the
 * order tracking screen). Non-destructive: existing rows are untouched.
 */
const sequelize = require('../config/db');

(async () => {
  try {
    await sequelize.query("ALTER TABLE banners MODIFY section ENUM('hero','promo','order_tracking') NULL DEFAULT 'hero'");
    console.log("✅  banners.section now accepts 'order_tracking'");
  } catch (e) {
    console.error('❌  banners.section:', e.message);
  }
  await sequelize.close();
})();

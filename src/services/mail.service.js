const nodemailer = require('nodemailer');

// Shared Hostinger SMTP transport for anything that is not an OTP.
// A pool keeps one set of connections instead of reconnecting per message —
// a broadcast to a few hundred customers would otherwise be refused.
const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST || 'smtp.hostinger.com',
  port:   Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  pool: true,
  maxConnections: 3,
  maxMessages: 50,
  rateDelta: 1000,
  rateLimit: 5, // ≤5 mails/sec — Hostinger drops bursts above this
});

const isConfigured = () => Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);

const esc = (s = '') => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** Jhatpats-branded wrapper around a plain-text body. */
function renderTemplate({ title, body, ctaUrl }) {
  const paragraphs = String(body).split(/\n{2,}/).map(p =>
    `<p style="color:#444;font-size:15px;line-height:1.6;margin:0 0 14px;">${esc(p).replace(/\n/g, '<br/>')}</p>`
  ).join('');

  return `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:32px;background:#ffffff;">
      <p style="font-size:22px;font-weight:bold;margin:0 0 20px;">
        <span style="color:#EA580C;">jhat</span><span style="color:#0F766E;">pats</span>
      </p>
      <h1 style="font-size:19px;color:#1C1917;margin:0 0 14px;">${esc(title)}</h1>
      ${paragraphs}
      ${ctaUrl ? `<p style="margin:24px 0 0;">
        <a href="${esc(ctaUrl)}" style="background:#EA580C;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;font-size:14px;display:inline-block;">Open Jhatpats</a>
      </p>` : ''}
      <hr style="border:none;border-top:1px solid #eee;margin:28px 0 16px;" />
      <p style="color:#999;font-size:11px;margin:0;line-height:1.6;">
        You are receiving this because you have a Jhatpats account.<br/>
        Jhatpats · Faridabad, Haryana · <a href="mailto:info@jhatpats.com" style="color:#999;">info@jhatpats.com</a>
      </p>
    </div>`;
}

/**
 * Send one email per recipient (never a shared To/BCC, so nobody sees
 * another customer's address). Returns how many were accepted.
 */
async function sendBulk(recipients, { title, body, ctaUrl }) {
  if (!isConfigured()) {
    console.log(`[MAIL DEV] would send "${title}" to ${recipients.length} recipients`);
    return { sent: 0, failed: recipients.length, dev: true };
  }

  const html = renderTemplate({ title, body, ctaUrl });
  let sent = 0, failed = 0;
  let firstError = null;

  // Sequential on a pooled transport: slower than Promise.all but it does not
  // open hundreds of sockets at once, which the host cuts off.
  for (const to of recipients) {
    try {
      await transporter.sendMail({
        from: `"Jhatpats" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`,
        to,
        replyTo: process.env.SMTP_FROM || process.env.SMTP_USER,
        subject: title,
        text: body + (ctaUrl ? `\n\n${ctaUrl}` : ''),
        html,
      });
      sent++;
    } catch (err) {
      failed++;
      if (!firstError) firstError = err.message;
    }
  }

  return { sent, failed, error: firstError };
}

module.exports = { sendBulk, isConfigured, transporter };

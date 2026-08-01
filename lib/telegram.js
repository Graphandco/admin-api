/**
 * Envoi d'alertes Telegram (Bot API)
 */
const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = require('../config');

function telegramConfigured() {
  return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
}

/**
 * @param {string} text - HTML (parse_mode HTML)
 */
async function sendTelegramMessage(text) {
  if (!telegramConfigured()) {
    console.warn('Telegram non configuré (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)');
    return { ok: false, skipped: true };
  }
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Telegram ${res.status}: ${body.slice(0, 200)}`);
  }
  return { ok: true };
}

module.exports = {
  telegramConfigured,
  sendTelegramMessage,
};

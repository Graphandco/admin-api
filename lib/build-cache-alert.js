/**
 * Alerte Telegram si le build cache Docker dépasse le seuil (réglages)
 */
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const { getSettings } = require('./settings');
const { sendTelegramMessage, telegramConfigured } = require('./telegram');
const { formatBytes } = require('./host-metrics');

let wasOver = false;

async function runBuildCacheAlertCheck() {
  if (!telegramConfigured()) return { skipped: true };

  const settings = await getSettings();
  const thresholdGb = settings.buildCacheAlertGb;
  if (!settings.telegramBuildCache || !thresholdGb || thresholdGb <= 0) {
    wasOver = false;
    return { skipped: true, reason: 'disabled' };
  }

  const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });
  const df = await docker.df();
  const size = (df.BuildCache || []).reduce((s, x) => s + (x.Size || 0), 0);
  const thresholdBytes = thresholdGb * 1024 * 1024 * 1024;
  const over = size >= thresholdBytes;

  if (over && !wasOver) {
    try {
      await sendTelegramMessage(
        `🧹 <b>BUILD CACHE ÉLEVÉ</b>\n\n` +
          `📦 <b>Taille :</b> <code>${formatBytes(size)}</code>\n` +
          `📏 <b>Seuil :</b> ≥ ${thresholdGb} Go\n` +
          `💡 Vider via Dashboard → Stockage ou Docker`,
      );
    } catch (err) {
      console.error('telegram build-cache:', err.message);
    }
  }

  // Hystérésis légère : rétabli sous 80 % du seuil
  if (!over || size < thresholdBytes * 0.8) {
    if (wasOver && !over) {
      try {
        await sendTelegramMessage(
          `✅ <b>BUILD CACHE OK</b>\n\n` +
            `📦 <b>Taille :</b> <code>${formatBytes(size)}</code>\n` +
            `📏 Sous le seuil de ${thresholdGb} Go`,
        );
      } catch (err) {
        console.error('telegram build-cache recovery:', err.message);
      }
    }
    wasOver = over;
  } else {
    wasOver = true;
  }

  return {
    size,
    sizeFormatted: formatBytes(size),
    thresholdGb,
    alert: over,
  };
}

module.exports = { runBuildCacheAlertCheck };

/**
 * Alertes Telegram saturation VPS (CPU / RAM / disque)
 */
const { getPool } = require('./db');
const { getVpsSnapshot } = require('./host-metrics');
const { sendTelegramMessage, telegramConfigured } = require('./telegram');
const { getSettings } = require('./settings');
const {
  VPS_ALERT_FAIL_THRESHOLD,
  VPS_ALERT_RECOVER_MARGIN,
} = require('../config');

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function ensureVpsAlertTable(pool) {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS vps_alert_state (
      kind ENUM('cpu','ram','disk') NOT NULL PRIMARY KEY,
      is_alert TINYINT(1) NOT NULL DEFAULT 0,
      consecutive_high INT NOT NULL DEFAULT 0,
      \`last_value\` TINYINT UNSIGNED NULL,
      last_alert_at TIMESTAMP NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

async function getState(pool, kind) {
  const [rows] = await pool.query(
    `SELECT is_alert, consecutive_high, \`last_value\` FROM vps_alert_state WHERE kind = ?`,
    [kind],
  );
  return rows[0] || { is_alert: 0, consecutive_high: 0, last_value: null };
}

async function setState(pool, kind, { isAlert, consecutiveHigh, lastValue, alerted }) {
  if (alerted) {
    await pool.execute(
      `INSERT INTO vps_alert_state (kind, is_alert, consecutive_high, \`last_value\`, last_alert_at)
       VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         is_alert = VALUES(is_alert),
         consecutive_high = VALUES(consecutive_high),
         \`last_value\` = VALUES(\`last_value\`),
         last_alert_at = NOW()`,
      [kind, isAlert ? 1 : 0, consecutiveHigh, lastValue],
    );
  } else {
    await pool.execute(
      `INSERT INTO vps_alert_state (kind, is_alert, consecutive_high, \`last_value\`)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_alert = VALUES(is_alert),
         consecutive_high = VALUES(consecutive_high),
         \`last_value\` = VALUES(\`last_value\`)`,
      [kind, isAlert ? 1 : 0, consecutiveHigh, lastValue],
    );
  }
}

function metricDefs(snapshot, settings) {
  const recoverMargin = VPS_ALERT_RECOVER_MARGIN ?? 10;
  const cpuTh = settings.vpsAlertCpuPercent || 90;
  const ramTh = settings.vpsAlertRamPercent || 90;
  const diskTh = settings.vpsAlertDiskPercent || 85;
  return [
    {
      kind: 'cpu',
      label: 'CPU',
      emoji: '⚙️',
      value: snapshot.cpu.percent,
      threshold: cpuTh,
      recoverAt: Math.max(0, cpuTh - recoverMargin),
      detail: `${snapshot.cpu.percent}%`,
    },
    {
      kind: 'ram',
      label: 'RAM',
      emoji: '🧠',
      value: snapshot.memory.percent,
      threshold: ramTh,
      recoverAt: Math.max(0, ramTh - recoverMargin),
      detail: `${snapshot.memory.percent}% (${escapeHtml(snapshot.memory.usedFormatted)} / ${escapeHtml(snapshot.memory.totalFormatted)})`,
    },
    {
      kind: 'disk',
      label: 'Disque',
      emoji: '💾',
      value: snapshot.disk.percent,
      threshold: diskTh,
      recoverAt: Math.max(0, diskTh - recoverMargin),
      detail: `${snapshot.disk.percent}% (${escapeHtml(snapshot.disk.usedFormatted)} / ${escapeHtml(snapshot.disk.totalFormatted)})`,
    },
  ];
}

async function handleMetric(pool, metric, { telegramEnabled }) {
  const threshold = metric.threshold;
  const failThreshold = VPS_ALERT_FAIL_THRESHOLD || 2;
  const state = await getState(pool, metric.kind);
  const wasAlert = Boolean(state.is_alert);
  const high = metric.value >= threshold;

  if (high) {
    const fails = (state.consecutive_high || 0) + 1;
    const nowAlert = fails >= failThreshold;

    if (nowAlert && !wasAlert && telegramEnabled && telegramConfigured()) {
      try {
        await sendTelegramMessage(
          `🚨 <b>ALERTE VPS — ${escapeHtml(metric.label)}</b>\n\n` +
            `${metric.emoji} <b>${escapeHtml(metric.label)} :</b> <code>${escapeHtml(String(metric.detail))}</code>\n` +
            `📏 <b>Seuil :</b> ≥ ${threshold}%\n` +
            `🔁 <b>Mesures élevées :</b> ${fails}`,
        );
      } catch (err) {
        console.error(`telegram vps ${metric.kind}:`, err.message);
      }
    }

    await setState(pool, metric.kind, {
      isAlert: nowAlert,
      consecutiveHigh: fails,
      lastValue: metric.value,
      alerted: nowAlert && !wasAlert,
    });
    return { kind: metric.kind, value: metric.value, alert: nowAlert };
  }

  // Sous le seuil d'alerte
  if (wasAlert && metric.value <= metric.recoverAt) {
    if (telegramEnabled && telegramConfigured()) {
      try {
        await sendTelegramMessage(
          `✅ <b>VPS RÉTABLI — ${escapeHtml(metric.label)}</b>\n\n` +
            `${metric.emoji} <b>${escapeHtml(metric.label)} :</b> <code>${escapeHtml(String(metric.detail))}</code>\n` +
            `📏 <b>Sous le seuil de récupération :</b> ≤ ${metric.recoverAt}%`,
        );
      } catch (err) {
        console.error(`telegram vps recovery ${metric.kind}:`, err.message);
      }
    }
    await setState(pool, metric.kind, {
      isAlert: false,
      consecutiveHigh: 0,
      lastValue: metric.value,
      alerted: true,
    });
    return { kind: metric.kind, value: metric.value, alert: false, recovered: true };
  }

  // Entre recoverAt et threshold : rester en alerte si déjà alerté, sinon reset compteur
  if (wasAlert) {
    await setState(pool, metric.kind, {
      isAlert: true,
      consecutiveHigh: state.consecutive_high || 0,
      lastValue: metric.value,
      alerted: false,
    });
    return { kind: metric.kind, value: metric.value, alert: true };
  }

  await setState(pool, metric.kind, {
    isAlert: false,
    consecutiveHigh: 0,
    lastValue: metric.value,
    alerted: false,
  });
  return { kind: metric.kind, value: metric.value, alert: false };
}

/**
 * Cycle monitoring saturation VPS
 */
async function runVpsSaturationMonitor() {
  const snapshot = await getVpsSnapshot();
  if (!snapshot) {
    return { skipped: true, reason: 'host metrics unavailable' };
  }

  const settings = await getSettings();
  const pool = getPool();
  await ensureVpsAlertTable(pool);

  const opts = { telegramEnabled: settings.telegramVps !== false };
  const results = [];
  for (const metric of metricDefs(snapshot, settings)) {
    results.push(await handleMetric(pool, metric, opts));
  }

  return {
    cpu: snapshot.cpu.percent,
    ram: snapshot.memory.percent,
    disk: snapshot.disk.percent,
    alerts: results.filter((r) => r.alert).map((r) => r.kind),
  };
}

module.exports = {
  runVpsSaturationMonitor,
  ensureVpsAlertTable,
};

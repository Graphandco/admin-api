/**
 * Monitoring containers Docker + alertes Telegram (remplace docker-monitor.sh)
 */
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const { getPool } = require('./db');
const { sendTelegramMessage, telegramConfigured } = require('./telegram');
const { ensureMonitorTables } = require('./site-monitor');
const { getSettings } = require('./settings');

const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function runDockerContainerMonitor() {
  const settings = await getSettings();
  const telegramEnabled =
    settings.telegramDocker !== false && telegramConfigured();

  const pool = getPool();
  await ensureMonitorTables(pool);

  const containers = await docker.listContainers({ all: true });
  const currentDown = new Map();

  for (const c of containers) {
    const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id.slice(0, 12);
    if (c.State !== 'running') {
      currentDown.set(name, c);
    }
  }

  const [prevRows] = await pool.query(
    `SELECT container_name, is_down FROM docker_alert_state WHERE is_down = 1`,
  );
  const previouslyDown = new Set(prevRows.map((r) => r.container_name));

  for (const [name, c] of currentDown) {
    if (previouslyDown.has(name)) continue;
    let exitCode = 'n/a';
    let finishedAt = '';
    let image = c.Image || '';
    try {
      const inspect = await docker.getContainer(c.Id).inspect();
      exitCode = inspect.State?.ExitCode ?? 'n/a';
      finishedAt = (inspect.State?.FinishedAt || '').split('.')[0].replace('T', ' ');
      image = inspect.Config?.Image || image;
    } catch {
      /* ignore */
    }

    if (telegramEnabled) {
      try {
        await sendTelegramMessage(
          `🚨 <b>ALERTE DOCKER</b>\n\n` +
            `🐳 <b>Container :</b> <code>${escapeHtml(name)}</code>\n` +
            `📊 <b>Status :</b> <code>${escapeHtml(c.State)}</code>\n` +
            `🔴 <b>Exit code :</b> <code>${escapeHtml(String(exitCode))}</code>\n` +
            `🖼 <b>Image :</b> <code>${escapeHtml(image)}</code>\n` +
            (finishedAt ? `⏱ <b>Stopped :</b> ${escapeHtml(finishedAt)}\n` : '') +
            `\n🛠 <i>Astuce :</i> <code>docker logs --tail 200 ${escapeHtml(name)}</code>`,
        );
      } catch (err) {
        console.error('telegram docker down:', err.message);
      }
    }

    await pool.execute(
      `INSERT INTO docker_alert_state (container_name, is_down, last_status, last_alert_at)
       VALUES (?, 1, ?, NOW())
       ON DUPLICATE KEY UPDATE is_down = 1, last_status = VALUES(last_status), last_alert_at = NOW()`,
      [name, c.State],
    );
  }

  for (const name of previouslyDown) {
    if (currentDown.has(name)) continue;
    const stillExists = containers.find(
      (c) => (c.Names?.[0] || '').replace(/^\//, '') === name,
    );
    if (stillExists && stillExists.State === 'running') {
      let startedAt = '';
      try {
        const inspect = await docker.getContainer(stillExists.Id).inspect();
        startedAt = (inspect.State?.StartedAt || '').split('.')[0].replace('T', ' ');
      } catch {
        /* ignore */
      }
      if (telegramEnabled) {
        try {
          await sendTelegramMessage(
            `✅ <b>CONTAINER RÉTABLI</b>\n\n` +
              `🐳 <b>Container :</b> <code>${escapeHtml(name)}</code>\n` +
              `🟢 <b>Status :</b> <code>running</code>\n` +
              (startedAt ? `⏰ <b>Restarted :</b> ${escapeHtml(startedAt)}\n` : '') +
              `\n😊 <i>Tout est rentré dans l'ordre.</i>`,
          );
        } catch (err) {
          console.error('telegram docker recovery:', err.message);
        }
      }
    }
    await pool.execute(
      `INSERT INTO docker_alert_state (container_name, is_down, last_status)
       VALUES (?, 0, 'running')
       ON DUPLICATE KEY UPDATE is_down = 0, last_status = 'running'`,
      [name],
    );
  }

  for (const [name, c] of currentDown) {
    await pool.execute(
      `INSERT INTO docker_alert_state (container_name, is_down, last_status)
       VALUES (?, 1, ?)
       ON DUPLICATE KEY UPDATE is_down = 1, last_status = VALUES(last_status)`,
      [name, c.State],
    );
  }

  return { down: currentDown.size };
}

module.exports = { runDockerContainerMonitor };

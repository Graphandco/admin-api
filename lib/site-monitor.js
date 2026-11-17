/**
 * Monitoring HTTP des sites Agence (table websites MySQL)
 * + historique site_checks + alertes Telegram
 */
const { getPool } = require('./db');
const { sendTelegramMessage, telegramConfigured } = require('./telegram');
const { getSettings } = require('./settings');
const {
  SITE_CHECK_TIMEOUT_MS,
  SITE_SLOW_MS,
  SITE_ALERT_FAIL_THRESHOLD,
} = require('../config');

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  return s.startsWith('http') ? s : `https://${s}`;
}

function isHttpOk(status) {
  return status != null && status >= 200 && status < 400;
}

async function ensureWebsitesSchema(pool) {
  const [cols] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'websites'`,
  );
  const names = new Set(cols.map((c) => c.COLUMN_NAME));
  if (!names.has('monitor_speed')) {
    await pool.execute(
      `ALTER TABLE websites
       ADD COLUMN monitor_speed TINYINT(1) NOT NULL DEFAULT 1
       COMMENT '1 = alerter si lent'`,
    );
  }
}

async function getSiteSlowMs() {
  try {
    const settings = await getSettings();
    return settings.siteSlowMs || SITE_SLOW_MS || 700;
  } catch {
    return SITE_SLOW_MS || 700;
  }
}

async function ensureMonitorTables(pool) {
  await ensureWebsitesSchema(pool);
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS site_checks (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      website_id INT NOT NULL,
      kind ENUM('site','backoffice') NOT NULL,
      checked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      status_code INT NULL,
      response_ms INT UNSIGNED NULL,
      ok TINYINT(1) NOT NULL DEFAULT 0,
      error VARCHAR(500) NULL,
      INDEX idx_site_checks_lookup (website_id, kind, checked_at)
    )
  `);
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS site_alert_state (
      website_id INT NOT NULL,
      kind ENUM('site','backoffice') NOT NULL,
      is_down TINYINT(1) NOT NULL DEFAULT 0,
      consecutive_fails INT NOT NULL DEFAULT 0,
      last_alert_at TIMESTAMP NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (website_id, kind)
    )
  `);
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS docker_alert_state (
      container_name VARCHAR(255) NOT NULL PRIMARY KEY,
      is_down TINYINT(1) NOT NULL DEFAULT 0,
      last_status VARCHAR(64) NULL,
      last_alert_at TIMESTAMP NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

/**
 * HEAD puis fallback GET si HEAD échoue / non supporté
 */
async function checkUrl(url) {
  const start = Date.now();
  const timeout = SITE_CHECK_TIMEOUT_MS || 8000;

  async function once(method) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method,
        signal: controller.signal,
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'User-Agent': 'GraphAndCo-AdminMonitor/1.0' },
      });
      clearTimeout(t);
      return {
        status: res.status,
        responseMs: Date.now() - start,
        ok: isHttpOk(res.status),
        error: null,
      };
    } catch (err) {
      clearTimeout(t);
      throw err;
    }
  }

  try {
    return await once('HEAD');
  } catch {
    try {
      return await once('GET');
    } catch (err) {
      return {
        status: null,
        responseMs: Date.now() - start,
        ok: false,
        error: err.name === 'AbortError' ? 'timeout' : (err.message || 'fetch failed').slice(0, 400),
      };
    }
  }
}

async function insertCheck(pool, websiteId, kind, result) {
  await pool.execute(
    `INSERT INTO site_checks (website_id, kind, status_code, response_ms, ok, error)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      websiteId,
      kind,
      result.status,
      result.responseMs,
      result.ok ? 1 : 0,
      result.error,
    ],
  );
}

async function getAlertState(pool, websiteId, kind) {
  const [rows] = await pool.query(
    `SELECT is_down, consecutive_fails FROM site_alert_state WHERE website_id = ? AND kind = ?`,
    [websiteId, kind],
  );
  return rows[0] || { is_down: 0, consecutive_fails: 0 };
}

async function setAlertState(pool, websiteId, kind, { isDown, consecutiveFails, alerted }) {
  if (alerted) {
    await pool.execute(
      `INSERT INTO site_alert_state (website_id, kind, is_down, consecutive_fails, last_alert_at)
       VALUES (?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE
         is_down = VALUES(is_down),
         consecutive_fails = VALUES(consecutive_fails),
         last_alert_at = NOW()`,
      [websiteId, kind, isDown ? 1 : 0, consecutiveFails],
    );
  } else {
    await pool.execute(
      `INSERT INTO site_alert_state (website_id, kind, is_down, consecutive_fails)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_down = VALUES(is_down),
         consecutive_fails = VALUES(consecutive_fails)`,
      [websiteId, kind, isDown ? 1 : 0, consecutiveFails],
    );
  }
}

async function handleSiteAlert(pool, site, kind, result) {
  const threshold = SITE_ALERT_FAIL_THRESHOLD || 2;
  const state = await getAlertState(pool, site.id, kind);
  const label = kind === 'backoffice' ? 'Backoffice' : 'Site';
  const url = kind === 'backoffice' ? normalizeUrl(site.backoffice) : normalizeUrl(site.address);
  const client =
    site.client_company || site.client_name || `client #${site.client_id || '?'}`;
  const settings = await getSettings();
  const telegramEnabled = settings.telegramSites !== false;

  if (result.ok) {
    if (state.is_down) {
      if (telegramEnabled && telegramConfigured()) {
        try {
          await sendTelegramMessage(
            `✅ <b>SITE RÉTABLI</b>\n\n` +
              `🌐 <b>${label} :</b> <code>${escapeHtml(url)}</code>\n` +
              `👤 <b>Client :</b> ${escapeHtml(client)}\n` +
              `🟢 <b>Status :</b> <code>${result.status ?? 'ok'}</code>\n` +
              `⏱ <b>Latence :</b> ${result.responseMs} ms`,
          );
        } catch (err) {
          console.error('telegram site recovery:', err.message);
        }
      }
    }
    await setAlertState(pool, site.id, kind, {
      isDown: false,
      consecutiveFails: 0,
      alerted: false,
    });
    return;
  }

  const fails = (state.consecutive_fails || 0) + 1;
  const wasDown = Boolean(state.is_down);
  const nowDown = fails >= threshold;

  if (nowDown && !wasDown && telegramEnabled && telegramConfigured()) {
    try {
      await sendTelegramMessage(
        `🚨 <b>ALERTE SITE</b>\n\n` +
          `🌐 <b>${label} :</b> <code>${escapeHtml(url)}</code>\n` +
          `👤 <b>Client :</b> ${escapeHtml(client)}\n` +
          `🔴 <b>Status :</b> <code>${result.status ?? 'erreur'}</code>\n` +
          (result.error ? `⚠️ <b>Erreur :</b> ${escapeHtml(result.error)}\n` : '') +
          `🔁 <b>Échecs :</b> ${fails}`,
      );
    } catch (err) {
      console.error('telegram site down:', err.message);
    }
  }

  await setAlertState(pool, site.id, kind, {
    isDown: nowDown,
    consecutiveFails: fails,
    alerted: nowDown && !wasDown,
  });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function listWebsites(pool) {
  await ensureWebsitesSchema(pool);
  const [rows] = await pool.query(
    `SELECT w.id, w.client_id, w.address, w.backoffice, w.monitor_speed,
            c.company AS client_company, c.name AS client_name
     FROM websites w
     LEFT JOIN clients c ON c.id = w.client_id
     ORDER BY w.address ASC`,
  );
  return rows;
}

/**
 * Lance un cycle de checks pour tous les sites MySQL
 */
async function runAllSiteChecks() {
  const pool = getPool();
  await ensureMonitorTables(pool);

  // Purge > 30 jours
  await pool.execute(`DELETE FROM site_checks WHERE checked_at < NOW() - INTERVAL 30 DAY`);

  const sites = await listWebsites(pool);
  const results = [];

  for (const site of sites) {
    const siteUrl = normalizeUrl(site.address);
    if (siteUrl) {
      const result = await checkUrl(siteUrl);
      await insertCheck(pool, site.id, 'site', result);
      await handleSiteAlert(pool, site, 'site', result);
      results.push({ websiteId: site.id, kind: 'site', ...result });
    }

    const boUrl = normalizeUrl(site.backoffice);
    if (boUrl) {
      const result = await checkUrl(boUrl);
      await insertCheck(pool, site.id, 'backoffice', result);
      await handleSiteAlert(pool, site, 'backoffice', result);
      results.push({ websiteId: site.id, kind: 'backoffice', ...result });
    }
  }

  return { checked: results.length, sites: sites.length };
}

function classifyState(ok, responseMs, slowMs, monitorSpeed = true) {
  if (ok == null) return 'unknown';
  if (!ok) return 'down';
  if (
    monitorSpeed &&
    responseMs != null &&
    responseMs >= (slowMs || SITE_SLOW_MS || 700)
  ) {
    return 'slow';
  }
  return 'up';
}

async function getLatestChecks(pool, websiteIds) {
  if (!websiteIds.length) return {};
  const [rows] = await pool.query(
    `SELECT sc.*
     FROM site_checks sc
     INNER JOIN (
       SELECT website_id, kind, MAX(id) AS max_id
       FROM site_checks
       WHERE website_id IN (?)
       GROUP BY website_id, kind
     ) t ON sc.id = t.max_id`,
    [websiteIds],
  );
  const map = {};
  for (const r of rows) {
    if (!map[r.website_id]) map[r.website_id] = {};
    map[r.website_id][r.kind] = r;
  }
  return map;
}

async function getUptime(pool, websiteId, kind, hours) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total, SUM(ok) AS ok_count
     FROM site_checks
     WHERE website_id = ? AND kind = ? AND checked_at >= NOW() - INTERVAL ? HOUR`,
    [websiteId, kind, hours],
  );
  const total = Number(rows[0]?.total || 0);
  const okCount = Number(rows[0]?.ok_count || 0);
  if (total === 0) return null;
  return Math.round((okCount / total) * 1000) / 10;
}

async function getSparkline(pool, websiteId, kind, limit = 24) {
  const [rows] = await pool.query(
    `SELECT response_ms, ok, checked_at
     FROM site_checks
     WHERE website_id = ? AND kind = ?
     ORDER BY id DESC
     LIMIT ?`,
    [websiteId, kind, limit],
  );
  return rows.reverse().map((r) => ({
    ms: r.response_ms,
    ok: Boolean(r.ok),
    at: r.checked_at,
  }));
}

/**
 * Historique latence pour graphique (rétention max 30 j).
 * @param {number} hours
 */
async function getCheckHistory(pool, websiteId, kind, hours = 24) {
  const h = Math.min(24 * 30, Math.max(1, Math.round(Number(hours) || 24)));
  const [rows] = await pool.query(
    `SELECT response_ms, ok, status_code, checked_at, error
     FROM site_checks
     WHERE website_id = ? AND kind = ?
       AND checked_at >= NOW() - INTERVAL ? HOUR
     ORDER BY checked_at ASC`,
    [websiteId, kind, h],
  );
  return rows.map((r) => ({
    ms: r.response_ms,
    ok: Boolean(r.ok),
    status: r.status_code,
    at: r.checked_at,
    error: r.error || null,
  }));
}

/**
 * Enrichit les sites avec dernier check + uptime
 */
async function enrichSites(sites) {
  const pool = getPool();
  await ensureMonitorTables(pool);
  const slowMs = await getSiteSlowMs();
  const ids = sites.map((s) => s.id);
  const latest = await getLatestChecks(pool, ids);

  const enriched = [];
  for (const site of sites) {
    const monitorSpeed = site.monitor_speed !== false && site.monitor_speed !== 0;
    const last = latest[site.id] || {};
    const siteCheck = last.site || null;
    const boCheck = last.backoffice || null;

    const [uptime24h, uptime7d, sparkline] = await Promise.all([
      getUptime(pool, site.id, 'site', 24),
      getUptime(pool, site.id, 'site', 24 * 7),
      getSparkline(pool, site.id, 'site', 24),
    ]);

    const status = siteCheck?.status_code ?? null;
    const responseMs = siteCheck?.response_ms ?? null;
    const ok = siteCheck ? Boolean(siteCheck.ok) : null;

    enriched.push({
      ...site,
      monitor_speed: monitorSpeed,
      monitor: {
        state: classifyState(ok, responseMs, slowMs, monitorSpeed),
        status,
        responseMs,
        checkedAt: siteCheck?.checked_at || null,
        error: siteCheck?.error || null,
        uptime24h,
        uptime7d,
        sparkline,
        backoffice: boCheck
          ? {
              state: classifyState(
                Boolean(boCheck.ok),
                boCheck.response_ms,
                slowMs,
                monitorSpeed,
              ),
              status: boCheck.status_code,
              responseMs: boCheck.response_ms,
              checkedAt: boCheck.checked_at,
              error: boCheck.error,
            }
          : null,
      },
    });
  }
  return enriched;
}

async function getMonitorSummary(sites) {
  let up = 0;
  let down = 0;
  let slow = 0;
  let unknown = 0;
  let msSum = 0;
  let msCount = 0;
  for (const s of sites) {
    const st = s.monitor?.state || 'unknown';
    if (st === 'up') up += 1;
    else if (st === 'slow') slow += 1;
    else if (st === 'down') down += 1;
    else unknown += 1;
    if (s.monitor?.responseMs != null) {
      msSum += s.monitor.responseMs;
      msCount += 1;
    }
  }
  return {
    total: sites.length,
    up,
    down,
    slow,
    unknown,
    avgMs: msCount ? Math.round(msSum / msCount) : null,
  };
}

module.exports = {
  ensureMonitorTables,
  ensureWebsitesSchema,
  getSiteSlowMs,
  runAllSiteChecks,
  enrichSites,
  getMonitorSummary,
  getCheckHistory,
  checkUrl,
  normalizeUrl,
  classifyState,
  listWebsites,
};

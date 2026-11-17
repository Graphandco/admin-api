/**
 * Réglages admin (table MySQL admin_settings, document JSON unique)
 */
const { getPool } = require('./db');
const {
  SITE_MONITOR_INTERVAL_MS,
  SITE_SLOW_MS,
  VPS_ALERT_CPU_PERCENT,
  VPS_ALERT_RAM_PERCENT,
  VPS_ALERT_DISK_PERCENT,
} = require('../config');

const DEFAULT_SETTINGS = {
  /** Cache SWR côté panel */
  swrCacheEnabled: true,

  /** Seuils alertes VPS (%) */
  vpsAlertCpuPercent: VPS_ALERT_CPU_PERCENT || 90,
  vpsAlertRamPercent: VPS_ALERT_RAM_PERCENT || 90,
  vpsAlertDiskPercent: VPS_ALERT_DISK_PERCENT || 85,

  /** Telegram */
  telegramSites: true,
  telegramVps: true,
  telegramDocker: true,
  telegramBuildCache: true,

  /** Intervalles */
  siteMonitorIntervalMinutes: Math.max(
    1,
    Math.round((SITE_MONITOR_INTERVAL_MS || 300000) / 60000),
  ),
  /** Seuil latence « lent » pour les sites (ms) */
  siteSlowMs: SITE_SLOW_MS || 700,
  updateChecksIntervalHours: 6,

  /** Auto-refresh UI (pages qui l’utilisent) */
  autoRefreshEnabled: false,
  autoRefreshSeconds: 60,

  /** Alerte build cache (0 = désactivé) */
  buildCacheAlertGb: 20,

  /** Densité UI */
  uiDensity: 'comfortable', // 'comfortable' | 'compact'
};

let cache = null;
let cacheAt = 0;
const CACHE_TTL_MS = 5_000;

const listeners = new Set();

function onSettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitChange(settings) {
  for (const fn of listeners) {
    try {
      fn(settings);
    } catch (err) {
      console.error('settings listener error:', err.message);
    }
  }
}

async function ensureSettingsTable(pool) {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      id TINYINT UNSIGNED NOT NULL PRIMARY KEY DEFAULT 1,
      data JSON NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

function clampSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };

  s.swrCacheEnabled = Boolean(s.swrCacheEnabled);
  s.telegramSites = Boolean(s.telegramSites);
  s.telegramVps = Boolean(s.telegramVps);
  s.telegramDocker = Boolean(s.telegramDocker);
  s.telegramBuildCache = Boolean(s.telegramBuildCache);
  s.autoRefreshEnabled = Boolean(s.autoRefreshEnabled);

  s.vpsAlertCpuPercent = Math.min(100, Math.max(50, Number(s.vpsAlertCpuPercent) || 90));
  s.vpsAlertRamPercent = Math.min(100, Math.max(50, Number(s.vpsAlertRamPercent) || 90));
  s.vpsAlertDiskPercent = Math.min(100, Math.max(50, Number(s.vpsAlertDiskPercent) || 85));

  s.siteMonitorIntervalMinutes = Math.min(
    120,
    Math.max(1, Math.round(Number(s.siteMonitorIntervalMinutes) || 5)),
  );
  s.siteSlowMs = Math.min(
    30_000,
    Math.max(100, Math.round(Number(s.siteSlowMs) || SITE_SLOW_MS || 700)),
  );
  s.updateChecksIntervalHours = Math.min(
    48,
    Math.max(1, Math.round(Number(s.updateChecksIntervalHours) || 6)),
  );
  s.autoRefreshSeconds = Math.min(
    600,
    Math.max(15, Math.round(Number(s.autoRefreshSeconds) || 60)),
  );
  s.buildCacheAlertGb = Math.min(
    200,
    Math.max(0, Math.round(Number(s.buildCacheAlertGb) || 0)),
  );

  s.uiDensity = s.uiDensity === 'compact' ? 'compact' : 'comfortable';

  return s;
}

function parseRowData(data) {
  if (data == null) return {};
  if (typeof data === 'object') return data;
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}

async function getSettings({ force = false } = {}) {
  if (!force && cache && Date.now() - cacheAt < CACHE_TTL_MS) {
    return cache;
  }
  const pool = getPool();
  await ensureSettingsTable(pool);
  const [rows] = await pool.query(`SELECT data FROM admin_settings WHERE id = 1`);
  if (!rows.length) {
    const settings = clampSettings(DEFAULT_SETTINGS);
    await pool.execute(`INSERT INTO admin_settings (id, data) VALUES (1, CAST(? AS JSON))`, [
      JSON.stringify(settings),
    ]);
    cache = settings;
    cacheAt = Date.now();
    return settings;
  }
  const settings = clampSettings(parseRowData(rows[0].data));
  cache = settings;
  cacheAt = Date.now();
  return settings;
}

async function updateSettings(partial) {
  const current = await getSettings({ force: true });
  const next = clampSettings({ ...current, ...partial });
  const pool = getPool();
  await ensureSettingsTable(pool);
  await pool.execute(
    `INSERT INTO admin_settings (id, data) VALUES (1, CAST(? AS JSON))
     ON DUPLICATE KEY UPDATE data = VALUES(data)`,
    [JSON.stringify(next)],
  );
  cache = next;
  cacheAt = Date.now();
  emitChange(next);
  return next;
}

function invalidateSettingsCache() {
  cache = null;
  cacheAt = 0;
}

module.exports = {
  DEFAULT_SETTINGS,
  getSettings,
  updateSettings,
  onSettingsChange,
  invalidateSettingsCache,
};

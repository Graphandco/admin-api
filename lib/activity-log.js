/**
 * Journal des actions admin (mutations via l’API).
 * Pas d’identité utilisateur — opérateur unique.
 */

const { getPool } = require('./db');

let tableReady = false;

/** Dédup events Docker suite à une action panel (même process). key -> expiresAt ms */
const dockerEventSuppressUntil = new Map();

const DOCKER_SUPPRESS_ALIASES = {
  'container.start': ['start', 'container.start'],
  'container.stop': ['stop', 'kill', 'die', 'container.stop'],
  'container.restart': [
    'restart',
    'stop',
    'start',
    'kill',
    'die',
    'container.restart',
    'container.stop',
    'container.start',
  ],
  'container.remove': [
    'destroy',
    'die',
    'kill',
    'stop',
    'container.remove',
  ],
  'container.compose': [
    'destroy',
    'create',
    'start',
    'stop',
    'die',
    'kill',
    'restart',
    'container.compose',
    'container.start',
    'container.stop',
    'container.remove',
    'container.restart',
  ],
  'container.recreate': [
    'destroy',
    'create',
    'start',
    'stop',
    'die',
    'kill',
    'restart',
    'container.recreate',
    'container.start',
    'container.stop',
    'container.remove',
    'container.restart',
  ],
  'container.build': [
    'destroy',
    'create',
    'start',
    'stop',
    'die',
    'kill',
    'container.build',
  ],
  'container.pull': ['pull', 'tag', 'untag', 'container.pull'],
  'image.update': [
    'pull',
    'destroy',
    'create',
    'start',
    'stop',
    'die',
    'kill',
    'restart',
    'image.update',
    'container.recreate',
    'container.start',
  ],
  'orphans.remove': ['destroy', 'die', 'kill', 'stop', 'container.remove'],
  'dangling.remove': ['delete', 'untag'],
  'dangling.prune': ['delete', 'untag'],
  'volume.remove': ['destroy', 'volume.destroy'],
  'volumes.prune': ['destroy', 'volume.destroy'],
  'dev.start': ['start', 'create', 'container.start'],
  'dev.stop': ['stop', 'die', 'kill', 'destroy', 'container.stop'],
};

function pruneSuppressMap() {
  const now = Date.now();
  for (const [k, until] of dockerEventSuppressUntil) {
    if (until <= now) dockerEventSuppressUntil.delete(k);
  }
}

/**
 * Empêche le listener docker events de re-logger une action panel.
 * @param {string|null} target
 * @param {string} action
 * @param {number} [ttlMs]
 */
function suppressDockerEventsFor(target, action, ttlMs = 30000) {
  if (!target) return;
  pruneSuppressMap();
  const until = Date.now() + ttlMs;
  const aliases = DOCKER_SUPPRESS_ALIASES[action] || [
    action,
    action.includes('.') ? action.split('.').pop() : action,
  ];
  for (const a of aliases) {
    dockerEventSuppressUntil.set(`${a}:${target}`, until);
  }
}

/**
 * @param {string} eventAction docker event Action (start, stop…) or mapped action
 * @param {string|null} target
 */
function shouldSuppressDockerEvent(eventAction, target) {
  if (!target || !eventAction) return false;
  pruneSuppressMap();
  const keys = [
    `${eventAction}:${target}`,
    eventAction.startsWith('container.')
      ? null
      : `container.${eventAction}:${target}`,
  ].filter(Boolean);
  const now = Date.now();
  return keys.some((k) => {
    const until = dockerEventSuppressUntil.get(k);
    return until && until > now;
  });
}

async function ensureActivityTable(pool) {
  if (tableReady) return;
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS admin_actions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      category VARCHAR(32) NOT NULL,
      action VARCHAR(64) NOT NULL,
      status ENUM('success','error') NOT NULL DEFAULT 'success',
      target VARCHAR(255) NULL,
      summary VARCHAR(500) NOT NULL,
      detail JSON NULL,
      error VARCHAR(500) NULL,
      INDEX idx_admin_actions_created (created_at),
      INDEX idx_admin_actions_category (category, created_at),
      INDEX idx_admin_actions_status (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableReady = true;
}

function truncate(str, max = 500) {
  const s = String(str || '').trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Enregistre une action. Ne throw jamais (ne doit pas casser l’API métier).
 * @param {{
 *   category: string,
 *   action: string,
 *   status?: 'success'|'error',
 *   target?: string|null,
 *   summary: string,
 *   detail?: object|null,
 *   error?: string|null,
 *   source?: 'panel'|'daemon'|string,
 * }} entry
 */
async function logAction(entry) {
  try {
    const pool = getPool();
    await ensureActivityTable(pool);
    const category = truncate(entry.category, 32) || 'other';
    const action = truncate(entry.action, 64) || 'unknown';
    const status = entry.status === 'error' ? 'error' : 'success';
    const target = truncate(entry.target, 255);
    const summary = truncate(entry.summary, 500) || action;
    const error = truncate(entry.error, 500);
    const source = entry.source || 'panel';

    const detailObj =
      entry.detail && typeof entry.detail === 'object'
        ? { ...entry.detail, source }
        : { source };

    let detailJson = null;
    try {
      detailJson = JSON.stringify(detailObj);
    } catch {
      detailJson = JSON.stringify({ source });
    }

    await pool.execute(
      `INSERT INTO admin_actions
        (category, action, status, target, summary, detail, error)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        category,
        action,
        status,
        target,
        summary,
        detailJson,
        error,
      ],
    );

    // Actions panel Docker → ne pas re-logger via docker events
    if (
      category === 'docker' &&
      source !== 'daemon' &&
      status === 'success' &&
      target
    ) {
      const ttl =
        action === 'container.recreate' ||
        action === 'container.compose' ||
        action === 'image.update'
          ? 60000
          : 30000;
      suppressDockerEventsFor(target, action, ttl);
    }
    if (category === 'panel' && source !== 'daemon' && target) {
      suppressDockerEventsFor(target, action, 45000);
    }
  } catch (err) {
    console.error('activity logAction error:', err.message);
  }
}

/**
 * @param {{
 *   category?: string,
 *   status?: 'success'|'error',
 *   q?: string,
 *   limit?: number,
 *   offset?: number,
 *   hours?: number,
 * }} opts
 */
async function listActions(opts = {}) {
  const pool = getPool();
  await ensureActivityTable(pool);

  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const hours = opts.hours != null ? Number(opts.hours) : null;

  const where = [];
  const params = [];

  if (opts.category && opts.category !== 'all') {
    where.push('category = ?');
    params.push(String(opts.category).slice(0, 32));
  }
  if (opts.status === 'success' || opts.status === 'error') {
    where.push('status = ?');
    params.push(opts.status);
  }
  if (hours && Number.isFinite(hours) && hours > 0) {
    where.push('created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)');
    params.push(Math.min(Math.floor(hours), 24 * 365));
  }
  if (opts.q && String(opts.q).trim()) {
    const like = `%${String(opts.q).trim().slice(0, 100)}%`;
    where.push('(summary LIKE ? OR target LIKE ? OR action LIKE ? OR error LIKE ?)');
    params.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [countRows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM admin_actions ${whereSql}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);

  const [rows] = await pool.execute(
    `SELECT id, created_at, category, action, status, target, summary, detail, error
     FROM admin_actions
     ${whereSql}
     ORDER BY created_at DESC, id DESC
     LIMIT ${limit} OFFSET ${offset}`,
    params,
  );

  const actions = (rows || []).map((r) => {
    const detail =
      typeof r.detail === 'string'
        ? (() => {
            try {
              return JSON.parse(r.detail);
            } catch {
              return null;
            }
          })()
        : r.detail;
    return {
      id: r.id,
      createdAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : r.created_at,
      category: r.category,
      action: r.action,
      status: r.status,
      target: r.target,
      summary: r.summary,
      detail,
      source: detail?.source || 'panel',
      error: r.error,
    };
  });

  return { actions, total, limit, offset };
}

async function getActivitySummary() {
  const pool = getPool();
  await ensureActivityTable(pool);
  const [rows] = await pool.execute(`
    SELECT
      COUNT(*) AS total24h,
      SUM(status = 'error') AS errors24h,
      MAX(created_at) AS lastAt
    FROM admin_actions
    WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
  `);
  const r = rows[0] || {};
  return {
    total24h: Number(r.total24h || 0),
    errors24h: Number(r.errors24h || 0),
    lastAt:
      r.lastAt instanceof Date
        ? r.lastAt.toISOString()
        : r.lastAt || null,
  };
}

async function getCategories() {
  const pool = getPool();
  await ensureActivityTable(pool);
  const [rows] = await pool.execute(
    `SELECT DISTINCT category FROM admin_actions ORDER BY category`,
  );
  return (rows || []).map((r) => r.category);
}

/**
 * Purge des entrées trop anciennes (rétention).
 * @param {number} days
 */
async function pruneOldActions(days = 90) {
  try {
    const pool = getPool();
    await ensureActivityTable(pool);
    const d = Math.max(1, Math.min(Number(days) || 90, 3650));
    const [result] = await pool.execute(
      `DELETE FROM admin_actions WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
      [d],
    );
    return { deleted: result?.affectedRows || 0 };
  } catch (err) {
    console.error('activity pruneOldActions error:', err.message);
    return { deleted: 0, error: err.message };
  }
}

module.exports = {
  logAction,
  listActions,
  getActivitySummary,
  getCategories,
  pruneOldActions,
  ensureActivityTable,
  suppressDockerEventsFor,
  shouldSuppressDockerEvent,
};

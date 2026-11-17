/**
 * Raccourcis vers les applications (table apps)
 */
const { getPool } = require('./db');

let tableReady = false;

async function ensureAppsTable() {
  if (tableReady) return;
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS apps (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      name VARCHAR(200) NOT NULL,
      image VARCHAR(500) NOT NULL,
      url VARCHAR(1000) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_apps_sort (sort_order, name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  tableReady = true;
}

function normalizeImagePath(image) {
  const raw = String(image || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  return `/apps/${raw.replace(/^apps\//, '')}`;
}

function rowToApp(row) {
  if (!row) return null;
  const image = normalizeImagePath(row.image);
  return {
    id: row.id,
    name: row.name ?? '',
    image,
    imageFile: row.image ?? '',
    url: row.url ?? '',
    sort_order: row.sort_order != null ? Number(row.sort_order) : 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listApps() {
  await ensureAppsTable();
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT id, name, image, url, sort_order, created_at, updated_at
     FROM apps
     ORDER BY sort_order ASC, name ASC`,
  );
  return rows.map(rowToApp);
}

async function getAppById(id) {
  await ensureAppsTable();
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT id, name, image, url, sort_order, created_at, updated_at
     FROM apps WHERE id = ? LIMIT 1`,
    [id],
  );
  return rowToApp(rows[0]);
}

module.exports = {
  ensureAppsTable,
  normalizeImagePath,
  rowToApp,
  listApps,
  getAppById,
};

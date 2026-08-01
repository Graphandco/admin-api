/**
 * Compteurs de mises à jour (apt / docker hub officiel / plugins WP)
 * Stockés en MySQL — lecture légère pour cloche + sidebar.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { getPool } = require('./db');
const { docker } = require('./docker-pull');
const {
  checkContainerImageUpdate,
  isOfficialImage,
} = require('./image-updates');
const { wpCliExec } = require('./wp-cli');

const execFileAsync = promisify(execFile);

const HOST_FS = '/hostfs';
const KINDS = ['apt', 'docker', 'wordpress'];

const inFlight = new Set();

async function ensureUpdateChecksTable(pool) {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS update_checks (
      kind ENUM('apt','docker','wordpress') NOT NULL PRIMARY KEY,
      count INT NOT NULL DEFAULT 0,
      payload JSON NULL,
      checked_at TIMESTAMP NULL,
      error VARCHAR(500) NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

function parseAptUpgradable(stdout) {
  const packages = [];
  for (const line of (stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Listing')) continue;
    const m = trimmed.match(
      /^([^/\s]+)\/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from:\s*([^\]]+)\]/i,
    );
    if (!m) continue;
    packages.push({ name: m[1], candidate: m[3], current: m[5].trim() });
  }
  return packages;
}

async function scanApt() {
  const aptExists =
    fs.existsSync(path.join(HOST_FS, 'usr/bin/apt')) ||
    fs.existsSync(path.join(HOST_FS, 'usr/bin/apt-get'));
  if (!aptExists) {
    throw new Error('apt introuvable sur l’hôte');
  }

  let stdout = '';
  try {
    const result = await execFileAsync(
      'chroot',
      [HOST_FS, 'apt', 'list', '--upgradable'],
      {
        timeout: 60000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, LANG: 'C', DEBIAN_FRONTEND: 'noninteractive' },
      },
    );
    stdout = result.stdout || '';
  } catch (err) {
    stdout = err.stdout || '';
    if (!stdout.trim()) {
      throw new Error(
        (err.stderr || err.message || 'Échec apt list').toString().slice(0, 300),
      );
    }
  }

  const packages = parseAptUpgradable(stdout);
  return {
    count: packages.length,
    payload: { packages: packages.map((p) => p.name) },
  };
}

async function scanDocker() {
  const containers = await docker.listContainers({ all: true });
  const targets = containers.filter((c) => isOfficialImage(c.Image));
  const updates = [];
  for (const c of targets) {
    const row = await checkContainerImageUpdate(docker, c);
    if (row.updateAvailable) {
      updates.push({ name: row.name, image: row.image });
    }
  }
  return {
    count: updates.length,
    payload: { updates },
  };
}

async function scanWordpress() {
  const args = [
    'plugin',
    'list',
    '--fields=name,title,status,version,update,update_version',
  ];
  const { stdout, stderr, exitCode } = await wpCliExec(args, {});
  if (exitCode !== 0) {
    throw new Error(
      ((stderr && stderr.trim()) || 'Erreur WP-CLI plugin list').slice(0, 300),
    );
  }
  let plugins = [];
  try {
    plugins = stdout ? JSON.parse(stdout) : [];
  } catch {
    throw new Error('Réponse WP-CLI invalide (JSON attendu)');
  }
  const updatable = plugins.filter((p) => p.update === 'available');
  return {
    count: updatable.length,
    payload: {
      plugins: updatable.map((p) => ({
        name: p.name,
        title: p.title,
        update_version: p.update_version,
      })),
    },
  };
}

async function runScan(kind) {
  if (kind === 'apt') return scanApt();
  if (kind === 'docker') return scanDocker();
  if (kind === 'wordpress') return scanWordpress();
  throw new Error(`Kind inconnu: ${kind}`);
}

async function upsertKind(kind, { count, payload, error }) {
  const pool = getPool();
  await ensureUpdateChecksTable(pool);
  await pool.execute(
    `INSERT INTO update_checks (kind, count, payload, checked_at, error)
     VALUES (?, ?, ?, UTC_TIMESTAMP(), ?)
     ON DUPLICATE KEY UPDATE
       count = VALUES(count),
       payload = VALUES(payload),
       checked_at = VALUES(checked_at),
       error = VALUES(error)`,
    [
      kind,
      count,
      payload != null ? JSON.stringify(payload) : null,
      error ? String(error).slice(0, 500) : null,
    ],
  );
}

/**
 * Rescan un kind et met à jour la DB.
 * @param {'apt'|'docker'|'wordpress'} kind
 */
async function refreshKind(kind) {
  if (!KINDS.includes(kind)) {
    throw new Error(`Kind invalide: ${kind}`);
  }
  if (inFlight.has(kind)) {
    const err = new Error(`Scan ${kind} déjà en cours`);
    err.status = 409;
    throw err;
  }
  inFlight.add(kind);
  try {
    const result = await runScan(kind);
    await upsertKind(kind, {
      count: result.count,
      payload: result.payload,
      error: null,
    });
    console.log(`update-checks ${kind}: ${result.count}`);
    return { kind, count: result.count, checkedAt: new Date().toISOString() };
  } catch (err) {
    // Conserve l’ancien count si possible, mais enregistre l’erreur
    try {
      const pool = getPool();
      await ensureUpdateChecksTable(pool);
      const [rows] = await pool.execute(
        'SELECT count FROM update_checks WHERE kind = ?',
        [kind],
      );
      const prev = rows[0]?.count ?? 0;
      await upsertKind(kind, {
        count: prev,
        payload: null,
        error: err.message,
      });
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    inFlight.delete(kind);
  }
}

async function refreshAll() {
  const results = {};
  for (const kind of KINDS) {
    try {
      results[kind] = await refreshKind(kind);
    } catch (err) {
      console.error(`update-checks ${kind} error:`, err.message);
      results[kind] = { kind, error: err.message };
    }
  }
  return results;
}

async function getStoredCounts() {
  const pool = getPool();
  await ensureUpdateChecksTable(pool);
  const [rows] = await pool.execute(
    'SELECT kind, count, checked_at, error FROM update_checks',
  );
  const byKind = Object.fromEntries(
    KINDS.map((k) => [k, { count: 0, checkedAt: null, error: null }]),
  );
  for (const row of rows) {
    byKind[row.kind] = {
      count: Number(row.count) || 0,
      checkedAt: row.checked_at
        ? new Date(row.checked_at).toISOString()
        : null,
      error: row.error || null,
    };
  }

  const apt = byKind.apt.count;
  const dockerCount = byKind.docker.count;
  const wordpress = byKind.wordpress.count;
  const total = apt + dockerCount + wordpress;

  const checkedAts = [byKind.apt, byKind.docker, byKind.wordpress]
    .map((x) => x.checkedAt)
    .filter(Boolean)
    .sort();
  const checkedAt = checkedAts.length ? checkedAts[checkedAts.length - 1] : null;

  return {
    apt,
    docker: dockerCount,
    wordpress,
    total,
    checkedAt,
    kinds: byKind,
    items: [
      {
        id: 'apt',
        label: 'Paquets système',
        count: apt,
        href: '/vps/securite/mises-a-jour',
      },
      {
        id: 'docker',
        label: 'Images Docker',
        count: dockerCount,
        href: '/docker/registry',
      },
      {
        id: 'wordpress',
        label: 'Plugins WordPress',
        count: wordpress,
        href: '/wordpress/plugins',
      },
    ],
  };
}

module.exports = {
  KINDS,
  ensureUpdateChecksTable,
  refreshKind,
  refreshAll,
  getStoredCounts,
};

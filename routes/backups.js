/**
 * Routes sauvegardes Restic — liste, exploration (ls), téléchargement (dump)
 * Utilise le .env du monitoring (même que le script backup).
 * --network host pour accéder au NAS via Tailscale.
 */
const express = require('express');
const { spawn } = require('child_process');
const { SCRIPTS_PATH, RESTIC_SSH_DIR } = require('../config');

const router = express.Router();

const MYSQL_DUMPS_PATH = '/tmp/vps_sql_dumps/mysql';

function shellEscape(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function isValidSnapshotId(id) {
  return typeof id === 'string' && /^[a-f0-9]{8,64}$/i.test(id);
}

/** Chemins absolus restic — pas de null bytes / escapes shell */
function isValidResticPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) return false;
  if (p.length > 1024) return false;
  return true;
}

function parentDir(p) {
  if (!p || p === '/') return '/';
  const normalized = p.replace(/\/+$/, '') || '/';
  const i = normalized.lastIndexOf('/');
  if (i <= 0) return '/';
  return normalized.slice(0, i);
}

function basename(p) {
  const normalized = (p || '').replace(/\/+$/, '');
  const i = normalized.lastIndexOf('/');
  return i >= 0 ? normalized.slice(i + 1) : normalized;
}

function runResticCmd(sshDir, monitoringDir, cmd) {
  return new Promise((resolve, reject) => {
    const args = [
      'run', '--rm', '--network', 'host',
      '--entrypoint', 'sh',
      '-v', `${sshDir}:/root/.ssh:ro`,
      '-v', `${monitoringDir}:/mnt:ro`,
      '-w', '/mnt',
      'restic/restic',
      '-c', `set -a && . .env 2>/dev/null || true && set +a && ${cmd}`,
    ];

    const proc = spawn('docker', args, { env: process.env });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(new Error(`restic failed: ${cmd}`), { code, stderr, stdout }));
    });
  });
}

/**
 * Spawn restic et pipe stdout (pour dump fichiers)
 */
function spawnRestic(sshDir, monitoringDir, cmd) {
  const args = [
    'run', '--rm', '--network', 'host',
    '--entrypoint', 'sh',
    '-v', `${sshDir}:/root/.ssh:ro`,
    '-v', `${monitoringDir}:/mnt:ro`,
    '-w', '/mnt',
    'restic/restic',
    '-c', `set -a && . .env 2>/dev/null || true && set +a && ${cmd}`,
  ];
  return spawn('docker', args, { env: process.env });
}

function parseStatsOutput(stdout, stderr) {
  const text = stdout + stderr;
  const sizeMatch = text.match(/Total Size:\s*([\d.]+\s*[KMGT]?i?B)/i);
  const countMatch = text.match(/Total File Count:\s*(\d+)/i);
  return {
    total_size: sizeMatch ? sizeMatch[1].trim() : null,
    total_file_count: countMatch ? parseInt(countMatch[1], 10) : null,
  };
}

function resticErrorPayload(err) {
  const stderr = err.stderr || err.stdout || err.message || '';
  const stderrStr = typeof stderr === 'string' ? stderr : String(stderr || '');
  const combined = [err.message, stderrStr].filter(Boolean).join('\n');

  const isAuth = /wrong password|invalid repository|permission denied|bad password/i.test(combined);
  const isNetwork = /connection refused|no route|timeout|network|unreachable|econnrefused/i.test(combined);
  const isDocker = /cannot connect to the docker daemon|permission denied.*docker|no such file or directory/i.test(combined);
  const isSsh = /host key verification failed|unable to start the sftp session|unexpected eof/i.test(combined);
  const isNotFound = /no such file|not found|does not exist/i.test(combined);

  let message = 'Erreur Restic';
  if (isAuth) message = 'Mot de passe ou dépôt Restic invalide';
  else if (isSsh) message = 'Erreur SSH/SFTP vers le NAS';
  else if (isNetwork) message = 'Impossible de joindre le dépôt (NAS / Tailscale ?)';
  else if (isDocker) message = 'Impossible de lancer Docker';
  else if (isNotFound) message = 'Fichier ou chemin introuvable dans le snapshot';

  return { message, stderrStr, code: err.code, isNotFound };
}

/**
 * GET /snapshots
 */
router.get('/snapshots', async (req, res) => {
  const withStats = req.query.withStats === 'true';
  try {
    if (!SCRIPTS_PATH) {
      return res.json({
        success: true,
        configured: false,
        snapshots: [],
        message: 'SCRIPTS_PATH non configuré. Le .env du monitoring (RESTIC_*) doit exister.',
      });
    }

    const sshDir = RESTIC_SSH_DIR || '/home/graphandco/.ssh';
    const { stdout, stderr } = await runResticCmd(sshDir, SCRIPTS_PATH, 'restic snapshots --json');

    let snapshots = [];
    try {
      snapshots = stdout ? JSON.parse(stdout.trim()) : [];
    } catch (e) {
      return res.status(500).json({
        success: false,
        error: 'Réponse Restic invalide (JSON attendu)',
        stderr: stderr || undefined,
      });
    }

    const result = snapshots.map((s) => ({
      id: s.id,
      short_id: s.short_id,
      time: s.time,
      parent: s.parent,
      paths: s.paths || [],
      hostname: s.hostname,
      tags: s.tags || [],
      username: s.username,
      excludes: s.excludes || [],
      total_size: null,
      total_file_count: null,
    }));

    if (withStats && snapshots.length > 0) {
      await Promise.all(
        snapshots.map(async (s, i) => {
          try {
            const { stdout: statsOut, stderr: statsErr } = await runResticCmd(
              sshDir, SCRIPTS_PATH, `restic stats ${s.short_id}`
            );
            const stats = parseStatsOutput(statsOut, statsErr);
            result[i].total_size = stats.total_size;
            result[i].total_file_count = stats.total_file_count;
          } catch {
            // Stats optionnels
          }
        })
      );
    }

    res.json({
      success: true,
      configured: true,
      count: result.length,
      snapshots: result,
      mysqlDumpsPath: MYSQL_DUMPS_PATH,
    });
  } catch (err) {
    const { message, stderrStr, code } = resticErrorPayload(err);
    console.error('restic snapshots error:', err.message, '\nstderr:', stderrStr.slice(0, 500));
    res.status(500).json({
      success: false,
      error: message,
      stderr: stderrStr.slice(0, 1000),
      code,
    });
  }
});

/**
 * GET /snapshots/:id/ls?path=/optional/dir
 * Liste le contenu (enfants directs) d'un chemin dans le snapshot.
 * Sans path : retourne les racines du snapshot + raccourci dumps MySQL.
 */
router.get('/snapshots/:id/ls', async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidSnapshotId(id)) {
      return res.status(400).json({ success: false, error: 'ID snapshot invalide' });
    }
    if (!SCRIPTS_PATH) {
      return res.status(503).json({ success: false, error: 'SCRIPTS_PATH non configuré' });
    }

    const sshDir = RESTIC_SSH_DIR || '/home/graphandco/.ssh';
    const dirPath = (req.query.path || '').trim();

    // Racines : pas de restic ls complet (trop lourd)
    if (!dirPath) {
      // Récupérer les paths du snapshot via snapshots --json filtrés
      const { stdout } = await runResticCmd(sshDir, SCRIPTS_PATH, 'restic snapshots --json');
      let snapshots = [];
      try {
        snapshots = stdout ? JSON.parse(stdout.trim()) : [];
      } catch {
        return res.status(500).json({ success: false, error: 'Réponse Restic invalide' });
      }
      const snap = snapshots.find(
        (s) => s.id === id || s.short_id === id || (s.id && s.id.startsWith(id)),
      );
      const roots = (snap?.paths || []).map((p) => ({
        name: basename(p) || p,
        path: p,
        type: 'dir',
        size: null,
      }));

      // Raccourci dumps MySQL (présent après le nouveau script)
      const hasMysqlShortcut = !roots.some((r) => r.path === MYSQL_DUMPS_PATH);
      if (hasMysqlShortcut) {
        roots.unshift({
          name: 'mysql (dumps SQL)',
          path: MYSQL_DUMPS_PATH,
          type: 'dir',
          size: null,
          shortcut: true,
        });
      }

      return res.json({
        success: true,
        snapshot: id,
        path: '/',
        entries: roots,
      });
    }

    if (!isValidResticPath(dirPath)) {
      return res.status(400).json({ success: false, error: 'Chemin invalide' });
    }

    const cmd = `restic ls ${shellEscape(id)} ${shellEscape(dirPath)} --json`;
    const { stdout } = await runResticCmd(sshDir, SCRIPTS_PATH, cmd);

    const entries = [];
    const seen = new Set();
    const normalizedDir = dirPath.replace(/\/+$/, '') || '/';

    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const p = obj.path || obj.name;
      if (!p || p === normalizedDir) continue;
      if (parentDir(p) !== normalizedDir) continue;
      if (seen.has(p)) continue;
      seen.add(p);

      entries.push({
        name: basename(p) || p,
        path: p,
        type: obj.type === 'dir' || obj.type === 'directory' ? 'dir' : 'file',
        size: typeof obj.size === 'number' ? obj.size : null,
        mtime: obj.mtime || null,
      });
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, 'fr');
    });

    res.json({
      success: true,
      snapshot: id,
      path: normalizedDir,
      entries,
    });
  } catch (err) {
    const { message, stderrStr, code, isNotFound } = resticErrorPayload(err);
    console.error('restic ls error:', err.message, '\nstderr:', stderrStr.slice(0, 500));
    res.status(isNotFound ? 404 : 500).json({
      success: false,
      error: message,
      stderr: stderrStr.slice(0, 1000),
      code,
    });
  }
});

/**
 * GET /snapshots/:id/dump?path=/absolute/file
 * Stream le contenu d'un fichier du snapshot (restic dump).
 */
router.get('/snapshots/:id/dump', async (req, res) => {
  try {
    const { id } = req.params;
    const filePath = (req.query.path || '').trim();

    if (!isValidSnapshotId(id)) {
      return res.status(400).json({ success: false, error: 'ID snapshot invalide' });
    }
    if (!isValidResticPath(filePath)) {
      return res.status(400).json({ success: false, error: 'Chemin fichier invalide' });
    }
    if (!SCRIPTS_PATH) {
      return res.status(503).json({ success: false, error: 'SCRIPTS_PATH non configuré' });
    }

    const sshDir = RESTIC_SSH_DIR || '/home/graphandco/.ssh';
    const filename = basename(filePath) || 'download.bin';
    const safeName = filename.replace(/[^\w.\-()+@]/g, '_');

    const cmd = `restic dump ${shellEscape(id)} ${shellEscape(filePath)}`;
    const proc = spawnRestic(sshDir, SCRIPTS_PATH, cmd);

    let stderr = '';
    let started = false;
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    const sendHeaders = () => {
      if (started || res.headersSent) return;
      started = true;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    };

    proc.stdout.on('data', (chunk) => {
      sendHeaders();
      if (!res.writableEnded) res.write(chunk);
    });

    proc.on('error', (err) => {
      console.error('restic dump spawn error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err.message });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    proc.on('close', (code) => {
      if (code !== 0 && !started) {
        console.error('restic dump failed:', stderr.slice(0, 500));
        const { message, isNotFound } = resticErrorPayload({
          message: 'restic dump failed',
          stderr,
          code,
        });
        if (!res.headersSent) {
          return res.status(isNotFound ? 404 : 500).json({
            success: false,
            error: message,
            stderr: stderr.slice(0, 500),
          });
        }
      }
      if (!res.writableEnded) res.end();
    });
  } catch (err) {
    console.error('restic dump error:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
});

module.exports = router;

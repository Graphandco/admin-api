/**
 * File manager — browse / read / write sous /var/www/docker-stack (via /hostfs)
 */
const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const router = express.Router();

const HOST_FS = '/hostfs';
/** Racine autorisée côté hôte */
const ALLOWED_ROOT = '/var/www/docker-stack';
const MAX_READ_BYTES = 1_500_000; // ~1.5 Mo
const MAX_WRITE_BYTES = 1_500_000;

const SHORTCUTS = [
  { id: 'root', label: 'docker-stack', path: ALLOWED_ROOT },
  { id: 'caddy', label: 'Caddy (infra)', path: `${ALLOWED_ROOT}/infra/caddy` },
];

function hostToContainer(hostPath) {
  const normalized = path.posix.normalize(hostPath);
  return path.posix.join(HOST_FS, normalized.replace(/^\//, ''));
}

function containerToHost(containerPath) {
  if (containerPath === HOST_FS || containerPath === `${HOST_FS}/`) return '/';
  if (containerPath.startsWith(`${HOST_FS}/`)) {
    return containerPath.slice(HOST_FS.length) || '/';
  }
  return containerPath;
}

/**
 * Résout et valide un chemin hôte sous ALLOWED_ROOT
 * @returns {{ hostPath: string, fsPath: string } | { error: string }}
 */
function resolveSafePath(rawPath) {
  let input = String(rawPath || '').trim() || ALLOWED_ROOT;
  if (!input.startsWith('/')) input = `/${input}`;
  // Empêche traversal
  const normalized = path.posix.normalize(input);
  if (normalized.includes('\0')) {
    return { error: 'Chemin invalide' };
  }
  if (
    normalized !== ALLOWED_ROOT &&
    !normalized.startsWith(`${ALLOWED_ROOT}/`)
  ) {
    return { error: `Accès refusé — limité à ${ALLOWED_ROOT}` };
  }
  const fsPath = hostToContainer(normalized);
  // Double-check realpath when exists
  try {
    if (fs.existsSync(fsPath)) {
      const real = fs.realpathSync(fsPath);
      const realHost = containerToHost(real);
      const realNorm = path.posix.normalize(realHost);
      if (
        realNorm !== ALLOWED_ROOT &&
        !realNorm.startsWith(`${ALLOWED_ROOT}/`)
      ) {
        return { error: 'Accès refusé (symlink hors zone)' };
      }
      return { hostPath: realNorm, fsPath: real };
    }
  } catch {
    /* nouveau fichier : parent doit être dans la zone */
  }
  return { hostPath: normalized, fsPath };
}

function isProbablyBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  if (sample.includes(0)) return true;
  let weird = 0;
  for (const b of sample) {
    if (b < 7 || (b > 14 && b < 32 && b !== 9 && b !== 10 && b !== 13)) {
      weird += 1;
    }
  }
  return weird / sample.length > 0.3;
}

/**
 * GET /files/shortcuts
 */
router.get('/shortcuts', (_req, res) => {
  res.json({ success: true, root: ALLOWED_ROOT, shortcuts: SHORTCUTS });
});

/**
 * GET /files/ls?path=/var/www/docker-stack/...
 */
router.get('/ls', async (req, res) => {
  try {
    const resolved = resolveSafePath(req.query.path);
    if (resolved.error) {
      return res.status(403).json({ success: false, error: resolved.error });
    }
    const { hostPath, fsPath } = resolved;

    let st;
    try {
      st = await fsp.stat(fsPath);
    } catch {
      return res.status(404).json({ success: false, error: 'Chemin introuvable' });
    }
    if (!st.isDirectory()) {
      return res.status(400).json({ success: false, error: 'Pas un dossier' });
    }

    const names = await fsp.readdir(fsPath);
    const entries = [];
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      const childFs = path.join(fsPath, name);
      const childHost = path.posix.join(hostPath, name);
      try {
        const cst = await fsp.lstat(childFs);
        entries.push({
          name,
          path: childHost,
          type: cst.isDirectory() ? 'dir' : cst.isSymbolicLink() ? 'link' : 'file',
          size: cst.isFile() ? cst.size : null,
          mtime: cst.mtime?.toISOString?.() || null,
        });
      } catch {
        /* ignore unreadable */
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) {
        if (a.type === 'dir') return -1;
        if (b.type === 'dir') return 1;
      }
      return a.name.localeCompare(b.name, 'fr');
    });

    const parent =
      hostPath === ALLOWED_ROOT
        ? null
        : path.posix.dirname(hostPath);

    res.json({
      success: true,
      path: hostPath,
      parent,
      root: ALLOWED_ROOT,
      entries,
    });
  } catch (err) {
    console.error('files ls error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /files/read?path=...
 */
router.get('/read', async (req, res) => {
  try {
    const resolved = resolveSafePath(req.query.path);
    if (resolved.error) {
      return res.status(403).json({ success: false, error: resolved.error });
    }
    const { hostPath, fsPath } = resolved;

    let st;
    try {
      st = await fsp.stat(fsPath);
    } catch {
      return res.status(404).json({ success: false, error: 'Fichier introuvable' });
    }
    if (!st.isFile()) {
      return res.status(400).json({ success: false, error: 'Pas un fichier' });
    }
    if (st.size > MAX_READ_BYTES) {
      return res.status(413).json({
        success: false,
        error: `Fichier trop volumineux (> ${Math.round(MAX_READ_BYTES / 1024)} Ko)`,
      });
    }

    const buf = await fsp.readFile(fsPath);
    if (isProbablyBinary(buf)) {
      return res.status(415).json({
        success: false,
        error: 'Fichier binaire — édition non supportée',
      });
    }

    res.json({
      success: true,
      path: hostPath,
      size: st.size,
      mtime: st.mtime?.toISOString?.() || null,
      content: buf.toString('utf8'),
    });
  } catch (err) {
    console.error('files read error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /files/write  { path, content }
 * Crée une copie .bak.YYYYMMDD-HHMMSS avant écriture si le fichier existe.
 */
router.put('/write', async (req, res) => {
  try {
    const body = req.body || {};
    const resolved = resolveSafePath(body.path);
    if (resolved.error) {
      return res.status(403).json({ success: false, error: resolved.error });
    }
    const { hostPath, fsPath } = resolved;
    const content = body.content;
    if (typeof content !== 'string') {
      return res.status(400).json({ success: false, error: 'content (string) requis' });
    }
    const byteLen = Buffer.byteLength(content, 'utf8');
    if (byteLen > MAX_WRITE_BYTES) {
      return res.status(413).json({
        success: false,
        error: `Contenu trop volumineux (> ${Math.round(MAX_WRITE_BYTES / 1024)} Ko)`,
      });
    }

    // Parent doit exister et être dans la zone
    const parentFs = path.dirname(fsPath);
    const parentHost = path.posix.dirname(hostPath);
    const parentCheck = resolveSafePath(parentHost);
    if (parentCheck.error) {
      return res.status(403).json({ success: false, error: parentCheck.error });
    }
    try {
      const pst = await fsp.stat(parentFs);
      if (!pst.isDirectory()) {
        return res.status(400).json({ success: false, error: 'Dossier parent invalide' });
      }
    } catch {
      return res.status(404).json({ success: false, error: 'Dossier parent introuvable' });
    }

    let backupPath = null;
    if (fs.existsSync(fsPath)) {
      const st = await fsp.stat(fsPath);
      if (!st.isFile()) {
        return res.status(400).json({ success: false, error: 'La cible n’est pas un fichier' });
      }
      const stamp = new Date()
        .toISOString()
        .replace(/[-:TZ.]/g, '')
        .slice(0, 14);
      const bakFs = `${fsPath}.bak.${stamp}`;
      await fsp.copyFile(fsPath, bakFs);
      backupPath = containerToHost(bakFs);
    }

    await fsp.writeFile(fsPath, content, 'utf8');
    console.log(`files write: ${hostPath}${backupPath ? ` (bak: ${backupPath})` : ' (nouveau)'}`);

    res.json({
      success: true,
      path: hostPath,
      bytes: byteLen,
      backup: backupPath,
    });
  } catch (err) {
    console.error('files write error:', err.message);
    res.status(500).json({
      success: false,
      error: err.code === 'EACCES' ? 'Permission refusée (montage rw ?)' : err.message,
    });
  }
});

module.exports = router;

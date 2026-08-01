/**
 * Hub Logs — Docker + Caddy (snapshot + SSE stream)
 * Inspiré de DockPanel (sources unifiées, live, filtre, niveaux)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { docker } = require('../lib/docker-pull');
const {
  demuxDockerLogs,
  createDockerLogDemuxer,
  filterLines,
  countErrors,
  stripAnsi,
} = require('../lib/log-utils');

const router = express.Router();

const CADDY_LOG_DIR = process.env.CADDY_LOG_DIR || '/var/log/caddy';
const CADDY_FILES = [
  { id: 'access.log', label: 'Caddy access.log', path: path.join(CADDY_LOG_DIR, 'access.log') },
  { id: 'caddy.log', label: 'Caddy caddy.log', path: path.join(CADDY_LOG_DIR, 'caddy.log') },
];

const MAX_TAIL = 2000;
const MAX_STREAMS = 8;
let activeStreams = 0;

function clampTail(raw, def = 200) {
  return Math.min(MAX_TAIL, Math.max(1, parseInt(raw, 10) || def));
}

function initSse(res) {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

function sseSend(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function getContainerName(c) {
  const n = (c.Names?.[0] || '').replace(/^\//, '');
  return n || c.Id.slice(0, 12);
}

/**
 * GET /api/logs/sources
 */
router.get('/sources', async (_req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const dockerSources = containers
      .map((c) => ({
        id: c.Id,
        shortId: c.Id.slice(0, 12),
        name: getContainerName(c),
        state: c.State,
        status: c.Status,
        image: c.Image,
        kind: 'docker',
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));

    const caddySources = [];
    for (const f of CADDY_FILES) {
      let size = null;
      let available = false;
      try {
        const st = await fs.promises.stat(f.path);
        size = st.size;
        available = true;
      } catch {
        available = false;
      }
      caddySources.push({
        id: f.id,
        label: f.label,
        kind: 'caddy',
        available,
        size,
      });
    }

    // Raccourci : conteneur caddy s'il existe
    const caddyContainer = dockerSources.find((c) =>
      /^caddy$/i.test(c.name) || /caddy/i.test(c.image),
    );

    res.json({
      success: true,
      data: {
        docker: dockerSources,
        caddy: caddySources,
        caddyContainerId: caddyContainer?.id || null,
        checkedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('logs sources error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/logs/docker/:id?tail=200&timestamps=1&filter=
 */
router.get('/docker/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    const tail = clampTail(req.query.tail, 200);
    const timestamps = req.query.timestamps !== '0';
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : '';
    if (!id) {
      return res.status(400).json({ success: false, error: 'id requis' });
    }

    const container = docker.getContainer(id);
    const rawLogs = await new Promise((resolve, reject) => {
      container.logs(
        {
          follow: false,
          stdout: true,
          stderr: true,
          tail,
          timestamps,
        },
        (err, data) => {
          if (err) return reject(err);
          if (Buffer.isBuffer(data)) return resolve(data);
          const chunks = [];
          data.on('data', (chunk) => chunks.push(chunk));
          data.on('end', () => resolve(Buffer.concat(chunks)));
          data.on('error', reject);
        },
      );
    });

    let text = demuxDockerLogs(rawLogs);
    if (filter) text = filterLines(text, filter);
    const stats = countErrors(text);

    res.json({
      success: true,
      data: {
        source: { kind: 'docker', id },
        text,
        stats,
        tail,
        timestamps,
      },
    });
  } catch (err) {
    console.error('logs docker snapshot error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/logs/docker/:id/stream?tail=100&timestamps=1
 * SSE : event line | event ping | event error | event end
 */
router.get('/docker/:id/stream', async (req, res) => {
  if (activeStreams >= MAX_STREAMS) {
    return res.status(429).json({
      success: false,
      error: 'Trop de streams actifs — réessayez',
    });
  }

  const id = String(req.params.id || '').trim();
  const tail = clampTail(req.query.tail, 100);
  const timestamps = req.query.timestamps !== '0';
  if (!id) {
    return res.status(400).json({ success: false, error: 'id requis' });
  }

  let stream = null;
  let closed = false;
  let pingTimer = null;
  activeStreams += 1;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeStreams = Math.max(0, activeStreams - 1);
    if (pingTimer) clearInterval(pingTimer);
    try {
      if (stream && typeof stream.destroy === 'function') stream.destroy();
    } catch {
      /* ignore */
    }
  };

  req.on('close', cleanup);
  req.on('aborted', cleanup);

  try {
    const container = docker.getContainer(id);
    stream = await new Promise((resolve, reject) => {
      container.logs(
        {
          follow: true,
          stdout: true,
          stderr: true,
          tail,
          timestamps,
        },
        (err, data) => {
          if (err) return reject(err);
          resolve(data);
        },
      );
    });

    initSse(res);
    sseSend(res, 'ready', { kind: 'docker', id, tail });

    let lineBuf = '';
    const demux = createDockerLogDemuxer((chunk) => {
      lineBuf += chunk;
      const parts = lineBuf.split('\n');
      lineBuf = parts.pop() || '';
      for (const line of parts) {
        sseSend(res, 'line', { text: line });
      }
    });

    stream.on('data', (buf) => demux.push(buf));
    stream.on('end', () => {
      demux.flush();
      if (lineBuf) {
        sseSend(res, 'line', { text: lineBuf });
        lineBuf = '';
      }
      sseSend(res, 'end', { reason: 'stream_end' });
      cleanup();
      if (!res.writableEnded) res.end();
    });
    stream.on('error', (err) => {
      sseSend(res, 'error', { message: err.message });
      cleanup();
      if (!res.writableEnded) res.end();
    });

    pingTimer = setInterval(() => {
      sseSend(res, 'ping', { t: Date.now() });
    }, 15000);
  } catch (err) {
    cleanup();
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    } else {
      sseSend(res, 'error', { message: err.message });
      res.end();
    }
  }
});

/**
 * GET /api/logs/caddy/:file?tail=200&filter=
 */
router.get('/caddy/:file', async (req, res) => {
  try {
    const file = path.basename(String(req.params.file || '').trim());
    const meta = CADDY_FILES.find((f) => f.id === file);
    if (!meta) {
      return res.status(400).json({
        success: false,
        error: 'Fichier non autorisé (access.log, caddy.log)',
      });
    }
    const tail = clampTail(req.query.tail, 200);
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : '';

    await fs.promises.access(meta.path, fs.constants.R_OK);
    const { execFile } = require('child_process');
    const { promisify } = require('util');
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync('tail', ['-n', String(tail), meta.path], {
      maxBuffer: 8 * 1024 * 1024,
    });

    let text = stripAnsi(stdout || '');
    if (filter) text = filterLines(text, filter);
    const stats = countErrors(text);

    res.json({
      success: true,
      data: {
        source: { kind: 'caddy', id: file },
        text,
        stats,
        tail,
      },
    });
  } catch (err) {
    const msg =
      err.code === 'ENOENT'
        ? 'Fichier introuvable (montage /var/log/caddy ?)'
        : err.message;
    res.status(err.code === 'ENOENT' ? 404 : 500).json({
      success: false,
      error: msg,
    });
  }
});

/**
 * GET /api/logs/caddy/:file/stream?tail=50
 * SSE via tail -F
 */
router.get('/caddy/:file/stream', (req, res) => {
  if (activeStreams >= MAX_STREAMS) {
    return res.status(429).json({
      success: false,
      error: 'Trop de streams actifs — réessayez',
    });
  }

  const file = path.basename(String(req.params.file || '').trim());
  const meta = CADDY_FILES.find((f) => f.id === file);
  if (!meta) {
    return res.status(400).json({
      success: false,
      error: 'Fichier non autorisé',
    });
  }
  const tail = clampTail(req.query.tail, 50);

  if (!fs.existsSync(meta.path)) {
    return res.status(404).json({
      success: false,
      error: 'Fichier introuvable',
    });
  }

  let closed = false;
  let pingTimer = null;
  activeStreams += 1;

  const proc = spawn('tail', ['-n', String(tail), '-F', meta.path], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeStreams = Math.max(0, activeStreams - 1);
    if (pingTimer) clearInterval(pingTimer);
    try {
      proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  };

  req.on('close', cleanup);
  req.on('aborted', cleanup);

  initSse(res);
  sseSend(res, 'ready', { kind: 'caddy', id: file, tail });

  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += stripAnsi(chunk.toString('utf8'));
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      sseSend(res, 'line', { text: line });
    }
  });
  proc.stderr.on('data', (chunk) => {
    const t = stripAnsi(chunk.toString('utf8')).trim();
    if (t) sseSend(res, 'error', { message: t });
  });
  proc.on('close', () => {
    if (buf) sseSend(res, 'line', { text: buf });
    sseSend(res, 'end', { reason: 'process_exit' });
    cleanup();
    if (!res.writableEnded) res.end();
  });
  proc.on('error', (err) => {
    sseSend(res, 'error', { message: err.message });
    cleanup();
    if (!res.writableEnded) res.end();
  });

  pingTimer = setInterval(() => {
    sseSend(res, 'ping', { t: Date.now() });
  }, 15000);
});

/**
 * POST /api/logs/check-errors
 * Body: { kind: 'docker'|'caddy', id: string, tail?: number }
 */
router.post('/check-errors', async (req, res) => {
  try {
    const kind = req.body?.kind;
    const id = String(req.body?.id || '').trim();
    const tail = clampTail(req.body?.tail, 300);
    if (!kind || !id) {
      return res.status(400).json({
        success: false,
        error: 'kind et id requis',
      });
    }

    let text = '';
    if (kind === 'docker') {
      const container = docker.getContainer(id);
      const raw = await new Promise((resolve, reject) => {
        container.logs(
          { follow: false, stdout: true, stderr: true, tail, timestamps: true },
          (err, data) => {
            if (err) return reject(err);
            if (Buffer.isBuffer(data)) return resolve(data);
            const chunks = [];
            data.on('data', (c) => chunks.push(c));
            data.on('end', () => resolve(Buffer.concat(chunks)));
            data.on('error', reject);
          },
        );
      });
      text = demuxDockerLogs(raw);
    } else if (kind === 'caddy') {
      const meta = CADDY_FILES.find((f) => f.id === path.basename(id));
      if (!meta) {
        return res.status(400).json({ success: false, error: 'Fichier caddy invalide' });
      }
      const { execFile } = require('child_process');
      const { promisify } = require('util');
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync('tail', ['-n', String(tail), meta.path], {
        maxBuffer: 8 * 1024 * 1024,
      });
      text = stripAnsi(stdout || '');
    } else {
      return res.status(400).json({ success: false, error: 'kind invalide' });
    }

    const stats = countErrors(text);
    const errorLines = text
      .split('\n')
      .filter((l) => {
        const s = l.toLowerCase();
        return /\b(error|fatal|panic|crit)\b|\b5\d{2}\b/.test(s);
      })
      .slice(-40);

    res.json({
      success: true,
      data: {
        ...stats,
        errorRate:
          stats.lines > 0
            ? Math.round((stats.errors / stats.lines) * 1000) / 10
            : 0,
        sample: errorLines,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

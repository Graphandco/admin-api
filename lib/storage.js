/**
 * Vue stockage VPS : disque hôte + résumé Docker (sans bruit de montages)
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const { canReadHost, parseDf, formatBytes } = require('./host-metrics');

const execFileAsync = promisify(execFile);

function pct(used, total) {
  if (!total || total <= 0) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

function imageName(img) {
  if (img.RepoTags?.length) return img.RepoTags[0];
  if (img.RepoDigests?.length) return img.RepoDigests[0].split('@')[0];
  return (img.Id || '').replace(/^sha256:/, '').slice(0, 12) || '—';
}

function parseDockerSize(str) {
  const m = String(str || '')
    .trim()
    .match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const u = m[2].toUpperCase().replace('IB', 'B');
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Math.round(n * (mult[u] || 1));
}

async function pruneViaApi() {
  const dockerClient = new Docker({ socketPath: DOCKER_SOCKET_PATH });
  return new Promise((resolve, reject) => {
    dockerClient.modem.dial(
      {
        path: '/build/prune?all=true',
        method: 'POST',
        statusCodes: { 200: true, 500: 'server error' },
      },
      (err, data) => (err ? reject(err) : resolve(data)),
    );
  });
}

/**
 * @returns {Promise<object>}
 */
async function getStorageOverview() {
  const diskRaw = canReadHost() ? parseDf() : { total: 0, used: 0 };
  const disk = diskRaw.total
    ? {
        total: diskRaw.total,
        used: diskRaw.used,
        available: Math.max(0, diskRaw.total - diskRaw.used),
        percent: pct(diskRaw.used, diskRaw.total),
        totalFormatted: formatBytes(diskRaw.total),
        usedFormatted: formatBytes(diskRaw.used),
        availableFormatted: formatBytes(Math.max(0, diskRaw.total - diskRaw.used)),
      }
    : null;

  const dockerClient = new Docker({ socketPath: DOCKER_SOCKET_PATH });
  let df;
  try {
    df = await dockerClient.df();
  } catch (err) {
    return {
      checkedAt: new Date().toISOString(),
      disk,
      docker: null,
      dockerError: err.message,
    };
  }

  const containers = (df.Containers || [])
    .map((c) => {
      const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id?.slice(0, 12);
      const sizeRw = c.SizeRw || 0;
      return {
        id: c.Id,
        name,
        state: c.State,
        sizeRw,
        sizeRwFormatted: formatBytes(sizeRw),
      };
    })
    .sort((a, b) => b.sizeRw - a.sizeRw);

  const images = (df.Images || [])
    .map((img) => {
      const size = img.Size || 0;
      return {
        id: img.Id,
        name: imageName(img),
        containers: img.Containers ?? 0,
        size,
        sizeFormatted: formatBytes(size),
        dangling: !img.RepoTags?.length && !img.RepoDigests?.length,
      };
    })
    .sort((a, b) => b.size - a.size);

  const volumes = (df.Volumes || [])
    .map((v) => {
      const size = v.UsageData?.Size || 0;
      const refCount = v.UsageData?.RefCount ?? 0;
      return {
        name: v.Name,
        size,
        refCount,
        sizeFormatted: formatBytes(size),
        unused: refCount === 0,
      };
    })
    .sort((a, b) => b.size - a.size);

  const buildCacheItems = df.BuildCache || [];
  const buildCacheSize = buildCacheItems.reduce((s, x) => s + (x.Size || 0), 0);
  const containersRw = containers.reduce((s, c) => s + c.sizeRw, 0);
  const volumesSize = volumes.reduce((s, v) => s + v.size, 0);
  const imagesOnDisk = df.LayersSize || images.reduce((s, i) => s + i.size, 0);

  return {
    checkedAt: new Date().toISOString(),
    disk,
    docker: {
      images: {
        size: imagesOnDisk,
        sizeFormatted: formatBytes(imagesOnDisk),
        count: images.length,
        dangling: images.filter((i) => i.dangling).length,
      },
      containers: {
        size: containersRw,
        sizeFormatted: formatBytes(containersRw),
        count: containers.length,
      },
      volumes: {
        size: volumesSize,
        sizeFormatted: formatBytes(volumesSize),
        count: volumes.length,
        unused: volumes.filter((v) => v.unused).length,
      },
      buildCache: {
        size: buildCacheSize,
        sizeFormatted: formatBytes(buildCacheSize),
        count: buildCacheItems.length,
      },
      topImages: images.slice(0, 8),
      topVolumes: volumes.slice(0, 8),
      topContainers: containers.filter((c) => c.sizeRw > 0).slice(0, 8),
    },
  };
}

/**
 * Vide le cache de build Docker (`docker buildx prune -af`, fallback API).
 */
async function pruneBuilderCache() {
  try {
    const { stdout, stderr } = await execFileAsync(
      'docker',
      ['buildx', 'prune', '-af'],
      { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const out = [stdout, stderr].filter(Boolean).join('\n').trim();
    const match = out.match(/Total:\s*([\d.]+\s*[KMGT]?i?B)/i);
    const spaceReclaimed = match ? parseDockerSize(match[1]) : 0;
    return {
      spaceReclaimed,
      spaceReclaimedFormatted: spaceReclaimed
        ? formatBytes(spaceReclaimed)
        : match?.[1]?.trim() || '0 B',
      output: out || 'Cache de build nettoyé.',
    };
  } catch (buildxErr) {
    const data = await pruneViaApi();
    const spaceReclaimed = data?.SpaceReclaimed || 0;
    return {
      spaceReclaimed,
      spaceReclaimedFormatted: formatBytes(spaceReclaimed),
      output: `Prune API (buildx: ${buildxErr.message})`,
    };
  }
}

module.exports = {
  getStorageOverview,
  pruneBuilderCache,
};

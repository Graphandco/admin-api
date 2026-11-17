/**
 * Métriques hôte VPS via /hostproc et /hostfs
 */
const fs = require('fs');
const { execSync } = require('child_process');
const path = require('path');

const HOST_PROC = '/hostproc';
const HOST_FS = '/hostfs';

function canReadHost() {
  try {
    fs.accessSync(path.join(HOST_PROC, 'meminfo'), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function parseMeminfo() {
  const meminfoPath = path.join(HOST_PROC, 'meminfo');
  const content = fs.readFileSync(meminfoPath, 'utf8');
  const lines = content.split('\n');
  const get = (key) => {
    const line = lines.find((l) => l.startsWith(key));
    if (!line) return 0;
    const match = line.match(/\d+/);
    return match ? parseInt(match[0], 10) * 1024 : 0; // kB -> bytes
  };
  const memTotal = get('MemTotal:');
  const memAvailable = get('MemAvailable:');
  const memUsed = memTotal - memAvailable;
  return { total: memTotal, used: memUsed };
}

function parseSwap() {
  const meminfoPath = path.join(HOST_PROC, 'meminfo');
  try {
    const content = fs.readFileSync(meminfoPath, 'utf8');
    const lines = content.split('\n');
    const get = (key) => {
      const line = lines.find((l) => l.startsWith(key));
      if (!line) return 0;
      const match = line.match(/\d+/);
      return match ? parseInt(match[0], 10) * 1024 : 0;
    };
    const total = get('SwapTotal:');
    const free = get('SwapFree:');
    const used = Math.max(0, total - free);
    const percent = total > 0 ? Math.round((used / total) * 100) : 0;
    return {
      total,
      used,
      percent,
      usedFormatted: formatBytes(used),
      totalFormatted: formatBytes(total),
    };
  } catch {
    return {
      total: 0,
      used: 0,
      percent: 0,
      usedFormatted: '0 B',
      totalFormatted: '0 B',
    };
  }
}

async function parseCpuStat() {
  const statPath = path.join(HOST_PROC, 'stat');
  let prevTotal;
  let prevIdle;
  try {
    const prev = fs.readFileSync(statPath, 'utf8');
    const prevFields = prev.split('\n')[0].split(/\s+/).slice(1).map(Number);
    prevTotal = prevFields.reduce((a, b) => a + b, 0);
    prevIdle = prevFields[3];
  } catch {
    return 0;
  }

  await new Promise((r) => setTimeout(r, 500));

  try {
    const curr = fs.readFileSync(statPath, 'utf8');
    const currFields = curr.split('\n')[0].split(/\s+/).slice(1).map(Number);
    const currTotal = currFields.reduce((a, b) => a + b, 0);
    const currIdle = currFields[3];
    const totalDelta = currTotal - prevTotal;
    const idleDelta = currIdle - prevIdle;
    const percent = totalDelta > 0 ? Math.round(100 * (1 - idleDelta / totalDelta)) : 0;
    return Math.min(100, Math.max(0, percent));
  } catch {
    return 0;
  }
}

function parseUptime() {
  try {
    const content = fs.readFileSync(path.join(HOST_PROC, 'uptime'), 'utf8');
    const match = content.match(/^(\d+(?:\.\d+)?)/);
    const seconds = match ? parseFloat(match[1]) : 0;
    return Math.floor(seconds);
  } catch {
    return 0;
  }
}

function parseDf() {
  try {
    const out = execSync(`df -k ${HOST_FS} 2>/dev/null | tail -1`, { encoding: 'utf8' });
    const parts = out.trim().split(/\s+/);
    const totalK = parseInt(parts[1], 10) || 0;
    const usedK = parseInt(parts[2], 10) || 0;
    return { total: totalK * 1024, used: usedK * 1024 };
  } catch {
    return { total: 0, used: 0 };
  }
}

function parseHostInfo() {
  let os = null;
  let versionId = null;
  try {
    const content = fs.readFileSync(path.join(HOST_FS, 'etc/os-release'), 'utf8');
    const pretty = content.match(/^PRETTY_NAME=(.*)$/m)?.[1];
    os = pretty ? pretty.replace(/^"|"$/g, '') : null;
    const ver = content.match(/^VERSION_ID=(.*)$/m)?.[1];
    versionId = ver ? ver.replace(/^"|"$/g, '') : null;
  } catch {
    /* ignore */
  }

  let kernel = null;
  try {
    kernel = fs.readFileSync(path.join(HOST_PROC, 'version'), 'utf8').split(' ')[2] || null;
  } catch {
    try {
      kernel = fs.readFileSync(path.join(HOST_PROC, 'sys/kernel/osrelease'), 'utf8').trim();
    } catch {
      /* ignore */
    }
  }

  let cpuModel = null;
  let cores = 0;
  let threads = 0;
  let hypervisor = false;
  try {
    const cpuinfo = fs.readFileSync(path.join(HOST_PROC, 'cpuinfo'), 'utf8');
    cpuModel = cpuinfo.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim() || null;
    const processors = cpuinfo.match(/^processor\s*:/gm);
    threads = processors ? processors.length : 0;
    const phys = new Set(
      [...cpuinfo.matchAll(/^physical id\s*:\s*(\d+)/gm)].map((m) => m[1]),
    );
    const coresPer = parseInt(cpuinfo.match(/^cpu cores\s*:\s*(\d+)/m)?.[1], 10) || 0;
    cores = phys.size > 0 && coresPer > 0 ? phys.size * coresPer : threads;
    hypervisor = /\bhypervisor\b/i.test(cpuinfo);
  } catch {
    /* ignore */
  }

  let arch = null;
  try {
    arch = fs.readFileSync(path.join(HOST_PROC, 'sys/kernel/arch'), 'utf8').trim() || null;
  } catch {
    /* ignore */
  }

  let hostname = null;
  try {
    // Préférer /etc/hostname hôte : /hostproc/sys/kernel/hostname
    // reflète souvent l’UTS du conteneur (id Docker), pas le VPS.
    hostname = fs.readFileSync(path.join(HOST_FS, 'etc/hostname'), 'utf8').trim() || null;
  } catch {
    try {
      hostname = fs
        .readFileSync(path.join(HOST_PROC, 'sys/kernel/hostname'), 'utf8')
        .trim() || null;
    } catch {
      /* ignore */
    }
  }

  let loadavg = null;
  try {
    const parts = fs
      .readFileSync(path.join(HOST_PROC, 'loadavg'), 'utf8')
      .trim()
      .split(/\s+/);
    if (parts.length >= 3) {
      loadavg = {
        m1: parseFloat(parts[0]),
        m5: parseFloat(parts[1]),
        m15: parseFloat(parts[2]),
      };
    }
  } catch {
    /* ignore */
  }

  let timezone = null;
  try {
    timezone = fs.readFileSync(path.join(HOST_FS, 'etc/timezone'), 'utf8').trim() || null;
  } catch {
    try {
      const link = fs.readlinkSync(path.join(HOST_FS, 'etc/localtime'));
      const m = String(link).match(/zoneinfo\/(.+)$/);
      if (m) timezone = m[1];
    } catch {
      /* ignore */
    }
  }

  let virt = null;
  try {
    const product = fs
      .readFileSync(path.join(HOST_FS, 'sys/class/dmi/id/product_name'), 'utf8')
      .trim();
    if (product) virt = product;
  } catch {
    /* ignore */
  }
  if (!virt && hypervisor) virt = 'Hypervisor (détecté)';

  return {
    os,
    versionId,
    kernel,
    cpu: cpuModel,
    cpuModel,
    cores: cores || null,
    cpuCores: cores || null,
    threads: threads || null,
    arch,
    hostname,
    loadavg,
    timezone,
    virt,
  };
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

/**
 * Top processus par RSS via /hostproc
 */
function parseTopRamProcesses(limit = 5) {
  let entries;
  try {
    entries = fs.readdirSync(HOST_PROC);
  } catch {
    return [];
  }

  const list = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const content = fs.readFileSync(path.join(HOST_PROC, entry, 'status'), 'utf8');
      const name = (content.match(/^Name:\s*(.+)$/m) || [])[1]?.trim() || '?';
      const tgid = parseInt((content.match(/^Tgid:\s*(\d+)/m) || [])[1], 10);
      const pid = parseInt((content.match(/^Pid:\s*(\d+)/m) || [])[1], 10);
      if (!pid || (tgid && tgid !== pid)) continue;
      const rssKb = parseInt((content.match(/^VmRSS:\s*(\d+)/m) || [])[1], 10) || 0;
      if (rssKb <= 0) continue;

      let cmdline = '';
      try {
        cmdline = fs
          .readFileSync(path.join(HOST_PROC, entry, 'cmdline'), 'utf8')
          .replace(/\0/g, ' ')
          .trim();
      } catch {
        /* kernel thread */
      }

      list.push({
        pid,
        name,
        cmd: (cmdline || name).slice(0, 160),
        rss: rssKb * 1024,
      });
    } catch {
      /* ignore */
    }
  }

  list.sort((a, b) => b.rss - a.rss);
  return list.slice(0, limit).map((p) => ({
    pid: p.pid,
    name: p.name,
    cmd: p.cmd,
    rss: p.rss,
    rssFormatted: formatBytes(p.rss),
  }));
}

/**
 * Snapshot CPU / RAM / disque pour monitoring
 */
async function getVpsSnapshot() {
  if (!canReadHost()) return null;

  const [mem, cpuPercent, disk] = await Promise.all([
    Promise.resolve(parseMeminfo()),
    parseCpuStat(),
    Promise.resolve(parseDf()),
  ]);

  const memPercent = mem.total > 0 ? Math.round((mem.used / mem.total) * 100) : 0;
  const diskPercent = disk.total > 0 ? Math.round((disk.used / disk.total) * 100) : 0;

  return {
    cpu: { percent: cpuPercent },
    memory: {
      used: mem.used,
      total: mem.total,
      percent: memPercent,
      usedFormatted: formatBytes(mem.used),
      totalFormatted: formatBytes(mem.total),
    },
    disk: {
      used: disk.used,
      total: disk.total,
      percent: diskPercent,
      usedFormatted: formatBytes(disk.used),
      totalFormatted: formatBytes(disk.total),
    },
  };
}

module.exports = {
  HOST_PROC,
  HOST_FS,
  canReadHost,
  parseMeminfo,
  parseSwap,
  parseCpuStat,
  parseDf,
  parseUptime,
  parseHostInfo,
  parseTopRamProcesses,
  formatBytes,
  getVpsSnapshot,
};

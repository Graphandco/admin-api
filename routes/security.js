/**
 * Sécurité VPS — Fail2Ban + Firewall Docker (DOCKER-USER)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { DOCKER_SOCKET_PATH } = require('../config');
const { logAction } = require('../lib/activity-log');

const execFileAsync = promisify(execFile);
const router = express.Router();

const HOST_FS = '/hostfs';
const HOST_PROC = '/hostproc';
const F2B_DB = path.join(HOST_FS, 'var/lib/fail2ban/fail2ban.sqlite3');
const F2B_JAIL_D = path.join(HOST_FS, 'etc/fail2ban/jail.d');
const F2B_JAIL_CONF = path.join(HOST_FS, 'etc/fail2ban/jail.conf');
const IPTABLES_RULES_V4 = path.join(HOST_FS, 'etc/iptables/rules.v4');

const APT_PKG_RE = /^[a-zA-Z0-9][a-zA-Z0-9+._-]*$/;
const APT_UPGRADE_TIMEOUT_MS = 15 * 60 * 1000;
let aptUpgradeInFlight = false;

function canReadHost() {
  try {
    fs.accessSync(HOST_FS, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function isProcessRunning(nameSubstring) {
  try {
    const entries = fs.readdirSync(HOST_PROC);
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const comm = fs.readFileSync(path.join(HOST_PROC, entry, 'comm'), 'utf8').trim();
        if (comm.includes(nameSubstring)) return true;
      } catch {
        /* skip */
      }
    }
  } catch {
    /* skip */
  }
  return false;
}

/** Parse sections [name] key = value from fail2ban jail configs */
function parseIniSections(content) {
  const sections = {};
  let current = null;
  for (const raw of (content || '').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      current = sec[1];
      if (!sections[current]) sections[current] = {};
      continue;
    }
    if (!current) continue;
    const kv = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    let val = kv[2].trim();
    if (sections[current][key] != null) {
      sections[current][key] = `${sections[current][key]}\n${val}`;
    } else {
      sections[current][key] = val;
    }
  }
  return sections;
}

function loadJailConfigs() {
  const merged = {};
  const base = readText(F2B_JAIL_CONF);
  if (base) Object.assign(merged, parseIniSections(base));
  try {
    const files = fs
      .readdirSync(F2B_JAIL_D)
      .filter((f) => f.endsWith('.conf') || f.endsWith('.local'))
      .sort();
    for (const f of files) {
      const content = readText(path.join(F2B_JAIL_D, f));
      if (!content) continue;
      const sections = parseIniSections(content);
      for (const [name, conf] of Object.entries(sections)) {
        merged[name] = { ...(merged[name] || {}), ...conf };
      }
    }
  } catch {
    /* jail.d missing */
  }
  return merged;
}

function parseBool(v) {
  if (v == null) return false;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

async function querySqlite(sql) {
  const tmp = `/tmp/fail2ban-ro-${process.pid}.sqlite3`;
  const tmpWal = `${tmp}-wal`;
  const tmpShm = `${tmp}-shm`;
  try {
    fs.copyFileSync(F2B_DB, tmp);
    // WAL : sans -wal/-shm la copie peut être vide / périmée
    for (const [src, dest] of [
      [`${F2B_DB}-wal`, tmpWal],
      [`${F2B_DB}-shm`, tmpShm],
    ]) {
      try {
        if (fs.existsSync(src)) fs.copyFileSync(src, dest);
      } catch {
        /* optional */
      }
    }
    fs.chmodSync(tmp, 0o644);
  } catch (err) {
    throw new Error(`Impossible de lire la base Fail2Ban: ${err.message}`);
  }
  try {
    const { stdout } = await execFileAsync(
      'sqlite3',
      ['-readonly', '-json', tmp, sql],
      { timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (!stdout.trim()) return [];
    return JSON.parse(stdout);
  } finally {
    for (const f of [tmp, tmpWal, tmpShm]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }
}

function formatBanDuration(seconds) {
  if (seconds == null) return '—';
  const n = Number(seconds);
  if (n < 0) return 'permanent';
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.round(n / 60)} min`;
  if (n < 86400) return `${Math.round(n / 3600)} h`;
  return `${Math.round(n / 86400)} j`;
}

/**
 * GET /api/security/fail2ban
 */
router.get('/fail2ban', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    const running = isProcessRunning('fail2ban');
    const configs = loadJailConfigs();
    const installed = fs.existsSync(path.join(HOST_FS, 'etc/fail2ban'));

    let dbJails = [];
    let activeBans = [];
    let recentBans = [];
    let bans24hRows = [];
    let dbError = null;

    if (fs.existsSync(F2B_DB)) {
      try {
        dbJails = await querySqlite('SELECT name, enabled FROM jails ORDER BY name');
        const now = Math.floor(Date.now() / 1000);
        activeBans = await querySqlite(
          `SELECT ip, jail, timeofban, bantime, bancount
           FROM bips
           WHERE bantime < 0 OR (timeofban + bantime) > ${now}
           ORDER BY timeofban DESC
           LIMIT 200`,
        );
        recentBans = await querySqlite(
          `SELECT ip, jail, timeofban, bantime, bancount
           FROM bans
           ORDER BY timeofban DESC
           LIMIT 50`,
        );
        bans24hRows = await querySqlite(
          `SELECT jail, COUNT(*) AS cnt
           FROM bans
           WHERE timeofban > ${now - 86400}
           GROUP BY jail`,
        );
      } catch (err) {
        dbError = err.message;
      }
    }

    const jailNames = new Set([
      ...Object.keys(configs).filter((n) => n !== 'DEFAULT' && n !== 'INCLUDES'),
      ...dbJails.map((j) => j.name),
    ]);

    const bansByJail = {};
    for (const b of activeBans) {
      bansByJail[b.jail] = (bansByJail[b.jail] || 0) + 1;
    }

    const bans24hByJail = {};
    let bans24hTotal = 0;
    for (const row of bans24hRows) {
      const cnt = Number(row.cnt) || 0;
      bans24hByJail[row.jail] = cnt;
      bans24hTotal += cnt;
    }

    const jails = [...jailNames]
      .sort()
      .map((name) => {
        const conf = configs[name] || {};
        const db = dbJails.find((j) => j.name === name);
        const enabled =
          db != null ? Boolean(db.enabled) : parseBool(conf.enabled);
        return {
          name,
          enabled,
          filter: conf.filter || name,
          port: conf.port || null,
          logpath: conf.logpath || null,
          maxretry: conf.maxretry != null ? Number(conf.maxretry) : null,
          findtime: conf.findtime || null,
          bantime: conf.bantime || null,
          bannedCount: bansByJail[name] || 0,
          bans24h: bans24hByJail[name] || 0,
        };
      })
      .filter((j) => j.enabled || j.bannedCount > 0 || dbJails.some((d) => d.name === j.name));

    const mapBan = (b) => ({
      ip: b.ip,
      jail: b.jail,
      timeofban: b.timeofban,
      timeofbanIso: b.timeofban
        ? new Date(b.timeofban * 1000).toISOString()
        : null,
      bantime: b.bantime,
      bantimeLabel: formatBanDuration(b.bantime),
      bancount: b.bancount,
      expiresIso:
        b.bantime != null && b.bantime >= 0 && b.timeofban
          ? new Date((b.timeofban + b.bantime) * 1000).toISOString()
          : null,
    });

    res.json({
      success: true,
      data: {
        installed,
        running,
        dbError,
        jailCount: jails.length,
        activeBanCount: activeBans.length,
        bans24hTotal,
        bans24hByJail,
        jails,
        activeBans: activeBans.map(mapBan),
        recentBans: recentBans.map(mapBan),
      },
    });
  } catch (err) {
    console.error('security fail2ban error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur Fail2Ban',
    });
  }
});

const F2B_JAIL_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const F2B_IP_RE =
  /^(?:(?:\d{1,3}\.){3}\d{1,3}|(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4})$/;

/**
 * fail2ban-client sur l’hôte via nsenter (même pattern que iptables).
 */
async function runHostFail2banClient(args) {
  const { stdout, stderr } = await execFileAsync(
    'docker',
    [
      'run',
      '--rm',
      '--privileged',
      '--pid=host',
      'alpine:3.20',
      'nsenter',
      '--target',
      '1',
      '--mount',
      '--uts',
      '--ipc',
      '--net',
      '--',
      'fail2ban-client',
      ...args,
    ],
    {
      timeout: 30000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH:
          process.env.PATH ||
          '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        DOCKER_HOST: `unix://${DOCKER_SOCKET_PATH}`,
      },
    },
  );
  return {
    stdout: (stdout || '').trim(),
    stderr: (stderr || '').trim(),
  };
}

/**
 * POST /api/security/fail2ban/unban — { jail, ip }
 */
router.post('/fail2ban/unban', async (req, res) => {
  try {
    const jail = String(req.body?.jail || '').trim();
    const ip = String(req.body?.ip || '').trim();
    if (!F2B_JAIL_RE.test(jail)) {
      return res.status(400).json({ success: false, error: 'Jail invalide' });
    }
    if (!F2B_IP_RE.test(ip)) {
      return res.status(400).json({ success: false, error: 'IP invalide' });
    }
    const { stdout, stderr } = await runHostFail2banClient([
      'set',
      jail,
      'unbanip',
      ip,
    ]);
    await logAction({
      category: 'security',
      action: 'fail2ban.unban',
      target: ip,
      summary: `Fail2Ban unban ${ip} (${jail})`,
      detail: { jail, ip },
    });
    res.json({
      success: true,
      data: { jail, ip, stdout, stderr },
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().slice(0, 400);
    console.error('security fail2ban unban error:', detail);
    await logAction({
      category: 'security',
      action: 'fail2ban.unban',
      status: 'error',
      target: String(req.body?.ip || ''),
      summary: 'Échec unban Fail2Ban',
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Échec unban Fail2Ban',
    });
  }
});

/**
 * POST /api/security/fail2ban/unban-all — débannit toutes les IPs actives
 */
router.post('/fail2ban/unban-all', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    let activeBans = [];
    if (fs.existsSync(F2B_DB)) {
      const now = Math.floor(Date.now() / 1000);
      activeBans = await querySqlite(
        `SELECT ip, jail FROM bips
         WHERE bantime < 0 OR (timeofban + bantime) > ${now}
         ORDER BY timeofban DESC
         LIMIT 500`,
      );
    }

    if (activeBans.length === 0) {
      return res.json({
        success: true,
        data: { unbanned: 0, results: [] },
      });
    }

    const results = [];
    let unbanned = 0;
    for (const ban of activeBans) {
      const jail = String(ban.jail || '').trim();
      const ip = String(ban.ip || '').trim();
      if (!F2B_JAIL_RE.test(jail) || !F2B_IP_RE.test(ip)) {
        results.push({ jail, ip, ok: false, error: 'Paramètres invalides' });
        continue;
      }
      try {
        const { stdout, stderr } = await runHostFail2banClient([
          'set',
          jail,
          'unbanip',
          ip,
        ]);
        unbanned += 1;
        results.push({ jail, ip, ok: true, stdout, stderr });
      } catch (err) {
        const detail = (err.stderr || err.message || '').toString().slice(0, 200);
        results.push({ jail, ip, ok: false, error: detail });
      }
    }

    res.json({
      success: true,
      data: { unbanned, total: activeBans.length, results },
    });
    await logAction({
      category: 'security',
      action: 'fail2ban.unban_all',
      summary: `Fail2Ban unban-all : ${unbanned}/${activeBans.length}`,
      detail: { unbanned, total: activeBans.length },
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().slice(0, 400);
    console.error('security fail2ban unban-all error:', detail);
    await logAction({
      category: 'security',
      action: 'fail2ban.unban_all',
      status: 'error',
      summary: 'Échec unban-all Fail2Ban',
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Échec unban-all Fail2Ban',
    });
  }
});

function parseIptablesNum(raw) {
  if (raw == null) return 0;
  const s = String(raw).trim().toUpperCase();
  const m = s.match(/^([\d.]+)([KMG])?$/);
  if (!m) return Number(s) || 0;
  const n = parseFloat(m[1]);
  const u = m[2];
  if (u === 'K') return Math.round(n * 1e3);
  if (u === 'M') return Math.round(n * 1e6);
  if (u === 'G') return Math.round(n * 1e9);
  return Math.round(n);
}

/**
 * Parse `iptables -L DOCKER-USER -n -v --line-numbers`
 */
function parseDockerUserList(stdout) {
  const rules = [];
  if (!stdout) return rules;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /^Chain\s/i.test(trimmed) || /^num\s/i.test(trimmed) || /^pkts\s/i.test(trimmed)) {
      continue;
    }
    // num pkts bytes target prot opt in out source destination [extra...]
    const m = trimmed.match(
      /^(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+\S+\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/,
    );
    if (!m) continue;
    const [, num, pkts, bytes, target, protocol, inIface, outIface, source, destination, extraRaw] =
      m;
    const extra = (extraRaw || '').trim();
    const portsMatch =
      extra.match(/multiport\s+dports\s+(\S+)/i) ||
      extra.match(/dpt[s]?:(\S+)/i) ||
      extra.match(/dport\s+(\S+)/i);
    const ctstateMatch = extra.match(/ctstate\s+(\S+)/i);
    rules.push({
      index: Number(num),
      packets: parseIptablesNum(pkts),
      packetsLabel: pkts,
      bytes: parseIptablesNum(bytes),
      bytesLabel: bytes,
      target,
      protocol:
        protocol === '0' || protocol === 'all'
          ? 'all'
          : protocol === '6'
            ? 'tcp'
            : protocol === '17'
              ? 'udp'
              : protocol,
      in: inIface,
      out: outIface,
      source,
      destination,
      ports: portsMatch ? portsMatch[1] : null,
      ctstate: ctstateMatch ? ctstateMatch[1] : null,
      extra: extra || null,
    });
  }
  return rules;
}

function summarizeDockerUserRules(rules) {
  const ports = new Set();
  let fail2banHook = false;
  let hasEstablished = false;
  let hasDns = false;
  let hasBridgeAccept = false;
  let hasFinalDrop = false;

  for (const r of rules) {
    if (/^f2b-/i.test(r.target)) fail2banHook = true;
    if (r.ctstate && /ESTABLISHED/i.test(r.ctstate)) hasEstablished = true;
    if (r.ports) {
      for (const p of String(r.ports).split(',')) {
        const port = p.trim();
        if (port) ports.add(port);
        if (port === '53') hasDns = true;
      }
    }
    if (
      r.target === 'ACCEPT' &&
      (r.in === 'br+' ||
        r.out === 'br+' ||
        r.in === 'docker0' ||
        r.out === 'docker0')
    ) {
      hasBridgeAccept = true;
    }
  }

  const last = rules[rules.length - 1];
  if (last && last.target === 'DROP') hasFinalDrop = true;

  return {
    allowPorts: [...ports].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)),
    fail2banHook,
    hasEstablished,
    hasDns,
    hasBridgeAccept,
    hasFinalDrop,
  };
}

/**
 * Lecture iptables hôte via nsenter (même pattern que apt).
 */
async function runHostIptables(args) {
  const { stdout, stderr } = await execFileAsync(
    'docker',
    [
      'run',
      '--rm',
      '--privileged',
      '--pid=host',
      'alpine:3.20',
      'nsenter',
      '--target',
      '1',
      '--mount',
      '--uts',
      '--ipc',
      '--net',
      '--',
      'iptables',
      ...args,
    ],
    {
      timeout: 20000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        DOCKER_HOST: `unix://${DOCKER_SOCKET_PATH}`,
      },
    },
  );
  return {
    stdout: (stdout || '').trim(),
    stderr: (stderr || '').trim(),
  };
}

/**
 * GET /api/security/firewall — chaîne iptables DOCKER-USER (live)
 */
router.get('/firewall', async (req, res) => {
  try {
    let listOut = '';
    let refs = null;
    try {
      const { stdout } = await runHostIptables([
        '-L',
        'DOCKER-USER',
        '-n',
        '-v',
        '--line-numbers',
      ]);
      listOut = stdout;
      const refMatch = listOut.match(/Chain\s+DOCKER-USER\s+\((\d+)\s+references?\)/i);
      refs = refMatch ? Number(refMatch[1]) : null;
    } catch (err) {
      const detail = (err.stderr || err.message || '').toString().slice(0, 300);
      return res.status(500).json({
        success: false,
        error: detail || 'Impossible de lire la chaîne DOCKER-USER',
      });
    }

    const rules = parseDockerUserList(listOut);
    const summary = summarizeDockerUserRules(rules);

    let persistentContent = readText(IPTABLES_RULES_V4);
    let persistentReadable = persistentContent != null;
    if (!persistentReadable) {
      try {
        const { stdout } = await execFileAsync(
          'docker',
          [
            'run',
            '--rm',
            '--privileged',
            '--pid=host',
            'alpine:3.20',
            'nsenter',
            '--target',
            '1',
            '--mount',
            '--uts',
            '--ipc',
            '--net',
            '--',
            'sh',
            '-c',
            'cat /etc/iptables/rules.v4 2>/dev/null | head -c 500000',
          ],
          {
            timeout: 15000,
            maxBuffer: 1024 * 1024,
            env: {
              PATH:
                process.env.PATH ||
                '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
              DOCKER_HOST: `unix://${DOCKER_SOCKET_PATH}`,
            },
          },
        );
        persistentContent = stdout || '';
        persistentReadable = true;
      } catch {
        persistentReadable = false;
      }
    }
    const persistent =
      typeof persistentContent === 'string' &&
      persistentContent.includes('DOCKER-USER');

    const active = rules.length > 0 && refs != null;

    res.json({
      success: true,
      data: {
        chain: 'DOCKER-USER',
        active,
        references: refs,
        ruleCount: rules.length,
        rules,
        summary,
        persistent,
        persistentReadable: persistentContent != null,
        healthy:
          active &&
          summary.hasFinalDrop &&
          summary.hasEstablished &&
          (summary.allowPorts.includes('80') || summary.allowPorts.includes('443')),
      },
    });
  } catch (err) {
    console.error('security firewall error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur firewall',
    });
  }
});

/**
 * Parse `apt list --upgradable` lines:
 * name/suite version arch [upgradable from: oldversion]
 */
function parseAptUpgradable(stdout) {
  const packages = [];
  for (const line of (stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Listing')) continue;
    const m = trimmed.match(
      /^([^/\s]+)\/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from:\s*([^\]]+)\]/i,
    );
    if (!m) continue;
    packages.push({
      name: m[1],
      suite: m[2],
      candidate: m[3],
      arch: m[4],
      current: m[5].trim(),
    });
  }
  return packages;
}

async function listAptUpgradable() {
  const aptExists =
    fs.existsSync(path.join(HOST_FS, 'usr/bin/apt')) ||
    fs.existsSync(path.join(HOST_FS, 'usr/bin/apt-get'));
  if (!aptExists) {
    const err = new Error('apt introuvable sur l’hôte');
    err.status = 503;
    throw err;
  }

  let stdout = '';
  let stderr = '';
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
    stderr = result.stderr || '';
  } catch (err) {
    // apt écrit souvent sur stderr même en succès
    stdout = err.stdout || '';
    stderr = err.stderr || err.message || '';
    if (!stdout.trim()) {
      throw new Error(stderr.slice(0, 300) || 'Échec apt list --upgradable');
    }
  }

  return { packages: parseAptUpgradable(stdout), stderr };
}

/**
 * Exécute apt-get sur l’hôte via nsenter (namespaces PID 1).
 * admin-api a /hostfs en ro — l’upgrade doit passer par Docker privileged.
 * Image alpine déjà présente sur le VPS (évite un pull docker:cli au runtime).
 */
async function runHostAptGet(aptArgs) {
  const dpkgOpts = [
    '-o',
    'Dpkg::Options::=--force-confdef',
    '-o',
    'Dpkg::Options::=--force-confold',
  ];
  const shellCmd = [
    'export DEBIAN_FRONTEND=noninteractive LANG=C',
    ['apt-get', ...dpkgOpts.map((a) => shellQuote(a)), ...aptArgs.map((a) => shellQuote(a))].join(
      ' ',
    ),
  ].join('; ');

  try {
    const { stdout, stderr } = await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '--privileged',
        '--pid=host',
        'alpine:3.20',
        'nsenter',
        '--target',
        '1',
        '--mount',
        '--uts',
        '--ipc',
        '--net',
        '--',
        'sh',
        '-c',
        shellCmd,
      ],
      {
        timeout: APT_UPGRADE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          DOCKER_HOST: `unix://${DOCKER_SOCKET_PATH}`,
        },
      },
    );
    return {
      stdout: (stdout || '').trim(),
      stderr: (stderr || '').trim(),
    };
  } catch (err) {
    const stderr = (err.stderr || err.message || '').toString();
    const stdout = (err.stdout || '').toString();
    // Si apt a quand même produit une sortie utile, la remonter
    const clean = new Error(
      stderr.split('\n').filter(Boolean).slice(-8).join(' ').slice(0, 400) ||
        'Échec apt-get sur l’hôte',
    );
    clean.stdout = stdout;
    clean.stderr = stderr;
    throw clean;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * GET /api/security/updates — paquets apt upgradables (lecture seule via chroot /hostfs)
 */
router.get('/updates', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    const { packages } = await listAptUpgradable();

    res.json({
      success: true,
      data: {
        count: packages.length,
        packages,
        checkedAt: new Date().toISOString(),
        upgrading: aptUpgradeInFlight,
        note:
          packages.length === 0
            ? 'Aucun paquet en attente de mise à jour (cache apt courant).'
            : null,
      },
    });
  } catch (err) {
    console.error('security updates error:', err.message);
    res.status(err.status || 500).json({
      success: false,
      error: err.message || 'Erreur mises à jour',
    });
  }
});

/**
 * POST /api/security/updates/upgrade
 * Body: { package: "foo" } | { all: true }
 * Applique apt-get sur l’hôte (conteneur privileged).
 */
router.post('/updates/upgrade', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }
    if (aptUpgradeInFlight) {
      return res.status(409).json({
        success: false,
        error: 'Une mise à jour apt est déjà en cours',
      });
    }

    const body = req.body || {};
    const doAll = body.all === true;
    const pkg = typeof body.package === 'string' ? body.package.trim() : '';

    if (!doAll && !pkg) {
      return res.status(400).json({
        success: false,
        error: 'Indiquer package ou all: true',
      });
    }
    if (pkg && !APT_PKG_RE.test(pkg)) {
      return res.status(400).json({
        success: false,
        error: 'Nom de paquet invalide',
      });
    }

    const { packages } = await listAptUpgradable();
    if (packages.length === 0) {
      return res.json({
        success: true,
        data: {
          upgraded: [],
          message: 'Aucun paquet à mettre à jour',
          stdout: '',
          stderr: '',
        },
      });
    }

    let aptArgs;
    let upgraded;
    if (doAll) {
      aptArgs = ['upgrade', '-y'];
      upgraded = packages.map((p) => p.name);
    } else {
      if (!packages.some((p) => p.name === pkg)) {
        return res.status(400).json({
          success: false,
          error: `${pkg} n’est pas dans la liste des paquets upgradables`,
        });
      }
      aptArgs = ['install', '-y', '--only-upgrade', pkg];
      upgraded = [pkg];
    }

    aptUpgradeInFlight = true;
    console.log(`apt upgrade start: ${doAll ? 'ALL' : pkg}`);
    let result;
    try {
      result = await runHostAptGet(aptArgs);
    } finally {
      aptUpgradeInFlight = false;
    }

    console.log(`apt upgrade done: ${upgraded.join(', ')}`);
    try {
      const { refreshKind } = require('../lib/update-checks');
      await refreshKind('apt');
    } catch (refreshErr) {
      console.warn('apt upgrade: refresh counts failed:', refreshErr.message);
    }
    await logAction({
      category: 'security',
      action: 'apt.upgrade',
      target: doAll ? 'all' : pkg,
      summary: doAll
        ? `Apt upgrade (${upgraded.length} paquets)`
        : `Apt upgrade « ${pkg} »`,
      detail: { upgraded },
    });
    res.json({
      success: true,
      data: {
        upgraded,
        stdout: result.stdout.slice(-4000),
        stderr: result.stderr.slice(-2000),
      },
    });
  } catch (err) {
    aptUpgradeInFlight = false;
    const msg = (err.message || 'Échec apt upgrade').toString().slice(0, 400);
    console.error('security updates upgrade error:', msg);
    await logAction({
      category: 'security',
      action: 'apt.upgrade',
      status: 'error',
      target: String(req.body?.package || (req.body?.all ? 'all' : '')),
      summary: 'Échec apt upgrade',
      error: msg,
    });
    res.status(500).json({
      success: false,
      error: msg,
      stdout: err.stdout?.toString?.()?.slice(-2000) || '',
      stderr: err.stderr?.toString?.()?.slice(-2000) || '',
    });
  }
});

const SSHD_CONFIG = path.join(HOST_FS, 'etc/ssh/sshd_config');
const SSHD_CONFIG_D = path.join(HOST_FS, 'etc/ssh/sshd_config.d');

/**
 * Parse sshd_config (+ drop-ins) — dernière valeur gagne (ordre OpenSSH).
 */
function loadSshdSettings() {
  const files = [];
  if (fs.existsSync(SSHD_CONFIG)) files.push(SSHD_CONFIG);
  try {
    const drops = fs
      .readdirSync(SSHD_CONFIG_D)
      .filter((f) => f.endsWith('.conf'))
      .sort()
      .map((f) => path.join(SSHD_CONFIG_D, f));
    files.push(...drops);
  } catch {
    /* no drop-in dir */
  }

  const settings = {};
  for (const file of files) {
    const content = readText(file);
    if (!content) continue;
    for (const raw of content.split('\n')) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) continue;
      const m = line.match(/^(\w+)\s+(.+)$/);
      if (!m) continue;
      settings[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1');
    }
  }
  return settings;
}

function sshYesNo(val, defaultYes = false) {
  if (val == null || val === '') return defaultYes;
  const s = String(val).trim().toLowerCase();
  if (['yes', 'true', '1'].includes(s)) return true;
  if (['no', 'false', '0'].includes(s)) return false;
  return defaultYes;
}

function parseAuthorizedKeysFile(content) {
  const keys = [];
  for (const raw of (content || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const type = parts[0];
    if (!/^ssh-|^ecdsa-|^sk-/.test(type)) continue;
    const keyData = parts[1];
    const comment = parts.slice(2).join(' ') || null;
    keys.push({
      type,
      comment,
      fingerprint: null,
      keyPreview: keyData.length > 24 ? `${keyData.slice(0, 12)}…${keyData.slice(-8)}` : keyData,
    });
  }
  return keys;
}

async function fingerprintKeys(hostKeyFile) {
  const sshKeygen =
    fs.existsSync(path.join(HOST_FS, 'usr/bin/ssh-keygen')) ||
    fs.existsSync(path.join(HOST_FS, 'bin/ssh-keygen'));
  if (!sshKeygen) return null;
  // hostKeyFile is under /hostfs → path inside chroot
  const rel = hostKeyFile.startsWith(HOST_FS)
    ? hostKeyFile.slice(HOST_FS.length) || '/'
    : hostKeyFile;
  try {
    const { stdout } = await execFileAsync(
      'chroot',
      [HOST_FS, 'ssh-keygen', '-lf', rel],
      { timeout: 5000, maxBuffer: 512 * 1024 },
    );
    // 256 SHA256:xxxx comment (ED25519)
    return stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^\s*\d+\s+(\S+)\s+(.*?)\s+\((\w+)\)\s*$/);
        if (!m) return { raw: line };
        return { fingerprint: m[1], comment: m[2], type: m[3] };
      });
  } catch {
    return null;
  }
}

async function collectAuthorizedKeys() {
  const users = [];
  const candidates = [];

  // root
  candidates.push({
    user: 'root',
    home: path.join(HOST_FS, 'root'),
    keysFile: path.join(HOST_FS, 'root/.ssh/authorized_keys'),
  });

  // /home/*
  const homeRoot = path.join(HOST_FS, 'home');
  try {
    for (const entry of fs.readdirSync(homeRoot)) {
      const home = path.join(homeRoot, entry);
      try {
        if (!fs.statSync(home).isDirectory()) continue;
      } catch {
        continue;
      }
      candidates.push({
        user: entry,
        home,
        keysFile: path.join(home, '.ssh/authorized_keys'),
      });
    }
  } catch {
    /* no /home */
  }

  for (const c of candidates) {
    if (!fs.existsSync(c.keysFile)) continue;
    const content = readText(c.keysFile);
    let keys = parseAuthorizedKeysFile(content);
    const fps = await fingerprintKeys(c.keysFile);
    if (fps && fps.length) {
      keys = keys.map((k, i) => ({
        ...k,
        fingerprint: fps[i]?.fingerprint || k.fingerprint,
        comment: k.comment || fps[i]?.comment || null,
      }));
    }
    if (keys.length === 0) continue;
    users.push({
      user: c.user,
      keysFile: c.keysFile.replace(/^\/hostfs/, '') || c.keysFile,
      keyCount: keys.length,
      keys,
    });
  }

  return users;
}

/**
 * GET /api/security/ssh — durcissement SSH (lecture seule)
 */
router.get('/ssh', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    const installed = fs.existsSync(SSHD_CONFIG);
    const settings = installed ? loadSshdSettings() : {};

    const port = settings.Port != null ? Number(settings.Port) : 22;
    const passwordAuth = sshYesNo(settings.PasswordAuthentication, true);
    const pubkeyAuth = sshYesNo(settings.PubkeyAuthentication, true);
    const permitRoot =
      settings.PermitRootLogin != null
        ? String(settings.PermitRootLogin).trim()
        : null;
    const permitEmpty = sshYesNo(settings.PermitEmptyPasswords, false);
    const challengeResponse = sshYesNo(
      settings.KbdInteractiveAuthentication ?? settings.ChallengeResponseAuthentication,
      false,
    );
    const x11 = sshYesNo(settings.X11Forwarding, false);
    const maxAuthTries =
      settings.MaxAuthTries != null ? Number(settings.MaxAuthTries) : null;
    const allowUsers = settings.AllowUsers || null;
    const allowGroups = settings.AllowGroups || null;

    const rootLoginDisabled =
      permitRoot != null &&
      ['no', 'prohibit-password', 'without-password'].includes(
        String(permitRoot).toLowerCase(),
      );

    let authorizedKeys = [];
    try {
      authorizedKeys = await collectAuthorizedKeys();
    } catch (err) {
      console.error('ssh keys collect:', err.message);
    }

    const checks = [
      {
        id: 'port',
        label: 'Port non standard',
        ok: port !== 22,
        detail: `Port ${port}`,
      },
      {
        id: 'password',
        label: 'Auth par mot de passe désactivée',
        ok: !passwordAuth,
        detail: passwordAuth ? 'PasswordAuthentication yes' : 'PasswordAuthentication no',
      },
      {
        id: 'pubkey',
        label: 'Auth par clé activée',
        ok: pubkeyAuth,
        detail: pubkeyAuth ? 'PubkeyAuthentication yes' : 'PubkeyAuthentication no',
      },
      {
        id: 'root',
        label: 'Root login restreint',
        ok: rootLoginDisabled,
        detail: permitRoot
          ? `PermitRootLogin ${permitRoot}`
          : 'PermitRootLogin (défaut OpenSSH)',
      },
      {
        id: 'empty',
        label: 'Mots de passe vides interdits',
        ok: !permitEmpty,
        detail: permitEmpty ? 'PermitEmptyPasswords yes' : 'PermitEmptyPasswords no',
      },
      {
        id: 'keys',
        label: 'Au moins une clé autorisée',
        ok: authorizedKeys.some((u) => u.keyCount > 0),
        detail: `${authorizedKeys.reduce((n, u) => n + u.keyCount, 0)} clé(s)`,
      },
    ];

    const scoreOk = checks.filter((c) => c.ok).length;

    res.json({
      success: true,
      data: {
        installed,
        running: isProcessRunning('sshd'),
        port,
        passwordAuthentication: passwordAuth,
        pubkeyAuthentication: pubkeyAuth,
        permitRootLogin: permitRoot,
        permitEmptyPasswords: permitEmpty,
        kbdInteractiveAuthentication: challengeResponse,
        x11Forwarding: x11,
        maxAuthTries,
        allowUsers,
        allowGroups,
        authorizedKeys,
        checks,
        score: { ok: scoreOk, total: checks.length },
        checkedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('security ssh error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur SSH',
    });
  }
});

module.exports = router;

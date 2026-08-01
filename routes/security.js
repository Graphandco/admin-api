/**
 * Sécurité VPS — Fail2Ban + UFW (lecture seule via /hostfs)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { DOCKER_SOCKET_PATH } = require('../config');

const execFileAsync = promisify(execFile);
const router = express.Router();

const HOST_FS = '/hostfs';
const HOST_PROC = '/hostproc';
const F2B_DB = path.join(HOST_FS, 'var/lib/fail2ban/fail2ban.sqlite3');
const F2B_JAIL_D = path.join(HOST_FS, 'etc/fail2ban/jail.d');
const F2B_JAIL_CONF = path.join(HOST_FS, 'etc/fail2ban/jail.conf');
const UFW_CONF = path.join(HOST_FS, 'etc/ufw/ufw.conf');
const UFW_DEFAULT = path.join(HOST_FS, 'etc/default/ufw');
const UFW_USER_RULES = path.join(HOST_FS, 'etc/ufw/user.rules');
const UFW_USER6_RULES = path.join(HOST_FS, 'etc/ufw/user6.rules');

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
  try {
    fs.copyFileSync(F2B_DB, tmp);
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
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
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

function parseUfwConf(content) {
  const out = { enabled: false, logLevel: null };
  if (!content) return out;
  for (const line of content.split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+)\s*$/);
    if (!m) continue;
    if (m[1] === 'ENABLED') out.enabled = m[2].trim().toLowerCase() === 'yes';
    if (m[1] === 'LOGLEVEL') out.logLevel = m[2].trim();
  }
  return out;
}

function parseUfwDefaults(content) {
  const out = {
    ipv6: null,
    defaultInput: null,
    defaultOutput: null,
    defaultForward: null,
  };
  if (!content) return out;
  for (const line of content.split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"#]+)"?/);
    if (!m) continue;
    const key = m[1];
    const val = m[2].trim();
    if (key === 'IPV6') out.ipv6 = val.toLowerCase() === 'yes';
    if (key === 'DEFAULT_INPUT_POLICY') out.defaultInput = val;
    if (key === 'DEFAULT_OUTPUT_POLICY') out.defaultOutput = val;
    if (key === 'DEFAULT_FORWARD_POLICY') out.defaultForward = val;
  }
  return out;
}

/**
 * Parse lines like:
 * ### tuple ### allow tcp 2222 0.0.0.0/0 any 0.0.0.0/0 in
 */
function parseUfwTuples(content, family) {
  if (!content) return [];
  const rules = [];
  for (const line of content.split('\n')) {
    const m = line.match(
      /^### tuple ###\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/,
    );
    if (!m) continue;
    const [, action, protocol, toPort, toAddr, fromPort, fromAddr, direction] = m;
    rules.push({
      family,
      action,
      protocol,
      port: toPort === 'any' ? null : toPort,
      to: toAddr,
      fromPort: fromPort === 'any' ? null : fromPort,
      from: fromAddr,
      direction,
    });
  }
  return rules;
}

/**
 * GET /api/security/ufw
 */
router.get('/ufw', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    const confExists = fs.existsSync(UFW_CONF);
    const binaryExists =
      fs.existsSync(path.join(HOST_FS, 'usr/sbin/ufw')) ||
      fs.existsSync(path.join(HOST_FS, 'usr/bin/ufw'));

    const conf = parseUfwConf(readText(UFW_CONF));
    const defaults = parseUfwDefaults(readText(UFW_DEFAULT));
    const rules = [
      ...parseUfwTuples(readText(UFW_USER_RULES), 'ipv4'),
      ...parseUfwTuples(readText(UFW_USER6_RULES), 'ipv6'),
    ];

    // UFW service is inactive if package removed; conf may still say ENABLED=yes
    const active = binaryExists && conf.enabled && isProcessRunning('ufw');

    res.json({
      success: true,
      data: {
        installed: confExists || binaryExists,
        binaryPresent: binaryExists,
        enabledInConf: conf.enabled,
        active,
        logLevel: conf.logLevel,
        ipv6: defaults.ipv6,
        defaultInput: defaults.defaultInput,
        defaultOutput: defaults.defaultOutput,
        defaultForward: defaults.defaultForward,
        rules,
        note: !binaryExists
          ? 'Le paquet ufw est absent (config résiduelle). Les règles listées viennent de /etc/ufw.'
          : null,
      },
    });
  } catch (err) {
    console.error('security ufw error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur UFW',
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

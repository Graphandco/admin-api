/**
 * Cron hôte — lecture seule via /hostfs
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();

const HOST_FS = '/hostfs';
const ETC_CRONTAB = path.join(HOST_FS, 'etc/crontab');
const CRON_D = path.join(HOST_FS, 'etc/cron.d');
const SPOOL = path.join(HOST_FS, 'var/spool/cron/crontabs');
const PERIODIC_DIRS = [
  { key: 'hourly', dir: path.join(HOST_FS, 'etc/cron.hourly') },
  { key: 'daily', dir: path.join(HOST_FS, 'etc/cron.daily') },
  { key: 'weekly', dir: path.join(HOST_FS, 'etc/cron.weekly') },
  { key: 'monthly', dir: path.join(HOST_FS, 'etc/cron.monthly') },
];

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

function isEnvLine(line) {
  return /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line);
}

/**
 * Parse crontab body.
 * @param {boolean} withUser - true for /etc/crontab and cron.d (user field present)
 */
function parseCrontabLines(content, { source, withUser, userFallback = null }) {
  const jobs = [];
  if (!content) return jobs;

  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || isEnvLine(line)) continue;

    const parts = line.split(/\s+/);
    if (parts.length < (withUser ? 7 : 6)) continue;

    const schedule = parts.slice(0, 5).join(' ');
    let user;
    let command;
    if (withUser) {
      user = parts[5];
      command = parts.slice(6).join(' ');
    } else {
      user = userFallback;
      command = parts.slice(5).join(' ');
    }
    if (!command) continue;

    jobs.push({
      source,
      schedule,
      user,
      command,
      raw: line,
    });
  }
  return jobs;
}

function listPeriodicScripts() {
  const groups = [];
  for (const { key, dir } of PERIODIC_DIRS) {
    let names = [];
    try {
      names = fs
        .readdirSync(dir)
        .filter((n) => !n.startsWith('.') && n !== 'README')
        .sort();
    } catch {
      names = [];
    }
    groups.push({ period: key, scripts: names, path: dir.replace(HOST_FS, '') || dir });
  }
  return groups;
}

/**
 * GET /api/cron — tâches cron système + utilisateurs lisibles
 */
router.get('/', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Montage /hostfs indisponible',
      });
    }

    const jobs = [];

    const etcCrontab = readText(ETC_CRONTAB);
    jobs.push(
      ...parseCrontabLines(etcCrontab, {
        source: '/etc/crontab',
        withUser: true,
      }),
    );

    try {
      const files = fs
        .readdirSync(CRON_D)
        .filter((n) => !n.startsWith('.') && n !== 'README')
        .sort();
      for (const name of files) {
        const full = path.join(CRON_D, name);
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const content = readText(full);
        jobs.push(
          ...parseCrontabLines(content, {
            source: `/etc/cron.d/${name}`,
            withUser: true,
          }),
        );
      }
    } catch {
      /* cron.d missing */
    }

    const userCrontabs = [];
    try {
      const users = fs.readdirSync(SPOOL).sort();
      for (const user of users) {
        const full = path.join(SPOOL, user);
        let readable = true;
        let content = null;
        try {
          content = fs.readFileSync(full, 'utf8');
        } catch (err) {
          readable = false;
          userCrontabs.push({
            user,
            readable: false,
            error: err.code || err.message,
            jobCount: 0,
          });
          continue;
        }
        const userJobs = parseCrontabLines(content, {
          source: `crontab:${user}`,
          withUser: false,
          userFallback: user,
        });
        jobs.push(...userJobs);
        userCrontabs.push({
          user,
          readable: true,
          jobCount: userJobs.length,
        });
      }
    } catch {
      /* spool missing */
    }

    const periodic = listPeriodicScripts();

    res.json({
      success: true,
      data: {
        jobs,
        jobCount: jobs.length,
        userCrontabs,
        periodic,
        checkedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('cron list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur cron',
    });
  }
});

module.exports = router;

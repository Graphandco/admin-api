/**
 * Routes pour les stats système du VPS (RAM, CPU, disque, infos hôte)
 * Lit les métriques du HÔTE via /hostproc et /hostfs montés dans le conteneur.
 */
const express = require('express');
const { getPool } = require('../lib/db');
const { METRICS_TIMEZONE } = require('../config');
const {
  canReadHost,
  parseMeminfo,
  parseSwap,
  parseCpuStat,
  parseDf,
  parseUptime,
  parseHostInfo,
  parseTopRamProcesses,
  formatBytes,
} = require('../lib/host-metrics');
const { getStorageOverview } = require('../lib/storage');
const { getSettings } = require('../lib/settings');

const router = express.Router();

const VPS_METRICS_TABLE = 'vps_metrics';

function summarizeMetricRows(rows, key) {
  const vals = rows.map((r) => r[key]).filter((v) => v != null && !Number.isNaN(v));
  if (!vals.length) return null;
  const sum = vals.reduce((a, b) => a + b, 0);
  return {
    min: Math.min(...vals),
    max: Math.max(...vals),
    avg: Math.round(sum / vals.length),
  };
}

function summarizeHistory(rows) {
  return {
    cpu: summarizeMetricRows(rows, 'cpu_percent'),
    mem: summarizeMetricRows(rows, 'mem_percent'),
    disk: summarizeMetricRows(rows, 'disk_percent'),
  };
}

async function ensureMetricsTable(pool) {
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS ${VPS_METRICS_TABLE} (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      ts TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      cpu_percent TINYINT UNSIGNED,
      mem_used BIGINT UNSIGNED,
      mem_total BIGINT UNSIGNED,
      disk_used BIGINT UNSIGNED,
      disk_total BIGINT UNSIGNED
    )
  `);
  try {
    await pool.execute(`CREATE INDEX idx_vps_metrics_ts ON ${VPS_METRICS_TABLE}(ts)`);
  } catch (e) {
    if (!e.message?.includes('Duplicate key name')) throw e;
  }
}

/**
 * GET /system/collect-metrics - Collecte et stocke les métriques (appelé par cron toutes les 15 min)
 * Supprime les données > 7 jours avant insertion.
 */
router.get('/collect-metrics', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Stats VPS indisponibles: montage /hostproc manquant.',
      });
    }

    const pool = getPool();
    await ensureMetricsTable(pool);

    await pool.execute(`DELETE FROM ${VPS_METRICS_TABLE} WHERE ts < NOW() - INTERVAL 7 DAY`);

    const [mem, cpuPercent, disk] = await Promise.all([
      Promise.resolve(parseMeminfo()),
      parseCpuStat(),
      Promise.resolve(parseDf()),
    ]);

    await pool.execute(
      `INSERT INTO ${VPS_METRICS_TABLE} (ts, cpu_percent, mem_used, mem_total, disk_used, disk_total)
       VALUES (NOW(), ?, ?, ?, ?, ?)`,
      [cpuPercent, mem.used, mem.total, disk.used, disk.total]
    );

    res.json({ success: true, message: 'Métriques enregistrées' });
  } catch (err) {
    console.error('collect-metrics error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la collecte',
    });
  }
});

/**
 * GET /system/stats/history?date=YYYY-MM-DD - Historique des métriques sur 24h
 * date: optionnel, défaut = aujourd'hui. Doit être dans les 7 derniers jours.
 */
router.get('/stats/history', async (req, res) => {
  try {
    const pool = getPool();
    let dateStr = req.query.date;
    if (!dateStr) {
      const now = new Date();
      dateStr = now.toISOString().slice(0, 10);
    }
    const match = dateStr.match(/^\d{4}-\d{2}-\d{2}$/);
    if (!match) {
      return res.status(400).json({ success: false, error: 'Format date invalide (YYYY-MM-DD)' });
    }
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const sevenDaysAgoStr = sevenDaysAgo.toISOString().slice(0, 10);
    if (dateStr < sevenDaysAgoStr || dateStr > todayStr) {
      return res.status(400).json({ success: false, error: 'Date hors de la plage (7 derniers jours)' });
    }

    const [rows] = await pool.execute(
      `SELECT ts, cpu_percent, mem_used, mem_total, disk_used, disk_total
       FROM ${VPS_METRICS_TABLE}
       WHERE ts >= CONVERT_TZ(CONCAT(?, ' 00:00:00'), ?, 'UTC')
         AND ts < CONVERT_TZ(CONCAT(DATE_ADD(?, INTERVAL 1 DAY), ' 00:00:00'), ?, 'UTC')
       ORDER BY ts ASC`,
      [dateStr, METRICS_TIMEZONE, dateStr, METRICS_TIMEZONE]
    );

    const data = rows.map((r) => ({
      ts: r.ts,
      cpu_percent: r.cpu_percent ?? 0,
      mem_percent: r.mem_total > 0 ? Math.round((r.mem_used / r.mem_total) * 100) : 0,
      disk_percent: r.disk_total > 0 ? Math.round((r.disk_used / r.disk_total) * 100) : 0,
    }));

    const [lastRow] = await pool.execute(
      `SELECT MAX(ts) AS last_ts FROM ${VPS_METRICS_TABLE}`,
    );
    const lastCollectedAt = lastRow[0]?.last_ts
      ? new Date(lastRow[0].last_ts).toISOString()
      : null;

    res.json({
      success: true,
      data,
      summary: summarizeHistory(data),
      lastCollectedAt,
      date: dateStr,
    });
  } catch (err) {
    console.error('stats/history error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération',
    });
  }
});

/**
 * GET /system/stats - RAM, CPU, disque (métriques du VPS hôte)
 */
router.get('/stats', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Stats VPS indisponibles: montage /hostproc manquant. Vérifiez les volumes du conteneur admin-api (docker-compose).',
      });
    }

    const [mem, cpuPercent, disk, uptimeSeconds, topRamProcesses, host, swap, settings] =
      await Promise.all([
        Promise.resolve(parseMeminfo()),
        parseCpuStat(),
        Promise.resolve(parseDf()),
        Promise.resolve(parseUptime()),
        Promise.resolve(parseTopRamProcesses(5)),
        Promise.resolve(parseHostInfo()),
        Promise.resolve(parseSwap()),
        getSettings(),
      ]);

    const totalMem = mem.total;
    const usedMem = mem.used;
    const memPercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

    const diskUsed = disk.used;
    const diskTotal = disk.total;
    const diskPercent = diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 100) : 0;

    res.json({
      success: true,
      stats: {
        uptime: uptimeSeconds,
        memory: {
          used: usedMem,
          total: totalMem,
          percent: memPercent,
          usedFormatted: formatBytes(usedMem),
          totalFormatted: formatBytes(totalMem),
        },
        cpu: {
          percent: cpuPercent,
        },
        disk: {
          used: diskUsed,
          total: diskTotal,
          percent: diskPercent,
          usedFormatted: formatBytes(diskUsed),
          totalFormatted: formatBytes(diskTotal),
        },
        host,
        swap,
        topRamProcesses,
        thresholds: {
          cpu: settings.vpsAlertCpuPercent ?? 90,
          ram: settings.vpsAlertRamPercent ?? 90,
          disk: settings.vpsAlertDiskPercent ?? 85,
        },
      },
    });
  } catch (err) {
    console.error('system stats error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des stats',
    });
  }
});

/**
 * GET /system/storage — disque hôte + usage Docker (images, conteneurs, volumes…)
 */
router.get('/storage', async (req, res) => {
  try {
    if (!canReadHost()) {
      return res.status(503).json({
        success: false,
        error: 'Stockage indisponible: montage /hostproc|/hostfs manquant.',
      });
    }
    const data = await getStorageOverview();
    res.json({ success: true, data });
  } catch (err) {
    console.error('system storage error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération du stockage',
    });
  }
});

module.exports = router;

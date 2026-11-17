/**
 * Routes pour les sites (Agence) — table websites MySQL
 * + monitoring HTTP (historique site_checks)
 */
const express = require('express');
const { getPool } = require('../lib/db');
const {
  enrichSites,
  getMonitorSummary,
  runAllSiteChecks,
  listWebsites,
  getCheckHistory,
  ensureMonitorTables,
  getSiteSlowMs,
} = require('../lib/site-monitor');

const router = express.Router();

function rowToSite(row) {
  if (!row) return null;
  return {
    id: row.id,
    client_id: row.client_id,
    address: row.address ?? '',
    backoffice: row.backoffice ?? '',
    monitor_speed: row.monitor_speed !== 0 && row.monitor_speed !== false,
    client_company: row.client_company ?? '',
    client_name: row.client_name ?? '',
  };
}

/**
 * GET /sites — liste + données monitoring
 */
router.get('/', async (req, res) => {
  try {
    const pool = getPool();
    const rows = await listWebsites(pool);
    const base = rows.map(rowToSite);
    const sites = await enrichSites(base);
    const summary = await getMonitorSummary(sites);
    const slowThresholdMs = await getSiteSlowMs();
    res.json({
      success: true,
      sites,
      summary,
      slowThresholdMs,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('sites list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des sites',
    });
  }
});

/**
 * POST /sites/check — lance un cycle de checks immédiat
 */
router.post('/check', async (req, res) => {
  try {
    const result = await runAllSiteChecks();
    const pool = getPool();
    const rows = await listWebsites(pool);
    const sites = await enrichSites(rows.map(rowToSite));
    const summary = await getMonitorSummary(sites);
    const slowThresholdMs = await getSiteSlowMs();
    res.json({
      success: true,
      ...result,
      sites,
      summary,
      slowThresholdMs,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('sites check error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors des checks',
    });
  }
});

/**
 * POST /sites - Créer un site
 */
router.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    const clientId = body.client_id != null ? parseInt(body.client_id, 10) : null;
    if (!clientId || isNaN(clientId)) {
      return res.status(400).json({
        success: false,
        error: 'client_id invalide ou manquant',
      });
    }
    const pool = getPool();
    const [result] = await pool.query(
      `INSERT INTO websites (client_id, address, backoffice)
       VALUES (?, ?, ?)`,
      [
        clientId,
        String(body.address ?? '').trim().slice(0, 500),
        String(body.backoffice ?? '').trim().slice(0, 500),
      ],
    );
    const [rows] = await pool.query(
      `SELECT w.id, w.client_id, w.address, w.backoffice, w.monitor_speed,
              c.company AS client_company, c.name AS client_name
       FROM websites w
       LEFT JOIN clients c ON c.id = w.client_id
       WHERE w.id = ?`,
      [result.insertId],
    );
    res.status(201).json({ success: true, site: rowToSite(rows[0]) });
  } catch (err) {
    console.error('sites create error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la création du site',
    });
  }
});

/**
 * GET /sites/:id/history?hours=24&kind=site
 * Historique latence pour graphique
 */
router.get('/:id/history', async (req, res) => {
  try {
    const websiteId = Number(req.params.id);
    if (!Number.isFinite(websiteId) || websiteId < 1) {
      return res.status(400).json({ success: false, error: 'ID invalide' });
    }
    const kind = req.query.kind === 'backoffice' ? 'backoffice' : 'site';
    const hours = Math.min(
      24 * 30,
      Math.max(1, Math.round(Number(req.query.hours) || 24)),
    );

    const pool = getPool();
    await ensureMonitorTables(pool);

    const [exists] = await pool.query(
      `SELECT id, address FROM websites WHERE id = ? LIMIT 1`,
      [websiteId],
    );
    if (!exists.length) {
      return res.status(404).json({ success: false, error: 'Site introuvable' });
    }

    const points = await getCheckHistory(pool, websiteId, kind, hours);
    const okCount = points.filter((p) => p.ok).length;
    const msVals = points
      .filter((p) => p.ok && p.ms != null)
      .map((p) => p.ms);
    const avgMs = msVals.length
      ? Math.round(msVals.reduce((a, b) => a + b, 0) / msVals.length)
      : null;
    const maxMs = msVals.length ? Math.max(...msVals) : null;
    const slowThresholdMs = await getSiteSlowMs();

    res.json({
      success: true,
      websiteId,
      address: exists[0].address,
      kind,
      hours,
      slowThresholdMs,
      count: points.length,
      avgMs,
      maxMs,
      uptime:
        points.length > 0
          ? Math.round((okCount / points.length) * 1000) / 10
          : null,
      points,
    });
  } catch (err) {
    console.error('sites history error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur historique',
    });
  }
});

/**
 * PUT /sites/:id - Modifier un site
 */
router.put('/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const pool = getPool();
    const monitorSpeed =
      body.monitor_speed === false || body.monitor_speed === 0 ? 0 : 1;
    const [result] = await pool.query(
      `UPDATE websites SET address = ?, backoffice = ?, monitor_speed = ? WHERE id = ?`,
      [
        String(body.address ?? '').trim().slice(0, 500),
        String(body.backoffice ?? '').trim().slice(0, 500),
        monitorSpeed,
        req.params.id,
      ],
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Site introuvable' });
    }
    const [rows] = await pool.query(
      `SELECT w.id, w.client_id, w.address, w.backoffice, w.monitor_speed,
              c.company AS client_company, c.name AS client_name
       FROM websites w
       LEFT JOIN clients c ON c.id = w.client_id
       WHERE w.id = ?`,
      [req.params.id],
    );
    res.json({ success: true, site: rowToSite(rows[0]) });
  } catch (err) {
    console.error('sites update error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la modification du site',
    });
  }
});

module.exports = router;

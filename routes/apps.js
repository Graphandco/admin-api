/**
 * Raccourcis applications (nom, image, lien)
 */
const express = require('express');
const { getPool } = require('../lib/db');
const { ensureAppsTable, getAppById, listApps } = require('../lib/apps');

const router = express.Router();

const MAX = { name: 200, image: 500, url: 1000 };

function trimField(v, max) {
  if (v == null) return '';
  return String(v).trim().slice(0, max);
}

function isValidUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * GET /api/apps
 */
router.get('/', async (req, res) => {
  try {
    const apps = await listApps();
    res.json({ success: true, apps });
  } catch (err) {
    console.error('apps list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des apps',
    });
  }
});

/**
 * GET /api/apps/:id
 */
router.get('/:id', async (req, res) => {
  try {
    const app = await getAppById(req.params.id);
    if (!app) {
      return res.status(404).json({ success: false, error: 'App introuvable' });
    }
    res.json({ success: true, app });
  } catch (err) {
    console.error('apps get error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur',
    });
  }
});

/**
 * POST /api/apps
 * Body: { name, image, url, sort_order? }
 */
router.post('/', async (req, res) => {
  try {
    await ensureAppsTable();
    const body = req.body || {};
    const name = trimField(body.name, MAX.name);
    const image = trimField(body.image, MAX.image);
    const url = trimField(body.url, MAX.url);
    const sortOrder = parseInt(body.sort_order, 10);

    if (!name) {
      return res.status(400).json({ success: false, error: 'Nom requis' });
    }
    if (!image) {
      return res.status(400).json({ success: false, error: 'Image requise' });
    }
    if (!isValidUrl(url)) {
      return res.status(400).json({
        success: false,
        error: 'URL invalide (http ou https)',
      });
    }

    const pool = getPool();
    const [result] = await pool.query(
      `INSERT INTO apps (name, image, url, sort_order)
       VALUES (?, ?, ?, ?)`,
      [name, image, url, Number.isFinite(sortOrder) ? sortOrder : 0],
    );
    const app = await getAppById(result.insertId);
    res.status(201).json({ success: true, app });
  } catch (err) {
    console.error('apps create error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la création',
    });
  }
});

/**
 * PUT /api/apps/:id
 */
router.put('/:id', async (req, res) => {
  try {
    await ensureAppsTable();
    const body = req.body || {};
    const name = trimField(body.name, MAX.name);
    const image = trimField(body.image, MAX.image);
    const url = trimField(body.url, MAX.url);
    const sortOrder = parseInt(body.sort_order, 10);

    if (!name) {
      return res.status(400).json({ success: false, error: 'Nom requis' });
    }
    if (!image) {
      return res.status(400).json({ success: false, error: 'Image requise' });
    }
    if (!isValidUrl(url)) {
      return res.status(400).json({
        success: false,
        error: 'URL invalide (http ou https)',
      });
    }

    const pool = getPool();
    const [result] = await pool.query(
      `UPDATE apps SET name = ?, image = ?, url = ?, sort_order = ? WHERE id = ?`,
      [
        name,
        image,
        url,
        Number.isFinite(sortOrder) ? sortOrder : 0,
        req.params.id,
      ],
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'App introuvable' });
    }
    const app = await getAppById(req.params.id);
    res.json({ success: true, app });
  } catch (err) {
    console.error('apps update error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la mise à jour',
    });
  }
});

/**
 * DELETE /api/apps/:id
 */
router.delete('/:id', async (req, res) => {
  try {
    await ensureAppsTable();
    const pool = getPool();
    const [result] = await pool.query('DELETE FROM apps WHERE id = ?', [
      req.params.id,
    ]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'App introuvable' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('apps delete error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la suppression',
    });
  }
});

module.exports = router;

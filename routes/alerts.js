/**
 * Routes alertes opérationnelles
 */
const express = require('express');
const { getAlertsOverview } = require('../lib/alerts');

const router = express.Router();

/**
 * GET /api/alerts/overview — incidents actifs (sites, Docker, VPS)
 */
router.get('/overview', async (_req, res) => {
  try {
    const data = await getAlertsOverview();
    res.json({ success: true, data });
  } catch (err) {
    console.error('alerts overview error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur alertes',
    });
  }
});

module.exports = router;

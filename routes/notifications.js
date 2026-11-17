/**
 * Routes notifications — compteurs de mises à jour (lecture DB + refresh)
 */
const express = require('express');
const {
  getStoredCounts,
  refreshKind,
  refreshAll,
  KINDS,
} = require('../lib/update-checks');

const router = express.Router();

/**
 * GET /api/notifications/counts
 */
router.get('/counts', async (_req, res) => {
  try {
    const data = await getStoredCounts();
    res.json({ success: true, data });
  } catch (err) {
    console.error('notifications counts error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur compteurs',
    });
  }
});

/**
 * POST /api/notifications/refresh
 * Body: { kind?: 'apt'|'docker'|'wordpress' } — omit = all
 */
router.post('/refresh', async (req, res) => {
  try {
    const kind =
      typeof req.body?.kind === 'string' ? req.body.kind.trim() : null;
    if (kind) {
      if (!KINDS.includes(kind)) {
        return res.status(400).json({
          success: false,
          error: `kind invalide (attendu: ${KINDS.join(', ')})`,
        });
      }
      const result = await refreshKind(kind);
      const data = await getStoredCounts();
      return res.json({ success: true, refreshed: result, data });
    }
    const refreshed = await refreshAll();
    const data = await getStoredCounts();
    res.json({ success: true, data, refreshed });
  } catch (err) {
    console.error('notifications refresh error:', err.message);
    res.status(err.status || 500).json({
      success: false,
      error: err.message || 'Erreur refresh',
    });
  }
});

module.exports = router;

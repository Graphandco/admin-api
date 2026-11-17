/**
 * Journal d’activité admin
 */

const express = require('express');
const {
  listActions,
  getActivitySummary,
  getCategories,
  pruneOldActions,
} = require('../lib/activity-log');

const router = express.Router();

/**
 * GET / — liste paginée
 * Query: category, status, q, limit, offset, hours
 */
router.get('/', async (req, res) => {
  try {
    const data = await listActions({
      category: req.query.category,
      status: req.query.status,
      q: req.query.q,
      limit: req.query.limit,
      offset: req.query.offset,
      hours: req.query.hours,
    });
    const [summary, categories] = await Promise.all([
      getActivitySummary(),
      getCategories(),
    ]);
    // Purge opportuniste (rare) — non bloquant pour la réponse
    if (Math.random() < 0.05) {
      pruneOldActions(90).catch(() => {});
    }
    res.json({
      success: true,
      ...data,
      summary,
      categories,
    });
  } catch (err) {
    console.error('activity list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la lecture du journal',
    });
  }
});

module.exports = router;

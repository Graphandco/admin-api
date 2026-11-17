/**
 * Routes SeaweedFS / stockage S3
 */
const express = require('express');
const { getSeaweedOverview } = require('../lib/seaweedfs');

const router = express.Router();

/**
 * GET /api/seaweedfs/status — santé instances + buckets + accès public/privé
 */
router.get('/status', async (req, res) => {
  try {
    const data = await getSeaweedOverview();
    if (!data.configured) {
      return res.json({
        success: true,
        configured: false,
        message:
          'Aucun STORAGE_* configuré (STORAGE_PUBLIC / STORAGE_WORDPRESS / STORAGE_REGIS / STORAGE_SIXMYK / STORAGE_PERSO)',
        instances: [],
        checkedAt: data.checkedAt,
      });
    }
    res.json({ success: true, ...data });
  } catch (err) {
    console.error('seaweedfs status error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur SeaweedFS',
    });
  }
});

module.exports = router;

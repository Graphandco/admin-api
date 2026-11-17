/**
 * GET/PUT /api/settings
 */
const express = require('express');
const { getSettings, updateSettings, DEFAULT_SETTINGS } = require('../lib/settings');
const { logAction } = require('../lib/activity-log');

const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const settings = await getSettings({ force: true });
    res.json({ success: true, settings, defaults: DEFAULT_SETTINGS });
  } catch (err) {
    console.error('settings get error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const settings = await updateSettings(body);
    const keys = Object.keys(body);
    await logAction({
      category: 'settings',
      action: 'settings.update',
      summary: `Réglages mis à jour (${keys.length || 'partial'})`,
      detail: { keys },
    });
    res.json({ success: true, settings });
  } catch (err) {
    console.error('settings put error:', err.message);
    await logAction({
      category: 'settings',
      action: 'settings.update',
      status: 'error',
      summary: 'Échec mise à jour des réglages',
      error: err.message,
    });
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

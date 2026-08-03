/**
 * GET/PUT /api/settings
 */
const express = require('express');
const { getSettings, updateSettings, DEFAULT_SETTINGS } = require('../lib/settings');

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
    res.json({ success: true, settings });
  } catch (err) {
    console.error('settings put error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

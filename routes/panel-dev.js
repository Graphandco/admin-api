/**
 * Panel admin — environnement de développement (admin-panel-dev)
 */
const express = require('express');
const { getDevStatus, startDev, stopDev } = require('../lib/panel-dev');
const { logAction } = require('../lib/activity-log');

const router = express.Router();

router.get('/status', async (_req, res) => {
  try {
    const status = await getDevStatus();
    res.json({ success: true, ...status });
  } catch (err) {
    console.error('panel-dev status error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur statut panel dev',
    });
  }
});

router.post('/start', async (_req, res) => {
  try {
    const status = await startDev();
    await logAction({
      category: 'panel',
      action: 'dev.start',
      target: 'admin-panel-dev',
      summary: 'Panel dev démarré',
      detail: { status: status.status },
    });
    res.json({ success: true, ...status });
  } catch (err) {
    console.error('panel-dev start error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'panel',
      action: 'dev.start',
      status: 'error',
      target: 'admin-panel-dev',
      summary: 'Échec démarrage panel dev',
      error: detail,
    });
    res.status(err.status || 500).json({
      success: false,
      error: detail || 'Erreur démarrage panel dev',
    });
  }
});

router.post('/stop', async (_req, res) => {
  try {
    const status = await stopDev();
    await logAction({
      category: 'panel',
      action: 'dev.stop',
      target: 'admin-panel-dev',
      summary: 'Panel dev arrêté',
      detail: { status: status.status },
    });
    res.json({ success: true, ...status });
  } catch (err) {
    console.error('panel-dev stop error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'panel',
      action: 'dev.stop',
      status: 'error',
      target: 'admin-panel-dev',
      summary: 'Échec arrêt panel dev',
      error: detail,
    });
    res.status(err.status || 500).json({
      success: false,
      error: detail || 'Erreur arrêt panel dev',
    });
  }
});

module.exports = router;

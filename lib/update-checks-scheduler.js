/**
 * Scheduler : rescan des compteurs de mises à jour (défaut toutes les 6h)
 */
const { refreshAll } = require('./update-checks');

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

let timer = null;
let running = false;

async function tick() {
  if (running) {
    console.warn('update-checks: cycle précédent encore en cours, skip');
    return;
  }
  running = true;
  try {
    await refreshAll();
  } catch (err) {
    console.error('update-checks scheduler error:', err.message);
  } finally {
    running = false;
  }
}

function startUpdateChecksScheduler() {
  const interval =
    Number(process.env.UPDATE_CHECKS_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
  if (timer) clearInterval(timer);
  // Premier scan ~45s après démarrage (MySQL + Docker prêts)
  setTimeout(() => {
    tick();
    timer = setInterval(tick, interval);
  }, 45000);
  console.log(`Update-checks scheduler started (interval ${interval}ms)`);
}

module.exports = { startUpdateChecksScheduler, tick };

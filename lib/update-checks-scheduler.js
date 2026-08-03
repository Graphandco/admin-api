/**
 * Scheduler : rescan des compteurs de mises à jour
 */
const { refreshAll } = require('./update-checks');
const { getSettings, onSettingsChange } = require('./settings');

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

let timer = null;
let running = false;
let currentIntervalMs = null;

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

async function resolveIntervalMs() {
  try {
    const s = await getSettings();
    return Math.max(60 * 60 * 1000, (s.updateChecksIntervalHours || 6) * 60 * 60 * 1000);
  } catch {
    return (
      Number(process.env.UPDATE_CHECKS_INTERVAL_MS) || DEFAULT_INTERVAL_MS
    );
  }
}

function schedule(intervalMs) {
  if (timer) clearInterval(timer);
  currentIntervalMs = intervalMs;
  timer = setInterval(tick, intervalMs);
  console.log(`Update-checks scheduler interval ${intervalMs}ms`);
}

function startUpdateChecksScheduler() {
  setTimeout(async () => {
    const interval = await resolveIntervalMs();
    await tick();
    schedule(interval);
  }, 45_000);

  onSettingsChange(async (settings) => {
    const next = Math.max(
      60 * 60 * 1000,
      (settings.updateChecksIntervalHours || 6) * 60 * 60 * 1000,
    );
    if (next !== currentIntervalMs) {
      schedule(next);
    }
  });

  console.log('Update-checks scheduler started');
}

module.exports = { startUpdateChecksScheduler, tick };

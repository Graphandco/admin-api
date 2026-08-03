/**
 * Scheduler monitoring : sites HTTP + containers Docker + saturation VPS + build cache
 */
const { getSettings, onSettingsChange } = require('./settings');
const { runAllSiteChecks } = require('./site-monitor');
const { runDockerContainerMonitor } = require('./docker-monitor');
const { runVpsSaturationMonitor } = require('./vps-monitor');
const { runBuildCacheAlertCheck } = require('./build-cache-alert');

let timer = null;
let running = false;
let currentIntervalMs = null;

async function tick() {
  if (running) {
    console.warn('monitor: cycle précédent encore en cours, skip');
    return;
  }
  running = true;
  try {
    const sites = await runAllSiteChecks();
    console.log(
      `monitor sites: ${sites.sites} sites, ${sites.checked} checks`,
    );
  } catch (err) {
    console.error('monitor sites error:', err.message);
  }
  try {
    const docker = await runDockerContainerMonitor();
    if (!docker?.skipped) {
      console.log(`monitor docker: ${docker.down} down`);
    }
  } catch (err) {
    console.error('monitor docker error:', err.message);
  }
  try {
    const vps = await runVpsSaturationMonitor();
    if (!vps?.skipped) {
      console.log(
        `monitor vps: cpu=${vps.cpu}% ram=${vps.ram}% disk=${vps.disk}%` +
          (vps.alerts?.length ? ` alerts=[${vps.alerts.join(',')}]` : ''),
      );
    }
  } catch (err) {
    console.error('monitor vps error:', err.message);
  }
  try {
    const bc = await runBuildCacheAlertCheck();
    if (!bc?.skipped && bc.alert) {
      console.log(`monitor build-cache: ${bc.sizeFormatted} (seuil ${bc.thresholdGb} Go)`);
    }
  } catch (err) {
    console.error('monitor build-cache error:', err.message);
  } finally {
    running = false;
  }
}

async function resolveIntervalMs() {
  try {
    const s = await getSettings();
    return Math.max(60_000, (s.siteMonitorIntervalMinutes || 5) * 60_000);
  } catch {
    return 300_000;
  }
}

function schedule(intervalMs) {
  if (timer) clearInterval(timer);
  currentIntervalMs = intervalMs;
  timer = setInterval(tick, intervalMs);
  console.log(`Monitor scheduler interval ${intervalMs}ms`);
}

function startMonitorScheduler() {
  // Premier cycle après 20s
  setTimeout(async () => {
    const interval = await resolveIntervalMs();
    await tick();
    schedule(interval);
  }, 20_000);

  onSettingsChange(async (settings) => {
    const next = Math.max(60_000, (settings.siteMonitorIntervalMinutes || 5) * 60_000);
    if (next !== currentIntervalMs) {
      schedule(next);
    }
  });

  console.log('Monitor scheduler started');
}

module.exports = { startMonitorScheduler, tick };

/**
 * Scheduler monitoring : sites HTTP + containers Docker + saturation VPS
 */
const { SITE_MONITOR_INTERVAL_MS } = require('../config');
const { runAllSiteChecks } = require('./site-monitor');
const { runDockerContainerMonitor } = require('./docker-monitor');
const { runVpsSaturationMonitor } = require('./vps-monitor');

let timer = null;
let running = false;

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
  } finally {
    running = false;
  }
}

function startMonitorScheduler() {
  const interval = SITE_MONITOR_INTERVAL_MS || 300000;
  if (timer) clearInterval(timer);
  // Premier cycle après 20s (laisse MySQL démarrer)
  setTimeout(() => {
    tick();
    timer = setInterval(tick, interval);
  }, 20000);
  console.log(`Monitor scheduler started (interval ${interval}ms)`);
}

module.exports = { startMonitorScheduler, tick };

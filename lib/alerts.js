/**
 * Vue d’ensemble des alertes opérationnelles (sites, Docker, VPS).
 */
const { getPool } = require('./db');
const { ensureMonitorTables, listWebsites, getSiteSlowMs } = require('./site-monitor');
const { ensureVpsAlertTable } = require('./vps-monitor');

const VPS_LABELS = {
  cpu: 'CPU',
  ram: 'RAM',
  disk: 'Disque',
};

function kindLabel(kind) {
  return kind === 'backoffice' ? 'Back-office' : 'Site';
}

async function getSiteAlerts(pool) {
  const [rows] = await pool.query(
    `SELECT sas.website_id, sas.kind, sas.is_down, sas.consecutive_fails,
            sas.last_alert_at, sas.updated_at,
            w.address, w.backoffice,
            c.company AS client_company, c.name AS client_name
     FROM site_alert_state sas
     INNER JOIN websites w ON w.id = sas.website_id
     LEFT JOIN clients c ON c.id = w.client_id
     WHERE sas.is_down = 1
     ORDER BY sas.last_alert_at DESC, c.company ASC`,
  );

  return rows.map((r) => {
    const url = r.kind === 'backoffice' ? r.backoffice : r.address;
    const label =
      r.client_company ||
      r.client_name ||
      String(url || '')
        .replace(/^https?:\/\//, '')
        .split('/')[0] ||
      `Site #${r.website_id}`;
    return {
      id: `site-${r.website_id}-${r.kind}`,
      type: 'site',
      severity: 'critical',
      title: `${label} — ${kindLabel(r.kind)}`,
      message:
        r.consecutive_fails > 1
          ? `${r.consecutive_fails} échecs consécutifs`
          : 'Indisponible',
      href: '/monitoring/sites',
      since: r.last_alert_at || r.updated_at,
      meta: {
        websiteId: r.website_id,
        kind: r.kind,
        url: url || null,
      },
    };
  });
}

async function getSlowSites(pool) {
  const slowMs = await getSiteSlowMs();
  const [rows] = await pool.query(
    `SELECT sc.website_id, sc.kind, sc.response_ms, sc.checked_at,
            w.address, w.backoffice,
            c.company AS client_company, c.name AS client_name
     FROM site_checks sc
     INNER JOIN (
       SELECT website_id, kind, MAX(id) AS max_id
       FROM site_checks
       GROUP BY website_id, kind
     ) t ON sc.id = t.max_id
     INNER JOIN websites w ON w.id = sc.website_id
     LEFT JOIN clients c ON c.id = w.client_id
     LEFT JOIN site_alert_state sas
       ON sas.website_id = sc.website_id AND sas.kind = sc.kind
     WHERE sc.ok = 1
       AND sc.response_ms IS NOT NULL
       AND sc.response_ms >= ?
       AND COALESCE(sas.is_down, 0) = 0
       AND COALESCE(w.monitor_speed, 1) = 1
     ORDER BY sc.response_ms DESC`,
    [slowMs],
  );

  return rows.map((r) => {
    const url = r.kind === 'backoffice' ? r.backoffice : r.address;
    const label =
      r.client_company ||
      r.client_name ||
      String(url || '')
        .replace(/^https?:\/\//, '')
        .split('/')[0] ||
      `Site #${r.website_id}`;
    return {
      id: `slow-${r.website_id}-${r.kind}`,
      type: 'site_slow',
      severity: 'warning',
      title: `${label} — ${kindLabel(r.kind)} lent`,
      message: `${r.response_ms} ms (seuil ${slowMs} ms)`,
      href: '/monitoring/sites',
      since: r.checked_at,
      meta: {
        websiteId: r.website_id,
        kind: r.kind,
        responseMs: r.response_ms,
      },
    };
  });
}

async function getDockerAlerts(pool) {
  const [rows] = await pool.query(
    `SELECT container_name, last_status, last_alert_at, updated_at
     FROM docker_alert_state
     WHERE is_down = 1
     ORDER BY last_alert_at DESC, container_name ASC`,
  );

  return rows.map((r) => ({
    id: `docker-${r.container_name}`,
    type: 'docker',
    severity: 'critical',
    title: r.container_name,
    message: `État : ${r.last_status || 'arrêté'}`,
    href: '/docker',
    since: r.last_alert_at || r.updated_at,
    meta: { container: r.container_name, status: r.last_status },
  }));
}

async function getVpsAlerts(pool) {
  const [rows] = await pool.query(
    `SELECT kind, is_alert, consecutive_high, \`last_value\`, last_alert_at, updated_at
     FROM vps_alert_state
     WHERE is_alert = 1
     ORDER BY FIELD(kind, 'cpu', 'ram', 'disk')`,
  );

  return rows.map((r) => ({
    id: `vps-${r.kind}`,
    type: 'vps',
    severity: 'critical',
    title: `VPS — ${VPS_LABELS[r.kind] || r.kind}`,
    message:
      r.last_value != null
        ? `${r.last_value}%${r.consecutive_high > 1 ? ` · ${r.consecutive_high} mesures élevées` : ''}`
        : 'Saturation',
    href: '/vps/stats',
    since: r.last_alert_at || r.updated_at,
    meta: {
      kind: r.kind,
      value: r.last_value,
      consecutiveHigh: r.consecutive_high,
    },
  }));
}

async function getAlertsOverview() {
  const pool = getPool();
  await ensureMonitorTables(pool);
  await ensureVpsAlertTable(pool);

  const [siteDown, siteSlow, docker, vps] = await Promise.all([
    getSiteAlerts(pool),
    getSlowSites(pool),
    getDockerAlerts(pool),
    getVpsAlerts(pool),
  ]);

  const items = [...siteDown, ...docker, ...vps, ...siteSlow];
  const critical = items.filter((i) => i.severity === 'critical').length;
  const warnings = items.filter((i) => i.severity === 'warning').length;

  let sitesTotal = 0;
  try {
    const sites = await listWebsites(pool);
    sitesTotal = sites.length;
  } catch {
    sitesTotal = 0;
  }

  return {
    checkedAt: new Date().toISOString(),
    total: items.length,
    critical,
    warnings,
    items,
    summary: {
      sitesDown: siteDown.length,
      sitesSlow: siteSlow.length,
      containersDown: docker.length,
      vpsAlerts: vps.length,
      sitesTotal,
    },
  };
}

module.exports = {
  getAlertsOverview,
};

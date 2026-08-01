/**
 * Configuration centralisée - variables d'environnement
 */
module.exports = {
  PORT: parseInt(process.env.PORT || '3000', 10),
  SCRIPTS_PATH: process.env.SCRIPTS_PATH || '/home/graphandco/monitoring',
  DOCKER_SOCKET_PATH: process.env.DOCKER_SOCKET_PATH || '/var/run/docker.sock',
  SCRIPT_TIMEOUT_MS: parseInt(process.env.SCRIPT_TIMEOUT_MS || '60000', 10),
  ADMIN_API_KEY: process.env.ADMIN_API_KEY,
  WP_CLI_CONTAINER: process.env.WP_CLI_CONTAINER || 'wordpress-wpcli',
  MYSQL_HOST: process.env.MYSQL_HOST || 'mysql',
  MYSQL_USER: process.env.MYSQL_USER || 'root',
  MYSQL_PASSWORD: process.env.MYSQL_PASSWORD || '',
  MYSQL_DATABASE: process.env.MYSQL_DATABASE || '',
  METRICS_TIMEZONE: process.env.METRICS_TIMEZONE || 'Europe/Paris',
  RESTIC_REPOSITORY: (process.env.RESTIC_REPOSITORY || '').trim().replace(/^["']|["']$/g, ''),
  RESTIC_PASSWORD: (process.env.RESTIC_PASSWORD || '').trim(),
  RESTIC_PASSWORD_FILE: process.env.RESTIC_PASSWORD_FILE || '', // Chemin sur l'hôte (prioritaire si défini)
  RESTIC_SSH_DIR: process.env.RESTIC_SSH_DIR || '/home/graphandco/.ssh',
  NAS_UNRAID_IP: (process.env.NAS_UNRAID_IP || '').trim(),
  NAS_UNRAID_SSH_USER: (process.env.NAS_UNRAID_SSH_USER || 'root').trim(),
  NAS_SYNOLOGY_IP: (process.env.NAS_SYNOLOGY_IP || '').trim(),
  NAS_SYNOLOGY_SSH_USER: (process.env.NAS_SYNOLOGY_SSH_USER || 'root').trim(),
  DEPLOY_PROJECTS_FILE: (process.env.DEPLOY_PROJECTS_FILE || '').trim() || null,
  DEPLOY_RUNNER_IMAGE: (process.env.DEPLOY_RUNNER_IMAGE || 'deploy-runner').trim(),
  GH_TOKEN: (process.env.GH_TOKEN || '').trim(),
  /** Base URL de l'API d'administration Caddy (réseau Docker interne) */
  CADDY_ADMIN_URL: (process.env.CADDY_ADMIN_URL || 'http://caddy:2019').replace(/\/$/, ''),
  CADDY_CONTAINER_NAME: (process.env.CADDY_CONTAINER_NAME || 'caddy').trim(),
  /** Logs fichiers (tail) : même chemin que le volume caddy, monté en ro sur admin-api */
  CADDY_LOG_DIR: (process.env.CADDY_LOG_DIR || '/var/log/caddy').trim(),
  /** Volume data Caddy (certificats TLS) monté en ro — ex. /caddy-data */
  CADDY_DATA_DIR: (process.env.CADDY_DATA_DIR || '/caddy-data').trim(),
  /** Docker Registry privé (OCI Distribution API v2) */
  DOCKER_REGISTRY_URL: (process.env.DOCKER_REGISTRY_URL || '').trim().replace(/\/$/, ''),
  DOCKER_REGISTRY_USER: (process.env.DOCKER_REGISTRY_USER || '').trim(),
  DOCKER_REGISTRY_PASSWORD: (process.env.DOCKER_REGISTRY_PASSWORD || '').trim(),
  DOCKER_REGISTRY_LABEL: (process.env.DOCKER_REGISTRY_LABEL || 'DockerHub Graphandco').trim(),
  /** Alertes Telegram */
  TELEGRAM_BOT_TOKEN: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  TELEGRAM_CHAT_ID: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  /** Monitoring sites (ms) — défaut 5 min */
  SITE_MONITOR_INTERVAL_MS: parseInt(process.env.SITE_MONITOR_INTERVAL_MS || '300000', 10),
  SITE_CHECK_TIMEOUT_MS: parseInt(process.env.SITE_CHECK_TIMEOUT_MS || '8000', 10),
  SITE_SLOW_MS: parseInt(process.env.SITE_SLOW_MS || '700', 10),
  /** Échecs consécutifs avant alerte DOWN */
  SITE_ALERT_FAIL_THRESHOLD: parseInt(process.env.SITE_ALERT_FAIL_THRESHOLD || '2', 10),
  /** Alertes saturation VPS (%) */
  VPS_ALERT_CPU_PERCENT: parseInt(process.env.VPS_ALERT_CPU_PERCENT || '90', 10),
  VPS_ALERT_RAM_PERCENT: parseInt(process.env.VPS_ALERT_RAM_PERCENT || '90', 10),
  VPS_ALERT_DISK_PERCENT: parseInt(process.env.VPS_ALERT_DISK_PERCENT || '85', 10),
  /** Cycles consécutifs au-dessus du seuil avant alerte */
  VPS_ALERT_FAIL_THRESHOLD: parseInt(process.env.VPS_ALERT_FAIL_THRESHOLD || '2', 10),
  /** Marge de récupération sous le seuil (anti-flapping) */
  VPS_ALERT_RECOVER_MARGIN: parseInt(process.env.VPS_ALERT_RECOVER_MARGIN || '10', 10),
  /** Navigateur SQL lecture seule (dashboard_readonly) */
  SQL_MYSQL_HOST: process.env.SQL_MYSQL_HOST || process.env.MYSQL_HOST || 'mysql',
  SQL_MYSQL_PORT: parseInt(process.env.SQL_MYSQL_PORT || '3306', 10),
  SQL_MYSQL_USER: process.env.SQL_MYSQL_USER || '',
  SQL_MYSQL_PASSWORD: process.env.SQL_MYSQL_PASSWORD || '',
  SQL_POSTGRES_HOST: process.env.SQL_POSTGRES_HOST || 'postgres',
  SQL_POSTGRES_PORT: parseInt(process.env.SQL_POSTGRES_PORT || '5432', 10),
  SQL_POSTGRES_USER: process.env.SQL_POSTGRES_USER || '',
  SQL_POSTGRES_PASSWORD: process.env.SQL_POSTGRES_PASSWORD || '',
};

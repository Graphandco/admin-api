# admin-api — AGENTS.md

API Express : Docker, MySQL, monitoring, WordPress (WP-CLI), SeaweedFS, sécurité.

**Règle** : toute modif ici → entrée datée ci-dessous (et index racine si feature majeure). Voir `../AGENTS.md`.

---

## Journal

### 2026-08 — Mapping chemins hostfs / docker-stack
- **Agent** : `b817ba01-c8d0-4304-bd9a-88eb93346ee0`
- **Quoi** : support du raccourci `/home/graphandco/docker-stack` → `/var/www/docker-stack` dans la résolution compose ; montage projet pour env_file hors `/hostfs` seul.
- **Fichiers** : `lib/compose.js`, `docker-compose.yml`

### 2026-08 — WordPress plugins multisite + Pro
- **Agent** : `b817ba01-…`
- **Quoi** : liste plugins réseau ; exclusion des plugins Pro des alertes/compteurs ; détection `*-pro` / titre Pro.
- **Fichiers** : `lib/wp-plugins.js`, `lib/update-checks.js`, `routes/wordpress.js`

### 2026-08 — Monitoring sites (vitesse, seuil)
- **Agent** : `b817ba01-…`
- **Quoi** : colonne `monitor_speed` ; seuil lent global `siteSlowMs` ; alertes slow filtrées.
- **Fichiers** : `lib/site-monitor.js`, `lib/settings.js`, `lib/alerts.js`, `routes/sites.js`

### 2026-08 — Alertes overview
- **Agent** : `b817ba01-…`
- **Quoi** : `GET /api/alerts/overview` (sites / docker / VPS).
- **Fichiers** : `routes/alerts.js`, `lib/alerts.js`

### 2026-08/09 — SeaweedFS storage
- **Agent** : `b817ba01-…`
- **Quoi** : buckets `STORAGE_*` (public VPS, regis/6-myk/perso NAS) ; comptage objets ; health.
- **Fichiers** : `lib/seaweed-storage.js`, `lib/seaweedfs.js`, `routes/seaweedfs.js`

### 2026-08 — Apps CRUD
- **Agent** : `b817ba01-…`
- **Quoi** : table `apps` + routes CRUD.
- **Fichiers** : `lib/apps.js`, `routes/apps.js`

### 2026-09 — Panel-dev (start/stop admin-panel-dev)
- **Agent** : `b817ba01-…`
- **Quoi** : `GET/POST /api/panel-dev/status|start|stop`.
- **Fichiers** : `lib/panel-dev.js`, `routes/panel-dev.js`

### 2026-09 — VPS stats enrichies
- **Agent** : `b817ba01-…`
- **Quoi** : swap, thresholds, history summary / lastCollectedAt.
- **Fichiers** : `routes/system.js`, `lib/host-metrics.js`

### 2026-09-02 — Docker Volumes
- **Agent** : `b817ba01-…`
- **Quoi** : liste volumes + conteneurs attachés + bind mounts ; remove / prune.
- **Fichiers** : `lib/docker-volumes.js`, `routes/docker.js` (`/volumes*`)

### 2026-09-08 — Journal d’activité
- **Agent** : `b817ba01-…`
- **Quoi** : table `admin_actions` ; `logAction` sur mutations Docker/deploy/security/WP/clients/registry/settings/panel-dev ; `GET /api/activity` ; rétention ~90 j.
- **Fichiers** : `lib/activity-log.js`, `routes/activity.js`, instrumentation dans `routes/*.js`, `server.js`

### 2026-09-08 — Docker events → activité
- **Agent** : `b817ba01-…`
- **Quoi** : listener `docker events` (daemon) avec dédup vs actions panel + debounce restart.
- **Fichiers** : `lib/docker-events-activity.js`, `lib/activity-log.js` (suppress), `server.js`

### 2026-09-23 — WP-CLI en www-data
- **Agent** : `b817ba01-…`
- **Quoi** : `docker exec -u www-data` ; retrait `--allow-root` (fichiers plugins en www-data:www-data).
- **Fichiers** : `lib/wp-cli.js`

### 2026-09-23 — Retrait deploy-runner / GH deploy
- **Agent** : `b817ba01-…`
- **Quoi** : routes projets/status/runs GitHub + `DEPLOY_RUNNER_*` / `GH_TOKEN` / `deploy-projects.json` retirés ; conservé registry-sites + registry-redeploy.
- **Fichiers** : `routes/deploy.js`, `config.js`, `docker-compose.yml`, `Dockerfile`, `.env` (clés retirées)

### 2026-11-13 — Monitoring bucket WordPress migré
- **Agent** : session courante
- **Quoi** : ajout du bucket `wordpress` (médias du multisite WordPress) dans le monitoring SeaweedFS. Le bucket est privé (`private`), lu/écrit via l’identité S3 `wordpress` ; la lecture publique est assurée côté Caddy pour les URLs `/wp-content/uploads/sites/<id>`. Mise à jour du message de non-configuration.
- **Fichiers** : `lib/seaweed-storage.js`, `routes/seaweedfs.js`, `.env` (clés ajoutées hors Git)

---

## Points d’attention

- Socket Docker + `/hostfs` + `/hostproc` : ne pas casser les montages compose.
- `logAction` ne doit jamais faire échouer une route métier.
- Rebuild : `cd admin-api && docker compose build admin-api && docker compose up -d admin-api`

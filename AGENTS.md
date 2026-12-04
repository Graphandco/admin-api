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

### 2026-12-03 — Mises à jour Hub : conteneurs à image en ID brut (Watchtower)
- **Agent** : session courante
- **Quoi** : après un pré-pull Watchtower, l'ancienne image devient `<none>` et `docker ps` n'affiche plus qu'un ID (`69a3d706bb5b`, `sha256:…`) : `mysql-main`, `nextcloud`, `matomo` disparaissaient de `GET /updates`. `checkContainerImageUpdate` résout désormais le nom réel via `inspect.Config.Image` puis `getImage().inspect().RepoTags` (premier tag Docker Hub hors registry custom) ; repli explicite « Image sans tag, non vérifiable » si rien n'est trouvable. La route `/updates` garde les conteneurs dont `Image` est un ID brut pour laisser la résolution se faire.
- **Fichiers** : `lib/image-updates.js`, `routes/docker.js`

### 2026-12-03 — Hotfix MySQL 9.7 `caching_sha2_password` (prod cassée)
- **Agent** : session courante
- **Quoi** : ajout de `allowPublicKeyRetrieval: true` dans les options des deux pools MySQL (`mysql.createPool`). Après le passage de `mysql-main` en `mysql:9.7`, tous les comptes utilisent `caching_sha2_password` et `mysql_native_password` n'existe plus ; le pilote `mysql2` échouait avec « Server requested authentication using caching_sha2_password, which needs the server's RSA public key… », ce qui faisait échouer toutes les requêtes SQL de l'API et plantait le panel. Option acceptable ici : connexion interne au réseau Docker (pas de TLS), aucun secret ajouté, aucun autre changement (SSL, credentials, requêtes inchangés).
- **Fichiers** : `lib/db.js`, `lib/sql-browser.js`

### 2026-11-24 — Sessions actives réseau WordPress (GET /connexions)
- **Agent** : session courante
- **Quoi** : `GET /connexions` passe à la liste réseau des sessions actives WordPress. Le bloc PHP parcourt tous les sites du multisite (`get_sites`, limite 500) et le site principal (`get_main_site_id()`) est garanti présent dans la carte. Les utilisateurs sont chargés avec un `fields` ciblé (`ID`, `user_login`, `display_name`). Le fallback `blog_id` d’un token utilise `get_main_site_id()` au lieu de `1`. La boucle `get_sites` protège chaque `switch_to_blog` par un `try/finally` avec `restore_current_blog` pour éviter toute corruption du blog courant. En cas de `stdout` non JSON, la route logue le contenu brut via `console.error` mais conserve `success: true` avec `sessions_error`. La réponse expose `limit_users: 500` et `limit_sites: 500`, et `sessions_error` est toujours présent (`null` si pas d’erreur). Les champs de sortie restent `{ user, login, site_url, site_name }`. Limite de résultats portée à 50. Timeout `wpEvalPhp` porté de 45 000 ms à 90 000 ms. Les champs `super_admins` et `administrators` sont conservés.
- **Fichiers** : `routes/wordpress.js`

---

## Points d’attention

- Socket Docker + `/hostfs` + `/hostproc` : ne pas casser les montages compose.
- `logAction` ne doit jamais faire échouer une route métier.
- `GET /connexions` : le champ `administrators` contient `user_email` (demandé à WP-CLI) — ne pas l'afficher tel quel côté front (la carte « Connectés » n'affiche que `display_name`/`user_login`). Risque résiduel : timeout 90 s si le réseau multisite grossit fortement.
- Rebuild : `cd admin-api && docker compose build admin-api && docker compose up -d admin-api`

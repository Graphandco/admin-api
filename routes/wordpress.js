/**
 * Routes WordPress - infos multisite via WP-CLI
 */

const express = require('express');
const { wpCliExec, execInContainer, wpEvalPhp } = require('../lib/wp-cli');
const { validatePluginStatus, validateWpUrl } = require('../lib/validate');
const { listPluginsNetworkMerged, listPluginsOnContext } = require('../lib/wp-plugins');
const { logAction } = require('../lib/activity-log');

const router = express.Router();

/**
 * GET /sites - Liste tous les sites du multisite (avec nom via blogname)
 */
router.get('/sites', async (req, res) => {
  try {
    const { stdout, stderr, exitCode } = await wpCliExec(['site', 'list'], { format: 'json' });
    if (exitCode !== 0) {
      return res.status(500).json({
        success: false,
        error: 'Erreur WP-CLI',
        stderr: stderr || undefined,
        exitCode,
      });
    }
    let sites = [];
    try {
      sites = stdout ? JSON.parse(stdout) : [];
    } catch (e) {
      return res.status(500).json({
        success: false,
        error: 'Réponse WP-CLI invalide (JSON attendu)',
        raw: stdout,
      });
    }
    // Récupérer le nom de chaque site (wp option get blogname)
    const concurrency = 5;
    for (let i = 0; i < sites.length; i += concurrency) {
      const batch = sites.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (site) => {
          const { stdout, exitCode } = await wpCliExec(
            ['option', 'get', 'blogname'],
            { url: site.url, format: false }
          );
          site.site_name = exitCode === 0 && stdout ? stdout.trim() : null;
        })
      );
    }
    res.json({ success: true, count: sites.length, sites });
  } catch (err) {
    console.error('wp site list error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des sites',
      message: err.message,
    });
  }
});

/**
 * GET /info - Informations générales (version WP, multisite, siteurl)
 */
router.get('/info', async (req, res) => {
  try {
    const [coreInfo, optionRes, multisiteRes] = await Promise.all([
      wpCliExec(['core', 'version'], { format: false }),
      wpCliExec(['option', 'get', 'siteurl'], { format: false }),
      wpCliExec(['eval', "echo is_multisite() ? 'true' : 'false';"], {
        format: false,
      }),
    ]);
    const version = coreInfo.stdout?.trim() || null;
    const siteurl = optionRes.stdout?.trim() || null;
    const multisite = multisiteRes.stdout === 'true';
    res.json({
      success: true,
      version,
      siteurl,
      multisite,
    });
  } catch (err) {
    console.error('wp info error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des infos',
      message: err.message,
    });
  }
});

/**
 * GET /site-info - Infos d'un site (titre, logo, url) - ?url= obligatoire
 */
router.get('/site-info', async (req, res) => {
  try {
    const url = req.query.url;
    const urlCheck = validateWpUrl(url);
    if (!urlCheck.valid) {
      return res.status(400).json({ success: false, error: urlCheck.error || 'Paramètre url requis' });
    }
    const validatedUrl = url.trim();
    const [nameRes, taglineRes, sitesRes] = await Promise.all([
      wpCliExec(['option', 'get', 'blogname'], { url: validatedUrl, format: false }),
      wpCliExec(['option', 'get', 'blogdescription'], { url: validatedUrl, format: false }),
      wpCliExec(['site', 'list'], { format: 'json' }),
    ]);
    const site_name = nameRes.exitCode === 0 && nameRes.stdout ? nameRes.stdout.trim() : null;
    const tagline = taglineRes.exitCode === 0 && taglineRes.stdout ? taglineRes.stdout.trim() : null;
    // Icône du site (Réglages > Général > Icône du site) - wp option get + wp post list
    let logo_url = null;
    try {
      const iconRes = await wpCliExec(['option', 'get', 'site_icon'], { url: validatedUrl, format: false });
      if (iconRes.exitCode === 0 && iconRes.stdout) {
        const attachmentId = iconRes.stdout.trim();
        if (attachmentId && attachmentId !== '0') {
          const postRes = await wpCliExec(
            ['post', 'list', '--post_type=attachment', '--post__in=' + attachmentId, '--field=url'],
            { url: validatedUrl, format: false }
          );
          if (postRes.exitCode === 0 && postRes.stdout) {
            logo_url = postRes.stdout.trim() || null;
          }
        }
      }
    } catch {
      // ignore
    }
    res.json({
      success: true,
      site_name,
      tagline: tagline || null,
      url: validatedUrl,
      logo_url,
      admin_url: validatedUrl.replace(/\/?$/, '') + '/wp-admin',
    });
  } catch (err) {
    console.error('wp site-info error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des infos du site',
      message: err.message,
    });
  }
});

/**
 * GET /plugins - Liste unifiée des plugins (multisite)
 * Query:
 *   - network=1 (défaut) : agrège tous les sites (update / actif ≥ 1 site)
 *   - url= : contexte d’un seul site (legacy)
 *   - status= : filtre WP-CLI (uniquement avec url=)
 */
router.get('/plugins', async (req, res) => {
  try {
    const url = req.query.url;
    const status = req.query.status;
    const network =
      req.query.network === undefined ||
      req.query.network === '1' ||
      req.query.network === 'true';

    if (url) {
      const urlCheck = validateWpUrl(url);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error });
      }
      const statusCheck = validatePluginStatus(status);
      if (!statusCheck.valid) {
        return res.status(400).json({ success: false, error: statusCheck.error });
      }
      const args = [
        'plugin',
        'list',
        '--fields=name,title,status,version,update,update_version',
      ];
      if (status) args.push(`--status=${status.trim()}`);
      const { stdout, stderr, exitCode } = await wpCliExec(args, {
        url: url.trim(),
        timeout: 45000,
      });
      if (exitCode !== 0) {
        const errMsg = (stderr && stderr.trim()) || 'Erreur WP-CLI';
        console.error('wp plugin list failed', {
          url,
          exitCode,
          stderr: stderr?.slice(0, 500),
        });
        return res.status(500).json({
          success: false,
          error: errMsg,
          stderr: stderr || undefined,
          exitCode,
        });
      }
      let plugins = [];
      try {
        plugins = stdout ? JSON.parse(stdout) : [];
      } catch {
        return res.status(500).json({
          success: false,
          error: 'Réponse WP-CLI invalide (JSON attendu)',
        });
      }
      return res.json({ success: true, count: plugins.length, plugins });
    }

    if (!network) {
      const single = await listPluginsOnContext(null);
      if (!single.ok) {
        return res.status(500).json({ success: false, error: single.error });
      }
      return res.json({
        success: true,
        count: single.plugins.length,
        plugins: single.plugins,
      });
    }

    const { plugins, summary, errors } = await listPluginsNetworkMerged();
    res.json({
      success: true,
      count: plugins.length,
      plugins,
      summary,
      errors: errors.length ? errors : undefined,
    });
  } catch (err) {
    console.error('wp plugin list error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des plugins',
      message: err.message,
    });
  }
});

/**
 * POST /plugins/update - Mise à jour d'un plugin (wp plugin update <slug>)
 * Body: { plugin: string, url?: string }
 */
router.post('/plugins/update', async (req, res) => {
  try {
    const plugin = typeof req.body?.plugin === 'string' ? req.body.plugin.trim() : null;
    if (!plugin || !/^[a-z0-9\-_]+$/i.test(plugin)) {
      return res.status(400).json({ success: false, error: 'Paramètre plugin invalide (slug requis)' });
    }
    const url = req.body?.url && typeof req.body.url === 'string' ? req.body.url.trim() : null;
    if (url) {
      const urlCheck = validateWpUrl(url);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error });
      }
    }
    const { clearPluginUpdateCache } = require('../lib/wp-plugins');
    const args = ['plugin', 'update', plugin];
    const { stdout, stderr, exitCode } = await wpCliExec(args, {
      url: url || undefined,
      format: false,
      timeout: 120000,
    });
    if (exitCode !== 0) {
      const errMsg = (stderr && stderr.trim()) || 'Erreur WP-CLI';
      console.error('wp plugin update failed', { plugin, url, exitCode, stderr: stderr?.slice(0, 500) });
      await logAction({
        category: 'wordpress',
        action: 'plugin.update',
        status: 'error',
        target: plugin,
        summary: `Échec MAJ plugin « ${plugin} »`,
        detail: { url: url || null },
        error: errMsg,
      });
      return res.status(500).json({
        success: false,
        error: errMsg,
        stderr: stderr || undefined,
        exitCode,
      });
    }
    await clearPluginUpdateCache();
    await logAction({
      category: 'wordpress',
      action: 'plugin.update',
      target: plugin,
      summary: `Plugin « ${plugin} » mis à jour`,
      detail: { url: url || null },
    });
    res.json({ success: true, message: `Plugin ${plugin} mis à jour`, stdout: stdout || undefined });
  } catch (err) {
    console.error('wp plugin update error:', err.message);
    await logAction({
      category: 'wordpress',
      action: 'plugin.update',
      status: 'error',
      target: String(req.body?.plugin || ''),
      summary: 'Échec mise à jour plugin',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la mise à jour du plugin',
    });
  }
});

/**
 * GET /recent-changes - dernières modifications sur tout le multisite
 */
router.get('/recent-changes', async (req, res) => {
  try {
    const php = `<?php
$items = array();
$sites = is_multisite()
  ? get_sites(array('number' => 500))
  : array((object) array('blog_id' => get_current_blog_id()));

foreach ($sites as $site) {
  $bid = (int) $site->blog_id;
  if (is_multisite()) switch_to_blog($bid);
  $site_url = get_site_url($bid);
  $site_name = get_bloginfo('name') ?: $site_url;
  $q = new WP_Query(array(
    'post_type' => array('post', 'page'),
    'post_status' => array('publish', 'draft', 'private', 'pending'),
    'posts_per_page' => 5,
    'orderby' => 'modified',
    'order' => 'DESC',
    'ignore_sticky_posts' => true,
    'no_found_rows' => true,
  ));
  foreach ($q->posts as $p) {
    $author = get_userdata($p->post_author);
    $items[] = array(
      'blog_id' => $bid,
      'site_url' => $site_url,
      'site_name' => $site_name,
      'title' => get_the_title($p),
      'modified' => get_post_modified_time('c', true, $p),
      'type' => $p->post_type,
      'url' => get_permalink($p),
      'author' => $author ? ($author->display_name ?: $author->user_login) : null,
      'status' => $p->post_status,
    );
  }
  wp_reset_postdata();
  if (is_multisite()) restore_current_blog();
}

usort($items, function ($a, $b) {
  return strcmp($b['modified'], $a['modified']);
});
echo json_encode(array_slice($items, 0, 12));
`;
    const { stdout, stderr, exitCode } = await wpEvalPhp(php, {
      timeout: 60000,
    });
    if (exitCode !== 0) {
      return res.status(500).json({
        success: false,
        error: (stderr && stderr.trim()) || 'Erreur modifications récentes',
      });
    }
    let changes = [];
    try {
      changes = stdout ? JSON.parse(stdout) : [];
      if (!Array.isArray(changes)) changes = [];
    } catch {
      return res.status(500).json({
        success: false,
        error: 'Réponse modifications invalide',
      });
    }
    res.json({ success: true, count: changes.length, changes });
  } catch (err) {
    console.error('wp recent-changes error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des modifications récentes',
      message: err.message,
    });
  }
});

/**
 * GET /connexions - sessions backoffice + super-admins
 */
router.get('/connexions', async (req, res) => {
  try {
    const php = `<?php
$results = [];
$site_map = [];
$main_site_id = is_multisite() ? get_main_site_id() : 1;

if (is_multisite()) {
  // Toujours inclure le site principal, m\u00eame s'il n'est pas dans les 500 premiers retourn\u00e9s
  $main_details = get_blog_details($main_site_id);
  $site_map[$main_site_id] = [
    'url' => $main_details ? $main_details->siteurl : get_site_url($main_site_id),
    'name' => ($main_details && $main_details->blogname) ? $main_details->blogname : ($main_details ? $main_details->siteurl : get_site_url($main_site_id)),
  ];
  foreach (get_sites(['number' => 500]) as $site) {
    $bid = (int) $site->blog_id;
    try {
      switch_to_blog($bid);
      $details = get_blog_details($bid);
      $site_map[$bid] = [
        'url' => $details ? $details->siteurl : get_site_url($bid),
        'name' => ($details && $details->blogname) ? $details->blogname : ($details ? $details->siteurl : get_site_url($bid)),
      ];
    } finally {
      restore_current_blog();
    }
  }
} else {
  $site_map[$main_site_id] = ['url' => home_url(), 'name' => get_bloginfo('name') ?: home_url()];
}

foreach (get_users(['number' => 500, 'fields' => ['ID', 'user_login', 'display_name'], 'blog_id' => 0]) as $user) {
  $tokens = WP_Session_Tokens::get_instance($user->ID);
  if (!$tokens) continue;
  foreach ($tokens->get_all() as $s) {
    if (empty($s['login'])) continue;
    $bid = isset($s['blog_id']) ? (int) $s['blog_id'] : $main_site_id;
    $site = $site_map[$bid] ?? null;
    $results[] = [
      'user' => $user->display_name ?: $user->user_login,
      'login' => gmdate('c', $s['login']),
      'site_url' => $site ? $site['url'] : null,
      'site_name' => $site ? $site['name'] : null,
    ];
  }
}

usort($results, function ($a, $b) { return strcmp($b['login'], $a['login']); });
echo json_encode(array_slice($results, 0, 50));
`;

    const [sessionsRes, superRes, adminsRes] = await Promise.all([
      wpEvalPhp(php, { timeout: 90000 }),
      wpCliExec(['super-admin', 'list'], { format: false, timeout: 20000 }),
      wpCliExec(
        ['user', 'list', '--role=administrator', '--fields=ID,user_login,display_name,user_email'],
        { format: 'json', timeout: 30000 },
      ),
    ]);

    const limit_users = 500;
    const limit_sites = 500;
    let connexions = [];
    let sessionsError = null;
    if (sessionsRes.exitCode !== 0) {
      sessionsError =
        (sessionsRes.stderr && sessionsRes.stderr.trim()) ||
        'Impossible de lire les sessions';
    } else if (!sessionsRes.stdout) {
      connexions = [];
    } else {
      try {
        connexions = JSON.parse(sessionsRes.stdout);
        if (!Array.isArray(connexions)) {
          connexions = [];
          sessionsError = 'Réponse sessions invalide';
        }
      } catch {
        connexions = [];
        sessionsError = 'Réponse sessions invalide';
        console.error('GET /connexions: stdout non JSON', sessionsRes.stdout.slice(0, 2000));
      }
    }

    let superAdmins = [];
    if (superRes.exitCode === 0 && superRes.stdout) {
      superAdmins = superRes.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    }

    let administrators = [];
    if (adminsRes.exitCode === 0 && adminsRes.stdout) {
      try {
        administrators = JSON.parse(adminsRes.stdout) || [];
      } catch {
        administrators = [];
      }
    }

    res.json({
      success: true,
      count: connexions.length,
      limit_users,
      limit_sites,
      connexions,
      super_admins: superAdmins,
      administrators,
      sessions_error: sessionsError === null ? null : sessionsError,
    });
  } catch (err) {
    console.error('wp connexions error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des accès',
      message: err.message,
    });
  }
});

/**
 * GET /site-stats - Statistiques par type de contenu + espace disque
 * ?url= optionnel : site ciblé ; absent = agrégat tout le multisite
 */
router.get('/site-stats', async (req, res) => {
  try {
    const urlParam = req.query.url || null;
    if (urlParam) {
      const urlCheck = validateWpUrl(urlParam);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error });
      }
    }
    const url = urlParam ? urlParam.trim() : null;

    // 1. Post types avec comptage
    let postTypes = [];
    if (url) {
      // Un seul site
      const { stdout, exitCode } = await wpCliExec(
        ['post-type', 'list', '--fields=name,label,count'],
        { url, format: 'json' }
      );
      if (exitCode !== 0) {
        return res.status(500).json({ success: false, error: 'Erreur post-type list' });
      }
      try {
        postTypes = stdout ? JSON.parse(stdout) : [];
      } catch {
        postTypes = [];
      }
    } else {
      // Agrégat multisite : récupérer sites, puis comptes par site
      const sitesRes = await wpCliExec(['site', 'list'], { format: 'json' });
      if (sitesRes.exitCode !== 0) {
        return res.status(500).json({ success: false, error: 'Erreur liste des sites' });
      }
      let sites = [];
      try {
        sites = sitesRes.stdout ? JSON.parse(sitesRes.stdout) : [];
      } catch {
        sites = [];
      }
      const countsByName = {};
      const labelsByName = {};
      const concurrency = 3;
      for (let i = 0; i < sites.length; i += concurrency) {
        const batch = sites.slice(i, i + concurrency);
        const batchRes = await Promise.all(
          batch.map(async (site) => {
            const { stdout, exitCode } = await wpCliExec(
              ['post-type', 'list', '--fields=name,label,count'],
              { url: site.url, format: 'json' }
            );
            if (exitCode !== 0) return [];
            try {
              return stdout ? JSON.parse(stdout) : [];
            } catch {
              return [];
            }
          })
        );
        for (const list of batchRes) {
          for (const pt of list) {
            const n = pt.name || pt.slug;
            const c = parseInt(pt.count, 10) || 0;
            countsByName[n] = (countsByName[n] || 0) + c;
            if (pt.label) labelsByName[n] = pt.label;
          }
        }
      }
      postTypes = Object.entries(countsByName).map(([name, count]) => ({
        name,
        label: labelsByName[name] || name,
        count: String(count),
      }));
    }

    // Filtrer les types internes + ceux avec 0 élément
    const skip = new Set(['revision', 'nav_menu_item', 'custom_css', 'customize_changeset', 'oembed_cache', 'user_request', 'wp_block', 'acf-field', 'acf-field-group']);
    const contentTypes = postTypes
      .filter((pt) => pt.name && !skip.has(pt.name) && (parseInt(pt.count, 10) || 0) >= 1)
      .sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));

    // 2. Espace disque
    let diskUsed = null;
    if (url) {
      // Trouver blog_id pour le chemin uploads
      const sitesRes = await wpCliExec(['site', 'list'], { format: 'json' });
      let sites = [];
      try {
        sites = sitesRes.stdout ? JSON.parse(sitesRes.stdout) : [];
      } catch {}
      const site = sites.find((s) => s.url === url);
      const blogId = site ? String(site.blog_id) : null;
      let path;
      if (blogId === '1') {
        path = '/var/www/html/wp-content/uploads';
      } else if (blogId) {
        path = `/var/www/html/wp-content/uploads/sites/${blogId}`;
      } else {
        path = '/var/www/html/wp-content';
      }
      const duRes = await execInContainer(`du -sh ${path} 2>/dev/null`);
      if (duRes.exitCode === 0 && duRes.stdout) {
        diskUsed = duRes.stdout.split(/\s+/)[0] || null;
      }
    } else {
      const duRes = await execInContainer('du -sh /var/www/html/wp-content 2>/dev/null');
      if (duRes.exitCode === 0 && duRes.stdout) {
        diskUsed = duRes.stdout.split(/\s+/)[0] || null;
      }
    }

    res.json({
      success: true,
      content_types: contentTypes,
      disk_used: diskUsed,
    });
  } catch (err) {
    console.error('wp site-stats error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des statistiques',
      message: err.message,
    });
  }
});

module.exports = router;

/**
 * Liste unifiée plugins multisite.
 * 1) Eval PHP : inventaire + sites actifs (rapide)
 * 2) WP-CLI léger en parallèle : flags update (premium inclus)
 * Must-use / drop-ins exclus (fichiers système).
 */
const { wpEvalPhp, wpCliExec } = require('./wp-cli');

const INVENTORY_PHP = `<?php
if (!function_exists('get_plugins')) {
  require_once ABSPATH . 'wp-admin/includes/plugin.php';
}

$all = get_plugins();
$updates = get_site_transient('update_plugins');
$network_active = array_keys((array) get_site_option('active_sitewide_plugins', array()));
$by = array();

foreach ($all as $file => $data) {
  $slug = dirname($file);
  if ($slug === '.' || $slug === '') {
    $slug = basename($file, '.php');
  }
  $row = array(
    'name' => $slug,
    'file' => $file,
    'title' => isset($data['Name']) ? $data['Name'] : $slug,
    'version' => isset($data['Version']) ? $data['Version'] : null,
    'status' => 'inactive',
    'update' => 'none',
    'update_version' => null,
    'active' => false,
    'active_count' => 0,
    'active_sites' => array(),
  );
  if (is_object($updates) && !empty($updates->response[$file]->new_version)) {
    $row['update'] = 'available';
    $row['update_version'] = $updates->response[$file]->new_version;
  }
  if (in_array($file, $network_active, true)) {
    $row['active'] = true;
    $row['status'] = 'active';
  }
  $by[$file] = $row;
}

$site_urls = array();
if (is_multisite()) {
  foreach (get_sites(array('number' => 500)) as $site) {
    $bid = (int) $site->blog_id;
    switch_to_blog($bid);
    $url = untrailingslashit(get_site_url($bid));
    $name = get_bloginfo('name') ?: $url;
    $site_urls[] = $url . '/';
    foreach ((array) get_option('active_plugins', array()) as $file) {
      if (!isset($by[$file])) continue;
      $by[$file]['active'] = true;
      $by[$file]['status'] = 'active';
      $exists = false;
      foreach ($by[$file]['active_sites'] as $s) {
        if ($s['url'] === $url || $s['url'] === $url . '/') { $exists = true; break; }
      }
      if (!$exists) {
        $by[$file]['active_sites'][] = array('url' => $url . '/', 'name' => $name);
      }
    }
    restore_current_blog();
  }
} else {
  $url = untrailingslashit(home_url());
  $name = get_bloginfo('name') ?: $url;
  $site_urls[] = $url . '/';
  foreach ((array) get_option('active_plugins', array()) as $file) {
    if (!isset($by[$file])) continue;
    $by[$file]['active'] = true;
    $by[$file]['status'] = 'active';
    $by[$file]['active_sites'][] = array('url' => $url . '/', 'name' => $name);
  }
}

$plugins = array_values($by);
foreach ($plugins as &$p) {
  $p['active_count'] = count($p['active_sites']);
}
unset($p);

echo json_encode(array(
  'plugins' => $plugins,
  'site_urls' => array_values(array_unique($site_urls)),
));
`;

function parseJson(stdout) {
  try {
    return stdout ? JSON.parse(stdout) : null;
  } catch {
    return null;
  }
}

/** Extensions premium (slug *-pro) : MAJ visibles mais pas d’alerte ni update WP-CLI. */
function isProPlugin(plugin) {
  const slug = String(plugin?.name || '').toLowerCase();
  if (slug.endsWith('-pro')) return true;
  const title = String(plugin?.title || '');
  return /\bPRO\b$/.test(title) || /\bPro$/.test(title);
}

function hasPluginUpdate(plugin) {
  return plugin?.update === 'available';
}

async function fetchUpdateFlags(url) {
  const { stdout, exitCode } = await wpCliExec(
    ['plugin', 'list', '--fields=name,update,update_version'],
    { url: url || undefined, timeout: 40000 },
  );
  if (exitCode !== 0) return [];
  const list = parseJson(stdout);
  return Array.isArray(list) ? list : [];
}

/**
 * @returns {Promise<{
 *   plugins: Array<object>,
 *   summary: { total: number, active: number, updates: number },
 *   errors: Array
 * }>}
 */
async function listPluginsNetworkMerged() {
  const inv = await wpEvalPhp(INVENTORY_PHP, { timeout: 45000 });
  if (inv.exitCode !== 0) {
    throw new Error(
      (inv.stderr && inv.stderr.trim()) || 'Erreur inventaire plugins',
    );
  }
  const parsed = parseJson(inv.stdout);
  if (!parsed?.plugins || !Array.isArray(parsed.plugins)) {
    throw new Error('Réponse inventaire plugins invalide');
  }

  const byName = new Map();
  for (const p of parsed.plugins) {
    byName.set(p.name, {
      name: p.name,
      title: p.title,
      version: p.version,
      status: p.status,
      update: p.update || 'none',
      update_version: p.update_version || null,
      active: !!p.active,
      active_count: p.active_count || 0,
      active_sites: p.active_sites || [],
    });
  }

  // Flags update (y compris plugins premium) — parallèle, léger
  const urls = [null, ...(parsed.site_urls || [])];
  const errors = [];
  const concurrency = 6;
  for (let i = 0; i < urls.length; i += concurrency) {
    const batch = urls.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (url) => {
        try {
          return { url, list: await fetchUpdateFlags(url) };
        } catch (err) {
          errors.push({ url, error: err.message });
          return { url, list: [] };
        }
      }),
    );
    for (const { list } of results) {
      for (const u of list) {
        if (!u?.name || u.update !== 'available') continue;
        const row = byName.get(u.name);
        if (!row) continue;
        row.update = 'available';
        if (u.update_version) row.update_version = u.update_version;
      }
    }
  }

  const plugins = Array.from(byName.values()).map((p) => ({
    ...p,
    is_pro: isProPlugin(p),
  }));
  plugins.sort((a, b) =>
    (a.title || a.name).localeCompare(b.title || b.name, 'fr'),
  );

  const withUpdates = plugins.filter(hasPluginUpdate);
  const summary = {
    total: plugins.length,
    active: plugins.filter((p) => p.active).length,
    updates: withUpdates.length,
    actionable_updates: withUpdates.filter((p) => !p.is_pro).length,
  };

  return { plugins, summary, errors };
}

async function listPluginsOnContext(url) {
  const { stdout, stderr, exitCode } = await wpCliExec(
    [
      'plugin',
      'list',
      '--fields=name,title,status,version,update,update_version',
    ],
    { url: url || undefined, timeout: 45000 },
  );
  if (exitCode !== 0) {
    return {
      ok: false,
      error: (stderr && stderr.trim()) || 'Erreur WP-CLI plugin list',
      plugins: [],
    };
  }
  const plugins = parseJson(stdout);
  if (!Array.isArray(plugins)) {
    return { ok: false, error: 'Réponse WP-CLI invalide', plugins: [] };
  }
  return {
    ok: true,
    plugins: plugins.map((p) => ({ ...p, is_pro: isProPlugin(p) })),
  };
}

async function clearPluginUpdateCache() {
  await wpEvalPhp(
    `<?php
delete_site_transient('update_plugins');
delete_transient('update_plugins');
echo 'ok';
`,
    { timeout: 15000 },
  );
}

module.exports = {
  isProPlugin,
  hasPluginUpdate,
  listPluginsNetworkMerged,
  listPluginsOnContext,
  clearPluginUpdateCache,
};

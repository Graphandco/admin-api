/**
 * Routes Docker Registry (OCI Distribution API v2)
 * DOCKER_REGISTRY_URL / USER / PASSWORD dans .env
 */
const express = require('express');
const {
  DOCKER_REGISTRY_URL,
  DOCKER_REGISTRY_USER,
  DOCKER_REGISTRY_PASSWORD,
  DOCKER_REGISTRY_LABEL,
} = require('../config');
const { logAction } = require('../lib/activity-log');

const router = express.Router();

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/json',
].join(', ');

function registryConfigured() {
  return Boolean(DOCKER_REGISTRY_URL && DOCKER_REGISTRY_USER && DOCKER_REGISTRY_PASSWORD);
}

function authHeader() {
  const token = Buffer.from(
    `${DOCKER_REGISTRY_USER}:${DOCKER_REGISTRY_PASSWORD}`,
    'utf8',
  ).toString('base64');
  return `Basic ${token}`;
}

function registryBase() {
  return DOCKER_REGISTRY_URL.replace(/\/$/, '');
}

async function registryFetch(path, options = {}) {
  if (!registryConfigured()) {
    const err = new Error(
      'Registry non configuré (DOCKER_REGISTRY_URL / USER / PASSWORD)',
    );
    err.status = 503;
    throw err;
  }
  const url = `${registryBase()}${path.startsWith('/') ? path : `/${path}`}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: authHeader(),
      Accept: options.accept || 'application/json',
      ...options.headers,
    },
  });
  return res;
}

/** Paginate catalog / tags list via Link header or last= query */
async function fetchAllRepositories() {
  const repos = [];
  let path = '/_catalog?n=100';
  while (path) {
    const res = await registryFetch(path);
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`Registry catalog ${res.status}: ${body || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    repos.push(...(data.repositories || []));
    const link = res.headers.get('link') || res.headers.get('Link');
    path = parseNextLink(link);
  }
  return repos;
}

async function fetchTags(name) {
  const encoded = name
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
  const tags = [];
  let path = `/${encoded}/tags/list?n=100`;
  while (path) {
    const res = await registryFetch(path);
    if (res.status === 404) return [];
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`Registry tags ${res.status}: ${body || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    tags.push(...(data.tags || []));
    const link = res.headers.get('link') || res.headers.get('Link');
    path = parseNextLink(link);
  }
  return tags.sort((a, b) => a.localeCompare(b));
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  // <https://host/v2/_catalog?n=100&last=foo>; rel="next"
  const match = linkHeader.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
  if (!match) return null;
  try {
    const url = new URL(match[1]);
    // Keep path after /v2
    const idx = url.pathname.indexOf('/v2');
    const afterV2 = idx >= 0 ? url.pathname.slice(idx + 3) : url.pathname;
    return `${afterV2}${url.search}`;
  } catch {
    // Relative URL like /v2/_catalog?n=100&last=foo
    const rel = match[1];
    const idx = rel.indexOf('/v2');
    if (idx >= 0) return rel.slice(idx + 3);
    return rel.startsWith('/') ? rel : `/${rel}`;
  }
}

function encodeRepo(name) {
  return name
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
}

function pullHost() {
  const fromEnv = (process.env.DOCKER_REGISTRY_PULL_HOST || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  const url = DOCKER_REGISTRY_URL || '';
  // Internal Docker DNS (dockerhub:5000) → public pull host
  if (/\/\/dockerhub(?::\d+)?(\/|$)/i.test(url) || /dockerhub\.graphandco\.com/i.test(url)) {
    return 'dockerhub.graphandco.com';
  }
  return (
    url
      .replace(/^https?:\/\//, '')
      .replace(/\/v2\/?$/, '')
      .replace(/:\d+$/, '') || 'dockerhub.graphandco.com'
  );
}

function sumImageManifestSize(manifest) {
  let size = 0;
  if (manifest?.config?.size) size += manifest.config.size;
  for (const layer of manifest?.layers || []) {
    size += layer.size || 0;
  }
  return size;
}

async function fetchBlobJson(repository, digest) {
  const res = await registryFetch(
    `/${encodeRepo(repository)}/blobs/${encodeURIComponent(digest)}`,
    { accept: 'application/json' },
  );
  if (!res.ok) return null;
  return res.json();
}

/**
 * Métadonnées tag pour la liste (taille compressée réelle, arch, date…).
 * GET manifeste + config blob si besoin.
 */
async function fetchTagMeta(name, tag, { withDetails = false } = {}) {
  const encoded = encodeRepo(name);
  const ref = encodeURIComponent(tag);
  const res = await registryFetch(`/${encoded}/manifests/${ref}`, {
    method: 'GET',
    accept: MANIFEST_ACCEPT,
  });
  if (!res.ok) {
    return {
      name: tag,
      digest: null,
      size: null,
      mediaType: null,
      architecture: null,
      os: null,
      created: null,
      layerCount: null,
    };
  }

  const digest =
    res.headers.get('docker-content-digest') ||
    res.headers.get('Docker-Content-Digest') ||
    null;
  const mediaType =
    res.headers.get('content-type') || res.headers.get('Content-Type') || null;
  let manifest;
  try {
    manifest = await res.json();
  } catch {
    return {
      name: tag,
      digest,
      size: null,
      mediaType,
      architecture: null,
      os: null,
      created: null,
      layerCount: null,
    };
  }

  // Manifest list / OCI index (multi-arch)
  if (Array.isArray(manifest.manifests)) {
    const platforms = manifest.manifests.map((m) => ({
      digest: m.digest || null,
      size: m.size ?? null,
      architecture: m.platform?.architecture || null,
      os: m.platform?.os || null,
      variant: m.platform?.variant || null,
    }));
    const preferred =
      platforms.find(
        (p) =>
          p.os === 'linux' &&
          (p.architecture === 'amd64' || p.architecture === 'arm64'),
      ) || platforms[0];

    let size = null;
    let created = null;
    let layerCount = null;
    let architecture = preferred?.architecture || null;
    let os = preferred?.os || null;
    let layers;
    let history;
    let childDigest = preferred?.digest || null;

    if (preferred?.digest) {
      const child = await fetchTagMetaByDigest(name, preferred.digest, {
        withDetails,
      });
      size = child.size;
      created = child.created;
      layerCount = child.layerCount;
      architecture = child.architecture || architecture;
      os = child.os || os;
      if (withDetails) {
        layers = child.layers;
        history = child.history;
      }
    } else {
      size = platforms.reduce((s, p) => s + (p.size || 0), 0) || null;
    }

    const base = {
      name: tag,
      digest,
      size,
      mediaType,
      architecture,
      os,
      created,
      layerCount,
      isIndex: true,
      platforms,
      pullCommand: `docker pull ${pullHost()}/${name}:${tag}`,
      childDigest,
    };
    if (withDetails) {
      base.layers = layers || [];
      base.history = history || [];
    }
    return base;
  }

  // Image manifest v2 / OCI
  const size = sumImageManifestSize(manifest);
  const layers = (manifest.layers || []).map((l, index) => ({
    index,
    digest: l.digest || null,
    size: l.size ?? null,
    mediaType: l.mediaType || null,
  }));

  let architecture = null;
  let os = null;
  let created = null;
  let history = [];
  let configDigest = manifest.config?.digest || null;

  if (configDigest) {
    const config = await fetchBlobJson(name, configDigest);
    if (config) {
      architecture = config.architecture || null;
      os = config.os || null;
      created = config.created || null;
      if (withDetails && Array.isArray(config.history)) {
        history = config.history.map((h, index) => ({
          index,
          created: h.created || null,
          createdBy: h.created_by || h.createdBy || null,
          emptyLayer: Boolean(h.empty_layer),
          comment: h.comment || null,
        }));
      }
    }
  }

  const result = {
    name: tag,
    digest,
    size: size || null,
    mediaType,
    architecture,
    os,
    created,
    layerCount: layers.length,
    isIndex: false,
    pullCommand: `docker pull ${pullHost()}/${name}:${tag}`,
  };

  if (withDetails) {
    result.layers = layers;
    result.history = history;
    result.configDigest = configDigest;
  }

  return result;
}

async function fetchTagMetaByDigest(name, digest, opts = {}) {
  // Reuse path with digest as reference
  const fakeTag = digest; // manifests API accepts digest as reference
  return fetchTagMeta(name, fakeTag, opts);
}

/** GET /api/registry — statut + catalogue enrichi */
router.get('/', async (_req, res) => {
  if (!registryConfigured()) {
    return res.status(503).json({
      success: false,
      online: false,
      error: 'Registry non configuré (DOCKER_REGISTRY_URL / USER / PASSWORD)',
      label: DOCKER_REGISTRY_LABEL,
    });
  }

  try {
    const ping = await registryFetch('/');
    if (!ping.ok) {
      const body = await ping.text();
      return res.status(502).json({
        success: false,
        online: false,
        error: `Registry inaccessible (${ping.status}): ${body || ping.statusText}`,
        label: DOCKER_REGISTRY_LABEL,
        url: DOCKER_REGISTRY_URL,
      });
    }

    const names = await fetchAllRepositories();
    const repositories = [];
    let tagCount = 0;

    for (const name of names) {
      const tagNames = await fetchTags(name);
      tagCount += tagNames.length;
      const tags = [];
      for (const tag of tagNames) {
        tags.push(await fetchTagMeta(name, tag));
      }
      repositories.push({ name, tags });
    }

    repositories.sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      success: true,
      online: true,
      label: DOCKER_REGISTRY_LABEL,
      url: DOCKER_REGISTRY_URL,
      host: pullHost(),
      pullHost: pullHost(),
      repositoryCount: repositories.length,
      tagCount,
      repositories,
    });
  } catch (err) {
    console.error('registry overview:', err.message);
    res.status(err.status && err.status < 500 ? err.status : 502).json({
      success: false,
      online: false,
      error: err.message,
      label: DOCKER_REGISTRY_LABEL,
      url: DOCKER_REGISTRY_URL,
    });
  }
});

/**
 * GET /api/registry/tag?repository=&tag=
 * Détail complet d'un tag (layers, history, taille compressée…).
 */
router.get('/tag', async (req, res) => {
  try {
    const repository = String(req.query.repository || '').trim();
    const tag = String(req.query.tag || '').trim();
    if (!repository || !tag) {
      return res.status(400).json({
        success: false,
        error: 'Paramètres repository et tag requis',
      });
    }
    const detail = await fetchTagMeta(repository, tag, { withDetails: true });
    if (!detail.digest) {
      return res.status(404).json({
        success: false,
        error: 'Tag introuvable',
      });
    }
    res.json({
      success: true,
      repository,
      tag: detail,
    });
  } catch (err) {
    console.error('registry tag detail:', err.message);
    res.status(err.status && err.status < 500 ? err.status : 502).json({
      success: false,
      error: err.message || 'Erreur lors du chargement du tag',
    });
  }
});

/**
 * DELETE /api/registry/manifest
 * Body: { repository, digest, tag? }
 * Supprime le manifeste par digest (retire tous les tags pointant vers ce digest).
 */
router.delete('/manifest', async (req, res) => {
  try {
    const repository = String(req.body?.repository || '').trim();
    let digest = String(req.body?.digest || '').trim();
    const tag = req.body?.tag ? String(req.body.tag).trim() : null;

    if (!repository || !digest) {
      return res.status(400).json({
        success: false,
        error: 'repository et digest sont requis',
      });
    }
    if (!digest.startsWith('sha256:')) {
      digest = `sha256:${digest}`;
    }
    if (!/^sha256:[a-f0-9]{64}$/i.test(digest)) {
      return res.status(400).json({
        success: false,
        error: 'Digest invalide (attendu sha256:…)',
      });
    }

    // Tags du même repo partageant ce digest (pour info UI)
    const tagNames = await fetchTags(repository);
    const affectedTags = [];
    for (const t of tagNames) {
      const meta = await fetchTagMeta(repository, t);
      if (meta.digest === digest) affectedTags.push(t);
    }

    const encoded = repository
      .split('/')
      .map((p) => encodeURIComponent(p))
      .join('/');
    const del = await registryFetch(
      `/${encoded}/manifests/${encodeURIComponent(digest)}`,
      { method: 'DELETE', accept: MANIFEST_ACCEPT },
    );

    if (!del.ok && del.status !== 202) {
      const body = await del.text();
      return res.status(del.status >= 400 ? del.status : 502).json({
        success: false,
        error: `Suppression échouée (${del.status}): ${body || del.statusText}`,
        affectedTags,
      });
    }

    res.json({
      success: true,
      repository,
      digest,
      tag,
      affectedTags:
        affectedTags.length > 0
          ? affectedTags
          : tag
            ? [tag]
            : [],
    });
    await logAction({
      category: 'registry',
      action: 'manifest.delete',
      target: `${repository}${tag ? `:${tag}` : ''}`,
      summary: `Manifeste registry supprimé « ${repository} »`,
      detail: {
        digest: digest.slice(0, 19) + '…',
        affectedTags:
          affectedTags.length > 0 ? affectedTags : tag ? [tag] : [],
      },
    });
  } catch (err) {
    console.error('registry delete:', err.message);
    await logAction({
      category: 'registry',
      action: 'manifest.delete',
      status: 'error',
      target: String(req.body?.repository || ''),
      summary: 'Échec suppression manifeste registry',
      error: err.message,
    });
    res.status(err.status && err.status < 500 ? err.status : 502).json({
      success: false,
      error: err.message || 'Erreur lors de la suppression',
    });
  }
});

const REGISTRY_CONTAINER = process.env.DOCKER_REGISTRY_CONTAINER || 'dockerhub';
const REGISTRY_GC_CONFIG =
  process.env.DOCKER_REGISTRY_GC_CONFIG || '/etc/docker/registry/config.yml';

/**
 * POST /api/registry/gc
 * Body: { dryRun?: boolean }
 * Lance le garbage collector dans le conteneur registry.
 */
router.post('/gc', async (req, res) => {
  try {
    const dryRun = Boolean(req.body?.dryRun);
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execAsync = promisify(exec);
    const dryFlag = dryRun ? ' --dry-run' : '';
    const cmd = `docker exec ${JSON.stringify(REGISTRY_CONTAINER)} registry garbage-collect${dryFlag} ${JSON.stringify(REGISTRY_GC_CONFIG)}`;
    const { stdout, stderr } = await execAsync(cmd, {
      timeout: 300000,
      maxBuffer: 4 * 1024 * 1024,
    });
    res.json({
      success: true,
      dryRun,
      output: [stdout, stderr].filter(Boolean).join('\n').trim(),
    });
    await logAction({
      category: 'registry',
      action: dryRun ? 'gc.dry_run' : 'gc.run',
      target: REGISTRY_CONTAINER,
      summary: dryRun
        ? 'Garbage collect registry (dry-run)'
        : 'Garbage collect registry exécuté',
    });
  } catch (err) {
    console.error('registry gc:', err.message);
    const detail = [err.message, err.stderr, err.stdout].filter(Boolean).join(' — ');
    await logAction({
      category: 'registry',
      action: 'gc.run',
      status: 'error',
      summary: 'Échec garbage collect registry',
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du garbage collect',
    });
  }
});

module.exports = router;

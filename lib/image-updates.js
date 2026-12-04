/**
 * Détection de mises à jour — images Docker Hub (library/* et org/image).
 * Ex. mysql:9.7, vaultwarden/server:latest — pas le registry custom.
 * Résout aussi une version « humaine » (labels OCI / env / tags Hub).
 */
const { isCustomRegistryImage, parseImageRef } = require('./registry-host');

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/json',
].join(', ');

const HUB_REGISTRY = 'registry-1.docker.io';
const HUB_AUTH = 'https://auth.docker.io/token';
const HUB_WEB_API = 'https://hub.docker.com/v2';

function normalizeDigest(d) {
  if (!d) return null;
  const s = String(d).trim();
  if (!s) return null;
  return s.startsWith('sha256:') ? s : `sha256:${s}`;
}

function shortDigest(d) {
  const n = normalizeDigest(d);
  if (!n) return null;
  return n.replace(/^sha256:/, '').slice(0, 12);
}

/** Tag qui ressemble déjà à une version (6.7.2, 9.7, v1.2.3…) */
function isVersionLikeTag(tag) {
  if (!tag || typeof tag !== 'string') return false;
  const t = tag.trim();
  if (!t || /^(latest|stable|main|master|edge|dev|nightly|lts)$/i.test(t)) {
    return false;
  }
  return /^v?\d+(\.\d+){0,3}([._-][\w.+-]+)?$/i.test(t);
}

function versionFromLabels(labels) {
  if (!labels || typeof labels !== 'object') return null;
  const keys = [
    'org.opencontainers.image.version',
    'org.label-schema.version',
    'version',
    'VERSION',
  ];
  for (const k of keys) {
    const v = labels[k];
    if (v && String(v).trim()) return String(v).trim().replace(/^v/i, '');
  }
  return null;
}

function versionFromEnv(envList) {
  if (!Array.isArray(envList)) return null;
  const preferred = [
    /^WORDPRESS_VERSION=(.+)$/i,
    /^MYSQL_VERSION=(.+)$/i,
    /^MARIADB_VERSION=(.+)$/i,
    /^POSTGRES_VERSION=(.+)$/i,
    /^NGINX_VERSION=(.+)$/i,
    /^REDIS_VERSION=(.+)$/i,
    /^PHP_VERSION=(.+)$/i,
    /^NODE_VERSION=(.+)$/i,
    /^VERSION=(.+)$/i,
  ];
  for (const re of preferred) {
    for (const line of envList) {
      const m = String(line).match(re);
      if (m?.[1]) return m[1].trim().replace(/^v/i, '');
    }
  }
  return null;
}

function versionFromImageConfig(configJson) {
  const cfg = configJson?.config || configJson?.Config || {};
  const labels = cfg.Labels || cfg.labels || {};
  return (
    versionFromLabels(labels) ||
    versionFromEnv(cfg.Env || cfg.env || []) ||
    null
  );
}

function versionFromLocalInspect(imageInspect) {
  const cfg = imageInspect?.Config || {};
  return (
    versionFromLabels(cfg.Labels || {}) ||
    versionFromEnv(cfg.Env || []) ||
    null
  );
}

/**
 * Parse une référence Docker Hub (officielle library/* ou tierce org/repo).
 */
function parseDockerHubImage(imageName) {
  if (!imageName || typeof imageName !== 'string') return null;
  if (isCustomRegistryImage(imageName)) return null;

  const raw = imageName.split('@')[0].trim();
  if (/^[a-f0-9]{12}$/i.test(raw) || /^sha256:/i.test(raw)) return null;

  let path = raw;
  let tag = 'latest';
  const lastSlash = path.lastIndexOf('/');
  const lastColon = path.lastIndexOf(':');
  if (lastColon > lastSlash) {
    tag = path.slice(lastColon + 1) || 'latest';
    path = path.slice(0, lastColon);
  }

  path = path
    .replace(/^docker\.io\//i, '')
    .replace(/^registry-1\.docker\.io\//i, '');

  const first = path.split('/')[0] || '';
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    return null;
  }

  let hubRepo;
  let kind;

  if (!path.includes('/')) {
    if (!raw.includes(':')) return null;
    hubRepo = `library/${path}`;
    kind = 'official';
  } else if (path.startsWith('library/')) {
    hubRepo = path;
    kind = 'official';
  } else {
    const parts = path.split('/');
    if (parts.length < 2 || parts.some((p) => !p)) return null;
    hubRepo = path;
    kind = 'third-party';
  }

  const display =
    kind === 'official'
      ? `${hubRepo.replace(/^library\//, '')}:${tag}`
      : `${hubRepo}:${tag}`;

  return {
    hubRepo,
    libraryRepo: hubRepo,
    tag,
    display,
    kind,
    name: hubRepo.replace(/^library\//, ''),
  };
}

function parseOfficialImage(imageName) {
  return parseDockerHubImage(imageName);
}

function isDockerHubImage(imageName) {
  return Boolean(parseDockerHubImage(imageName));
}

function isOfficialImage(imageName) {
  return isDockerHubImage(imageName);
}

function localRepoDigest(imageInspect, hubRepo) {
  const digests = imageInspect?.RepoDigests || [];
  const shortName = hubRepo.replace(/^library\//, '');
  const candidates = [
    `docker.io/${hubRepo}@`,
    `${hubRepo}@`,
    `docker.io/${shortName}@`,
    `${shortName}@`,
  ];
  for (const entry of digests) {
    const s = String(entry);
    for (const prefix of candidates) {
      if (s.startsWith(prefix)) {
        const at = s.indexOf('@');
        if (at >= 0) return normalizeDigest(s.slice(at + 1));
      }
    }
  }
  if (digests.length === 1) {
    const at = digests[0].indexOf('@');
    if (at >= 0) return normalizeDigest(digests[0].slice(at + 1));
  }
  return null;
}

async function fetchDockerHubToken(hubRepo) {
  const url = `${HUB_AUTH}?service=registry.docker.io&scope=repository:${encodeURIComponent(hubRepo)}:pull`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Auth Docker Hub ${res.status}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error('Token Docker Hub manquant');
  return data.token;
}

async function fetchDockerHubDigest(hubRepo, tag, token) {
  const auth = token || (await fetchDockerHubToken(hubRepo));
  const url = `https://${HUB_REGISTRY}/v2/${hubRepo}/manifests/${encodeURIComponent(tag)}`;

  let res = await fetch(url, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${auth}`,
      Accept: MANIFEST_ACCEPT,
    },
  });
  let digest =
    res.headers.get('docker-content-digest') ||
    res.headers.get('Docker-Content-Digest');

  if (!digest || !res.ok) {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth}`,
        Accept: MANIFEST_ACCEPT,
      },
    });
    digest =
      res.headers.get('docker-content-digest') ||
      res.headers.get('Docker-Content-Digest');
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `Manifeste Hub ${res.status}: ${body.slice(0, 160) || res.statusText}`,
    );
  }

  return normalizeDigest(digest);
}

/**
 * Récupère le config blob distant → version humaine (labels / env).
 */
async function fetchRemoteImageVersion(hubRepo, tag, token) {
  const auth = token || (await fetchDockerHubToken(hubRepo));
  const url = `https://${HUB_REGISTRY}/v2/${hubRepo}/manifests/${encodeURIComponent(tag)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth}`,
      Accept: MANIFEST_ACCEPT,
    },
  });
  if (!res.ok) return null;

  let manifest;
  try {
    manifest = await res.json();
  } catch {
    return null;
  }

  let configDigest = manifest.config?.digest || null;

  if (Array.isArray(manifest.manifests)) {
    const pick =
      manifest.manifests.find(
        (m) =>
          m.platform?.architecture === 'amd64' &&
          (!m.platform?.os || m.platform.os === 'linux'),
      ) ||
      manifest.manifests.find((m) => m.platform?.architecture === 'amd64') ||
      manifest.manifests[0];
    if (!pick?.digest) return null;
    const childUrl = `https://${HUB_REGISTRY}/v2/${hubRepo}/manifests/${encodeURIComponent(pick.digest)}`;
    const childRes = await fetch(childUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth}`,
        Accept: MANIFEST_ACCEPT,
      },
    });
    if (!childRes.ok) return null;
    try {
      const child = await childRes.json();
      configDigest = child.config?.digest || null;
    } catch {
      return null;
    }
  }

  if (!configDigest) return null;

  const blobRes = await fetch(
    `https://${HUB_REGISTRY}/v2/${hubRepo}/blobs/${encodeURIComponent(configDigest)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth}` },
      redirect: 'follow',
    },
  );
  if (!blobRes.ok) return null;
  try {
    const configJson = await blobRes.json();
    return versionFromImageConfig(configJson);
  } catch {
    return null;
  }
}

/**
 * Via Hub Web API : trouver un tag versionné pointant vers le même digest.
 */
async function fetchVersionFromHubTags(hubRepo, digest) {
  if (!digest) return null;
  const want = normalizeDigest(digest);
  let url = `${HUB_WEB_API}/repositories/${hubRepo}/tags?page_size=100&ordering=-last_updated`;
  let pages = 0;
  while (url && pages < 3) {
    pages += 1;
    const res = await fetch(url);
    if (!res.ok) return null;
    let data;
    try {
      data = await res.json();
    } catch {
      return null;
    }
    const versionTags = [];
    for (const t of data.results || []) {
      const d = normalizeDigest(t.digest);
      if (!d || d !== want) continue;
      if (isVersionLikeTag(t.name)) {
        versionTags.push(String(t.name).replace(/^v/i, ''));
      }
    }
    if (versionTags.length) {
      versionTags.sort((a, b) => b.split('.').length - a.split('.').length);
      return versionTags[0];
    }
    url = data.next || null;
  }
  return null;
}

async function resolveRemoteVersion(hubRepo, tag, digest, token) {
  if (isVersionLikeTag(tag)) return tag.replace(/^v/i, '');
  try {
    const fromConfig = await fetchRemoteImageVersion(hubRepo, tag, token);
    if (fromConfig) return fromConfig;
  } catch {
    /* ignore */
  }
  try {
    const fromTags = await fetchVersionFromHubTags(hubRepo, digest);
    if (fromTags) return fromTags;
  } catch {
    /* ignore */
  }
  return null;
}

/** Référence image qui est un ID brut (hex 12/64) ou un digest sha256. */
function isRawImageId(ref) {
  if (!ref || typeof ref !== 'string') return false;
  const raw = ref.split('@')[0].trim();
  return /^[a-f0-9]{12,64}$/i.test(raw) || /^sha256:/i.test(raw);
}

/**
 * Cherche un tag Docker Hub exploitable dans les RepoTags d'un inspect d'image
 * (exclut le registry custom et les tags `<none>`).
 */
function pickDockerHubRepoTag(repoTags) {
  for (const t of repoTags || []) {
    const s = String(t).trim();
    if (!s || s.includes('<none>')) continue;
    if (isCustomRegistryImage(s)) continue;
    if (parseDockerHubImage(s)) return s;
  }
  return null;
}

async function checkContainerImageUpdate(docker, containerSummary) {
  const id = containerSummary.Id;
  const name =
    (containerSummary.Names?.[0] || '').replace(/^\//, '') || id.slice(0, 12);
  let imageRef = containerSummary.Image || '';

  const base = {
    id,
    shortId: id.slice(0, 12),
    name,
    image: imageRef,
    state: containerSummary.State,
    status: containerSummary.Status,
    updateAvailable: false,
    checkable: false,
    localDigest: null,
    remoteDigest: null,
    localDigestShort: null,
    remoteDigestShort: null,
    localVersion: null,
    remoteVersion: null,
    repo: null,
    tag: null,
    kind: null,
    host: 'docker.io',
    error: null,
  };

  let parsed = parseDockerHubImage(imageRef);
  if (!parsed && isRawImageId(imageRef)) {
    // Après un pré-pull Watchtower, l'ancienne image devient <none> et
    // docker ps n'affiche plus que son ID : on inspecte le conteneur puis
    // l'image pour retrouver le nom réel (Config.Image puis RepoTags).
    try {
      const container = docker.getContainer(id);
      const inspect = await container.inspect();
      const configImage = inspect.Config?.Image || '';
      if (
        configImage &&
        !isCustomRegistryImage(configImage) &&
        parseDockerHubImage(configImage)
      ) {
        imageRef = configImage;
        parsed = parseDockerHubImage(configImage);
      } else {
        const imageInspect = await docker.getImage(inspect.Image).inspect();
        const fromTags = pickDockerHubRepoTag(imageInspect.RepoTags);
        if (fromTags) {
          imageRef = fromTags;
          parsed = parseDockerHubImage(fromTags);
        }
      }
    } catch (err) {
      base.error = `Image sans nom résolvable : ${err.message || 'inspect impossible'}`;
      return base;
    }
    if (!parsed) {
      base.error = 'Image sans tag, non vérifiable';
      return base;
    }
    base.image = imageRef;
    base.display = parsed.display;
  }
  if (!parsed) {
    base.error = 'Pas une image Docker Hub';
    return base;
  }

  base.repo = parsed.hubRepo;
  base.tag = parsed.tag;
  base.kind = parsed.kind;
  base.checkable = true;
  base.display = parsed.display;

  try {
    const container = docker.getContainer(id);
    const inspect = await container.inspect();
    const imageInspect = await docker.getImage(inspect.Image).inspect();
    const local = localRepoDigest(imageInspect, parsed.hubRepo);
    base.localDigest = local;
    base.localDigestShort = shortDigest(local);
    base.localVersion =
      versionFromLocalInspect(imageInspect) ||
      (isVersionLikeTag(parsed.tag) ? parsed.tag.replace(/^v/i, '') : null);

    const token = await fetchDockerHubToken(parsed.hubRepo);
    const remote = await fetchDockerHubDigest(
      parsed.hubRepo,
      parsed.tag,
      token,
    );
    base.remoteDigest = remote;
    base.remoteDigestShort = shortDigest(remote);
    base.remoteVersion = await resolveRemoteVersion(
      parsed.hubRepo,
      parsed.tag,
      remote,
      token,
    );

    if (!base.localVersion && local) {
      try {
        base.localVersion = await fetchVersionFromHubTags(
          parsed.hubRepo,
          local,
        );
      } catch {
        /* ignore */
      }
    }

    // Si à jour et version distante connue, réutiliser pour l'affichage local
    if (
      !base.localVersion &&
      base.remoteVersion &&
      local &&
      remote &&
      local === remote
    ) {
      base.localVersion = base.remoteVersion;
    }

    if (local && remote) {
      base.updateAvailable = local !== remote;
    } else if (!local && remote) {
      base.updateAvailable = true;
      base.error = 'Digest local inconnu';
    } else if (!remote) {
      base.error = 'Digest distant introuvable';
    }
  } catch (err) {
    base.error = err.message || 'Erreur lors de la vérification';
  }

  return base;
}

module.exports = {
  checkContainerImageUpdate,
  parseDockerHubImage,
  parseOfficialImage,
  isDockerHubImage,
  isOfficialImage,
  shortDigest,
  normalizeDigest,
  parseImageRef,
};

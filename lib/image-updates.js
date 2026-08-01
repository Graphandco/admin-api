/**
 * Détection de mises à jour — images Docker Hub officielles (library/*) uniquement.
 * Ex. mysql:9.7, redis:7-alpine, caddy:latest — pas le registry custom ni les images tierces.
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

/**
 * Parse une référence d'image officielle Docker Hub.
 * @returns {{ libraryRepo: string, tag: string, display: string } | null}
 */
function parseOfficialImage(imageName) {
  if (!imageName || typeof imageName !== 'string') return null;
  if (isCustomRegistryImage(imageName)) return null;

  const raw = imageName.split('@')[0].trim();
  // Skip bare image IDs / local builds without a tag-like ref
  if (/^[a-f0-9]{12}$/i.test(raw) || /^sha256:/i.test(raw)) return null;

  let path = raw;
  let tag = 'latest';
  const lastSlash = path.lastIndexOf('/');
  const lastColon = path.lastIndexOf(':');
  if (lastColon > lastSlash) {
    tag = path.slice(lastColon + 1) || 'latest';
    path = path.slice(0, lastColon);
  }

  // docker.io/library/foo or registry-1.docker.io/library/foo
  path = path
    .replace(/^docker\.io\//i, '')
    .replace(/^registry-1\.docker\.io\//i, '');

  // Official = single name (nginx) or library/nginx — not org/image
  let libraryRepo;
  if (!path.includes('/')) {
    // Exiger un tag explicite (mysql:9.7) pour éviter les builds locaux (wordpress-wpcli)
    if (!raw.includes(':')) return null;
    libraryRepo = `library/${path}`;
  } else if (path.startsWith('library/')) {
    libraryRepo = path;
  } else {
    return null;
  }

  const name = libraryRepo.replace(/^library\//, '');
  return {
    libraryRepo,
    tag,
    display: `${name}:${tag}`,
    name,
  };
}

function isOfficialImage(imageName) {
  return Boolean(parseOfficialImage(imageName));
}

function localRepoDigest(imageInspect, libraryRepo) {
  const digests = imageInspect?.RepoDigests || [];
  const candidates = [
    `docker.io/${libraryRepo}@`,
    `${libraryRepo}@`,
    // short name digest sometimes stored as name@sha256
    `${libraryRepo.replace(/^library\//, '')}@`,
  ];
  for (const entry of digests) {
    const s = String(entry);
    for (const prefix of candidates) {
      if (s.startsWith(prefix) || s.includes(`/${libraryRepo.split('/').pop()}@`)) {
        const at = s.indexOf('@');
        if (at >= 0) return normalizeDigest(s.slice(at + 1));
      }
    }
  }
  // Any RepoDigest for this image
  if (digests.length === 1) {
    const at = digests[0].indexOf('@');
    if (at >= 0) return normalizeDigest(digests[0].slice(at + 1));
  }
  for (const entry of digests) {
    const at = String(entry).indexOf('@');
    if (at >= 0) return normalizeDigest(entry.slice(at + 1));
  }
  return null;
}

async function fetchDockerHubToken(libraryRepo) {
  const url = `${HUB_AUTH}?service=registry.docker.io&scope=repository:${encodeURIComponent(libraryRepo)}:pull`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Auth Docker Hub ${res.status}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error('Token Docker Hub manquant');
  return data.token;
}

async function fetchDockerHubDigest(libraryRepo, tag) {
  const token = await fetchDockerHubToken(libraryRepo);
  const url = `https://${HUB_REGISTRY}/v2/${libraryRepo}/manifests/${encodeURIComponent(tag)}`;

  let res = await fetch(url, {
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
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
        Authorization: `Bearer ${token}`,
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

async function checkContainerImageUpdate(docker, containerSummary) {
  const id = containerSummary.Id;
  const name =
    (containerSummary.Names?.[0] || '').replace(/^\//, '') || id.slice(0, 12);
  const imageRef = containerSummary.Image || '';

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
    repo: null,
    tag: null,
    host: 'docker.io',
    error: null,
  };

  const official = parseOfficialImage(imageRef);
  if (!official) {
    base.error = 'Pas une image officielle Docker Hub';
    return base;
  }

  base.repo = official.libraryRepo;
  base.tag = official.tag;
  base.checkable = true;
  base.display = official.display;

  try {
    const container = docker.getContainer(id);
    const inspect = await container.inspect();
    const imageInspect = await docker.getImage(inspect.Image).inspect();
    const local = localRepoDigest(imageInspect, official.libraryRepo);
    base.localDigest = local;
    base.localDigestShort = shortDigest(local);

    const remote = await fetchDockerHubDigest(official.libraryRepo, official.tag);
    base.remoteDigest = remote;
    base.remoteDigestShort = shortDigest(remote);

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
  parseOfficialImage,
  isOfficialImage,
  shortDigest,
  normalizeDigest,
  parseImageRef,
};

/**
 * Détection de mises à jour — images Docker Hub (library/* et org/image).
 * Ex. mysql:9.7, vaultwarden/server:latest — pas le registry custom.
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
 * Parse une référence Docker Hub (officielle library/* ou tierce org/repo).
 * @returns {{ hubRepo: string, tag: string, display: string, kind: 'official'|'third-party' } | null}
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

  // Host distant (ghcr.io, quay.io, …) — hors scope Docker Hub
  const first = path.split('/')[0] || '';
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    return null;
  }

  let hubRepo;
  let kind;

  if (!path.includes('/')) {
    // mysql:9.7 → library/mysql (exige un tag pour éviter les builds locaux sans :)
    if (!raw.includes(':')) return null;
    hubRepo = `library/${path}`;
    kind = 'official';
  } else if (path.startsWith('library/')) {
    hubRepo = path;
    kind = 'official';
  } else {
    // vaultwarden/server, containrrr/watchtower, minio/minio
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
    libraryRepo: hubRepo, // alias pour compat digest local
    tag,
    display,
    kind,
    name: hubRepo.replace(/^library\//, ''),
  };
}

/** @deprecated alias — inclut aussi les images tierces Hub */
function parseOfficialImage(imageName) {
  return parseDockerHubImage(imageName);
}

function isDockerHubImage(imageName) {
  return Boolean(parseDockerHubImage(imageName));
}

/** @deprecated alias */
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

async function fetchDockerHubDigest(hubRepo, tag) {
  const token = await fetchDockerHubToken(hubRepo);
  const url = `https://${HUB_REGISTRY}/v2/${hubRepo}/manifests/${encodeURIComponent(tag)}`;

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
    kind: null,
    host: 'docker.io',
    error: null,
  };

  const parsed = parseDockerHubImage(imageRef);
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

    const remote = await fetchDockerHubDigest(parsed.hubRepo, parsed.tag);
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
  parseDockerHubImage,
  parseOfficialImage,
  isDockerHubImage,
  isOfficialImage,
  shortDigest,
  normalizeDigest,
  parseImageRef,
};

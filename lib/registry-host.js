/**
 * Hôte public pour docker pull (ex. dockerhub.graphandco.com)
 */
function pullHost() {
  const fromEnv = (process.env.DOCKER_REGISTRY_PULL_HOST || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  const url = (process.env.DOCKER_REGISTRY_URL || '').trim();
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

/**
 * Hosts acceptés pour l'auth / le filtrage d'images du registry custom.
 */
function registryHosts() {
  const hosts = new Set();
  const publicHost = pullHost();
  if (publicHost) hosts.add(publicHost.toLowerCase());

  const url = (process.env.DOCKER_REGISTRY_URL || '').trim();
  const internal = url
    .replace(/^https?:\/\//, '')
    .replace(/\/v2\/?$/, '')
    .replace(/\/$/, '');
  if (internal) hosts.add(internal.toLowerCase());

  return [...hosts];
}

function isCustomRegistryImage(imageName) {
  if (!imageName || typeof imageName !== 'string') return false;
  const name = imageName.split('@')[0];
  const lower = name.toLowerCase();
  return registryHosts().some(
    (h) => lower.startsWith(`${h}/`) || lower.startsWith(`${h}:`),
  );
}

function parseImageRef(imageName) {
  const raw = String(imageName || '').split('@')[0];
  const lastSlash = raw.lastIndexOf('/');
  const lastColon = raw.lastIndexOf(':');
  let hostRepo = raw;
  let tag = 'latest';
  if (lastColon > lastSlash) {
    hostRepo = raw.slice(0, lastColon);
    tag = raw.slice(lastColon + 1) || 'latest';
  }
  const slash = hostRepo.indexOf('/');
  if (slash < 0) {
    return { host: '', repo: hostRepo, tag, full: raw };
  }
  return {
    host: hostRepo.slice(0, slash),
    repo: hostRepo.slice(slash + 1),
    tag,
    full: raw,
  };
}

module.exports = {
  pullHost,
  registryHosts,
  isCustomRegistryImage,
  parseImageRef,
};

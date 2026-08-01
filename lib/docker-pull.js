/**
 * Pull d'image Docker avec auth registry custom si applicable.
 */
const Docker = require('dockerode');
const {
  DOCKER_SOCKET_PATH,
  DOCKER_REGISTRY_USER,
  DOCKER_REGISTRY_PASSWORD,
} = require('../config');
const { pullHost, registryHosts } = require('./registry-host');

const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });

function registryAuthForImage(imageName) {
  if (!DOCKER_REGISTRY_USER || !DOCKER_REGISTRY_PASSWORD) return undefined;
  const hosts = registryHosts();
  const img = String(imageName || '').toLowerCase();
  const matched = hosts.find(
    (h) => img.startsWith(`${h}/`) || img.startsWith(`${h}:`),
  );
  if (!matched) return undefined;
  const serverHost = pullHost() || matched;
  return {
    username: DOCKER_REGISTRY_USER,
    password: DOCKER_REGISTRY_PASSWORD,
    serveraddress: `https://${serverHost}`,
  };
}

function pullImage(imageName) {
  const authconfig = registryAuthForImage(imageName);
  return new Promise((resolve, reject) => {
    const opts = authconfig ? { authconfig } : {};
    docker.pull(imageName, opts, (err, stream) => {
      if (err) return reject(err);
      docker.modem.followProgress(
        stream,
        (followErr) => (followErr ? reject(followErr) : resolve()),
      );
    });
  });
}

module.exports = {
  docker,
  pullImage,
  registryAuthForImage,
};

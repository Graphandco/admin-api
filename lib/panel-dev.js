/**
 * Contrôle du panel admin en mode développement (admin-panel-dev).
 */
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const { hostPathCandidates, toHostPath, shellQuote } = require('./compose');

const execAsync = promisify(exec);
const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });

const CONTAINER_NAME = 'admin-panel-dev';
const SERVICE_NAME = 'admin-panel-dev';
const DEV_URL = (process.env.PANEL_DEV_URL || 'https://dev.vps.graphandco.com').trim();

let inFlight = null;

function resolvePanelDir() {
  const root = process.env.COMPOSE_PROJECTS_ROOT || '/var/www/docker-stack';
  const panelDir =
    (process.env.ADMIN_PANEL_DIR || '').trim() ||
    path.join(root, 'apps/admin-dashboard/admin-panel');

  for (const candidate of hostPathCandidates(panelDir)) {
    if (fs.existsSync(candidate)) {
      return {
        containerPath: candidate,
        hostPath: toHostPath(candidate),
      };
    }
  }
  return null;
}

function buildDevComposeCommand(args) {
  const dir = resolvePanelDir();
  if (!dir?.hostPath) {
    throw new Error('Répertoire admin-panel introuvable');
  }
  const composeFile = path.join(dir.containerPath, 'docker-compose.dev.yml');
  if (!fs.existsSync(composeFile)) {
    throw new Error('docker-compose.dev.yml introuvable');
  }

  const tokens = [
    'docker',
    'compose',
    '--project-directory',
    dir.hostPath,
    '-f',
    composeFile,
    ...(args || []),
  ];
  return tokens.map(shellQuote).join(' ');
}

async function getDevStatus() {
  try {
    const container = docker.getContainer(CONTAINER_NAME);
    const inspect = await container.inspect();
    const running = inspect.State?.Running === true;
    return {
      running,
      status: inspect.State?.Status || 'unknown',
      containerId: inspect.Id ? inspect.Id.substring(0, 12) : null,
      startedAt: inspect.State?.StartedAt || null,
      url: DEV_URL,
    };
  } catch (err) {
    if (err.statusCode === 404) {
      return {
        running: false,
        status: 'not_created',
        containerId: null,
        startedAt: null,
        url: DEV_URL,
      };
    }
    throw err;
  }
}

async function startDev() {
  if (inFlight) {
    const err = new Error('Opération panel dev déjà en cours');
    err.status = 409;
    throw err;
  }
  inFlight = 'start';
  try {
    const cmd = buildDevComposeCommand(['up', '-d', '--build', SERVICE_NAME]);
    await execAsync(cmd, { timeout: 600000, maxBuffer: 4 * 1024 * 1024 });
    return getDevStatus();
  } finally {
    inFlight = null;
  }
}

async function stopDev() {
  if (inFlight) {
    const err = new Error('Opération panel dev déjà en cours');
    err.status = 409;
    throw err;
  }
  inFlight = 'stop';
  try {
    const cmd = buildDevComposeCommand(['down']);
    await execAsync(cmd, { timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
    return getDevStatus();
  } finally {
    inFlight = null;
  }
}

module.exports = {
  DEV_URL,
  getDevStatus,
  startDev,
  stopDev,
};

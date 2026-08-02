/**
 * Détection des conteneurs orphelins :
 * - hors Docker Compose
 * - projet Compose introuvable sur le disque
 * - service absent du compose actuel
 * - one-off Compose encore présent
 */

const fs = require('fs');
const yaml = require('js-yaml');
const {
  findComposeFile,
  resolveComposeDir,
} = require('./compose');

const REASON_LABELS = {
  not_compose: 'Hors Compose',
  missing_project: 'Projet introuvable',
  compose_orphan: 'Service retiré du compose',
  oneoff: 'One-off Compose',
};

function loadComposeServices(composeFile) {
  if (!composeFile || !fs.existsSync(composeFile)) return null;
  try {
    const doc = yaml.load(fs.readFileSync(composeFile, 'utf8'));
    if (!doc?.services || typeof doc.services !== 'object') return new Set();
    return new Set(Object.keys(doc.services));
  } catch {
    return null;
  }
}

/**
 * @param {import('dockerode')} docker
 */
async function listOrphanContainers(docker) {
  const containers = await docker.listContainers({ all: true });
  const projectCache = new Map(); // project -> { services: Set|null, composeFile, baseDir }
  const orphans = [];

  for (const c of containers) {
    const labels = c.Labels || {};
    const project = labels['com.docker.compose.project'];
    const service = labels['com.docker.compose.service'];
    const oneoff = String(labels['com.docker.compose.oneoff'] || '').toLowerCase() === 'true';
    const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id.substring(0, 12);

    const base = {
      id: c.Id,
      shortId: c.Id.substring(0, 12),
      name,
      names: c.Names,
      image: c.Image,
      status: c.Status,
      state: c.State,
      created: c.Created,
      project: project || null,
      service: service || null,
    };

    if (!project) {
      orphans.push({
        ...base,
        reason: 'not_compose',
        reasonLabel: REASON_LABELS.not_compose,
      });
      continue;
    }

    if (oneoff) {
      orphans.push({
        ...base,
        reason: 'oneoff',
        reasonLabel: REASON_LABELS.oneoff,
      });
      continue;
    }

    let cached = projectCache.get(project);
    if (!cached) {
      const workingDir = labels['com.docker.compose.project.working_dir'];
      const configFiles = labels['com.docker.compose.project.config_files'];
      const baseDir = resolveComposeDir(workingDir, project);
      const composeFile = findComposeFile(baseDir, configFiles);
      const services = loadComposeServices(composeFile);
      cached = { services, composeFile, baseDir };
      projectCache.set(project, cached);
    }

    if (!cached.composeFile || cached.services == null) {
      orphans.push({
        ...base,
        reason: 'missing_project',
        reasonLabel: REASON_LABELS.missing_project,
      });
      continue;
    }

    if (service && !cached.services.has(service)) {
      orphans.push({
        ...base,
        reason: 'compose_orphan',
        reasonLabel: REASON_LABELS.compose_orphan,
      });
    }
  }

  orphans.sort((a, b) => (b.created || 0) - (a.created || 0));
  return orphans;
}

/**
 * @param {import('dockerode')} docker
 * @param {string[]} ids
 */
async function removeContainersByIds(docker, ids) {
  const results = [];
  for (const id of ids) {
    try {
      await docker.getContainer(id).remove({ force: true });
      results.push({ id, success: true });
    } catch (err) {
      results.push({ id, success: false, error: err.message });
    }
  }
  return results;
}

module.exports = {
  REASON_LABELS,
  listOrphanContainers,
  removeContainersByIds,
};

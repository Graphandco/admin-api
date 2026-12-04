/**
 * Routes Docker - liste des conteneurs, stats, logs
 */

const express = require('express');
const fs = require('fs');
const { exec } = require('child_process');
const { promisify } = require('util');
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const {
  getComposeContext,
  buildComposeCommand,
} = require('../lib/compose');
const { pullImage } = require('../lib/docker-pull');
const { checkContainerImageUpdate, isOfficialImage } = require('../lib/image-updates');
const {
  listOrphanContainers,
  removeContainersByIds,
} = require('../lib/docker-orphans');
const {
  listDanglingImages,
  removeDanglingImage,
  pruneFreeDanglingImages,
} = require('../lib/dangling-images');
const {
  listDockerVolumes,
  removeDockerVolume,
  pruneUnusedDockerVolumes,
} = require('../lib/docker-volumes');
const { pruneBuilderCache } = require('../lib/storage');
const { logAction } = require('../lib/activity-log');

const execAsync = promisify(exec);
const router = express.Router();
const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });

async function containerLabel(id) {
  try {
    const inspect = await docker.getContainer(id).inspect();
    return (inspect.Name || '').replace(/^\//, '') || String(id).slice(0, 12);
  } catch {
    return String(id).slice(0, 12);
  }
}

/** Image provenant d'un registry (host/repo:tag), pas une image locale simple */
function isRegistryImageName(image) {
  if (!image || typeof image !== 'string') return false;
  const name = image.split('@')[0];
  const first = name.split('/')[0];
  return first.includes('.') || /:\d+$/.test(first);
}

/**
 * GET /ps - Liste des conteneurs (équivalent de docker ps -a)
 */
router.get('/ps', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const formatted = containers.map(c => ({
      id: c.Id,
      shortId: c.Id.substring(0, 12),
      names: c.Names,
      image: c.Image,
      status: c.Status,
      state: c.State,
      created: c.Created,
      ports: c.Ports,
    }));
    res.json({ success: true, count: formatted.length, containers: formatted });
  } catch (err) {
    console.error('docker ps error:', err.message);
    res.status(500).json({
      success: false,
      error: 'Erreur lors de la récupération des conteneurs',
      message: err.message,
    });
  }
});

/**
 * GET /orphans — conteneurs hors Compose / projet disparu / service retiré
 */
router.get('/orphans', async (req, res) => {
  try {
    const orphans = await listOrphanContainers(docker);
    res.json({ success: true, count: orphans.length, orphans });
  } catch (err) {
    console.error('docker orphans error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la détection des orphelins',
    });
  }
});

/**
 * POST /orphans/remove — supprimer un ou plusieurs orphelins
 * Body: { id?: string, ids?: string[], all?: boolean }
 */
router.post('/orphans/remove', async (req, res) => {
  try {
    const { id, ids, all } = req.body || {};
    let targetIds = [];

    if (all) {
      const orphans = await listOrphanContainers(docker);
      targetIds = orphans.map((o) => o.id);
    } else if (Array.isArray(ids) && ids.length) {
      targetIds = ids.map(String);
    } else if (id) {
      targetIds = [String(id)];
    }

    if (!targetIds.length) {
      return res.json({ success: true, removed: 0, results: [] });
    }

    const orphans = await listOrphanContainers(docker);
    const orphanSet = new Set(orphans.map((o) => o.id));
    const allowed = targetIds.filter(
      (tid) =>
        orphanSet.has(tid) ||
        [...orphanSet].some((oid) => oid.startsWith(tid) || tid.startsWith(oid)),
    );

    if (!allowed.length) {
      return res.status(400).json({
        success: false,
        error: 'Aucun conteneur orphelin correspondant',
      });
    }

    const results = await removeContainersByIds(docker, allowed);
    const removed = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success);
    await logAction({
      category: 'docker',
      action: 'orphans.remove',
      status: failed.length === 0 ? 'success' : 'error',
      target: all ? 'all' : allowed.map((id) => id.slice(0, 12)).join(','),
      summary: `${removed} conteneur(s) orphelin(s) supprimé(s)`,
      detail: { removed, failed: failed.length },
      error: failed.length
        ? `${failed.length} suppression(s) en échec`
        : null,
    });
    res.json({
      success: failed.length === 0,
      removed,
      results,
      error: failed.length
        ? `${failed.length} suppression(s) en échec`
        : undefined,
    });
  } catch (err) {
    console.error('docker orphans remove error:', err.message);
    await logAction({
      category: 'docker',
      action: 'orphans.remove',
      status: 'error',
      summary: 'Échec suppression des orphelins',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur à la suppression des orphelins',
    });
  }
});

/**
 * GET /dangling-images — images <none> + conteneurs ancestor + commandes
 */
router.get('/dangling-images', async (req, res) => {
  try {
    const data = await listDanglingImages(docker);
    res.json({ success: true, ...data });
  } catch (err) {
    console.error('docker dangling-images error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la liste des images dangling',
    });
  }
});

/**
 * POST /dangling-images/remove — supprimer une image libre, ou toutes les libres
 * Body: { id?: string, allFree?: boolean }
 */
router.post('/dangling-images/remove', async (req, res) => {
  try {
    const { id, allFree } = req.body || {};

    if (allFree) {
      const result = await pruneFreeDanglingImages(docker);
      await logAction({
        category: 'docker',
        action: 'dangling.prune',
        status: result.success ? 'success' : 'error',
        summary: result.success
          ? `${result.removed || 0} image(s) dangling libre(s) supprimée(s)`
          : 'Échec prune images dangling',
        detail: {
          removed: result.removed,
          spaceReclaimedFormatted: result.spaceReclaimedFormatted,
        },
        error: result.error || null,
      });
      return res.status(result.success ? 200 : 400).json(result);
    }

    if (!id) {
      return res.status(400).json({
        success: false,
        error: 'id ou allFree requis',
      });
    }

    const result = await removeDanglingImage(docker, String(id));
    await logAction({
      category: 'docker',
      action: 'dangling.remove',
      status: result.success ? 'success' : 'error',
      target: result.removed || String(id).slice(0, 12),
      summary: result.success
        ? `Image dangling ${result.removed || id} supprimée`
        : 'Échec suppression image dangling',
      detail: { sizeFormatted: result.sizeFormatted },
      error: result.error || null,
    });
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    console.error('docker dangling-images remove error:', err.message);
    await logAction({
      category: 'docker',
      action: 'dangling.remove',
      status: 'error',
      summary: 'Échec suppression images dangling',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur à la suppression des images dangling',
    });
  }
});

/**
 * GET /volumes — volumes nommés + conteneurs attachés + bind mounts
 */
router.get('/volumes', async (req, res) => {
  try {
    const data = await listDockerVolumes(docker);
    res.json({ success: true, ...data });
  } catch (err) {
    console.error('docker volumes error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la liste des volumes',
    });
  }
});

/**
 * POST /volumes/remove — supprimer un volume orphelin
 * Body: { name: string }
 */
router.post('/volumes/remove', async (req, res) => {
  try {
    const { name } = req.body || {};
    if (!name) {
      return res.status(400).json({
        success: false,
        error: 'name requis',
      });
    }
    const result = await removeDockerVolume(docker, String(name));
    await logAction({
      category: 'docker',
      action: 'volume.remove',
      status: result.success ? 'success' : 'error',
      target: String(name),
      summary: result.success
        ? `Volume « ${name} » supprimé`
        : `Échec suppression volume « ${name} »`,
      detail: { sizeFormatted: result.sizeFormatted },
      error: result.error || null,
    });
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    console.error('docker volumes remove error:', err.message);
    await logAction({
      category: 'docker',
      action: 'volume.remove',
      status: 'error',
      target: String(req.body?.name || ''),
      summary: 'Échec suppression volume',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur à la suppression du volume',
    });
  }
});

/**
 * POST /volumes/prune — supprimer tous les volumes non utilisés
 */
router.post('/volumes/prune', async (req, res) => {
  try {
    const result = await pruneUnusedDockerVolumes(docker);
    await logAction({
      category: 'docker',
      action: 'volumes.prune',
      status: result.success ? 'success' : 'error',
      summary: result.success
        ? `${result.removed || 0} volume(s) orphelin(s) pruned`
        : 'Échec prune volumes',
      detail: {
        removed: result.removed,
        spaceReclaimedFormatted: result.spaceReclaimedFormatted,
      },
      error: result.error || null,
    });
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    console.error('docker volumes prune error:', err.message);
    await logAction({
      category: 'docker',
      action: 'volumes.prune',
      status: 'error',
      summary: 'Échec prune volumes',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors du prune des volumes',
    });
  }
});

/**
 * POST /builder-prune — docker buildx prune -af (cache de build)
 */
router.post('/builder-prune', async (req, res) => {
  try {
    const result = await pruneBuilderCache();
    await logAction({
      category: 'docker',
      action: 'builder.prune',
      status: 'success',
      summary: `Cache de build vidé (${result.spaceReclaimedFormatted || '0 B'})`,
      detail: {
        spaceReclaimedFormatted: result.spaceReclaimedFormatted,
      },
    });
    res.json({
      success: true,
      spaceReclaimed: result.spaceReclaimed,
      spaceReclaimedFormatted: result.spaceReclaimedFormatted,
      output: result.output,
    });
  } catch (err) {
    console.error('docker builder-prune error:', err.message);
    await logAction({
      category: 'docker',
      action: 'builder.prune',
      status: 'error',
      summary: 'Échec prune du build cache',
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors du prune du build cache',
    });
  }
});

/**
 * GET /stats - Stats RAM de tous les conteneurs running (pour le graphique)
 */
router.get('/stats', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: false });
    const results = await Promise.all(
      containers.map(async (c) => {
        try {
          const container = docker.getContainer(c.Id);
          const stats = await new Promise((resolve, reject) => {
            container.stats({ stream: false }, (err, data) => {
              if (err) return reject(err);
              resolve(data);
            });
          });
          const memUsage = stats.memory_stats?.usage ?? 0;
          const memLimit = stats.memory_stats?.limit || stats.memory_stats?.max_usage || 1;
          const memPercent = memLimit > 0 ? Math.round((memUsage / memLimit) * 100) : 0;
          const name = c.Names?.[0]?.replace(/^\//, '') || c.Id.slice(0, 12);
          return { id: c.Id, name, memory: { used: memUsage, total: memLimit, percent: memPercent } };
        } catch {
          return null;
        }
      })
    );
    const statsList = results.filter(Boolean);
    res.json({ success: true, stats: statsList });
  } catch (err) {
    console.error('docker stats all error:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Erreur lors de la récupération des stats' });
  }
});

/**
 * GET /stats/:id - Stats d'un conteneur (CPU, RAM, uptime)
 */
router.get('/stats/:id', async (req, res) => {
  try {
    const container = docker.getContainer(req.params.id);
    const stats = await new Promise((resolve, reject) => {
      container.stats({ stream: false }, (err, data) => {
        if (err) return reject(err);
        resolve(data);
      });
    });
    const memUsage = stats.memory_stats?.usage ?? 0;
    const memLimit = stats.memory_stats?.limit || stats.memory_stats?.max_usage || 1;
    const memPercent = memLimit > 0 ? Math.round((memUsage / memLimit) * 100) : 0;

    const cpuStats = stats.cpu_stats || {};
    const precpuStats = stats.precpu_stats || {};
    const cpuUsage = cpuStats.cpu_usage?.total_usage ?? 0;
    const precpuUsage = precpuStats.cpu_usage?.total_usage ?? 0;
    const systemUsage = cpuStats.system_cpu_usage ?? 0;
    const presystemUsage = precpuStats.system_cpu_usage ?? 0;
    const cpuDelta = Math.max(0, cpuUsage - precpuUsage);
    const systemDelta = Math.max(1, systemUsage - presystemUsage);
    const numCpus = (cpuStats.online_cpus ?? (cpuStats.cpu_usage?.percpu_usage?.length || 1));
    const cpuPercent = Math.min(100, Math.round((cpuDelta / systemDelta) * 100 * numCpus));

    let uptime = null;
    try {
      const inspect = await container.inspect();
      const startedAt = inspect.State?.StartedAt;
      if (startedAt && inspect.State?.Running) {
        uptime = Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000);
      }
    } catch {}

    res.json({
      success: true,
      stats: {
        memory: { used: memUsage, total: memLimit, percent: memPercent },
        cpu: { percent: cpuPercent },
        uptime,
      },
    });
  } catch (err) {
    console.error('docker container stats error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des stats',
    });
  }
});

/**
 * POST /container/:id/start - Démarrer un conteneur
 */
router.post('/container/:id/start', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    await container.start();
    await logAction({
      category: 'docker',
      action: 'container.start',
      target: name,
      summary: `Conteneur « ${name} » démarré`,
    });
    res.json({ success: true });
  } catch (err) {
    // 304 = déjà démarré
    if (err.statusCode === 304 || /already started/i.test(err.message || '')) {
      await logAction({
        category: 'docker',
        action: 'container.start',
        target: name,
        summary: `Conteneur « ${name} » déjà démarré`,
        detail: { alreadyStarted: true },
      });
      return res.json({ success: true, alreadyStarted: true });
    }
    console.error('docker start error:', err.message);
    await logAction({
      category: 'docker',
      action: 'container.start',
      status: 'error',
      target: name,
      summary: `Échec démarrage « ${name} »`,
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur au démarrage du conteneur',
    });
  }
});

/**
 * POST /container/:id/stop - Arrêter un conteneur
 */
router.post('/container/:id/stop', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    await container.stop();
    await logAction({
      category: 'docker',
      action: 'container.stop',
      target: name,
      summary: `Conteneur « ${name} » arrêté`,
    });
    res.json({ success: true });
  } catch (err) {
    // 304 = déjà arrêté
    if (err.statusCode === 304 || /already stopped/i.test(err.message || '')) {
      await logAction({
        category: 'docker',
        action: 'container.stop',
        target: name,
        summary: `Conteneur « ${name} » déjà arrêté`,
        detail: { alreadyStopped: true },
      });
      return res.json({ success: true, alreadyStopped: true });
    }
    console.error('docker stop error:', err.message);
    await logAction({
      category: 'docker',
      action: 'container.stop',
      status: 'error',
      target: name,
      summary: `Échec arrêt « ${name} »`,
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur à l\'arrêt du conteneur',
    });
  }
});

/**
 * POST /container/:id/restart - Redémarrer un conteneur
 */
router.post('/container/:id/restart', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    await container.restart();
    await logAction({
      category: 'docker',
      action: 'container.restart',
      target: name,
      summary: `Conteneur « ${name} » redémarré`,
    });
    res.json({ success: true });
  } catch (err) {
    console.error('docker restart error:', err.message);
    await logAction({
      category: 'docker',
      action: 'container.restart',
      status: 'error',
      target: name,
      summary: `Échec redémarrage « ${name} »`,
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur au redémarrage du conteneur',
    });
  }
});

/**
 * POST /container/:id/remove - Supprimer un conteneur
 */
router.post('/container/:id/remove', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    await container.remove({ force: true });
    await logAction({
      category: 'docker',
      action: 'container.remove',
      target: name,
      summary: `Conteneur « ${name} » supprimé`,
    });
    res.json({ success: true });
  } catch (err) {
    console.error('docker remove error:', err.message);
    await logAction({
      category: 'docker',
      action: 'container.remove',
      status: 'error',
      target: name,
      summary: `Échec suppression « ${name} »`,
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur à la suppression du conteneur',
    });
  }
});

/**
 * POST /container/:id/compose - Démarrer via docker compose up
 */
router.post('/container/:id/compose', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    const inspect = await container.inspect();
    const ctx = getComposeContext(inspect);
    const { project, service, baseDir } = ctx;
    if (!project || !service || !baseDir) {
      return res.status(400).json({
        success: false,
        error: 'Conteneur non géré par docker compose ou labels manquants',
      });
    }
    if (!fs.existsSync(baseDir)) {
      return res.status(400).json({
        success: false,
        error: `Répertoire compose introuvable: ${baseDir}`,
      });
    }
    const cmd = [
      buildComposeCommand(ctx, ['down']),
      buildComposeCommand(ctx, ['up', '-d', service]),
    ].join(' && ');
    await execAsync(cmd, { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });
    await logAction({
      category: 'docker',
      action: 'container.compose',
      target: name,
      summary: `Compose up « ${project}/${service} »`,
      detail: { project, service },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('docker compose up error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'docker',
      action: 'container.compose',
      status: 'error',
      target: name,
      summary: `Échec compose up « ${name} »`,
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du démarrage compose',
    });
  }
});

/**
 * POST /container/:id/recreate — docker compose up -d --force-recreate (service seul)
 */
router.post('/container/:id/recreate', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    const inspect = await container.inspect();
    const ctx = getComposeContext(inspect);
    const { project, service, baseDir } = ctx;
    if (!project || !service || !baseDir) {
      return res.status(400).json({
        success: false,
        error: 'Conteneur non géré par docker compose ou labels manquants',
      });
    }
    if (!fs.existsSync(baseDir)) {
      return res.status(400).json({
        success: false,
        error: `Répertoire compose introuvable: ${baseDir}`,
      });
    }
    const cmd = buildComposeCommand(ctx, [
      'up',
      '-d',
      '--force-recreate',
      '--pull',
      'never',
      service,
    ]);
    await execAsync(cmd, { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });
    await logAction({
      category: 'docker',
      action: 'container.recreate',
      target: name,
      summary: `Recreate « ${project}/${service} »`,
      detail: { project, service },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('docker compose force-recreate error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'docker',
      action: 'container.recreate',
      status: 'error',
      target: name,
      summary: `Échec recreate « ${name} »`,
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du force-recreate',
    });
  }
});

/**
 * POST /container/:id/build - Build (via docker compose)
 */
router.post('/container/:id/build', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    const inspect = await container.inspect();
    const imageName = inspect.Config?.Image || '';
    if (isRegistryImageName(imageName)) {
      return res.status(400).json({
        success: false,
        error: 'Image registry : utiliser Pull au lieu de Build',
      });
    }
    const ctx = getComposeContext(inspect);
    const { project, service, baseDir } = ctx;
    if (!project || !service || !baseDir) {
      return res.status(400).json({
        success: false,
        error: 'Conteneur non géré par docker compose ou labels manquants',
      });
    }
    if (!fs.existsSync(baseDir)) {
      return res.status(400).json({
        success: false,
        error: `Répertoire compose introuvable: ${baseDir}`,
      });
    }
    const cmd = buildComposeCommand(ctx, ['build', service]);
    await execAsync(cmd, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
    await logAction({
      category: 'docker',
      action: 'container.build',
      target: name,
      summary: `Build « ${project}/${service} »`,
      detail: { project, service },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('docker build error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'docker',
      action: 'container.build',
      status: 'error',
      target: name,
      summary: `Échec build « ${name} »`,
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du build',
    });
  }
});

/**
 * POST /container/:id/pull - Pull de l'image (registry)
 */
router.post('/container/:id/pull', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    const inspect = await container.inspect();
    const imageName = inspect.Config?.Image;
    if (!imageName) {
      return res.status(400).json({
        success: false,
        error: 'Nom d\'image introuvable pour ce conteneur',
      });
    }
    await pullImage(imageName);
    await logAction({
      category: 'docker',
      action: 'container.pull',
      target: name,
      summary: `Pull image « ${imageName} »`,
      detail: { image: imageName },
    });
    res.json({ success: true, image: imageName });
  } catch (err) {
    console.error('docker pull error:', err.message);
    await logAction({
      category: 'docker',
      action: 'container.pull',
      status: 'error',
      target: name,
      summary: `Échec pull « ${name} »`,
      error: err.message,
    });
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors du pull',
    });
  }
});

/**
 * GET /updates — Images Docker Hub (library/* + org/image) vs digest distant
 */
router.get('/updates', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    // Les IDs bruts (ex. 69a3d706bb5b après pré-pull Watchtower) sont
    // conservés : checkContainerImageUpdate résout le nom réel via inspect.
    const targets = containers.filter(
      (c) =>
        isOfficialImage(c.Image) ||
        /^[a-f0-9]{12}$/i.test(c.Image || '') ||
        /^sha256:/i.test(c.Image || ''),
    );

    const results = [];
    for (const c of targets) {
      results.push(await checkContainerImageUpdate(docker, c));
    }

    results.sort((a, b) => {
      if (a.updateAvailable !== b.updateAvailable) {
        return a.updateAvailable ? -1 : 1;
      }
      return a.name.localeCompare(b.name, 'fr');
    });

    res.json({
      success: true,
      source: 'docker.io',
      checkedAt: new Date().toISOString(),
      count: results.length,
      updateCount: results.filter((r) => r.updateAvailable).length,
      updates: results,
    });
  } catch (err) {
    console.error('docker updates list error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la vérification des mises à jour',
    });
  }
});

/**
 * POST /updates/:id — Pull image Docker Hub + recreate compose
 */
router.post('/updates/:id', async (req, res) => {
  const name = await containerLabel(req.params.id);
  try {
    const container = docker.getContainer(req.params.id);
    const inspect = await container.inspect();
    const imageName = inspect.Config?.Image;
    if (!imageName) {
      return res.status(400).json({
        success: false,
        error: "Nom d'image introuvable pour ce conteneur",
      });
    }
    if (!isOfficialImage(imageName)) {
      return res.status(400).json({
        success: false,
        error: 'Mises à jour limitées aux images Docker Hub',
      });
    }

    await pullImage(imageName);

    const ctx = getComposeContext(inspect);
    if (ctx.project && ctx.service && ctx.baseDir && fs.existsSync(ctx.baseDir)) {
      const cmd = buildComposeCommand(ctx, [
        'up',
        '-d',
        '--force-recreate',
        '--pull',
        'never',
        ctx.service,
      ]);
      await execAsync(cmd, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
      try {
        const { refreshKind } = require('../lib/update-checks');
        await refreshKind('docker');
      } catch (refreshErr) {
        console.warn('docker update: refresh counts failed:', refreshErr.message);
      }
      await logAction({
        category: 'docker',
        action: 'image.update',
        target: name,
        summary: `Image mise à jour « ${imageName} »`,
        detail: {
          image: imageName,
          project: ctx.project,
          service: ctx.service,
        },
      });
      return res.json({
        success: true,
        image: imageName,
        method: 'compose',
        project: ctx.project,
        service: ctx.service,
      });
    }

    await logAction({
      category: 'docker',
      action: 'image.update',
      status: 'error',
      target: name,
      summary: `Pull « ${imageName} » sans recreate compose`,
      detail: { image: imageName, pulled: true },
      error: 'Recreate automatique impossible (pas de labels compose)',
    });
    return res.status(400).json({
      success: false,
      error:
        'Conteneur sans labels compose : pull effectué, mais recreate automatique impossible. Relancez via compose.',
      image: imageName,
      pulled: true,
    });
  } catch (err) {
    console.error('docker update apply error:', err.message);
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    await logAction({
      category: 'docker',
      action: 'image.update',
      status: 'error',
      target: name,
      summary: `Échec mise à jour image « ${name} »`,
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors de la mise à jour',
    });
  }
});

/**
 * Démultiplexe le flux de logs Docker (format 8-byte header + payload)
 */
function demuxDockerLogs(buffer) {
  const result = [];
  let offset = 0;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  while (offset < buf.length) {
    if (offset + 8 > buf.length) break;
    const streamType = buf[offset];
    const length = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + length > buf.length) break;
    const chunk = buf.slice(offset, offset + length);
    offset += length;
    result.push(chunk.toString('utf8'));
  }
  return result.join('');
}

/**
 * GET /logs?container=xxx&tail=100 - Logs d'un conteneur (Dockerode)
 */
router.get('/logs', async (req, res) => {
  try {
    const containerId = (req.query.container || '').trim();
    const tail = Math.min(500, Math.max(1, parseInt(req.query.tail, 10) || 100));
    if (!containerId) {
      return res.status(400).json({ success: false, error: 'Paramètre container requis' });
    }
    const container = docker.getContainer(containerId);
    const rawLogs = await new Promise((resolve, reject) => {
      container.logs(
        { follow: false, tail, stdout: true, stderr: true },
        (err, data) => {
          if (err) return reject(err);
          if (Buffer.isBuffer(data)) {
            return resolve(data);
          }
          const chunks = [];
          data.on('data', (chunk) => chunks.push(chunk));
          data.on('end', () => resolve(Buffer.concat(chunks)));
          data.on('error', reject);
        }
      );
    });
    const logs = demuxDockerLogs(rawLogs);
    res.json({ success: true, logs: logs || '' });
  } catch (err) {
    console.error('docker logs error:', err.message);
    res.status(500).json({
      success: false,
      error: err.message || 'Erreur lors de la récupération des logs',
    });
  }
});

module.exports = router;

/**
 * Images dangling locales (<none>) + conteneurs qui les référencent.
 */

const { formatBytes } = require('./host-metrics');

function shortId(id) {
  return String(id || '')
    .replace(/^sha256:/, '')
    .slice(0, 12);
}

function isDanglingImage(img) {
  return !img.RepoTags?.length && !img.RepoDigests?.length;
}

function containerUsesImage(c, imgId) {
  const full = String(imgId || '').replace(/^sha256:/, '');
  if (!full) return false;
  const short = full.slice(0, 12);
  const imageId = String(c.ImageID || '').replace(/^sha256:/, '');
  const image = String(c.Image || '');
  return (
    imageId === full ||
    imageId.startsWith(short) ||
    image === short ||
    image.startsWith(`${short}`) ||
    image.includes(full)
  );
}

function hostComposeDir(labels) {
  const workingDir = labels['com.docker.compose.project.working_dir'];
  if (!workingDir) return null;
  // Ne jamais suggérer /hostfs/... (chemin admin-api) pour un shell hôte
  return workingDir.replace(/^\/hostfs/, '') || '/';
}

/**
 * @param {import('dockerode')} docker
 */
async function listDanglingImages(docker) {
  const [images, containers] = await Promise.all([
    docker.listImages({ all: true }),
    docker.listContainers({ all: true }),
  ]);

  const dangling = images.filter(isDanglingImage);
  const result = [];

  for (const img of dangling) {
    const id = img.Id;
    const users = containers.filter((c) => containerUsesImage(c, id));
    const containerInfos = users.map((c) => {
      const labels = c.Labels || {};
      const name =
        (c.Names?.[0] || '').replace(/^\//, '') || shortId(c.Id);
      const project = labels['com.docker.compose.project'] || null;
      const service = labels['com.docker.compose.service'] || null;
      const composeDir = hostComposeDir(labels);
      return {
        id: c.Id,
        shortId: shortId(c.Id),
        name,
        state: c.State,
        status: c.Status,
        image: c.Image,
        project,
        service,
        composeDir,
      };
    });

    const canDelete = containerInfos.length === 0;
    const commands = buildCommands(shortId(id), containerInfos);

    result.push({
      id,
      shortId: shortId(id),
      size: img.Size || 0,
      sizeFormatted: formatBytes(img.Size || 0),
      created: img.Created,
      canDelete,
      inUse: !canDelete,
      containers: containerInfos,
      commands,
    });
  }

  result.sort((a, b) => {
    if (a.inUse !== b.inUse) return a.inUse ? -1 : 1;
    return (b.created || 0) - (a.created || 0);
  });

  const reclaimable = result
    .filter((i) => i.canDelete)
    .reduce((s, i) => s + i.size, 0);

  return {
    images: result,
    count: result.length,
    inUseCount: result.filter((i) => i.inUse).length,
    freeCount: result.filter((i) => i.canDelete).length,
    reclaimable,
    reclaimableFormatted: formatBytes(reclaimable),
  };
}

function buildCommands(imageShortId, containers) {
  if (!containers.length) {
    return {
      summary: 'Image libre — suppression possible',
      steps: [`docker rmi ${imageShortId}`],
    };
  }

  const steps = [];
  const seenCompose = new Set();

  for (const c of containers) {
    if (c.composeDir && c.service) {
      const key = `${c.composeDir}::${c.service}`;
      if (seenCompose.has(key)) continue;
      seenCompose.add(key);
      steps.push(`cd ${c.composeDir}`);
      steps.push('docker compose pull');
      steps.push(
        `docker compose up -d --force-recreate ${c.service}`,
      );
    } else if (c.composeDir) {
      const key = c.composeDir;
      if (seenCompose.has(key)) continue;
      seenCompose.add(key);
      steps.push(`cd ${c.composeDir}`);
      steps.push('docker compose pull');
      steps.push('docker compose up -d --force-recreate');
    } else {
      steps.push(
        `# Conteneur « ${c.name} » hors compose — recreater puis :`,
      );
      steps.push(`docker stop ${c.name} && docker rm ${c.name}`);
    }
  }

  steps.push(`# Puis : docker rmi ${imageShortId}`);
  steps.push('# ou laisser le cron : docker system prune -f');

  return {
    summary:
      'Référencée par un conteneur — recreate d’abord, puis prune',
    steps,
  };
}

/**
 * Supprime une image dangling uniquement si aucun conteneur ne la référence.
 * @param {import('dockerode')} docker
 * @param {string} imageId
 */
async function removeDanglingImage(docker, imageId) {
  const listed = await listDanglingImages(docker);
  const target = listed.images.find(
    (i) =>
      i.id === imageId ||
      i.shortId === imageId ||
      i.id.replace(/^sha256:/, '').startsWith(String(imageId).replace(/^sha256:/, '')),
  );

  if (!target) {
    return { success: false, error: 'Image dangling introuvable' };
  }
  if (!target.canDelete) {
    const names = target.containers.map((c) => c.name).join(', ');
    return {
      success: false,
      error: `Image utilisée par : ${names}. Recreate les conteneurs avant suppression.`,
      containers: target.containers,
      commands: target.commands,
    };
  }

  try {
    await docker.getImage(target.id).remove({ force: false });
    return {
      success: true,
      removed: target.shortId,
      size: target.size,
      sizeFormatted: target.sizeFormatted,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Échec de la suppression',
    };
  }
}

/**
 * Supprime toutes les dangling libres (non référencées).
 * @param {import('dockerode')} docker
 */
async function pruneFreeDanglingImages(docker) {
  const listed = await listDanglingImages(docker);
  const free = listed.images.filter((i) => i.canDelete);
  const results = [];
  let spaceReclaimed = 0;

  for (const img of free) {
    try {
      await docker.getImage(img.id).remove({ force: false });
      results.push({ id: img.shortId, success: true, size: img.size });
      spaceReclaimed += img.size;
    } catch (err) {
      results.push({
        id: img.shortId,
        success: false,
        error: err.message,
      });
    }
  }

  const failed = results.filter((r) => !r.success);
  return {
    success: failed.length === 0,
    removed: results.filter((r) => r.success).length,
    skippedInUse: listed.inUseCount,
    spaceReclaimed,
    spaceReclaimedFormatted: formatBytes(spaceReclaimed),
    results,
    error: failed.length
      ? `${failed.length} suppression(s) en échec`
      : undefined,
  };
}

module.exports = {
  listDanglingImages,
  removeDanglingImage,
  pruneFreeDanglingImages,
  isDanglingImage,
};

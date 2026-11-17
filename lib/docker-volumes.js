/**
 * Volumes Docker nommés + montages bind (via inspect conteneurs).
 */

const { formatBytes } = require('./host-metrics');

function shortId(id) {
  return String(id || '')
    .replace(/^sha256:/, '')
    .slice(0, 12);
}

function containerName(c) {
  return (c.Names?.[0] || '').replace(/^\//, '') || shortId(c.Id);
}

function hostComposeDir(labels) {
  const workingDir = labels['com.docker.compose.project.working_dir'];
  if (!workingDir) return null;
  return workingDir.replace(/^\/hostfs/, '') || '/';
}

/**
 * @param {import('dockerode')} docker
 */
async function listDockerVolumes(docker) {
  const [df, listResult, containers] = await Promise.all([
    docker.df(),
    docker.listVolumes(),
    docker.listContainers({ all: true }),
  ]);

  const dfByName = new Map();
  for (const v of df.Volumes || []) {
    if (v.Name) dfByName.set(v.Name, v);
  }

  const volumeMap = new Map();
  for (const v of listResult.Volumes || []) {
    if (!v.Name) continue;
    const dfVol = dfByName.get(v.Name);
    const size = dfVol?.UsageData?.Size || v.UsageData?.Size || 0;
    const refCount = dfVol?.UsageData?.RefCount ?? v.UsageData?.RefCount ?? 0;
    const labels = v.Labels || {};
    volumeMap.set(v.Name, {
      name: v.Name,
      driver: v.Driver || 'local',
      scope: v.Scope || 'local',
      mountpoint: v.Mountpoint || null,
      createdAt: v.CreatedAt || null,
      labels,
      composeProject: labels['com.docker.compose.project'] || null,
      composeVolume: labels['com.docker.compose.volume'] || null,
      size,
      sizeFormatted: formatBytes(size),
      refCount,
      unused: refCount === 0,
      containers: [],
    });
  }

  // Volumes présents dans df mais absents de listVolumes (rare)
  for (const [name, dfVol] of dfByName) {
    if (volumeMap.has(name)) continue;
    const refCount = dfVol.UsageData?.RefCount ?? 0;
    const size = dfVol.UsageData?.Size || 0;
    volumeMap.set(name, {
      name,
      driver: 'local',
      scope: 'local',
      mountpoint: null,
      createdAt: null,
      labels: {},
      composeProject: null,
      composeVolume: null,
      size,
      sizeFormatted: formatBytes(size),
      refCount,
      unused: refCount === 0,
      containers: [],
    });
  }

  const bindMounts = [];

  const inspects = await Promise.all(
    containers.map(async (c) => {
      try {
        const inspect = await docker.getContainer(c.Id).inspect();
        return { list: c, inspect };
      } catch {
        return { list: c, inspect: null };
      }
    }),
  );

  for (const { list: c, inspect } of inspects) {
    if (!inspect?.Mounts?.length) continue;

    const labels = inspect.Config?.Labels || c.Labels || {};
    const name = containerName(c);
    const image = inspect.Config?.Image || c.Image || '';
    const project = labels['com.docker.compose.project'] || null;
    const service = labels['com.docker.compose.service'] || null;
    const composeDir = hostComposeDir(labels);

    const containerInfo = {
      id: c.Id,
      shortId: shortId(c.Id),
      name,
      state: inspect.State?.Status || c.State,
      status: c.Status,
      image,
      project,
      service,
      composeDir,
    };

    for (const mount of inspect.Mounts) {
      if (mount.Type === 'volume' && mount.Name) {
        const vol = volumeMap.get(mount.Name);
        const attachment = {
          ...containerInfo,
          destination: mount.Destination || null,
          source: mount.Source || null,
          readOnly: mount.RW === false,
          mode: mount.Mode || (mount.RW === false ? 'ro' : 'rw'),
        };
        if (vol) {
          vol.containers.push(attachment);
        } else {
          volumeMap.set(mount.Name, {
            name: mount.Name,
            driver: 'local',
            scope: 'local',
            mountpoint: mount.Source || null,
            createdAt: null,
            labels: {},
            composeProject: null,
            composeVolume: null,
            size: 0,
            sizeFormatted: formatBytes(0),
            refCount: 0,
            unused: false,
            containers: [attachment],
          });
        }
      } else if (mount.Type === 'bind' && mount.Source) {
        bindMounts.push({
          source: mount.Source,
          destination: mount.Destination || null,
          readOnly: mount.RW === false,
          mode: mount.Mode || (mount.RW === false ? 'ro' : 'rw'),
          container: containerInfo,
        });
      }
    }
  }

  const volumes = [...volumeMap.values()].sort((a, b) => {
    if (b.size !== a.size) return b.size - a.size;
    return a.name.localeCompare(b.name);
  });

  bindMounts.sort((a, b) => {
    const cmp = a.source.localeCompare(b.source);
    if (cmp !== 0) return cmp;
    return (a.container?.name || '').localeCompare(b.container?.name || '');
  });

  const unusedVolumes = volumes.filter((v) => v.unused);
  const totalSize = volumes.reduce((s, v) => s + (v.size || 0), 0);
  const reclaimable = unusedVolumes.reduce((s, v) => s + (v.size || 0), 0);

  return {
    checkedAt: new Date().toISOString(),
    summary: {
      count: volumes.length,
      inUse: volumes.length - unusedVolumes.length,
      unused: unusedVolumes.length,
      totalSize,
      totalSizeFormatted: formatBytes(totalSize),
      reclaimable,
      reclaimableFormatted: formatBytes(reclaimable),
      bindMountCount: bindMounts.length,
    },
    volumes,
    bindMounts,
  };
}

/**
 * @param {import('dockerode')} docker
 * @param {string} name
 */
async function removeDockerVolume(docker, name) {
  const volName = String(name || '').trim();
  if (!volName) {
    return { success: false, error: 'Nom de volume requis' };
  }

  const data = await listDockerVolumes(docker);
  const vol = data.volumes.find((v) => v.name === volName);
  if (!vol) {
    return { success: false, error: 'Volume introuvable' };
  }
  if (!vol.unused || vol.containers.length > 0) {
    return {
      success: false,
      error: 'Ce volume est encore utilisé par un ou plusieurs conteneurs',
    };
  }

  try {
    await docker.getVolume(volName).remove();
    return {
      success: true,
      removed: volName,
      sizeFormatted: vol.sizeFormatted,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Échec de la suppression du volume',
    };
  }
}

/**
 * @param {import('dockerode')} docker
 */
async function pruneUnusedDockerVolumes(docker) {
  const before = await listDockerVolumes(docker);
  const unusedCount = before.summary.unused;
  if (!unusedCount) {
    return {
      success: true,
      removed: 0,
      spaceReclaimed: 0,
      spaceReclaimedFormatted: formatBytes(0),
      volumesDeleted: [],
    };
  }

  try {
    const result = await docker.pruneVolumes();
    const deleted = result.VolumesDeleted || [];
    const spaceReclaimed = result.SpaceReclaimed || 0;
    return {
      success: true,
      removed: deleted.length,
      spaceReclaimed,
      spaceReclaimedFormatted: formatBytes(spaceReclaimed),
      volumesDeleted: deleted,
    };
  } catch (err) {
    return {
      success: false,
      error: err.message || 'Échec du prune des volumes',
    };
  }
}

module.exports = {
  listDockerVolumes,
  removeDockerVolume,
  pruneUnusedDockerVolumes,
};

/**
 * Configs stockage S3 (SeaweedFS) depuis STORAGE_* dans .env
 */
function envBool(v, fallback = false) {
  if (v == null || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

function readStoragePrefix(prefix) {
  const driver = (process.env[`${prefix}_DRIVER`] || '').trim().toLowerCase();
  const key = (process.env[`${prefix}_KEY`] || '').trim();
  const secret = (process.env[`${prefix}_SECRET`] || '').trim();
  const bucket = (process.env[`${prefix}_BUCKET`] || '').trim();
  const endpoint = (process.env[`${prefix}_ENDPOINT`] || '')
    .trim()
    .replace(/\/$/, '');
  const region = (process.env[`${prefix}_REGION`] || 'us-east-1').trim();
  const forcePathStyle =
    envBool(process.env[`${prefix}_FORCE_PATH_STYLE`], true) ||
    envBool(process.env[`${prefix}_PATH_STYLE`], true);

  if (!bucket || !endpoint) return null;

  return {
    prefix,
    driver: driver || 's3',
    key: key || null,
    secret: secret || null,
    bucket,
    endpoint,
    region,
    forcePathStyle,
    hasCredentials: Boolean(key && secret),
  };
}

/**
 * Buckets connus (ordre d’affichage).
 * expectedAccess: ce qu’on attend (vérifié ensuite anonymement).
 */
const STORAGE_DEFS = [
  {
    id: 'public',
    prefix: 'STORAGE_PUBLIC',
    instanceId: 'vps',
    instanceLabel: 'VPS',
    expectedAccess: 'public',
  },
  {
    id: 'wordpress',
    prefix: 'STORAGE_WORDPRESS',
    instanceId: 'vps',
    instanceLabel: 'VPS',
    expectedAccess: 'public',
  },
  {
    id: 'regis',
    prefix: 'STORAGE_REGIS',
    instanceId: 'nas',
    instanceLabel: 'NAS Unraid',
    expectedAccess: 'private',
  },
  {
    id: 'sixmyk',
    prefix: 'STORAGE_SIXMYK',
    instanceId: 'nas',
    instanceLabel: 'NAS Unraid',
    expectedAccess: 'private',
  },
  {
    id: 'perso',
    prefix: 'STORAGE_PERSO',
    instanceId: 'nas',
    instanceLabel: 'NAS Unraid',
    expectedAccess: 'private',
  },
];

function listConfiguredStorages() {
  const out = [];
  for (const def of STORAGE_DEFS) {
    const cfg = readStoragePrefix(def.prefix);
    if (!cfg) continue;
    out.push({
      ...def,
      ...cfg,
    });
  }
  return out;
}

function groupByInstance(storages) {
  const map = new Map();
  for (const s of storages) {
    if (!map.has(s.instanceId)) {
      map.set(s.instanceId, {
        id: s.instanceId,
        label: s.instanceLabel,
        endpoint: s.endpoint,
        expectedAccess: s.expectedAccess,
        buckets: [],
      });
    }
    const inst = map.get(s.instanceId);
    // Unraid : buckets privés → instance privée
    if (s.expectedAccess === 'private') inst.expectedAccess = 'private';
    if (s.expectedAccess === 'public' && inst.buckets.length === 0) {
      inst.expectedAccess = 'public';
    }
    inst.buckets.push(s);
    // endpoint d’instance = premier / le plus fréquent
    if (!inst.endpoint) inst.endpoint = s.endpoint;
  }
  return Array.from(map.values());
}

module.exports = {
  STORAGE_DEFS,
  listConfiguredStorages,
  groupByInstance,
  readStoragePrefix,
};

/**
 * Probes SeaweedFS / S3 : auth, list objets, accès anonyme.
 */
const {
  S3Client,
  HeadBucketCommand,
  ListObjectsV2Command,
  ListBucketsCommand,
} = require('@aws-sdk/client-s3');
const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const {
  listConfiguredStorages,
  groupByInstance,
} = require('./seaweed-storage');

function createClient(cfg, { anonymous = false } = {}) {
  const credentials =
    !anonymous && cfg.hasCredentials
      ? { accessKeyId: cfg.key, secretAccessKey: cfg.secret }
      : undefined;

  return new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region || 'us-east-1',
    forcePathStyle: cfg.forcePathStyle !== false,
    credentials,
    // Sans credentials AWS SDK refuse — pour anonyme on utilise fetch HTTP
  });
}

async function probeAnonymousList(cfg) {
  const url = `${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}?list-type=2&max-keys=1`;
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: ctrl.signal,
      headers: { Accept: 'application/xml, text/xml, */*' },
    });
    const ms = Date.now() - started;
    const body = await res.text().catch(() => '');
    const listable =
      res.ok &&
      (/ListBucketResult/i.test(body) || /<Contents[\s>]/i.test(body));
    return {
      ok: res.status < 500,
      status: res.status,
      ms,
      listable: Boolean(listable),
      denied: res.status === 401 || res.status === 403,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      ms: Date.now() - started,
      listable: false,
      denied: false,
      error: err.message || 'Erreur anonyme',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeAnonymousObject(cfg, key) {
  if (!key) {
    return { tested: false, readable: false };
  }
  const url = `${cfg.endpoint}/${encodeURIComponent(cfg.bucket)}/${key
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: ctrl.signal,
      headers: { Range: 'bytes=0-0' },
    });
    return {
      tested: true,
      readable: res.ok || res.status === 206,
      status: res.status,
      ms: Date.now() - started,
      key,
    };
  } catch (err) {
    return {
      tested: true,
      readable: false,
      status: null,
      ms: Date.now() - started,
      key,
      error: err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeBucketAuth(cfg) {
  if (!cfg.hasCredentials) {
    return {
      ok: false,
      error: 'Clés S3 manquantes',
      objectCount: null,
      sampleBytes: null,
      totalBytes: null,
      truncated: false,
      sampleKey: null,
    };
  }

  const client = createClient(cfg);
  const started = Date.now();
  /** Sécurité : ~500k objets max / ~45s pour ne pas bloquer l’API */
  const MAX_PAGES = 500;
  const MAX_MS = 45000;
  try {
    await client.send(new HeadBucketCommand({ Bucket: cfg.bucket }));

    let objectCount = 0;
    let totalBytes = 0;
    let sampleKey = null;
    let continuationToken = undefined;
    let truncated = false;
    let pages = 0;

    do {
      if (Date.now() - started > MAX_MS || pages >= MAX_PAGES) {
        truncated = true;
        break;
      }
      pages += 1;
      const listed = await client.send(
        new ListObjectsV2Command({
          Bucket: cfg.bucket,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
        }),
      );
      const contents = listed.Contents || [];
      if (!sampleKey) {
        sampleKey = contents.find((o) => o.Key)?.Key || null;
      }
      objectCount += listed.KeyCount ?? contents.length;
      for (const o of contents) {
        totalBytes += o.Size || 0;
      }
      continuationToken = listed.IsTruncated
        ? listed.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return {
      ok: true,
      ms: Date.now() - started,
      objectCount,
      truncated,
      sampleBytes: totalBytes,
      totalBytes,
      sampleKey,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - started,
      objectCount: null,
      sampleBytes: null,
      totalBytes: null,
      truncated: false,
      sampleKey: null,
      error: err.message || 'Erreur S3',
      code: err.name || err.Code || null,
    };
  } finally {
    client.destroy?.();
  }
}

function accessVerdict(expected, anonymousList, anonymousObject) {
  // Public = lecture objet anonyme (listing est souvent 403 même sur bucket « public »)
  // Privé = ni listing ni lecture objet anonymes
  let observed;
  let detail;

  if (expected === 'public') {
    if (anonymousObject?.tested) {
      observed = anonymousObject.readable ? 'public' : 'private';
      detail = anonymousObject.readable
        ? 'Public (OK) — objet lisible sans auth'
        : 'Attendu public — objet non lisible anonymement';
    } else if (anonymousList.listable) {
      observed = 'public';
      detail = 'Public (OK) — listing anonyme';
    } else {
      observed = 'unknown';
      detail =
        'Attendu public — bucket vide ou listing fermé (pas d’objet à tester)';
    }
  } else {
    const leaked =
      anonymousList.listable || Boolean(anonymousObject?.readable);
    observed = leaked ? 'public' : 'private';
    detail = leaked
      ? 'Attendu privé — accès anonyme possible !'
      : 'Privé (OK)';
  }

  const match =
    observed === 'unknown' ? null : expected === observed;

  return {
    expected,
    observed: observed === 'unknown' ? 'private' : observed,
    match,
    inconclusive: observed === 'unknown',
    label:
      match === null
        ? detail
        : match
          ? detail
          : detail,
  };
}

async function probeEndpoint(endpoint) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      signal: ctrl.signal,
    });
    return {
      ok: res.status < 500,
      status: res.status,
      ms: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      ms: Date.now() - started,
      error: err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function dockerSeaweedStatus() {
  try {
    const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });
    const containers = await docker.listContainers({
      all: true,
      filters: { name: ['seaweedfs'] },
    });
    const c =
      containers.find((x) =>
        (x.Names || []).some((n) => n.replace(/^\//, '') === 'seaweedfs'),
      ) || containers[0];
    if (!c) {
      return { found: false };
    }
    return {
      found: true,
      id: c.Id?.slice(0, 12),
      state: c.State,
      status: c.Status,
      image: c.Image,
    };
  } catch (err) {
    return { found: false, error: err.message };
  }
}

async function listRemoteBuckets(cfg) {
  if (!cfg.hasCredentials) return { ok: false, buckets: [], error: 'No credentials' };
  const client = createClient(cfg);
  try {
    const out = await client.send(new ListBucketsCommand({}));
    return {
      ok: true,
      buckets: (out.Buckets || []).map((b) => b.Name).filter(Boolean),
    };
  } catch (err) {
    return { ok: false, buckets: [], error: err.message };
  } finally {
    client.destroy?.();
  }
}

/**
 * Vue d’ensemble : instances VPS + NAS + buckets.
 */
async function getSeaweedOverview() {
  const storages = listConfiguredStorages();
  const instances = groupByInstance(storages);
  const docker = await dockerSeaweedStatus();

  const instanceResults = [];

  for (const inst of instances) {
    const endpointProbe = await probeEndpoint(inst.endpoint);
    const credCfg = inst.buckets.find((b) => b.hasCredentials);
    const expectedNames = new Set(inst.buckets.map((b) => b.bucket));
    let remoteBuckets = null;
    let unexpectedBuckets = [];
    if (credCfg) {
      remoteBuckets = await listRemoteBuckets(credCfg);
      if (remoteBuckets.ok) {
        unexpectedBuckets = (remoteBuckets.buckets || []).filter(
          (name) => !expectedNames.has(name),
        );
      }
    }

    const bucketResults = [];
    for (const b of inst.buckets) {
      const auth = await probeBucketAuth(b);
      const anonymous = await probeAnonymousList(b);
      let anonymousObject = { tested: false, readable: false };
      if (auth.ok && auth.sampleKey) {
        anonymousObject = await probeAnonymousObject(b, auth.sampleKey);
      } else if (b.expectedAccess === 'private' && auth.ok) {
        // Pas d’objet : listing anonyme suffit pour « privé »
        anonymousObject = { tested: false, readable: false };
      }
      const access = accessVerdict(b.expectedAccess, anonymous, anonymousObject);
      bucketResults.push({
        id: b.id,
        name: b.bucket,
        expectedAccess: b.expectedAccess,
        hasCredentials: b.hasCredentials,
        auth,
        anonymous,
        anonymousObject,
        access,
      });
    }

    const allMatch = bucketResults.every(
      (b) => b.access.match === true || b.access.inconclusive,
    );
    const anyMismatch = bucketResults.some((b) => b.access.match === false);
    const anyAuthOk = bucketResults.some((b) => b.auth.ok);

    instanceResults.push({
      id: inst.id,
      label: inst.label,
      endpoint: inst.endpoint,
      expectedAccess: inst.expectedAccess,
      configuredBuckets: inst.buckets.map((b) => b.bucket),
      endpointProbe,
      remoteBuckets,
      unexpectedBuckets,
      healthy: endpointProbe.ok && anyAuthOk,
      accessOk: !anyMismatch && allMatch,
      buckets: bucketResults,
      docker: inst.id === 'vps' ? docker : null,
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    instances: instanceResults,
    configured: storages.length > 0,
  };
}

module.exports = {
  getSeaweedOverview,
  probeBucketAuth,
  probeAnonymousList,
};

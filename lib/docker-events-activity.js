/**
 * Écoute docker events → journal d’activité (actions hors panel).
 * Déduplique avec les actions panel via shouldSuppressDockerEvent.
 */

const Docker = require('dockerode');
const { DOCKER_SOCKET_PATH } = require('../config');
const {
  logAction,
  shouldSuppressDockerEvent,
} = require('./activity-log');

const CONTAINER_ACTIONS = new Set([
  'start',
  'stop',
  'restart',
  'destroy',
  'pause',
  'unpause',
  'oom',
  'rename',
]);

const VOLUME_ACTIONS = new Set(['create', 'destroy']);

const IMAGE_ACTIONS = new Set(['delete', 'load']);

/** Agrège stop/start/restart sur ~1s pour éviter 3 lignes par `docker restart` */
const RESTART_DEBOUNCE_MS = 900;
const pendingContainer = new Map();

let started = false;
let stream = null;
let reconnectTimer = null;
let backoffMs = 2000;

function containerName(event) {
  const attrs = event.Actor?.Attributes || {};
  const name = (attrs.name || '').replace(/^\//, '');
  if (name) return name;
  const id = event.Actor?.ID || event.id || '';
  return id ? String(id).slice(0, 12) : null;
}

function buildContainerEntry(action, name, attrs) {
  const image = attrs.image || null;
  const exitCode =
    attrs.exitCode != null ? String(attrs.exitCode) : null;

  const summaries = {
    start: `Conteneur « ${name} » démarré`,
    stop: `Conteneur « ${name} » arrêté`,
    restart: `Conteneur « ${name} » redémarré`,
    destroy: `Conteneur « ${name} » supprimé`,
    pause: `Conteneur « ${name} » mis en pause`,
    unpause: `Conteneur « ${name} » repris`,
    oom: `Conteneur « ${name} » tué (OOM)`,
    rename: `Conteneur renommé → « ${name} »`,
  };

  const actionMap = {
    start: 'container.start',
    stop: 'container.stop',
    restart: 'container.restart',
    destroy: 'container.remove',
    pause: 'container.pause',
    unpause: 'container.unpause',
    oom: 'container.oom',
    rename: 'container.rename',
  };

  return {
    category: 'docker',
    action: actionMap[action],
    target: name,
    summary: summaries[action],
    status: action === 'oom' ? 'error' : 'success',
    source: 'daemon',
    detail: {
      event: action,
      image,
      exitCode,
      from: 'docker-events',
    },
    error: action === 'oom' ? 'Out of memory' : null,
  };
}

function flushPendingContainer(name) {
  const buf = pendingContainer.get(name);
  if (!buf) return;
  pendingContainer.delete(name);
  clearTimeout(buf.timer);

  const acts = buf.actions;
  let chosen = null;
  if (acts.has('restart') || (acts.has('stop') && acts.has('start'))) {
    chosen = 'restart';
  } else if (acts.has('stop')) {
    chosen = 'stop';
  } else if (acts.has('start')) {
    chosen = 'start';
  }
  if (!chosen) return;
  if (shouldSuppressDockerEvent(chosen, name)) return;
  if (shouldSuppressDockerEvent(`container.${chosen}`, name)) return;

  logAction(buildContainerEntry(chosen, name, buf.attrs || {}));
}

function queueStartStopRestart(action, name, attrs) {
  let buf = pendingContainer.get(name);
  if (!buf) {
    buf = { actions: new Set(), attrs: {}, timer: null };
    pendingContainer.set(name, buf);
  }
  buf.actions.add(action);
  buf.attrs = { ...buf.attrs, ...attrs };
  clearTimeout(buf.timer);
  buf.timer = setTimeout(() => flushPendingContainer(name), RESTART_DEBOUNCE_MS);
}

function mapContainerEvent(event) {
  const action = event.Action;
  const name = containerName(event);
  if (!name || !CONTAINER_ACTIONS.has(action)) return null;

  if (shouldSuppressDockerEvent(action, name)) return null;
  if (shouldSuppressDockerEvent(`container.${action}`, name)) return null;

  const attrs = event.Actor?.Attributes || {};

  if (action === 'start' || action === 'stop' || action === 'restart') {
    queueStartStopRestart(action, name, attrs);
    return null; // flush async
  }

  return buildContainerEntry(action, name, attrs);
}

function mapVolumeEvent(event) {
  const action = event.Action;
  if (!VOLUME_ACTIONS.has(action)) return null;
  const name =
    event.Actor?.Attributes?.name ||
    event.Actor?.ID ||
    null;
  if (!name) return null;
  if (shouldSuppressDockerEvent(action, name)) return null;
  if (shouldSuppressDockerEvent('volume.destroy', name) && action === 'destroy') {
    return null;
  }
  if (shouldSuppressDockerEvent('volume.remove', name)) return null;

  return {
    category: 'docker',
    action: action === 'destroy' ? 'volume.remove' : 'volume.create',
    target: name,
    summary:
      action === 'destroy'
        ? `Volume « ${name} » supprimé`
        : `Volume « ${name} » créé`,
    status: 'success',
    source: 'daemon',
    detail: { event: action, from: 'docker-events' },
  };
}

function mapImageEvent(event) {
  const action = event.Action;
  // Action peut être "delete:sha256:…"
  const base = String(action || '').split(':')[0];
  if (!IMAGE_ACTIONS.has(base)) return null;
  const name =
    event.Actor?.Attributes?.name ||
    (event.Actor?.ID || '').replace(/^sha256:/, '').slice(0, 12) ||
    null;
  if (!name) return null;
  if (shouldSuppressDockerEvent(base, name)) return null;
  if (shouldSuppressDockerEvent('dangling.remove', name)) return null;

  return {
    category: 'docker',
    action: base === 'delete' ? 'image.delete' : 'image.load',
    target: name,
    summary:
      base === 'delete'
        ? `Image « ${name} » supprimée`
        : `Image « ${name} » chargée`,
    status: 'success',
    source: 'daemon',
    detail: { event: base, from: 'docker-events' },
  };
}

async function handleEvent(event) {
  try {
    let entry = null;
    if (event.Type === 'container') entry = mapContainerEvent(event);
    else if (event.Type === 'volume') entry = mapVolumeEvent(event);
    else if (event.Type === 'image') entry = mapImageEvent(event);
    if (!entry) return;
    await logAction(entry);
  } catch (err) {
    console.error('docker-events handle error:', err.message);
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, 60000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
  console.warn(`docker-events: reconnect in ${delay}ms`);
}

function connect() {
  const docker = new Docker({ socketPath: DOCKER_SOCKET_PATH });
  // since: maintenant — pas d’historique au démarrage
  const since = Math.floor(Date.now() / 1000);

  docker.getEvents(
    {
      since,
      filters: {
        type: ['container', 'volume', 'image'],
        event: [
          ...CONTAINER_ACTIONS,
          ...VOLUME_ACTIONS,
          ...IMAGE_ACTIONS,
        ],
      },
    },
    (err, s) => {
      if (err) {
        console.error('docker-events connect error:', err.message);
        scheduleReconnect();
        return;
      }
      stream = s;
      backoffMs = 2000;
      console.log('docker-events: listening');

      let buffer = '';
      s.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            handleEvent(JSON.parse(trimmed));
          } catch {
            // ligne partielle / bruit
          }
        }
      });

      s.on('error', (e) => {
        console.error('docker-events stream error:', e.message);
        try {
          s.destroy();
        } catch {
          /* ignore */
        }
        stream = null;
        scheduleReconnect();
      });

      s.on('end', () => {
        console.warn('docker-events stream ended');
        stream = null;
        scheduleReconnect();
      });
    },
  );
}

function startDockerEventsActivity() {
  if (started) return;
  started = true;
  connect();
}

function stopDockerEventsActivity() {
  started = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  for (const [, buf] of pendingContainer) {
    clearTimeout(buf.timer);
  }
  pendingContainer.clear();
  if (stream) {
    try {
      stream.destroy();
    } catch {
      /* ignore */
    }
    stream = null;
  }
}

module.exports = {
  startDockerEventsActivity,
  stopDockerEventsActivity,
};

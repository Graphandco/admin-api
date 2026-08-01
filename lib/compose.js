/**
 * Helpers docker compose (résolution chemins hostfs + édition image)
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const HOST_FS = '/hostfs';

function hostPathCandidates(hostPath) {
  if (!hostPath) return [];
  if (hostPath.startsWith(HOST_FS + '/') || hostPath === HOST_FS) {
    return [hostPath];
  }
  const abs = hostPath.startsWith('/') ? hostPath : `/${hostPath}`;
  const candidates = [path.posix.join(HOST_FS, abs.replace(/^\//, ''))];
  if (abs === '/home/graphandco/www' || abs.startsWith('/home/graphandco/www/')) {
    const mapped = abs.replace(/^\/home\/graphandco\/www/, '/var/www');
    candidates.push(path.posix.join(HOST_FS, mapped.replace(/^\//, '')));
  }
  return candidates;
}

/**
 * Résout le répertoire compose accessible depuis le conteneur admin-api.
 */
function resolveComposeDir(workingDir, project) {
  const projectsRoot = process.env.COMPOSE_PROJECTS_ROOT || '/var/www/docker-stack';
  const hostDir = workingDir || (project ? `${projectsRoot}/${project}` : null);
  if (!hostDir) return null;
  for (const candidate of hostPathCandidates(hostDir)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return hostPathCandidates(hostDir)[0] || null;
}

function getComposeContext(inspect) {
  const labels = inspect.Config?.Labels || {};
  const project = labels['com.docker.compose.project'];
  const service = labels['com.docker.compose.service'];
  const workingDir = labels['com.docker.compose.project.working_dir'];
  const configFiles = labels['com.docker.compose.project.config_files'];
  const baseDir = resolveComposeDir(workingDir, project);
  return { project, service, workingDir, baseDir, configFiles };
}

function shellQuote(value) {
  return JSON.stringify(String(value));
}

function resolveHostFile(filePath, baseDir) {
  if (!filePath) return null;
  if (path.isAbsolute(filePath)) {
    for (const c of hostPathCandidates(filePath)) {
      if (fs.existsSync(c)) return c;
    }
    return hostPathCandidates(filePath)[0] || null;
  }
  if (!baseDir) return null;
  const candidate = path.join(baseDir, filePath);
  return fs.existsSync(candidate) ? candidate : candidate;
}

/**
 * Fichier compose principal à éditer (image du service).
 */
function findComposeFile(baseDir, configFilesLabel) {
  if (configFilesLabel) {
    const parts = String(configFilesLabel)
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const preferred = [];
    const fallback = [];
    for (const part of parts) {
      const resolved = resolveHostFile(part, baseDir);
      if (!resolved) continue;
      if (/override/i.test(path.basename(part))) {
        fallback.push(resolved);
      } else {
        preferred.push(resolved);
      }
    }
    for (const f of preferred) {
      if (fs.existsSync(f)) return f;
    }
    for (const f of fallback) {
      if (fs.existsSync(f)) return f;
    }
  }

  if (!baseDir) return null;
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const candidate = path.join(baseDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Met à jour services[service].image dans le fichier compose.
 * Remplacement ciblé de la ligne image pour préserver le formatage.
 */
function updateServiceImage(composeFile, service, newImage) {
  if (!composeFile || !fs.existsSync(composeFile)) {
    throw new Error(`Fichier compose introuvable: ${composeFile}`);
  }
  const raw = fs.readFileSync(composeFile, 'utf8');
  const doc = yaml.load(raw);
  if (!doc || typeof doc !== 'object' || !doc.services) {
    throw new Error('Fichier compose invalide (pas de services)');
  }
  if (!doc.services[service]) {
    throw new Error(
      `Service « ${service} » introuvable dans ${path.basename(composeFile)}`,
    );
  }
  const previousImage = doc.services[service].image || null;

  const lines = raw.split('\n');
  const serviceRe = new RegExp(`^([ \\t]*)${escapeRegex(service)}:\\s*(#.*)?$`);
  let serviceIndent = null;
  let serviceIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(serviceRe);
    if (m) {
      serviceIndent = m[1];
      serviceIdx = i;
      break;
    }
  }

  let updated = false;
  if (serviceIdx >= 0) {
    const childIndentMin = serviceIndent.length + 1;
    for (let i = serviceIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
      const indent = (line.match(/^([ \t]*)/) || ['', ''])[1].length;
      if (indent <= serviceIndent.length) break;
      if (indent < childIndentMin) continue;
      const imgMatch = line.match(/^([ \t]*)image:\s*(.+?)\s*$/);
      if (imgMatch && imgMatch[1].length === indent) {
        const quote =
          /^["']/.test(imgMatch[2].trim()) ? imgMatch[2].trim()[0] : '';
        const rendered = quote
          ? `${quote}${newImage}${quote}`
          : newImage;
        lines[i] = `${imgMatch[1]}image: ${rendered}`;
        updated = true;
        break;
      }
    }
  }

  let next;
  if (updated) {
    next = lines.join('\n');
  } else {
    doc.services[service].image = newImage;
    next = yaml.dump(doc, {
      lineWidth: -1,
      noRefs: true,
      quotingType: '"',
      forceQuotes: false,
    });
  }

  const tmp = `${composeFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, composeFile);

  return { previousImage, newImage, composeFile };
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = {
  HOST_FS,
  resolveComposeDir,
  getComposeContext,
  shellQuote,
  findComposeFile,
  updateServiceImage,
};

/**
 * Helpers docker compose (résolution chemins hostfs + édition image)
 *
 * admin-api voit les fichiers sous /hostfs/var/www/...
 * Le daemon Docker doit résoudre les volumes via /var/www/... (sans /hostfs).
 * → -f = chemin conteneur (/hostfs/...)
 * → --project-directory = chemin hôte (/var/www/...)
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
  // Nouveau raccourci : /home/graphandco/docker-stack → /var/www/docker-stack
  if (
    abs === '/home/graphandco/docker-stack' ||
    abs.startsWith('/home/graphandco/docker-stack/')
  ) {
    const mapped = abs.replace(
      /^\/home\/graphandco\/docker-stack/,
      '/var/www/docker-stack',
    );
    candidates.push(path.posix.join(HOST_FS, mapped.replace(/^\//, '')));
  }
  // Ancien raccourci (encore présent dans les labels compose des conteneurs) :
  // /home/graphandco/www → /var/www
  if (abs === '/home/graphandco/www' || abs.startsWith('/home/graphandco/www/')) {
    const mapped = abs.replace(/^\/home\/graphandco\/www/, '/var/www');
    candidates.push(path.posix.join(HOST_FS, mapped.replace(/^\//, '')));
  }
  return candidates;
}

/** /hostfs/var/www/... → /var/www/... (chemin vu par le daemon) */
function toHostPath(containerOrHostPath) {
  if (!containerOrHostPath) return null;
  if (containerOrHostPath === HOST_FS) return '/';
  if (containerOrHostPath.startsWith(HOST_FS + '/')) {
    return containerOrHostPath.slice(HOST_FS.length) || '/';
  }
  return containerOrHostPath;
}

/** /var/www/... → /hostfs/var/www/... (lisible dans admin-api) */
function toContainerPath(hostOrContainerPath) {
  if (!hostOrContainerPath) return null;
  if (
    hostOrContainerPath === HOST_FS ||
    hostOrContainerPath.startsWith(HOST_FS + '/')
  ) {
    return hostOrContainerPath;
  }
  const abs = hostOrContainerPath.startsWith('/')
    ? hostOrContainerPath
    : `/${hostOrContainerPath}`;
  return path.posix.join(HOST_FS, abs.replace(/^\//, ''));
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
  return {
    project,
    service,
    workingDir,
    baseDir,
    projectDirectory: toHostPath(baseDir),
    configFiles,
  };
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
 * Fichiers compose à passer en -f (chemins /hostfs/... lisibles dans admin-api).
 */
function resolveComposeFiles(baseDir, configFilesLabel) {
  if (configFilesLabel) {
    const parts = String(configFilesLabel)
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const resolved = [];
    for (const part of parts) {
      const r = resolveHostFile(part, baseDir);
      if (r && fs.existsSync(r)) resolved.push(r);
    }
    if (resolved.length) return resolved;
  }
  const one = findComposeFile(baseDir, configFilesLabel);
  return one ? [one] : [];
}

/**
 * Préfixe `docker compose -p … --project-directory <hôte> -f <hostfs>…`
 * Ne pas `cd` dans /hostfs : le daemon monterait /hostfs/... au lieu de /var/www/...
 *
 * @param {{ project?: string, baseDir: string, configFiles?: string }} ctx
 * @param {string[]} args arguments après le préfixe (ex: ['up','-d','--force-recreate', service])
 */
function buildComposeCommand(ctx, args) {
  const baseDir = ctx.baseDir;
  const projectDir = ctx.projectDirectory || toHostPath(baseDir);
  if (!projectDir) {
    throw new Error('project-directory compose introuvable');
  }
  const files = resolveComposeFiles(baseDir, ctx.configFiles);
  const tokens = ['docker', 'compose'];
  if (ctx.project) {
    tokens.push('-p', ctx.project);
  }
  tokens.push('--project-directory', projectDir);
  for (const f of files) {
    tokens.push('-f', f);
  }
  for (const a of args || []) {
    tokens.push(String(a));
  }
  return tokens.map(shellQuote).join(' ');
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
  hostPathCandidates,
  toHostPath,
  toContainerPath,
  resolveComposeDir,
  getComposeContext,
  shellQuote,
  findComposeFile,
  resolveComposeFiles,
  buildComposeCommand,
  updateServiceImage,
};

/**
 * Routes déploiement - lance les scripts deploy.sh des projets via une image Docker
 * avec gh + docker, suivi d'état via fichier JSON.
 * + déploiements registry (liste sites + update compose + pull + recreate).
 */
const express = require('express');
const { spawn, exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const {
  DEPLOY_PROJECTS_FILE,
  DEPLOY_RUNNER_IMAGE,
  GH_TOKEN,
  DOCKER_SOCKET_PATH,
} = require('../config');
const { docker, pullImage } = require('../lib/docker-pull');
const {
  getComposeContext,
  shellQuote,
  findComposeFile,
  updateServiceImage,
} = require('../lib/compose');
const {
  pullHost,
  isCustomRegistryImage,
  parseImageRef,
} = require('../lib/registry-host');

const execAsync = promisify(exec);
const router = express.Router();

const STATUS_DIR = '/tmp';
const PROJECTS_FILE = DEPLOY_PROJECTS_FILE
  || path.join(__dirname, '..', 'deploy-projects.json');

function getStatusPath(projectId) {
  return path.join(STATUS_DIR, `deploy-${projectId}.json`);
}

async function loadProjects() {
  const data = await fs.readFile(PROJECTS_FILE, 'utf8');
  const json = JSON.parse(data);
  return json.projects || [];
}

async function getProject(projectId) {
  const projects = await loadProjects();
  return projects.find((p) => p.id === projectId);
}

/** Durée (secondes) pendant laquelle success/error reste visible. Au-delà, effacé au prochain read (rechargement = statut idle). */
const STATUS_STALE_SECONDS = 60;

async function readStatus(projectId) {
  try {
    const p = getStatusPath(projectId);
    const data = await fs.readFile(p, 'utf8');
    const status = JSON.parse(data);
    if (status.status === 'success' || status.status === 'error') {
      const finished = status.finishedAt ? new Date(status.finishedAt).getTime() : 0;
      if (Date.now() - finished > STATUS_STALE_SECONDS * 1000) {
        await fs.unlink(p).catch(() => {});
        return null;
      }
    }
    return status;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeStatus(projectId, status) {
  const p = getStatusPath(projectId);
  await fs.writeFile(p, JSON.stringify(status, null, 2), 'utf8');
}

function runDeploy(projectId, projectPath, projectLabel) {
  const fullPath = projectPath;
  const mountBase = path.dirname(path.dirname(fullPath));
  const relativePath = path.relative(mountBase, fullPath);
  const containerWorkDir = path.join('/home/graphandco/www/docker-stack', relativePath);

  const args = [
    'run', '--rm',
    '-v', `${mountBase}:/home/graphandco/www/docker-stack:rw`,
    '-v', `${DOCKER_SOCKET_PATH || '/var/run/docker.sock'}:/var/run/docker.sock`,
    '-w', containerWorkDir,
    '-e', 'HOME=/home/graphandco',
    ...(GH_TOKEN ? ['-e', `GH_TOKEN=${GH_TOKEN}`] : []),
    DEPLOY_RUNNER_IMAGE,
    './deploy.sh',
  ];

  const proc = spawn('docker', args, {
    env: { ...process.env, HOME: '/home/graphandco' },
    cwd: '/',
  });

  let output = '';
  let errOut = '';

  proc.stdout.on('data', (d) => {
    const chunk = d.toString();
    output += chunk;
  });
  proc.stderr.on('data', (d) => {
    const chunk = d.toString();
    errOut += chunk;
  });

  proc.on('close', (code) => {
    const status = {
      projectId,
      projectLabel,
      status: code === 0 ? 'success' : 'error',
      startedAt: null,
      finishedAt: new Date().toISOString(),
      output: (output + errOut).slice(-8000),
      error: code !== 0 ? `Exit code ${code}` : null,
    };
    readStatus(projectId).then((prev) => {
      if (prev?.startedAt) status.startedAt = prev.startedAt;
      writeStatus(projectId, status);
    }).catch(() => writeStatus(projectId, status));
  });

  proc.on('error', (err) => {
    writeStatus(projectId, {
      projectId,
      projectLabel,
      status: 'error',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: errOut,
      error: err.message,
    });
  });
}

/**
 * GET /projects - Liste des projets déployables
 */
router.get('/projects', async (req, res) => {
  try {
    const projects = await loadProjects();
    res.json({ success: true, projects });
  } catch (err) {
    console.error('deploy projects list error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /registry-sites — conteneurs utilisant le registry custom
 * (déclaré AVANT /:projectId pour éviter le catch-all)
 */
router.get('/registry-sites', async (req, res) => {
  try {
    const host = pullHost();
    const containers = await docker.listContainers({ all: true });
    const sites = [];

    for (const c of containers) {
      const image = c.Image || '';
      if (!isCustomRegistryImage(image)) continue;

      const parsed = parseImageRef(image);
      let project = null;
      let service = null;
      let composeFile = null;
      let workingDir = null;

      try {
        const inspect = await docker.getContainer(c.Id).inspect();
        const ctx = getComposeContext(inspect);
        project = ctx.project || null;
        service = ctx.service || null;
        workingDir = ctx.workingDir || null;
        if (ctx.baseDir) {
          const found = findComposeFile(ctx.baseDir, ctx.configFiles);
          composeFile = found || null;
        }
      } catch {
        // inspect optional for listing
      }

      const name = (c.Names?.[0] || '').replace(/^\//, '') || c.Id.substring(0, 12);
      sites.push({
        id: c.Id,
        shortId: c.Id.substring(0, 12),
        name,
        image,
        repo: parsed.repo,
        currentTag: parsed.tag,
        host: parsed.host || host,
        state: c.State,
        status: c.Status,
        project,
        service,
        composeFile: composeFile
          ? composeFile.replace(/^\/hostfs/, '')
          : null,
        workingDir,
      });
    }

    sites.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    res.json({
      success: true,
      pullHost: host,
      count: sites.length,
      sites,
    });
  } catch (err) {
    console.error('registry-sites error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /registry-redeploy — body { containerId, tag }
 * Édite le compose, pull, recreate.
 */
router.post('/registry-redeploy', async (req, res) => {
  const { containerId, tag } = req.body || {};
  const cleanTag = String(tag || '').trim();
  if (!containerId || !cleanTag) {
    return res.status(400).json({
      success: false,
      error: 'containerId et tag sont requis',
    });
  }
  if (!/^[A-Za-z0-9._-]+$/.test(cleanTag)) {
    return res.status(400).json({
      success: false,
      error: 'Tag invalide',
    });
  }

  let previousImage = null;
  let composeFile = null;
  let newImage = null;

  try {
    const container = docker.getContainer(containerId);
    const inspect = await container.inspect();
    const currentImage = inspect.Config?.Image || '';
    if (!isCustomRegistryImage(currentImage)) {
      return res.status(400).json({
        success: false,
        error: 'Ce conteneur n’utilise pas le registry custom',
      });
    }

    const ctx = getComposeContext(inspect);
    if (!ctx.project || !ctx.service || !ctx.baseDir) {
      return res.status(400).json({
        success: false,
        error: 'Conteneur non géré par docker compose ou labels manquants',
      });
    }
    if (!fsSync.existsSync(ctx.baseDir)) {
      return res.status(400).json({
        success: false,
        error: `Répertoire compose introuvable: ${ctx.baseDir}`,
      });
    }

    composeFile = findComposeFile(ctx.baseDir, ctx.configFiles);
    if (!composeFile) {
      return res.status(400).json({
        success: false,
        error: 'Fichier docker-compose.yml introuvable',
      });
    }

    const parsed = parseImageRef(currentImage);
    const host = parsed.host || pullHost();
    newImage = `${host}/${parsed.repo}:${cleanTag}`;

    const updated = updateServiceImage(composeFile, ctx.service, newImage);
    previousImage = updated.previousImage;

    await pullImage(newImage);

    const cmd = [
      `cd ${shellQuote(ctx.baseDir)}`,
      `docker compose -p ${shellQuote(ctx.project)} up -d --force-recreate --pull never ${shellQuote(ctx.service)}`,
    ].join(' && ');
    await execAsync(cmd, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 });

    res.json({
      success: true,
      image: newImage,
      previousImage,
      composeFile: composeFile.replace(/^\/hostfs/, ''),
      project: ctx.project,
      service: ctx.service,
    });
  } catch (err) {
    console.error('registry-redeploy error:', err.message);
    if (composeFile && previousImage && newImage && previousImage !== newImage) {
      try {
        const ctxInspect = await docker.getContainer(containerId).inspect();
        const ctx = getComposeContext(ctxInspect);
        if (ctx.service) {
          updateServiceImage(composeFile, ctx.service, previousImage);
        }
      } catch (rollbackErr) {
        console.error('registry-redeploy rollback failed:', rollbackErr.message);
      }
    }
    const detail = [err.message, err.stderr].filter(Boolean).join(' — ');
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du redeploy registry',
    });
  }
});

/**
 * POST /:projectId - Lance le déploiement
 */
router.post('/:projectId', async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await getProject(projectId);
    if (!project) {
      return res.status(404).json({ success: false, error: 'Projet inconnu' });
    }

    const current = await readStatus(projectId);
    if (current?.status === 'running') {
      return res.status(409).json({
        success: false,
        error: 'Un déploiement est déjà en cours',
      });
    }

    const fullPath = project.path;
    const relPath = fullPath.startsWith('/') ? fullPath.slice(1) : fullPath;
    const scriptPathHost = path.join('/hostfs', relPath, 'deploy.sh');
    try {
      await fs.access(scriptPathHost);
    } catch (e) {
      return res.status(400).json({
        success: false,
        error: `deploy.sh introuvable dans ${project.path}`,
      });
    }

    await writeStatus(projectId, {
      projectId,
      projectLabel: project.label,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      output: '',
      error: null,
    });

    runDeploy(projectId, fullPath, project.label);

    res.json({ success: true, message: 'Déploiement lancé' });
  } catch (err) {
    console.error('deploy start error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /:projectId/runs - Liste des derniers workflow runs GitHub Actions
 */
router.get('/:projectId/runs', async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await getProject(projectId);
    if (!project) {
      return res.status(404).json({ success: false, error: 'Projet inconnu' });
    }
    const repo = project.repo;
    if (!repo) {
      return res.json({ success: true, runs: [] });
    }
    if (!GH_TOKEN) {
      return res.json({ success: true, runs: [] });
    }
    const resp = await fetch(
      `https://api.github.com/repos/${repo}/actions/runs?per_page=30`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${GH_TOKEN}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }
    );
    if (!resp.ok) {
      console.error('GitHub API error:', resp.status, await resp.text());
      return res.json({ success: true, runs: [] });
    }
    const data = await resp.json();
    const runs = (data.workflow_runs || [])
      .map((r) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        conclusion: r.conclusion,
        displayTitle: r.display_title,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        htmlUrl: r.html_url,
        headBranch: r.head_branch,
      }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 5);
    res.json({ success: true, runs });
  } catch (err) {
    console.error('deploy runs error:', err.message);
    res.json({ success: true, runs: [] });
  }
});

/**
 * GET /:projectId/status - État du dernier déploiement
 * readStatus efface déjà success/error après STATUS_STALE_SECONDS.
 */
router.get('/:projectId/status', async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await getProject(projectId);
    if (!project) {
      return res.status(404).json({ success: false, error: 'Projet inconnu' });
    }
    const status = await readStatus(projectId);
    res.json({
      success: true,
      status: status || { status: 'idle', projectId, projectLabel: project.label },
    });
  } catch (err) {
    console.error('deploy status error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

/**
 * Routes déploiement registry — liste sites + update compose + pull + recreate.
 * (Ancien flux deploy-runner / GitHub Actions retiré.)
 */
const express = require('express');
const { exec } = require('child_process');
const { promisify } = require('util');
const fsSync = require('fs');
const { docker, pullImage } = require('../lib/docker-pull');
const {
  getComposeContext,
  findComposeFile,
  updateServiceImage,
  buildComposeCommand,
} = require('../lib/compose');
const {
  pullHost,
  isCustomRegistryImage,
  parseImageRef,
} = require('../lib/registry-host');
const { logAction } = require('../lib/activity-log');

const execAsync = promisify(exec);
const router = express.Router();

/**
 * GET /registry-sites — conteneurs utilisant le registry custom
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

    const cmd = buildComposeCommand(ctx, [
      'up',
      '-d',
      '--force-recreate',
      '--pull',
      'never',
      ctx.service,
    ]);
    await execAsync(cmd, { timeout: 300000, maxBuffer: 4 * 1024 * 1024 });

    await logAction({
      category: 'deploy',
      action: 'registry.redeploy',
      target: ctx.service || containerId,
      summary: `Redeploy registry « ${ctx.project}/${ctx.service} » → ${cleanTag}`,
      detail: {
        image: newImage,
        previousImage,
        project: ctx.project,
        service: ctx.service,
        tag: cleanTag,
      },
    });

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
    await logAction({
      category: 'deploy',
      action: 'registry.redeploy',
      status: 'error',
      target: String(containerId || ''),
      summary: `Échec redeploy registry (tag ${cleanTag})`,
      error: detail,
    });
    res.status(500).json({
      success: false,
      error: detail || 'Erreur lors du redeploy registry',
    });
  }
});

module.exports = router;

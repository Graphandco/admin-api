/**
 * Exécution de commandes WP-CLI via docker exec (user www-data).
 * @see https://make.wordpress.org/cli/handbook/references/internal-api/
 * @see https://developer.wordpress.org/cli/commands/
 */

const { exec } = require('child_process');
const { promisify } = require('util');
const { WP_CLI_CONTAINER } = require('../config');

const execAsync = promisify(exec);

/** UID du processus Apache WordPress — fichiers wp-content en www-data:www-data */
const WP_CLI_USER = process.env.WP_CLI_USER || 'www-data';

/**
 * Exécute une commande shell dans le conteneur WP-CLI (ex: du, ls)
 * @param {string} cmd - Commande à exécuter
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number }>}
 */
async function execInContainer(cmd) {
  const fullCmd = `docker exec -u ${WP_CLI_USER} ${WP_CLI_CONTAINER} ${cmd}`;
  try {
    const { stdout, stderr } = await execAsync(fullCmd, {
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: stdout?.trim() || '', stderr: stderr?.trim() || '', exitCode: 0 };
  } catch (err) {
    return {
      stdout: err.stdout?.trim() || '',
      stderr: err.stderr?.trim() || err.message || '',
      exitCode: err.code ?? 1,
    };
  }
}

/**
 * Exécute une commande WP-CLI dans le conteneur wordpress-wpcli.
 * @param {string[]} args - Arguments WP-CLI (ex: ['site', 'list'])
 * @param {{ format?: string|false, url?: string, timeout?: number }} options
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number }>}
 */
async function wpCliExec(args, options = {}) {
  const format = options.format !== false ? (options.format || 'json') : null;
  const url = options.url;
  const timeout = options.timeout || 15000;
  const parts = ['wp', ...args];
  if (format) parts.push(`--format=${format}`);
  if (url) {
    const escaped = url.replace(/\\/g, '\\\\').replace(/'/g, "'\\''");
    parts.push(`--url='${escaped}'`);
  }
  const cmd = `docker exec -u ${WP_CLI_USER} ${WP_CLI_CONTAINER} ${parts.join(' ')}`;
  try {
    const { stdout, stderr } = await execAsync(cmd, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: stdout?.trim() || '', stderr: stderr?.trim() || '', exitCode: 0 };
  } catch (err) {
    return {
      stdout: err.stdout?.trim() || '',
      stderr: err.stderr?.trim() || err.message || '',
      exitCode: err.code ?? 1,
    };
  }
}

/**
 * Exécute du PHP via un fichier temporaire (évite les galères d’échappement shell).
 * @param {string} phpCode
 * @param {{ url?: string, timeout?: number }} [options]
 */
async function wpEvalPhp(phpCode, options = {}) {
  const b64 = Buffer.from(phpCode, 'utf8').toString('base64');
  const write = await execInContainer(
    `sh -c 'echo ${b64} | base64 -d > /tmp/dockpanel-eval.php'`,
  );
  if (write.exitCode !== 0) {
    return {
      stdout: '',
      stderr: write.stderr || 'Impossible d’écrire le script PHP',
      exitCode: write.exitCode || 1,
    };
  }
  try {
    return await wpCliExec(['eval-file', '/tmp/dockpanel-eval.php'], {
      ...options,
      format: false,
      timeout: options.timeout || 30000,
    });
  } finally {
    await execInContainer('rm -f /tmp/dockpanel-eval.php');
  }
}

module.exports = { wpCliExec, execInContainer, wpEvalPhp };

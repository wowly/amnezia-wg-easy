'use strict';

const fs = require('node:fs/promises');
const { join } = require('node:path');
const { WG_PATH } = require('../config');
const Util = require('./Util');

const files = ['wg0.json', 'wg0.conf'];
const staging = join(WG_PATH, '.wg0-transaction');
const pending = join(staging, 'pending');
const options = { mode: 0o600, flag: 'wx' };

async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function protect(file) {
  const info = await stat(file);
  if (!info) return false;
  if (!info.isFile()) throw new Error('Expected a regular VPN configuration file');
  if ((info.mode & 0o7777) !== 0o600) {
    await fs.chmod(file, 0o600);
    if (((await fs.lstat(file)).mode & 0o7777) !== 0o600) throw new Error('Cannot secure VPN configuration');
  }
  return true;
}

async function clean() {
  await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
}

// Keep the original links until both files are back. Recovery is repeatable
// even if the process exits between renames.
async function rollback() {
  for (const name of files) {
    const original = join(staging, `old-${name}`);
    const target = join(WG_PATH, name);
    if (await protect(original)) {
      const replacement = join(staging, name);
      await fs.rm(replacement, { force: true });
      await fs.link(original, replacement);
      await fs.rename(replacement, target);
    } else if (await stat(join(staging, `absent-${name}`))) {
      await fs.rm(target, { force: true });
    } else {
      throw new Error('Missing VPN rollback file');
    }
  }
  await fs.unlink(pending);
}

async function load() {
  const dir = await stat(staging);
  if (dir) {
    if (!dir.isDirectory()) throw new Error('Invalid VPN transaction directory');
    if (await stat(pending)) await rollback();
    await clean();
  }
  const hasJson = await protect(join(WG_PATH, 'wg0.json'));
  const hasConf = await protect(join(WG_PATH, 'wg0.conf'));
  if (!hasJson && hasConf) throw new Error('Missing wg0.json. Restore the backup before starting.');
  return hasJson ? fs.readFile(join(WG_PATH, 'wg0.json'), 'utf8') : null;
}

async function stage(name, data) {
  const file = join(staging, name);
  await fs.writeFile(file, data, options);
  if (!await protect(file) || await fs.readFile(file, 'utf8') !== data) {
    throw new Error('Cannot verify staged VPN configuration');
  }
  return file;
}

async function save(config, rendered, startup) {
  await fs.mkdir(staging, { mode: 0o700 });
  let replacing = false;
  let applying = false;
  let active;
  try {
    await stage('wg0.json', JSON.stringify(config, null, 2));
    const candidate = await stage('wg0.conf', rendered);
    const stripped = await Util.exec('wg-quick strip', { args: [candidate] });
    if (!/^\[Interface\]$/m.test(stripped)) throw new Error('Invalid staged VPN configuration');

    for (const name of files) {
      const file = join(WG_PATH, name);
      if (await protect(file)) await fs.link(file, join(staging, `old-${name}`));
      else await fs.writeFile(join(staging, `absent-${name}`), '', options);
    }
    const running = !startup || (await Util.exec('wg show interfaces')).split(/\s+/).includes('wg0');
    if (running) {
      active = await Util.exec('wg showconf wg0');
      if (!active) throw new Error('Cannot snapshot active VPN configuration');
    }

    await fs.writeFile(pending, '', options);
    replacing = true;
    for (const name of files) {
      await fs.rename(join(staging, name), join(WG_PATH, name));
    }
    applying = true;
    if (startup) {
      if (running) await Util.exec('wg-quick down wg0');
      await Util.exec('wg-quick up wg0');
    } else {
      await Util.syncConfig(stripped);
    }
    await fs.unlink(pending);
    replacing = false;
  } catch (error) {
    if (!replacing) throw error;
    if (applying && startup) await Util.exec('wg-quick down wg0').catch(() => {});
    // Even if disk recovery fails, still try to restore the running VPN.
    let recoveryFailed = false;
    try {
      await rollback();
      replacing = false;
    } catch {
      recoveryFailed = true;
    }
    if (applying && active) {
      try {
        if (startup) await Util.exec('wg-quick up wg0');
        await Util.syncConfig(active);
      } catch {
        recoveryFailed = true;
      }
    }
    if (recoveryFailed) throw new Error('VPN rollback failed. Check the configuration and restart the service.');
    throw error;
  } finally {
    // If filesystem rollback itself failed, retain the protected originals for startup recovery.
    if (!replacing) {
      // A completed commit must also reach the in-memory cache if cleanup fails.
      await clean().catch(async () => clean()).catch(() => {
        // eslint-disable-next-line no-console
        console.error('Cannot remove VPN transaction files. Check storage and restart the service.');
      });
    }
  }
}

module.exports = { load, save };

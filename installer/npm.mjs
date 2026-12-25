// Every package setup installs is public, so a stale token or private registry in .npmrc must not stop it.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REGISTRY = 'https://registry.npmjs.org/';
// network and location settings a public install still needs
const KEEP = ['prefix', 'cache', 'proxy', 'https-proxy', 'noproxy', 'cafile', 'strict-ssl'];

// npm.cmd cannot be spawned without a shell, so run npm's own script with this node
export const NPM = (() => {
  const d = dirname(process.execPath);
  const cli = [join(d, 'node_modules/npm/bin/npm-cli.js'), join(d, '../lib/node_modules/npm/bin/npm-cli.js')].find(existsSync);
  return cli ? [process.execPath, cli] : [process.platform === 'win32' ? 'npm.cmd' : 'npm'];
})();

// private registries report a missing permission as E404
export const npmAuthFailed = (text) =>
  /\b(?:E401|E403|E404|ENEEDAUTH|EOTP|EAUTH\w*|ERR_INVALID_AUTH)\b|\b401 Unauthorized\b|\b403 Forbidden\b|unable to authenticate|invalid auth configuration|token (?:has )?(?:been )?(?:expired|revoked)/i.test(String(text ?? ''));

function npmSettings() {
  try {
    return JSON.parse(execFileSync(NPM[0], [...NPM.slice(1), 'config', 'list', '--json'],
      { encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return {}; }
}

// Overrides for a child environment. undefined removes a variable. No .npmrc is edited.
export function publicNpmEnv(env = process.env, settings = npmSettings()) {
  const out = {};
  for (const name of Object.keys(env)) {
    if (/^npm_config_/i.test(name) || /^(?:NPM_TOKEN|NODE_AUTH_TOKEN|NPM_AUTH_TOKEN)$/i.test(name)) out[name] = undefined;
  }
  const set = (key, value) => {
    const name = `npm_config_${key.replaceAll('-', '_')}`;
    // Windows keeps one variable per name whatever its case, so reuse the existing spelling
    out[Object.keys(out).find((k) => k.toLowerCase() === name) ?? name] = String(value);
  };
  for (const key of KEEP) if (settings[key] !== undefined && settings[key] !== null && settings[key] !== '') set(key, settings[key]);
  set('registry', REGISTRY);
  // npm refuses one path for both files and accepts paths that do not exist
  set('userconfig', join(import.meta.dirname, '.no-user-npmrc'));
  set('globalconfig', join(import.meta.dirname, '.no-global-npmrc'));
  return out;
}

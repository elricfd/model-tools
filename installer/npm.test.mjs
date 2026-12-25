import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NPM, npmAuthFailed, publicNpmEnv } from './npm.mjs';

test('recognizes registry sign-in failures only', () => {
  for (const text of ['npm error code E401', 'npm error 403 Forbidden - GET https://npm.example/x', 'npm error code ENEEDAUTH',
    'npm error code E404', 'npm error code ERR_INVALID_AUTH', 'Access token expired or revoked: token expired']) assert.ok(npmAuthFailed(text), text);
  for (const text of ['npm error code EACCES', 'npm error code ETIMEDOUT', 'added 2 packages', '', undefined]) assert.ok(!npmAuthFailed(text), text);
});

test('drops credentials and keeps proxy and prefix', () => {
  const env = publicNpmEnv({ NPM_TOKEN: 'x', NPM_CONFIG_REGISTRY: 'https://npm.example', 'npm_config_//npm.example/:_authToken': 'x', PATH: '/bin' },
    { prefix: '/p', proxy: null, 'https-proxy': 'http://proxy:8080', registry: 'https://npm.example' });
  assert.equal(env.NPM_TOKEN, undefined);
  assert.ok('NPM_TOKEN' in env && !('PATH' in env));
  assert.equal(env['npm_config_//npm.example/:_authToken'], undefined);
  assert.equal(env.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org/');
  assert.equal(env.npm_config_https_proxy, 'http://proxy:8080');
  assert.equal(env.npm_config_prefix, '/p');
  assert.ok(!('npm_config_registry' in env) && !('npm_config_proxy' in env));
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig);
});

test('npm itself ignores a broken .npmrc under the public settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npm-auth-'));
  try {
    const rc = join(dir, '.npmrc');
    writeFileSync(rc, '_auth=broken\nregistry=https://npm.invalid/\n@openai:registry=https://npm.invalid/\n//registry.npmjs.org/:_authToken=stale\n');
    const env = { ...process.env, npm_config_userconfig: rc };
    const get = (key, extra) => spawnSync(NPM[0], [...NPM.slice(1), 'config', 'get', key], { encoding: 'utf8', env: { ...env, ...extra } }).stdout.trim();
    assert.equal(get('registry'), 'https://npm.invalid/');
    const clean = publicNpmEnv(env, {});
    assert.equal(get('registry', clean), 'https://registry.npmjs.org/');
    assert.equal(get('@openai:registry', clean), 'undefined');
    assert.doesNotThrow(() => execFileSync(NPM[0], [...NPM.slice(1), 'root', '-g'], { env: { ...env, ...clean }, stdio: 'ignore' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

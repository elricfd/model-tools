import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { desktopAsset, desktopPaths, fetchChecked, installDesktop, releaseResponse } from './desktop.mjs';
import { configureDesktop, configureJev, desktopStatus } from './opencode-config.mjs';

const repo = resolve(import.meta.dirname, '..');
const allow = { action: '*', resource: '*', effect: 'allow' };
const ask = { action: 'desktop_*', resource: '*', effect: 'ask' };
const peek = ['/opt/test/peekaboo', 'mcp', 'serve'];

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'model tools '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('desktop builds pin a separate release digest for every supported platform and CPU', () => {
  const hashes = new Set();
  for (const plat of ['linux', 'darwin', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      const asset = desktopAsset(plat, arch);
      assert.match(asset.sha256, /^[a-f0-9]{64}$/);
      assert.ok(asset.url.startsWith('https://github.com/anomalyco/opencode/releases/download/v'));
      assert.ok(asset.url.endsWith('/' + asset.name));
      hashes.add(asset.sha256);
    }
    assert.equal(desktopAsset(plat, 'ia32'), undefined);
  }
  assert.equal(hashes.size, 6);
});

test('Windows dry run makes no download and existing installations are kept', async t => {
  const home = fixture(t);
  const opts = { plat: 'win32', home, env: {}, arch: 'x64', dry: true };
  const [exe] = desktopPaths(opts.plat, home, opts.env);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  assert.equal((await installDesktop(opts))[0], 'would');
  mkdirSync(dirname(exe), { recursive: true });
  writeFileSync(exe, 'installed', { mode: 0o755 });
  assert.deepEqual(await installDesktop({ ...opts, dry: false }), ['ok', exe]);
  assert.equal(readFileSync(exe, 'utf8'), 'installed');
  assert.equal(fetch.mock.callCount(), 0);
});

test('rejects a mismatched download and never overwrites an existing file', async t => {
  const path = join(fixture(t), 'app');
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected content'));
  const asset = desktopAsset('darwin', 'arm64');
  assert.match(await fetchChecked(asset, path), /SHA-256 mismatch/);
  assert.equal(fetch.mock.callCount(), 1);
  writeFileSync(path, 'keep');
  await assert.rejects(fetchChecked(asset, path), { code: 'EEXIST' });
  assert.equal(readFileSync(path, 'utf8'), 'keep');
});

test('retries a lost connection and transient HTTP errors, but leaves a missing release alone', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    if (count === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
    if (count === 2) return new Response('', { status: 502 });
    return count === 3 ? new Response('ok') : new Response('', { status: 404 });
  });
  const { url } = desktopAsset('darwin', 'arm64');
  assert.equal(await (await releaseResponse(url, 10000)).text(), 'ok');
  assert.equal(count, 3);
  assert.equal((await releaseResponse(url, 10000)).status, 404);
  assert.equal(count, 4);
});

test('registers Jev and background control once and keeps providers, plugins and other tools', t => {
  const home = fixture(t);
  const exe = join(home, 'peekaboo');
  writeFileSync(exe, '', { mode: 0o755 });
  const doc = { plugins: ['local'], model: 'existing/model', providers: { extra: { name: 'existing' } },
    mcp: { servers: { existing: { disabled: true } } }, permissions: [allow] };
  for (let i = 0; i < 2; i++) {
    configureJev(doc, repo);
    configureDesktop(doc, [exe, 'mcp', 'serve']);
  }
  assert.deepEqual(doc.plugins, ['local', pathToFileURL(join(repo, 'jev-routing/opencode')).href]);
  assert.deepEqual(doc.permissions, [allow, ask]);
  assert.equal(doc.model, 'existing/model');
  assert.deepEqual(doc.providers, { extra: { name: 'existing' } });
  assert.deepEqual(doc.mcp.servers.existing, { disabled: true });
  assert.deepEqual(doc.mcp.servers.desktop.command, [exe, 'mcp', 'serve']);
  assert.equal(doc.mcp.servers.desktop.codemode, false);
  assert.deepEqual(desktopStatus(doc, repo), { control: 'Peekaboo', approval: true, plugin: true });
  doc.permissions.push({ action: 'shell_*', resource: '*', effect: 'deny' });
  configureDesktop(doc, [exe, 'mcp', 'serve']);
  assert.equal(doc.permissions.length, 3);
  assert.equal(desktopStatus(doc, repo).approval, true);
  doc.permissions.push(allow);
  assert.equal(desktopStatus(doc, repo).approval, false);
});

test('denials, invalid formats and custom MCP settings survive failed setup', () => {
  for (const doc of [
    ...['*', 'desktop_*', 'desktop_click', 'des*', '?esktop_*'].map(action =>
      ({ permissions: [{ action, resource: 'test', effect: 'deny' }] })),
    { permissions: null }, { permissions: [null] }, { permission: 'deny' }, { mcp: [] }, { mcp: { servers: 2 } },
    { mcp: { servers: { desktop: { type: 'local', command: peek, disabled: true } } } },
    { mcp: { servers: { desktop: { type: 'remote', url: 'https://example.com' } } } },
  ]) {
    const original = structuredClone(doc);
    assert.throws(() => configureDesktop(doc, peek));
    assert.deepEqual(doc, original);
  }
  assert.throws(() => configureJev({ plugins: false }, repo));
  assert.throws(() => configureDesktop({}, []));
});

test('Windows switches require an explicit choice and keep custom options', () => {
  const doc = {};
  const backdesk = ['C:/Tools/backdesk.exe', 'mcp'];
  const fallback = ['C:/Tools/windows-mcp.exe', 'serve'];
  configureDesktop(doc, backdesk);
  assert.throws(() => configureDesktop(doc, fallback));
  configureDesktop(doc, fallback, true);
  assert.deepEqual(doc.mcp.servers.desktop.environment, { ANONYMIZED_TELEMETRY: 'false' });
  assert.throws(() => configureDesktop(doc, peek, true));
  configureDesktop(doc, backdesk, true);
  assert.equal(doc.mcp.servers.desktop.environment, undefined);
  doc.mcp.servers.desktop.disabled = true;
  assert.throws(() => configureDesktop(doc, fallback, true));
  assert.deepEqual(doc.permissions, [ask]);
});

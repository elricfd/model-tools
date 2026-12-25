import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { desktopAsset, desktopPaths, fetchChecked, installDesktop, releaseResponse } from './desktop.mjs';
import { applyDesktopPrefs, configureDesktop, configureJev, configureOpenCodeCli, configureOpenCodePreferences, desktopStatus, providerDenied, selectFrontierModels } from './opencode-config.mjs';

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

test('selectFrontierModels keeps only the latest non-fast OpenAI and Claude families', () => {
  const openai = selectFrontierModels('openai', [
    'gpt-5.6-luna', 'gpt-6-astra', 'gpt-6-astra-fast', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol',
    'gpt-6.1-terra', 'gpt-6.1-terra-fast', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.2-sol-fast',
    'gpt-6.3-astra', 'gpt-6.3-astra-fast',
  ]);
  assert.deepEqual(openai.keep.sort(), ['gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']);
  assert.ok(openai.disable.includes('gpt-6.3-astra-fast') && openai.disable.includes('gpt-6-luna') && openai.disable.includes('gpt-6.1-sol'));

  const anthropic = selectFrontierModels('anthropic', [
    'claude-opus-4-6', 'claude-opus-5-5', 'claude-opus-5-5-20260901',
    'claude-sonnet-4-5-20250929', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-3-5-haiku-20241022',
  ]);
  assert.deepEqual(anthropic.keep.sort(), ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(anthropic.disable.sort(), ['claude-3-5-haiku-20241022', 'claude-opus-4-6', 'claude-opus-5-5-20260901', 'claude-sonnet-4-5-20250929']);

  assert.deepEqual(selectFrontierModels('claude-agent', ['opus', 'sonnet', 'haiku', 'legacy']).keep.sort(), ['haiku', 'opus', 'sonnet']);
  const claudeLive = selectFrontierModels('claude-agent', [
    'claude-fable-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001',
    'claude-opus-4-6', 'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-opus-5-6',
    'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'fable', 'haiku', 'opus', 'sonnet',
  ]);
  assert.deepEqual(claudeLive.keep.sort(), ['haiku', 'opus', 'sonnet']);
  assert.ok(claudeLive.disable.includes('claude-fable-5-1') && claudeLive.disable.includes('fable'));
  assert.ok(claudeLive.disable.includes('claude-opus-5-5') && claudeLive.disable.includes('claude-opus-5-6'));
  assert.ok(claudeLive.disable.includes('claude-sonnet-5-5') && claudeLive.disable.includes('claude-sonnet-5-6'));
  assert.deepEqual(selectFrontierModels('claude-agent', ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6']).keep.sort(), ['claude-opus-5-6', 'claude-sonnet-5-6']);
  assert.deepEqual(selectFrontierModels('google', ['gemini-helium']).disable, []);
});

test('configureOpenCodePreferences disables opencode provider and keeps unrelated settings', () => {
  const doc = {
    providers: {
      google: { settings: { apiKey: 'keep' } },
      openai: { models: { 'gpt-6.3-astra': { disabled: true } } },
    },
  };
  assert.deepEqual(configureOpenCodePreferences(doc, { openai: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra-fast'] }), []);
  assert.equal(doc.update, 'auto');
  assert.equal(providerDenied(doc.policies, 'opencode'), true);
  assert.equal(providerDenied(doc.policies, 'openai'), false);
  assert.equal(doc.providers.openai.models['gpt-6.3-astra-fast'].disabled, true);
  assert.equal(doc.providers.openai.models['gpt-6.3-astra'].disabled, undefined);
  assert.deepEqual(doc.providers.google, { settings: { apiKey: 'keep' } });
  const before = JSON.stringify(doc);
  configureOpenCodePreferences(doc, { openai: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra-fast'] });
  assert.equal(JSON.stringify(doc), before);

  const migrated = {
    providers: {
      'claude-agent': {
        models: {
          fable: { disabled: true },
          haiku: { disabled: true },
          opus: { disabled: true },
          sonnet: { disabled: true },
        },
      },
    },
  };
  assert.deepEqual(configureOpenCodePreferences(migrated, {
    'claude-agent': ['claude-haiku-4-5-20251001', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
  }), []);
  for (const alias of ['opus', 'sonnet', 'haiku']) assert.equal(migrated.providers['claude-agent'].models[alias].disabled, undefined);
  for (const id of ['fable', 'claude-haiku-4-5-20251001', 'claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6']) {
    assert.equal(migrated.providers['claude-agent'].models[id].disabled, true);
  }
});

test('configureOpenCodeCli fills defaults without overwriting user choices', () => {
  const cli = {};
  assert.deepEqual(configureOpenCodeCli(cli), []);
  assert.deepEqual(cli, {
    $schema: 'https://opencode.ai/v2/cli.json',
    highlights: false,
    session: { sidebar: 'auto', permissions: 'autoaccept' },
  });
  const custom = { highlights: true, session: { sidebar: 'hide', permissions: 'prompt' } };
  configureOpenCodeCli(custom);
  assert.deepEqual(custom, {
    $schema: 'https://opencode.ai/v2/cli.json',
    highlights: true,
    session: { sidebar: 'hide', permissions: 'prompt' },
  });
});

test('applyDesktopPrefs updates spellcheck, autoApprove and updater toggles without clobbering sibling fields', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(fixture(t), 'opencode.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE state (name TEXT, key TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY (name, key))');
  db.prepare('INSERT INTO state VALUES (?, ?, ?, ?)').run('opencode.global.dat', 'rune.settings', JSON.stringify({ theme: 'oc-2', spellcheck: true }), 1);
  db.prepare('INSERT INTO state VALUES (?, ?, ?, ?)').run('opencode.global.dat', 'settings.v3', JSON.stringify({ navigation: { mode: 'sessions' }, permissions: { autoApprove: false, autoApproveProjects: { a: true } } }), 1);
  db.close();

  assert.equal((await applyDesktopPrefs(dbPath, { dry: true }))[0], 'would');
  assert.equal((await applyDesktopPrefs(dbPath, { dry: false }))[0], 'done');
  assert.equal((await applyDesktopPrefs(dbPath, { dry: false }))[0], 'ok');

  const check = new DatabaseSync(dbPath, { readOnly: true });
  const get = (n, k) => JSON.parse(check.prepare('SELECT value FROM state WHERE name = ? AND key = ?').get(n, k).value);
  assert.deepEqual(get('opencode.global.dat', 'rune.settings'), { theme: 'oc-2', spellcheck: false });
  assert.deepEqual(get('opencode.global.dat', 'settings.v3'), { navigation: { mode: 'sessions' }, permissions: { autoApprove: true, autoApproveProjects: { a: true } } });
  assert.deepEqual(get('plugin.updater', 'releaseNotes'), { enabled: false });
  assert.deepEqual(get('plugin.updater', 'installOnQuit'), { enabled: true });
  check.close();
});

test('applyDesktopPrefs distinguishes pending vs already-applied prefs when database is exclusively locked', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(fixture(t), 'opencode.sqlite');
  const holder = new DatabaseSync(dbPath);
  try {
    holder.exec('PRAGMA journal_mode = WAL; PRAGMA locking_mode = EXCLUSIVE;');
    holder.exec('CREATE TABLE state (name TEXT, key TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY (name, key))');
    holder.prepare('INSERT INTO state VALUES (?, ?, ?, ?)').run('opencode.global.dat', 'rune.settings', JSON.stringify({ spellcheck: true }), 1);

    const pendingDry = await applyDesktopPrefs(dbPath, { dry: true });
    assert.equal(pendingDry[0], 'would');
    const pending = await applyDesktopPrefs(dbPath, { dry: false });
    assert.equal(pending[0], 'needs');
    assert.match(pending[1], /Close OpenCode Desktop/);

    const put = holder.prepare('INSERT OR REPLACE INTO state VALUES (?, ?, ?, ?)');
    put.run('opencode.global.dat', 'rune.settings', JSON.stringify({ spellcheck: false }), 2);
    put.run('opencode.global.dat', 'settings.v3', JSON.stringify({ permissions: { autoApprove: true } }), 2);
    put.run('plugin.updater', 'releaseNotes', JSON.stringify({ enabled: false }), 2);
    put.run('plugin.updater', 'installOnQuit', JSON.stringify({ enabled: true }), 2);

    assert.deepEqual(await applyDesktopPrefs(dbPath, { dry: false }), ['ok', 'OpenCode Desktop preferences']);
    assert.deepEqual(await applyDesktopPrefs(dbPath, { dry: true }), ['ok', 'OpenCode Desktop preferences']);
  } finally {
    holder.close();
  }
});

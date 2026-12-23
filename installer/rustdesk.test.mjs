import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { configureRustDesk, findRustDesk, installRustDesk, rustDeskAsset, rustDeskPrivate } from './rustdesk.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'rustdesk test '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, plat: 'win32', arch: 'x64', env: { LOCALAPPDATA: home } };
}

test('RustDesk assets have distinct release digests for all six builds', () => {
  const hashes = new Set();
  for (const [plat, ext] of [['darwin', 'dmg'], ['win32', 'exe'], ['linux', 'AppImage']]) {
    for (const arch of ['arm64', 'x64']) {
      const asset = rustDeskAsset(plat, arch);
      assert.ok(asset.name.endsWith(`-${arch === 'arm64' ? 'aarch64' : 'x86_64'}.${ext}`));
      assert.ok(asset.url.startsWith('https://github.com/rustdesk/rustdesk/releases/download/'));
      assert.ok(asset.url.endsWith('/' + asset.name));
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
      hashes.add(asset.sha256);
    }
    assert.equal(rustDeskAsset(plat, 'ia32'), undefined);
  }
  assert.equal(hashes.size, 6);
});

test('RustDesk keeps existing installs and dry runs offline', async t => {
  const opts = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  assert.equal((await installRustDesk({ ...opts, dry: true }))[0], 'would');
  assert.equal((await installRustDesk({ ...opts, arch: 'ia32' }))[0], 'needs');
  const exe = join(opts.home, 'Programs/RustDesk/rustdesk.exe');
  mkdirSync(dirname(exe), { recursive: true });
  writeFileSync(exe, 'installed', { mode: 0o755 });
  assert.deepEqual(await installRustDesk(opts), ['ok', exe]);
  assert.equal(readFileSync(exe, 'utf8'), 'installed');
  assert.equal(fetch.mock.callCount(), 0);
});

test('RustDesk rejects corrupt downloads before installing', async t => {
  const opts = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('unexpected content'));
  const [status, message] = await installRustDesk(opts);
  assert.equal(status, 'failed');
  assert.match(message, /SHA-256 mismatch/);
  assert.equal(findRustDesk(opts), '');
});

test('Mac RustDesk profile limits direct connections to the selected peer and requires a click', t => {
  const opts = { ...fixture(t), plat: 'darwin', peerIP: '100.99.34.7' };
  const file = join(opts.home, 'Library/Preferences/com.carriez.RustDesk/RustDesk2.toml');
  assert.equal(rustDeskPrivate(opts), false);
  assert.equal(configureRustDesk(opts)[0], 'done');
  assert.equal(configureRustDesk(opts)[0], 'ok');
  const text = readFileSync(file, 'utf8');
  assert.match(text, /whitelist = '100\.99\.34\.7\/32'/);
  assert.match(text, /custom-rendezvous-server = '127\.0\.0\.1'/);
  assert.match(text, /enable-terminal = 'N'/);
  assert.match(text, /approve-mode = 'click'/);
  assert.doesNotMatch(text, /password/);
  assert.equal(rustDeskPrivate({ ...opts, peerIP: '100.99.34.8' }), false);
  writeFileSync(file, 'nat_type = 0\n' + text.replaceAll("'", '"'));
  assert.equal(rustDeskPrivate(opts), true);
  for (const changed of [text.replace('click', 'both'), text.replace('/32', '/10'), text + "access-mode = 'full'\n",
    text + "whitelist = '0.0.0.0'\n", text.replace('[options]', '[local]')]) {
    writeFileSync(file, changed);
    assert.equal(rustDeskPrivate(opts), false);
    assert.equal(configureRustDesk(opts)[0], 'needs');
    assert.equal(readFileSync(file, 'utf8'), changed);
  }
});

test('Mac setup declines invalid addresses and existing RustDesk profiles', t => {
  const opts = { ...fixture(t), plat: 'darwin' };
  for (const peerIP of [undefined, '100.63.0.1', '100.128.0.1', '100.99.0.1/32', '100.99.0.1,0.0.0.0', "100.99.0.1'\n"]) {
    assert.equal(configureRustDesk({ ...opts, peerIP })[0], 'needs');
  }
  const dir = join(opts.home, 'Library/Preferences/com.carriez.RustDesk');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'RustDesk.toml'), 'existing');
  assert.equal(configureRustDesk({ ...opts, peerIP: '100.64.0.1' })[0], 'needs');
  assert.equal(rustDeskPrivate({ ...opts, peerIP: '100.64.0.1' }), false);
});

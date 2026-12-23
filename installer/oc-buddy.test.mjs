import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buddyStatus, installBuddy } from './oc-buddy.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'opencode.json');
}

test('Buddy checks existing settings and dry runs without downloading', async t => {
  const file = fixture(t);
  const download = () => assert.fail('unexpected download');
  assert.equal((await installBuddy({ file, download, dry: true }))[0], 'would');
  assert.equal(existsSync(file), false);
  for (const raw of ['{ // comments\n}', '[]', '{"plugins":null}', '{"plugins":["@mark_future_ai/opencode-buddy"]}']) {
    writeFileSync(file, raw);
    assert.equal((await installBuddy({ file, download }))[0], 'needs');
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
});

test('Buddy rejects tampered downloads before extraction', async t => {
  const file = fixture(t);
  t.mock.method(globalThis, 'fetch', () => new Response('invalid archive'));
  assert.match((await installBuddy({ file }))[1], /SHA-256 mismatch/);
  assert.equal(existsSync(file), false);
});

test('Buddy registers one native plugin and preserves providers, Jev and concurrent edits', async t => {
  const file = fixture(t);
  const doc = { providers: { google: {} }, plugins: ['file:///path/to/jev'] };
  const src = mkdtempSync(join(tmpdir(), 'buddy source '));
  t.after(() => rmSync(src, { recursive: true, force: true }));
  mkdirSync(join(src, 'package/src'), { recursive: true });
  writeFileSync(join(src, 'package/package.json'), '{"exports":{".":"./src/server-plugin.js"},"scripts":{"postinstall":"unused"}}');
  writeFileSync(join(src, 'package/src/server-plugin.js'), '');
  writeFileSync(join(src, 'package/LICENSE'), 'test');
  writeFileSync(join(src, 'package/src/gui.tsx'), 'type Pixel = string\nfunction PetArt(){}');
  const download = (asset, path) => {
    assert.match(asset.url, /opencode-buddy-1\.1\.2\.tgz$/);
    // GNU tar treats a Windows drive letter in the archive name as a remote host.
    writeFileSync(path, execFileSync('tar', ['-czf', '-', 'package'], { cwd: src, windowsHide: true }));
  };
  const race = (asset, path) => { download(asset, path); writeFileSync(file, JSON.stringify(doc)); };
  assert.equal((await installBuddy({ file, download: race }))[0], 'needs');
  assert.deepEqual(JSON.parse(readFileSync(file)), doc);
  assert.equal((await installBuddy({ file, download }))[0], 'done');
  assert.equal((await installBuddy({ file, download }))[0], 'ok');
  const result = JSON.parse(readFileSync(file));
  assert.equal(buddyStatus(result), true);
  const path = fileURLToPath(result.plugins.pop());
  assert.deepEqual(result, doc);
  const pkg = JSON.parse(readFileSync(join(path, 'package.json')));
  assert.equal(pkg.scripts, undefined);
  assert.equal(pkg.exports['./gui-experimental'], './gui/plugin.toml');
  assert.equal(pkg.exports['.'], './src/server-plugin.js');
  assert.match(readFileSync(join(path, 'gui/init.ts'), 'utf8'), /window\.overlay/);
});

import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installLive, liveStatus } from './oc-live.mjs';

function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'screenlive test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const file = join(repo, 'opencode.json');
  const program = join(repo, 'screenlive', process.platform === 'win32' ? 'ScreenLive.exe' : 'ScreenLive');
  const ui = join(repo, 'screenlive/opencode');
  mkdirSync(ui, { recursive: true });
  cpSync(join(import.meta.dirname, '../screenlive/opencode'), ui, { recursive: true });
  return { repo, file, program, build: () => {
    writeFileSync(program, '');
    return ['ok', ''];
  } };
}

test('plugin install is optional, keeps user settings, binds the local executable and upgrades once', async t => {
  const ctx = fixture(t);
  const before = { plugins: ['user', ['example', { preferred: true }]], providers: { google: {} } };
  const read = () => JSON.parse(readFileSync(ctx.file, 'utf8'));
  writeFileSync(ctx.file, JSON.stringify(before));
  const dry = await installLive({ ...ctx, dry: true, build: () => ['would', ''] });
  assert.equal(dry[0], 'would');
  assert.deepEqual(read(), before);
  assert.equal(existsSync(join(ctx.repo, 'model-tools')), false);
  assert.equal((await installLive(ctx))[0], 'done');
  const doc = read();
  assert.deepEqual(doc.providers, before.providers);
  assert.deepEqual(doc.plugins.slice(0, -1), before.plugins);
  const location = fileURLToPath(doc.plugins.at(-1));
  assert.ok(readFileSync(join(location, 'gui/init.ts'), 'utf8').includes(JSON.stringify(ctx.program)));
  assert.ok(liveStatus(doc, ctx.file, ctx.repo));
  assert.equal((await installLive(ctx))[0], 'ok');
  writeFileSync(join(ctx.repo, 'screenlive/opencode/init.ts'), '\n', { flag: 'a' });
  assert.ok(!liveStatus(doc, ctx.file, ctx.repo));
  assert.equal((await installLive(ctx))[0], 'done');
  assert.deepEqual(read().plugins.slice(0, -1), before.plugins);
  assert.notEqual(read().plugins.at(-1), doc.plugins.at(-1));
});

test('broken, changed or locally edited settings are kept', async t => {
  const ctx = fixture(t);
  for (const invalid of ['// preserved', '{"plugins":{}}', '[]']) {
    writeFileSync(ctx.file, invalid);
    assert.equal((await installLive(ctx))[0], 'needs');
    assert.equal(readFileSync(ctx.file, 'utf8'), invalid);
  }
  writeFileSync(ctx.file, '{}');
  const build = () => { writeFileSync(ctx.file, '{"edit":true}'); return ctx.build(); };
  assert.equal((await installLive({ ...ctx, build }))[0], 'needs');
  assert.equal(readFileSync(ctx.file,'utf8'), '{"edit":true}');
  assert.equal((await installLive(ctx))[0], 'done');
  const doc = JSON.parse(readFileSync(ctx.file, 'utf8'));
  const entry = join(fileURLToPath(doc.plugins[0]), 'gui/init.ts');
  writeFileSync(entry, 'local edit');
  assert.equal((await installLive(ctx))[0], 'needs');
  assert.equal(readFileSync(entry, 'utf8'), 'local edit');
});

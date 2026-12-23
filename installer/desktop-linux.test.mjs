import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { linuxControl } from './desktop-linux.mjs';

async function session(t) {
  const home = await mkdtemp('/tmp/mt-linux-');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await once(server.close(), 'close');
    await rm(home, { recursive: true, force: true });
  });
  await once(server.listen(join(home, 'wayland-0')), 'listening');
  return {
    home,
    arch: 'x64',
    env: {
      XDG_CURRENT_DESKTOP: 'KDE',
      XDG_SESSION_TYPE: 'wayland',
      XDG_RUNTIME_DIR: home,
      WAYLAND_DISPLAY: 'wayland-0',
    },
  };
}

const unixOnly = { skip: process.platform === 'win32' };

test('previews each supported Wayland controller without downloading or installing', unixOnly, async (t) => {
  const kde = await session(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected download'); });
  const plasma = await linuxControl({ ...kde, dry: true });
  assert.equal(plasma.status, 'would');
  assert.match(plasma.message, /mirsella\/computer-use-mcp.*desktop:"background"/);
  assert.equal(plasma.command, undefined);
  for (const arch of ['x64', 'arm64']) {
    const gnome = await linuxControl({
      ...kde, arch, dry: true,
      env: { ...kde.env, XDG_CURRENT_DESKTOP: 'GNOME-Classic:GNOME', WAYLAND_DISPLAY: join(kde.home, 'wayland-0') },
    });
    assert.equal(gnome.status, 'would');
    assert.match(gnome.message, /alex-oleshkevich\/wayland-mcp.*active desktop.*Remote Desktop prompt/);
    assert.equal(gnome.command, undefined);
  }
  const unsupported = await linuxControl({ ...kde, arch: 'arm64', dry: true });
  assert.equal(unsupported.status, 'needs');
  assert.match(unsupported.message, /No prebuilt .*arm64/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(kde.home), ['wayland-0']);
});

test('requires a KDE or GNOME session with a Wayland socket', unixOnly, async (t) => {
  const kde = await session(t);
  await writeFile(join(kde.home, 'not-a-socket'), '');
  for (const override of [
    { XDG_CURRENT_DESKTOP: 'Cinnamon' },
    { XDG_SESSION_TYPE: 'x11' },
    { WAYLAND_DISPLAY: 'missing' },
    { WAYLAND_DISPLAY: 'not-a-socket' },
  ]) {
    const result = await linuxControl({ ...kde, dry: true, env: { ...kde.env, ...override } });
    assert.equal(result.status, 'needs');
    assert.match(result.message, /Wayland desktop session/);
    assert.equal(result.command, undefined);
  }
});

test('rejects a same-length archive with the wrong SHA-256 and removes staging files', unixOnly, async (t) => {
  const kde = await session(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(5428600)));
  const result = await linuxControl(kde);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /SHA-256 verification failed/);
  assert.equal(result.command, undefined);
  assert.equal(fetch.mock.calls[0].arguments[0], 'https://github.com/mirsella/computer-use-mcp/releases/download/v2.2.1/mirsella-computer-use-mcp-2.2.1.tgz');
  const installRoot = join(kde.home, '.local/opt/model-tools/desktop-control/computer-use-mcp');
  assert.deepEqual(await readdir(installRoot), []);
});

test('preserves an unverified existing installation and does not expose its executable', unixOnly, async (t) => {
  const kde = await session(t);
  const host = join(kde.home, '.local/opt/model-tools/desktop-control/computer-use-mcp/v2.2.1-x64/host');
  const entry = join(host, 'mcp-server');
  await mkdir(host, { recursive: true });
  await writeFile(entry, 'custom executable', { mode: 0o700 });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected download'); });
  const result = await linuxControl(kde);
  assert.equal(result.status, 'needs');
  assert.match(result.message, /did not verify/);
  assert.equal(result.command, undefined);
  assert.equal(await readFile(entry, 'utf8'), 'custom executable');
  assert.equal(fetch.mock.callCount(), 0);
});

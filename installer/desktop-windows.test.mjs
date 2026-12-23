import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { windowsControl } from './desktop-windows.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'desktop-windows-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: join(home, 'AppData', 'Local'), SystemRoot: join(home, 'Windows') };
  return {
    home,
    env,
    arch: 'x64',
    programs: join(env.LOCALAPPDATA, 'Programs', 'model-tools'),
    powershell: join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    uv: join(home, '.local', 'bin', 'uv.exe'),
  };
}

async function makeFile(path, contents = '') {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

test('Backdesk never selects the separate Windows-MCP fallback', async (t) => {
  const options = await fixture(t);
  await makeFile(options.uv);
  const result = await windowsControl({ ...options, dry: true });
  assert.equal(result.status, 'needs');
  assert.match(result.message, /Backdesk requires Windows PowerShell/);
  assert.equal(result.command, undefined);
});

test('unsupported native architecture is skipped even with an x64 Node runtime', async (t) => {
  const options = await fixture(t);
  options.env.PROCESSOR_ARCHITEW6432 = 'ARM64';
  for (const fallback of [false, true]) {
    const result = await windowsControl({ ...options, dry: true, fallback });
    assert.equal(result.status, 'skipped');
    assert.equal(result.command, undefined);
  }
});

test('dry run reports the chosen install without creating files or fetching', async (t) => {
  const options = await fixture(t);
  await makeFile(options.powershell);
  await makeFile(options.uv);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('dry run fetched a release'));
  for (const fallback of [false, true]) {
    const result = await windowsControl({ ...options, dry: true, fallback });
    assert.equal(result.status, 'would');
    assert.equal(result.command, undefined);
  }
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readdir(options.programs), { code: 'ENOENT' });
});

test('Backdesk refuses an unverified install and cleans the failed download', async (t) => {
  const options = await fixture(t);
  await makeFile(options.powershell);
  const destination = join(options.programs, 'backdesk', '0.4.0');
  await makeFile(join(destination, 'backdesk.exe'), 'existing content');
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('wrong checksum'));
  const result = await windowsControl({ ...options, dry: false });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /failed SHA-256 verification/);
  assert.equal(result.command, undefined);
  assert.deepEqual(await readdir(destination), ['backdesk.exe']);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(fetch.mock.calls[0].arguments[0], /backdesk\/releases\/download\/v0\.4\.0\//);
});

test('Windows-MCP gives a user-scope uv instruction when the prerequisite is missing', async (t) => {
  const options = await fixture(t);
  const result = await windowsControl({ ...options, dry: false, fallback: true });
  assert.equal(result.status, 'needs');
  assert.match(result.message, /winget install --id astral-sh\.uv.*--scope user/);
  assert.equal(result.command, undefined);
  await assert.rejects(readdir(options.programs), { code: 'ENOENT' });
});

test('Windows-MCP refuses an unverified wheel and cleans the failed download', async (t) => {
  const options = await fixture(t);
  await makeFile(options.uv);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('wrong checksum'));
  const result = await windowsControl({ ...options, dry: false, fallback: true });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /failed SHA-256 verification/);
  assert.equal(result.command, undefined);
  assert.deepEqual(await readdir(join(options.programs, 'windows-mcp', '0.9.1')), []);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(fetch.mock.calls[0].arguments[0], /Windows-MCP\/releases\/download\/v0\.9\.1\//);
});

test('existing Windows-MCP returns a local stdio command with desktop-only tools', async (t) => {
  const options = await fixture(t);
  const executable = join(options.programs, 'windows-mcp', '0.9.1', 'bin', 'windows-mcp.exe');
  await makeFile(executable);
  const result = await windowsControl({ ...options, dry: true, fallback: true });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.command.slice(0, -1), [
    executable, 'serve', '--transport', 'stdio', '--control', '--tools',
  ]);
  const tools = result.command.at(-1).split(',');
  for (const name of ['Screenshot', 'Snapshot', 'Click', 'Type']) assert.ok(tools.includes(name));
  for (const name of ['PowerShell', 'FileSystem', 'Registry', 'App', 'Process']) assert.ok(!tools.includes(name));
});

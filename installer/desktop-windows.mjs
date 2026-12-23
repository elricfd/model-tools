import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { releaseResponse } from './desktop.mjs';

const runFile = promisify(execFile);

const BACKDESK = {
  version: '0.4.0',
  name: 'backdesk-win-x64.zip',
  url: 'https://github.com/pithpusher/backdesk/releases/download/v0.4.0/backdesk-win-x64.zip',
  sha256: '47f5c021126534062a89f61472cc8377a5125e66ba884af4c188f9103db3e119',
  exeHash: '17e166fd9536711386fd6f2973cd70195e74e1e3bf2ef1d8ef1035ed1b282298',
};

const WINDOWS_MCP = {
  version: '0.9.1',
  name: 'windows_mcp-0.9.1-py3-none-any.whl',
  url: 'https://github.com/CursorTouch/Windows-MCP/releases/download/v0.9.1/windows_mcp-0.9.1-py3-none-any.whl',
  sha256: '2decd3274276211490c52042ec59b2bd35dd3bc9b43416dff304502df92b4d29',
};

const WINDOWS_MCP_TOOLS = [
  'Screenshot', 'Snapshot', 'DisplayInventory', 'ControlStatus', 'Click', 'Type',
  'Scroll', 'Move', 'Shortcut', 'Wait', 'WaitFor', 'MultiSelect', 'MultiEdit',
].join(',');

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function matchesHash(path, expected) {
  if (!await isFile(path)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === expected;
}

async function downloadVerified(release, path) {
  const response = await releaseResponse(release.url, 5 * 60_000);
  if (!response.ok || !response.body) throw new Error(`download failed (HTTP ${response.status})`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(path, { flags: 'wx' }));
  if (!await matchesHash(path, release.sha256)) throw new Error(`${release.name} failed SHA-256 verification`);
}

async function installBackdesk({ dry, env, localAppData, programs }) {
  const destination = join(programs, 'backdesk', BACKDESK.version);
  const executable = join(destination, 'backdesk.exe');
  const upstreamExecutable = join(localAppData, 'Programs', 'backdesk', 'backdesk.exe');
  for (const candidate of [executable, upstreamExecutable]) {
    if (await matchesHash(candidate, BACKDESK.exeHash)) {
      return {
        status: 'ok',
        message: `Backdesk ${BACKDESK.version} is installed and verified.`,
        command: [candidate, 'mcp'],
      };
    }
  }

  const powershell = env.SystemRoot ?? env.SYSTEMROOT;
  const extractor = powershell && isAbsolute(powershell)
    ? join(powershell, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : undefined;
  if (!extractor || !await isFile(extractor)) {
    return {
      status: 'needs',
      message: `Backdesk requires Windows PowerShell to unpack the release. See https://github.com/pithpusher/backdesk/releases/tag/v${BACKDESK.version}.`,
    };
  }
  if (dry) {
    return { status: 'would', message: `Download, verify and install Backdesk ${BACKDESK.version} for this Windows user.` };
  }

  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, '.install-'));
  try {
    const archive = join(staging, BACKDESK.name);
    const unpacked = join(staging, 'release');
    await downloadVerified(BACKDESK, archive);
    try {
      await runFile(extractor, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; Expand-Archive -LiteralPath $env:MODEL_TOOLS_BACKDESK_ZIP -DestinationPath $env:MODEL_TOOLS_BACKDESK_DESTINATION',
      ], {
        env: { ...env, MODEL_TOOLS_BACKDESK_ZIP: archive, MODEL_TOOLS_BACKDESK_DESTINATION: unpacked },
        windowsHide: true,
        timeout: 60_000,
      });
    } catch {
      throw new Error('Windows PowerShell could not unpack the verified release');
    }

    const payload = join(unpacked, 'backdesk.exe');
    if (!await matchesHash(payload, BACKDESK.exeHash)) {
      throw new Error('backdesk.exe failed SHA-256 verification');
    }
    try {
      await rename(payload, executable);
    } catch (error) {
      // Another installer may have published the same verified binary first.
      if (!await matchesHash(executable, BACKDESK.exeHash)) throw error;
    }
    return {
      status: 'done',
      message: `Installed and verified Backdesk ${BACKDESK.version} for this Windows user.`,
      command: [executable, 'mcp'],
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function findUv({ env, home, localAppData }) {
  const pathDirs = (env.PATH ?? env.Path ?? '').split(delimiter).map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'));
  const folders = [join(home, '.local', 'bin'), join(localAppData, 'Microsoft', 'WinGet', 'Links'), ...pathDirs];
  for (const folder of folders.filter(isAbsolute)) {
    const candidate = join(folder, 'uv.exe');
    if (await isFile(candidate)) return candidate;
  }
}

async function installWindowsMcp({ dry, env, home, localAppData, programs }) {
  const destination = join(programs, 'windows-mcp', WINDOWS_MCP.version);
  const bin = join(destination, 'bin');
  const executable = join(bin, 'windows-mcp.exe');
  const command = [executable, 'serve', '--transport', 'stdio', '--control', '--tools', WINDOWS_MCP_TOOLS];
  if (await isFile(executable)) {
    return { status: 'ok', message: `Windows-MCP ${WINDOWS_MCP.version} is installed.`, command };
  }

  const uv = await findUv({ env, home, localAppData });
  if (!uv) {
    return {
      status: 'needs',
      message: 'Install Astral uv on the Windows PC with winget install --id astral-sh.uv --exact --scope user, or use https://docs.astral.sh/uv/getting-started/installation/. Reopen the installer and select Windows-MCP again.',
    };
  }
  if (dry) {
    return { status: 'would', message: `Download and verify Windows-MCP ${WINDOWS_MCP.version}, then install it for this Windows user with uv.` };
  }

  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, '.install-'));
  try {
    const wheel = join(staging, WINDOWS_MCP.name);
    await downloadVerified(WINDOWS_MCP, wheel);
    // Ignore uv overrides that could change the package source or install location.
    const uvEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^UV_/i.test(key)));
    try {
      await runFile(uv, [
        '--no-config', '--no-progress', 'tool', 'install', '--default-index', 'https://pypi.org/simple',
        '--python', '3.14', '--no-build', wheel,
      ], {
        cwd: destination,
        env: { ...uvEnv, UV_TOOL_DIR: join(destination, 'tools'), UV_TOOL_BIN_DIR: bin },
        windowsHide: true,
        timeout: 5 * 60_000,
      });
    } catch {
      throw new Error('uv could not install the verified wheel with Python 3.14. Update uv and retry.');
    }
    if (!await isFile(executable)) throw new Error('uv did not create windows-mcp.exe');
    return {
      status: 'done',
      message: `Installed Windows-MCP ${WINDOWS_MCP.version} for this Windows user.`,
      command,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function windowsControl({ home, env, arch, dry, fallback = false }) {
  const provider = fallback ? 'Windows-MCP' : 'Backdesk';
  const native = (env.PROCESSOR_ARCHITEW6432 || env.PROCESSOR_ARCHITECTURE || '').toLowerCase();
  const x64 = native ? native === 'amd64' : arch === 'x64';
  if (!x64) {
    return { status: 'skipped', message: `${provider} setup supports Windows x64.` };
  }

  const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  if (!isAbsolute(localAppData)) {
    return { status: 'needs', message: 'Windows LOCALAPPDATA must identify an absolute user folder.' };
  }
  const programs = join(localAppData, 'Programs', 'model-tools');
  try {
    const options = { dry, env, home, localAppData, programs };
    return await (fallback ? installWindowsMcp(options) : installBackdesk(options));
  } catch (error) {
    return { status: 'failed', message: `${provider} setup failed: ${error.message}.` };
  }
}

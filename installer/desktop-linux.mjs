import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { releaseResponse } from './desktop.mjs';

const run = promisify(execFile);

// Pin both the release archive and the executable files we retain.
const kde = {
  repo: 'mirsella/computer-use-mcp',
  version: 'v2.2.1',
  entry: 'host/mcp-server',
  args: ['mcp'],
  check: ['version'],
  use: 'Use desktop:"background" on KDE discovery and launch to work in a private desktop. For the active desktop, approve the Remote Desktop prompt only when requested.',
  assets: {
    x64: {
      name: 'mirsella-computer-use-mcp-2.2.1.tgz',
      size: 5428600,
      sha: '088ba01334b6e59f684eea9a6e81934faf5d58f8abd552b84d898228e7e53f2f',
      prefix: 'package',
      files: {
        'host/mcp-server': 'b235be3a5b599472f87070e8b6ca9eefd297162af98df82db46ee7ef10ccbe2e',
        'vendor/bin/computer-use-mcp': '5440bf6784d4dc3cc69feb9afaaa05f5838fd5bfb34d7b35bdfa614245a8aedd',
      },
    },
  },
};

const gnomeTools = 'doctor,desktop_info,screenshot,move,click,drag,scroll,key,type_text,wait_screen';
const gnome = {
  repo: 'alex-oleshkevich/wayland-mcp',
  version: 'v0.6.0',
  entry: 'wayland-mcp',
  args: ['--portal', '--tools', gnomeTools],
  check: ['--tools', gnomeTools, 'tools', '--names'],
  use: 'GNOME control uses your active desktop. Choose what to share in the Remote Desktop prompt when requested.',
  assets: {
    x64: {
      name: 'wayland-mcp-v0.6.0-linux-amd64.tar.gz',
      size: 11127853,
      sha: '268cd19d7b7c48dd49b1d3cd3f10a9358c9301625314791b94a8923dbd00306f',
      prefix: 'wayland-mcp-v0.6.0-linux-amd64',
      files: { 'wayland-mcp': '8e8c35aec1e3e7bbd1d99d07a1e18619ca7fbf86ec238a083f53a164bab82dd8' },
    },
    arm64: {
      name: 'wayland-mcp-v0.6.0-linux-arm64.tar.gz',
      size: 11053864,
      sha: '57774a56e7c531fc5bf004c7a340753768ef4c9a049f9f88f41dc8a7d474636d',
      prefix: 'wayland-mcp-v0.6.0-linux-arm64',
      files: { 'wayland-mcp': 'a0e70771f8fa1e73ed5af5bc79f06693ad9c6a8a139f697c64dd59905350717f' },
    },
  },
};

async function installState(dir, files) {
  try {
    if (!(await lstat(dir)).isDirectory()) return 'unverified';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unverified';
  }
  for (const [path, expected] of Object.entries(files)) {
    const file = join(dir, path);
    try {
      if (!(await lstat(file)).isFile()) return 'unverified';
      await access(file, constants.X_OK);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') !== expected) return 'unverified';
    } catch {
      return 'unverified';
    }
  }
  return 'verified';
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function getArchive(url, asset) {
  const response = await releaseResponse(url, 60_000);
  if (!response.ok || !response.body) throw new Error(`download returned HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > asset.size) throw new Error('unexpected download size');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (size !== asset.size || sha256(bytes) !== asset.sha) throw new Error('release SHA-256 verification failed');
  return bytes;
}

async function installRelease(target, url, asset) {
  const folder = dirname(target);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(folder, '.install-'));
  const stage = join(work, 'stage');
  const archive = join(work, 'release.tgz');
  try {
    await writeFile(archive, await getArchive(url, asset), { mode: 0o600 });
    for (const [path, expected] of Object.entries(asset.files)) {
      const { stdout: contents } = await run('/usr/bin/tar', ['-xOzf', archive, `${asset.prefix}/${path}`], {
        encoding: 'buffer', maxBuffer: 48 * 1024 * 1024, timeout: 20_000,
      });
      if (sha256(contents) !== expected) throw new Error(`SHA-256 verification failed for ${path}`);
      const file = join(stage, path);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, contents, { mode: 0o700 });
    }
    try {
      await rename(stage, target);
    } catch (error) {
      // A parallel install may have published the same release.
      if (await installState(target, asset.files) !== 'verified') throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function controller(env) {
  const session = env.XDG_CURRENT_DESKTOP || env.XDG_SESSION_DESKTOP || env.DESKTOP_SESSION || '';
  const names = session.toLowerCase().split(':');
  if (names.some((name) => /^(kde|plasma|plasmawayland)$/.test(name))) return kde;
  if (names.some((name) => /^gnome(?:-classic|-wayland)?$/.test(name))) return gnome;
}

async function hasDisplay(env) {
  const display = env.WAYLAND_DISPLAY;
  if (!display || (env.XDG_SESSION_TYPE && env.XDG_SESSION_TYPE !== 'wayland')) return false;
  const socket = isAbsolute(display) ? display : env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, display);
  if (!socket || !isAbsolute(socket)) return false;
  try {
    return (await stat(socket)).isSocket();
  } catch {
    return false;
  }
}

export async function linuxControl({ home, env, arch, dry }) {
  const release = controller(env);
  if (!release || !(await hasDisplay(env))) {
    return { status: 'needs', message: 'Open the installer from a KDE Plasma or GNOME Wayland desktop session on the Fedora desktop.' };
  }
  const asset = Object.hasOwn(release.assets, arch) ? release.assets[arch] : undefined;
  const upstream = `https://github.com/${release.repo}`;
  if (!asset) {
    return { status: 'needs', message: `No prebuilt ${release.repo} ${release.version} for ${arch}. See ${upstream} for source requirements.` };
  }
  const target = join(home, '.local', 'opt', 'model-tools', 'desktop-control', basename(release.repo), `${release.version}-${arch}`);
  const command = [join(target, release.entry), ...release.args];
  const state = await installState(target, asset.files);
  const label = `${release.repo} ${release.version}`;
  if (state === 'unverified') {
    return { status: 'needs', message: `The existing ${label} install did not verify. Move ${target} aside and retry.` };
  }
  const found = state === 'verified';
  if (dry) {
    return found
      ? { status: 'ok', message: `${label} is installed. ${release.use}`, command }
      : { status: 'would', message: `Download, verify SHA-256 and install ${label} for your user. ${release.use}` };
  }
  if (!found) {
    try {
      await installRelease(target, `${upstream}/releases/download/${release.version}/${asset.name}`, asset);
    } catch (error) {
      return { status: 'failed', message: `Could not install ${label}. ${error.message}` };
    }
  }
  try {
    await run(command[0], release.check, { env, timeout: 8_000, maxBuffer: 64 * 1024 });
  } catch (error) {
    const detail = error.stderr?.trim().split('\n')[0] || error.message.split('\n')[0];
    return { status: 'needs', message: `${label} could not start. ${detail}. See ${upstream} for runtime requirements.` };
  }
  return { status: found ? 'ok' : 'done', message: `Installed ${label}. ${release.use}`, command };
}

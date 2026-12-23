// Desktop releases are pinned to GitHub's asset digests. Keep existing installations.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const desktop = '2.6.7';
const peek = '4.11.0';
const images = {
  'darwin-arm64': ['mac-arm64.zip', 'a285b0b404f34ae25abd31855878fc21e727af3785dc80cb9e7d37903834a8ac'],
  'darwin-x64': ['mac-x64.zip', 'd6fe61a87eb99a2925c1bf6d8b183c7bdd441b9166757788aebcff29b02ebcbb'],
  'linux-arm64': ['linux-arm64.AppImage', 'a58ad58ba092e8d37c2bced52ab8c5656b278c80474bef8451e3c95a258fced9'],
  'linux-x64': ['linux-x86_64.AppImage', 'fb4107af00a74399028f8f3c12e747001c5897c6a40dba08a877c0fd96a276c2'],
  'win32-arm64': ['win-arm64.exe', '52a9249926f3423c4d98e527fab2701c7536046e34faa0fa2f34721ee9f38912'],
  'win32-x64': ['win-x64.exe', 'a1c01f9824289eab1dbf34abcf0baf4c96d2bfcca121eb4f81ae53109b0c120c'],
};
function release(repo, version, name, sha256) {
  return { name, url: `https://github.com/${repo}/releases/download/v${version}/${name}`, sha256 };
}
export function desktopAsset(plat, arch) {
  const image = images[`${plat}-${arch}`];
  return image && release('anomalyco/opencode', desktop, 'opencode-desktop-' + image[0], image[1]);
}

// A long synchronous build can leave a stale connection in the HTTP pool.
// The built-in fetch has no retry option. Only retry before writing a file.
export async function releaseResponse(url, timeout) {
  const signal = AbortSignal.timeout(timeout);
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { signal });
      if (attempt === 2 || ![408, 500, 502, 503, 504].includes(res.status) || res.headers.has('retry-after')) return res;
      await res.body?.cancel();
    } catch (e) {
      if (attempt === 2 || signal.aborted || !(e instanceof TypeError)) {
        const asset = basename(new URL(url).pathname);
        throw new Error(`Could not download ${asset} (${e.cause?.code || e.name})`, { cause: e });
      }
    }
    await delay(500 * 2 ** attempt, undefined, { signal });
  }
}

export async function fetchChecked(a, file) {
  const res = await releaseResponse(a.url, 20 * 60000);
  if (!res.ok) return `download ${a.name}: HTTP ${res.status}`;
  await pipeline(res.body, createWriteStream(file, { flags: 'wx' }));
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex') === a.sha256 ? '' : `${a.name}: SHA-256 mismatch`;
}

async function unpack(asset, use) {
  const tmp = mkdtempSync(join(tmpdir(), 'model-desktop-'));
  try {
    const file = join(tmp, asset.name);
    const bad = await fetchChecked(asset, file);
    if (bad) throw new Error(bad);
    return use(file);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function executable(file) {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
}
function macDirs(home) { return ['/Applications', join(home, 'Applications')]; }
export function desktopPaths(plat, home, env) {
  if (plat === 'darwin') return macDirs(home).map(dir => join(dir, 'OpenCode.app'));
  if (plat === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData/Local');
    return ['Programs/OpenCode', 'OpenCode', 'Programs/ai.opencode.desktop'].map(dir => join(local, dir, 'opencode-desktop.exe'));
  }
  return [join(home, '.local/bin/opencode-desktop'), '/usr/bin/opencode-desktop', '/usr/local/bin/opencode-desktop', '/opt/OpenCode/opencode-desktop'];
}
export function desktopExecutable(plat = process.platform, home = homedir(), env = process.env) {
  return desktopPaths(plat, home, env).find(p => executable(plat === 'darwin' ? join(p, 'Contents/MacOS/OpenCode') : p));
}
const run = (bin, args) => execFileSync(bin, args, { timeout: 300000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
function verify(file, team) {
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=anchor apple generic and certificate leaf[subject.OU] = "' + team + '"', file]);
}
function stage(dir, dest, prepare) {
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(dir, '.model-tools-'));
  try {
    const src = prepare(tmp);
    if (existsSync(dest)) throw new Error('Existing installation left untouched at ' + dest);
    renameSync(src, dest);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
function installApp(home, file, name, team) {
  let [dir, fallback] = macDirs(home);
  try { accessSync(dir, constants.W_OK); } catch { dir = fallback; }
  stage(dir, join(dir, name), tmp => {
    run('/usr/bin/ditto', ['-xk', file, tmp]);
    const app = join(tmp, name);
    verify(app, team);
    return app;
  });
}

export async function installDesktop({plat = process.platform, home = homedir(), env = process.env, arch = process.arch, dry = false} = {}) {
  const existing = desktopExecutable(plat, home, env);
  if (existing) return ['ok', existing];
  const asset = desktopAsset(plat, arch);
  if (!asset) return ['skipped', `No OpenCode Desktop build for ${plat}-${arch}`];
  if (dry) return ['would', `Verify and install OpenCode Desktop ${desktop} (${asset.name})`];
  const [dest] = desktopPaths(plat, home, env);
  await unpack(asset, file => {
    if (plat === 'darwin') return installApp(home, file, 'OpenCode.app', '5NZ4Q7NXJ4');
    if (plat === 'win32') return run(file, ['--silent', '--dir', dirname(dest)]);
    const entry = join(env.XDG_DATA_HOME || join(home, '.local/share'), 'applications', 'ai.opencode.desktop.desktop');
    mkdirSync(dirname(dest), { recursive: true });
    mkdirSync(dirname(entry), { recursive: true });
    copyFileSync(file, dest, constants.COPYFILE_EXCL);
    try {
      chmodSync(dest, 0o755);
      const path = dest.replace(/%/g, '%%').replace(/["\\$`]/g, '\\$&');
      if (!existsSync(entry)) writeFileSync(entry, `[Desktop Entry]\nType=Application\nName=OpenCode\nExec="${path}"\nTerminal=false\nCategories=Development;\n`, { flag: 'wx' });
    } catch (e) { rmSync(dest); throw e; }
  });
  const installed = desktopExecutable(plat, home, env);
  return installed ? ['done', `OpenCode Desktop ${desktop} at ${installed}`] : ['failed', 'OpenCode Desktop executable missing after installation'];
}

export function peekabooApp(home = homedir()) {
  return macDirs(home).map(dir => join(dir, 'Peekaboo.app')).find(app => executable(join(app, 'Contents/MacOS/Peekaboo')));
}
export function peekabooBin(home) {
  return join(home, '.local/share/model-tools/peekaboo', peek, 'peekaboo');
}
export async function macControl({ home, arch, dry }) {
  if (!['arm64', 'x64'].includes(arch)) return { status: 'skipped', message: 'Unsupported Mac architecture' };
  const app = peekabooApp(home), bin = peekabooBin(home);
  const have = executable(bin);
  if (dry && (!app || !have)) return { status: 'would', message: `Install Peekaboo ${peek} and register background control in OpenCode` };
  if (!app) {
    const zip = release('openclaw/Peekaboo', peek, `Peekaboo-${peek}.app.zip`, '255659ef7f7a9448e7aad763abe2c2b32933fc9525477e33a2762aba11ec9328');
    await unpack(zip, file => installApp(home, file, 'Peekaboo.app', 'FWJYW4S8P8'));
  }
  if (!have) {
    const [cpu, hash] = arch === 'arm64' ? ['arm64', 'f1229f26f798050ca72ca6c1e39931c1a913e74e564fd90cd454d08d74902546']
      : ['x86_64', '82770804d85179bc3e5b8178f9443737e8c237d920185cbd3627a8879319f120'];
    const folder = 'peekaboo-macos-' + cpu;
    await unpack(release('openclaw/Peekaboo', peek, folder + '.tar.gz', hash), file => {
      stage(dirname(dirname(bin)), dirname(bin), tmp => {
        run('/usr/bin/tar', ['-xzf', file, '-C', tmp]);
        verify(join(tmp, folder, 'peekaboo'), 'FWJYW4S8P8');
        return join(tmp, folder);
      });
    });
  } else verify(bin, 'FWJYW4S8P8');
  return { status: app && have ? 'ok' : 'done', message: 'Peekaboo ' + peek + ' (background only)', command: [bin, 'mcp', 'serve'] };
}

import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fetchChecked } from './desktop.mjs';

const version = '1.5.5';
const digests = {
  'darwin-arm64': '9ba7e31579d205f8e45aa2701f476f0bd42800f816a98167adec51202c98eb0a',
  'darwin-x64': '394f9951c073bc5c6e26a99fe91da84f97287fb4ba933f626bd1afeb90a0120c',
  'linux-arm64': '41f31ea10069d0dc86a8bf12014d59525508ff4af98706ccf24785c37e0a6555',
  'linux-x64': '9ba9e4f84956ddbe72199876d2b14380eadef4c604a0e6d203367c0a91a46df3',
  'win32-arm64': '3fd8478ef23f6f017ebdd96cb1f3914f63c3330b5ea608f0f8649b64f0568166',
  'win32-x64': '24102101febd3cecd44a31b015c36221bb21bd5369a580435252b43353888cd9',
};

export function rustDeskAsset(plat, arch) {
  const sha256 = digests[`${plat}-${arch}`];
  if (!sha256) return;
  const ext = { darwin: 'dmg', win32: 'exe', linux: 'AppImage' }[plat];
  const name = `rustdesk-${version}-${arch === 'arm64' ? 'aarch64' : 'x86_64'}.${ext}`;
  return { name, sha256, url: `https://github.com/rustdesk/rustdesk/releases/download/${version}/${name}` };
}

function paths(plat, home, env) {
  if (plat === 'darwin') return ['/Applications/RustDesk.app', join(home, 'Applications/RustDesk.app')];
  if (plat === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData/Local');
    return [join(local, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']]
      .filter(Boolean).map(dir => join(dir, 'RustDesk', 'rustdesk.exe'));
  }
  if (plat === 'linux') return [join(home, '.local/bin/rustdesk'), '/usr/bin/rustdesk', '/usr/local/bin/rustdesk',
    '/var/lib/flatpak/exports/bin/com.rustdesk.RustDesk', join(home, '.local/share/flatpak/exports/bin/com.rustdesk.RustDesk')];
  return [];
}

export function findRustDesk({ plat = process.platform, home = homedir(), env = process.env } = {}) {
  return paths(plat, home, env).find(path => {
    const exe = plat === 'darwin' ? join(path, 'Contents/MacOS/RustDesk') : path;
    try { accessSync(exe, constants.X_OK); return statSync(exe).isFile(); } catch { return false; }
  }) || '';
}

function installMac(file, [system, user]) {
  let dest = system;
  try { accessSync(dirname(system), constants.W_OK); } catch { dest = user; }
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true });
  const staging = mkdtempSync(join(dir, '.rustdesk-'));
  const app = join(staging, 'RustDesk.app');
  const mount = join(dirname(file), 'volume');
  const run = (bin, ...args) => execFileSync(bin, args, { timeout: 180000, stdio: 'pipe' });
  try {
    run('/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, file);
    try {
      run('/usr/bin/ditto', join(mount, 'RustDesk.app'), app);
    } finally { run('/usr/bin/hdiutil', 'detach', mount); }
    run('/usr/bin/codesign', '--verify', '--deep', '--strict',
      '-R=anchor apple generic and identifier "com.carriez.rustdesk" and certificate leaf[subject.OU] = "HZF9JMC8YN"', app);
    run('/usr/sbin/spctl', '--assess', '--type', 'execute', app);
    if (existsSync(dest)) throw new Error('Existing application left untouched at ' + dest);
    renameSync(app, dest);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

// A portable copy avoids installing an unattended service or launching the host.
export async function installRustDesk({ dry = false, plat = process.platform, arch = process.arch, home = homedir(), env = process.env } = {}) {
  const existing = findRustDesk({ plat, home, env });
  if (existing) return ['ok', existing];
  const asset = rustDeskAsset(plat, arch);
  if (!asset) return ['needs', 'Download RustDesk from https://rustdesk.com/download'];
  if (dry) return ['would', `Verify and install RustDesk ${version} (${asset.name})`];
  const tmp = mkdtempSync(join(tmpdir(), 'model-rustdesk-'));
  try {
    const file = join(tmp, asset.name);
    const error = await fetchChecked(asset, file);
    if (error) return ['failed', error];
    const targets = paths(plat, home, env);
    if (plat === 'darwin') installMac(file, targets);
    else {
      const [dest] = targets;
      mkdirSync(dirname(dest), { recursive: true });
      if (plat === 'linux') chmodSync(file, 0o755);
      copyFileSync(file, dest, constants.COPYFILE_EXCL);
    }
    const installed = findRustDesk({ plat, home, env });
    return installed ? ['done', installed] : ['failed', 'RustDesk executable missing after installation'];
  } catch (e) {
    return ['failed', e.message];
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function tailIP(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

// Direct IP listens on all interfaces. Require a peer allowlist and local approval.
function privateOptions(peerIP) {
  if (!tailIP(peerIP)) return;
  const options = {
    'custom-rendezvous-server': '127.0.0.1', 'direct-server': 'Y', 'direct-access-port': '21118',
    whitelist: peerIP + '/32', 'approve-mode': 'click', 'allow-only-conn-window-open': 'Y',
    'allow-remote-config-modification': 'N',
  };
  for (const key of ['lan-discovery', 'terminal', 'tunnel', 'file-transfer', 'clipboard', 'audio', 'camera',
    'block-input', 'remote-restart', 'privacy-mode', 'record-session', 'remote-printer']) options['enable-' + key] = 'N';
  return options;
}

const preferences = home => join(home, 'Library/Preferences/com.carriez.RustDesk');
const prefsFile = home => join(preferences(home), 'RustDesk2.toml');

export function rustDeskPrivate({ peerIP, home = homedir(), plat = process.platform } = {}) {
  const expected = privateOptions(peerIP);
  if (plat !== 'darwin' || !expected) return false;
  try {
    if (!lstatSync(preferences(home)).isDirectory() || !lstatSync(prefsFile(home)).isFile()) return false;
    // Recognize only the flat TOML emitted here or reserialized by RustDesk.
    const options = new Map();
    let section = false;
    for (const line of readFileSync(prefsFile(home), 'utf8').split(/\r?\n/).map(s => s.trim())) {
      if (!line || line.startsWith('#')) continue;
      if (line === '[options]' && !section) { section = true; continue; }
      if (!section && /^\w+\s*=\s*(?:\d+|'[^']*'|"[^"]*")$/.test(line)) continue;
      const match = /^([\w-]+)\s*=\s*(['"])([^'"]*)\2$/.exec(line);
      if (!section || !match || options.has(match[1])) return false;
      options.set(match[1], match[3]);
    }
    return !options.has('access-mode') && options.get('stop-service') !== 'Y'
      && Object.entries(expected).every(([key, value]) => options.get(key) === value);
  } catch { return false; }
}

export function configureRustDesk({ peerIP, home = homedir(), plat = process.platform } = {}) {
  const options = privateOptions(peerIP);
  if (plat !== 'darwin') return ['needs', 'Set up direct IP access in RustDesk on this device.'];
  if (!options) return ['needs', 'Select a Tailscale device with a private IPv4 address.'];
  if (rustDeskPrivate({ peerIP, home, plat })) return ['ok', 'RustDesk peer configured'];
  const dir = preferences(home);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory() || readdirSync(dir).length) return ['needs', 'Existing RustDesk settings kept. Review direct IP access in RustDesk.'];
    const text = '[options]\n' + Object.entries(options).map(([key, value]) => `${key} = '${value}'\n`).join('');
    // Publish the complete allowlist atomically without replacing another writer's profile.
    const tmp = mkdtempSync(join(dir, '.setup-'));
    try {
      const file = join(tmp, 'prefs');
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
      linkSync(file, prefsFile(home));
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    return ['done', 'Open RustDesk on this Mac and approve each connection.'];
  } catch (e) {
    return ['failed', e.message];
  }
}

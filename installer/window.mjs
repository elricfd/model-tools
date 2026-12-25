// Opens the installer page in the system's own web view: WebView2 on Windows, WebKit on macOS, WebKitGTK on Linux.
// node installer/window.mjs --smoke   loads a test page in a real window and closes it
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fetchChecked } from './desktop.mjs';

const VERSION = '1.0.4443.33';
const SDK = {
  name: `microsoft.web.webview2.${VERSION}.nupkg`,
  url: `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${VERSION}/microsoft.web.webview2.${VERSION}.nupkg`,
  sha256: 'a570cb0767db31c525040c4f889aa32cedbd71ff92d5fc2e0e98b85f9530d44b',
};
const here = (file) => join(import.meta.dirname, file);

// PowerShell runs as the native architecture even when Node is emulated.
export function sdkFiles(env = process.env) {
  const arch = /ARM64/i.test(`${env.PROCESSOR_ARCHITECTURE} ${env.PROCESSOR_ARCHITEW6432}`) ? 'arm64' : 'x64';
  return ['lib/net462/Microsoft.Web.WebView2.Core.dll', 'lib/net462/Microsoft.Web.WebView2.WinForms.dll', `runtimes/win-${arch}/native/WebView2Loader.dll`];
}

async function webView2(root, system) {
  const files = sdkFiles(), dir = join(root, `webview2-${VERSION}`);
  const names = files.map((f) => f.split('/').at(-1));
  if (names.every((n) => existsSync(join(dir, n)))) return dir;
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(root, '.webview2-'));
  try {
    const bad = await fetchChecked(SDK, join(tmp, SDK.name));
    if (bad) throw new Error(bad);
    execFileSync(join(system, 'tar.exe'), ['-xf', SDK.name, ...files], { cwd: tmp, windowsHide: true, stdio: 'ignore', timeout: 60000 });
    const stage = join(tmp, 'stage');
    mkdirSync(stage);
    files.forEach((f, i) => copyFileSync(join(tmp, f), join(stage, names[i])));
    rmSync(dir, { recursive: true, force: true });
    renameSync(stage, dir);
    return dir;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// -> argv, or null when this system has no web view host
export async function windowArgv(plat = process.platform, env = process.env) {
  if (plat === 'win32') {
    const system = join(env.SystemRoot || 'C:\\Windows', 'System32');
    const root = join(env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'model-tools');
    return [join(system, 'WindowsPowerShell/v1.0/powershell.exe'), '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', here('window-windows.ps1'), '-Lib', await webView2(root, system), '-Data', join(root, 'installer-window')];
  }
  if (plat === 'darwin') return ['/usr/bin/osascript', '-l', 'JavaScript', here('window-mac.js')];
  if (plat === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    // the system Python has the GTK bindings, a virtual environment does not
    const python = '/usr/bin/python3';
    return existsSync(python) ? [python, '-I', here('window-linux.py')] : null;
  }
  return null;
}

// The launch URL holds a one-time token, so it travels in the environment instead of the process list.
export async function openNativeWindow(url) {
  const argv = await windowArgv();
  if (!argv) return null;
  const child = spawn(argv[0], argv.slice(1), {
    env: { ...process.env, MODEL_TOOLS_WINDOW_URL: url }, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
  });
  child.on('error', () => {});
  return child;
}

async function smoke() {
  let ready;
  const loaded = new Promise((done) => { ready = done; });
  const server = createServer((req, res) => {
    if (req.url.startsWith('/ready')) { res.end(); return ready(req.headers.cookie === 'test=1' ? '' : 'the page lost its cookie'); }
    if (req.url === '/?t=1') return res.writeHead(302, { 'Set-Cookie': 'test=1; HttpOnly; SameSite=Strict; Path=/', Location: '/' }).end();
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>test</title><script>fetch("/ready")</script>');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const child = await openNativeWindow(`http://127.0.0.1:${server.address().port}/?t=1`);
  if (!child) throw new Error('No web view host on this system');
  const timer = setTimeout(() => ready('no page after 60 seconds'), 60000);
  child.once('exit', (code) => ready(`the window exited with ${code}`));
  const failure = await loaded;
  clearTimeout(timer);
  child.kill();
  server.close();
  server.closeAllConnections();
  if (failure) throw new Error(failure);
  console.log('installer window ok');
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] !== '--smoke') { console.error('usage: node installer/window.mjs --smoke'); process.exitCode = 2; }
  else await smoke();
}

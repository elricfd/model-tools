#!/usr/bin/env node
// node setup.mjs [--dry-run] [--only a,b] [--skip a,b] [--auto-update]   |   node setup.mjs --selftest
// Idempotent setup for Windows, macOS and Linux. No dependencies. Never logs in, never asks for or prints a key,
// never starts a recording. One failed step does not stop the others; exit 1 if any failed.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, constants } from 'node:fs';
import { homedir, tmpdir, platform as osPlatform, arch as osArch } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import assert from 'node:assert';

const REPO = import.meta.dirname;
const HOME = homedir();
const WIN = process.platform === 'win32';
const STEPS = ['claude', 'jev', 'env', 'screenpipe', 'scihub', 'mcp', 'codeg', 'screenlive', 'claude-files', 'update'];
const USAGE = `usage: node setup.mjs [--dry-run] [--only a,b] [--skip a,b] [--auto-update] | --selftest\nsteps: ${STEPS.join(', ')}; "desktop" (Claude Desktop MCP config) runs only with --only desktop`;
const SP = { screenpipe: '0.4.60', mcp: '0.22.0', record: 'screenpipe record --disable-audio --disable-telemetry --retention-days 30 --retention-mode all' };
const CODEG = { tag: 'v0.54.0', base: 'https://github.com/spacering-net/codeg/releases/download/v0.54.0/', files: {
  'codeg_0.54.0_x64-setup.exe': '2e21ccd665b853660644ab85a946f757e0110f66f7f93d9912b2bb2727b77f9e',
  'codeg_0.54.0_arm64-setup.exe': '1e4164084d7d0397e2aaf4631b22c2591b4f2c7730cf700a907517fd621d9562',
  'codeg_0.54.0_aarch64.dmg': 'd56b26eb58df5e9d26c9118bf2c12ba3ee4460dcf25dacd66a8e2dd029b12316',
  'codeg_0.54.0_x64.dmg': '946b1cb1738422643f940e4bf6fc26d94fe1ad5eed26b561166a64907cdff20a',
  'codeg_0.54.0_amd64.AppImage': '87d434ac01888c9c555a80c33b7cdc962c4e1a4a6167ecaaff6b25e0369f1b59',
} };
const ASSET = { 'win32-x64': 'codeg_0.54.0_x64-setup.exe', 'win32-arm64': 'codeg_0.54.0_arm64-setup.exe', 'darwin-arm64': 'codeg_0.54.0_aarch64.dmg', 'darwin-x64': 'codeg_0.54.0_x64.dmg', 'linux-x64': 'codeg_0.54.0_amd64.AppImage' };

// ---------- pure helpers (selftested) ----------

export function parseArgs(argv) {
  const o = { dry: false, only: null, skip: new Set(), auto: false, selftest: false };
  const list = (v) => new Set(String(v ?? '').split(',').filter(Boolean));
  for (let i = 0; i < argv.length; i++) {
    const [k, eq] = argv[i].split(/=(.*)/s);
    const val = () => (eq !== undefined ? eq : argv[++i]);
    if (k === '--dry-run') o.dry = true;
    else if (k === '--auto-update') o.auto = true;
    else if (k === '--selftest') o.selftest = true;
    else if (k === '--only') o.only = list(val());
    else if (k === '--skip') o.skip = list(val());
    else return { error: `unknown argument ${argv[i]}` };
  }
  const bad = [...(o.only ?? []), ...o.skip].find((n) => ![...STEPS, 'desktop'].includes(n));
  return bad ? { error: `unknown step ${bad}` } : o;
}
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// .cmd: % must be doubled; a path cannot hold a quote on Windows
export const launcher = (plat, script) => plat === 'win32' ? `@node "${script.replace(/%/g, '%%')}" %*\r\n` : `#!/bin/sh\nexec node ${shq(script)} "$@"\n`;
export const codegAsset = (plat, arch) => {
  if (plat === 'linux' && arch === 'arm64') return { needs: `download codeg_0.54.0_arm64.deb (or codeg-0.54.0-1.aarch64.rpm) from ${CODEG.base}` };
  const name = ASSET[`${plat}-${arch}`];
  return name ? { name, url: CODEG.base + name, sha256: CODEG.files[name] } : null;
};
const norm = (p) => (WIN ? String(p).toLowerCase().replace(/\//g, '\\') : String(p));
export const same = (a, b) => norm(a) === norm(b);
// want: { kind: 'node'|'any', args: [...], env: {K: V} }. entry: the server as in ~/.claude.json, or undefined.
// ok = leave alone; add; replace = stale (re-register); hands-off = env we did not put there (may be keys), names only.
export function mcpDecision(entry, want) {
  if (!entry) return { act: 'add' };
  const extra = Object.keys(entry.env ?? {}).filter((k) => !(k in want.env));
  if (extra.length) return { act: 'hands-off', vars: extra };
  const cmd = String(entry.command ?? '');
  const cmdOk = want.kind === 'node' ? /^node(\.exe)?$/i.test(basename(cmd.replace(/\\/g, '/'))) : cmd && (!/[\\/]/.test(cmd) || existsSync(cmd));
  const args = entry.args ?? [];
  const argsOk = args.length === want.args.length && want.args.every((a, i) => same(a, args[i]));
  const envOk = Object.entries(want.env).every(([k, v]) => entry.env?.[k] === v);
  return { act: (entry.type ?? 'stdio') === 'stdio' && cmdOk && argsOk && envOk ? 'ok' : 'replace' };
}
export const newer = (a, b) => { // is version a newer than b
  const [x, y] = [a, b].map((v) => String(v).split('-')[0].split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const RANK = { failed: 0, needs: 1, done: 2, would: 2, skipped: 3, ok: 4 };
const worst = (rs) => rs.reduce((a, r) => (RANK[r[0]] < RANK[a[0]] ? r : a));
const merge = (rs) => [worst(rs)[0], rs.map((r) => r[1]).filter(Boolean).join('\n')];

// ---------- process helpers ----------

const o = parseArgs(process.argv.slice(2));
const DRY = !!o.dry;
const exeName = (n) => (WIN ? `${n}.exe` : n);
const pathDirs = () => (process.env.PATH ?? '').split(delimiter).filter(Boolean);
const which = (n, extra = []) => [...pathDirs(), ...extra].map((d) => join(d, exeName(n))).find(existsSync);
// spawn without a shell; env additions only; never logs env
function run(argv, { env, cwd, timeout = 120000 } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout, cwd, env: env ? { ...process.env, ...env } : process.env, windowsHide: true, maxBuffer: 64 << 20 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { ok: r.status === 0 && !r.error, out, stdout: String(r.stdout ?? '').trim(), err: r.error?.code === 'ETIMEDOUT' ? 'timed out' : r.error?.message ?? (r.status !== 0 ? tail(out) : '') };
}
const tail = (s) => String(s).trim().split('\n').slice(-3).join(' | ').slice(0, 400);
// npm.cmd cannot be spawned without a shell, so run npm's own script with this node
const NPM = (() => {
  const d = dirname(process.execPath);
  const cli = [join(d, 'node_modules/npm/bin/npm-cli.js'), join(d, '../lib/node_modules/npm/bin/npm-cli.js')].find(existsSync);
  return cli ? [process.execPath, cli] : [WIN ? 'npm.cmd' : 'npm'];
})();
const npm = (args, opt) => run([...NPM, ...args], opt);
let rootCache;
const npmRoot = () => (rootCache ??= (() => { const r = npm(['root', '-g'], { timeout: 30000 }); return r.ok ? r.stdout.split('\n').pop().trim() : ''; })());
const findClaude = () => process.env.CLAUDE_BIN || which('claude', [...(WIN && npmRoot() ? [join(npmRoot(), '@anthropic-ai/claude-code/bin')] : []), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);
const claudeJson = () => { try { return JSON.parse(readFileSync(join(HOME, '.claude.json'), 'utf8').replace(/^\uFEFF/, '')).mcpServers ?? {}; } catch { return {}; } };
const venvPy = () => join(REPO, 'sci-hub-mcp-server', '.venv', WIN ? 'Scripts/python.exe' : 'bin/python');
const npmVer = (pkg) => { try { return JSON.parse(readFileSync(join(npmRoot(), pkg, 'package.json'), 'utf8')).version; } catch {} };

// ---------- steps: each returns [status, message] ----------

async function claude() {
  let bin = findClaude(), did = '';
  if (!bin) {
    if (DRY) return ['would', 'npm install -g @anthropic-ai/claude-code'];
    const r = npm(['install', '-g', '@anthropic-ai/claude-code'], { timeout: 300000 });
    if (!r.ok) return ['failed', `npm install -g @anthropic-ai/claude-code: ${r.err}`];
    rootCache = undefined;
    if (!(bin = findClaude())) return ['failed', 'installed, but claude is not on PATH; open a new terminal'];
    did = 'installed; ';
  }
  const v = run([bin, '--version'], { timeout: 30000 }).out.split(/\s/)[0];
  const latest = npm(['view', '@anthropic-ai/claude-code', 'version'], { timeout: 30000 });
  const upd = latest.ok && v && newer(latest.stdout, v) ? `; update available ${latest.stdout}: npm install -g @anthropic-ai/claude-code@latest` : '';
  const au = run([bin, 'auth', 'status'], { timeout: 30000 });
  let loggedIn = au.ok;
  try { loggedIn = JSON.parse(au.stdout).loggedIn !== false && au.ok; } catch {}
  return loggedIn ? [did ? 'done' : 'ok', `${did}claude ${v}${upd}`] : ['needs', `${did}claude ${v}${upd}; not logged in: claude auth login`];
}

async function jev() {
  const script = join(REPO, 'jev-routing', 'jev.mjs');
  const want = launcher(process.platform, script);
  let dir, file;
  if (WIN) { const root = npmRoot(); if (!root) return ['failed', 'npm root -g failed']; dir = dirname(root); file = join(dir, 'jev.cmd'); }
  else { dir = join(HOME, '.local/bin'); file = join(dir, 'jev'); }
  const have = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const keyIn = process.env.TYPESAFE_API_KEY || (WIN && run(['reg', 'query', 'HKCU\\Environment', '/v', 'TYPESAFE_API_KEY'], { timeout: 15000 }).ok);
  const key = keyIn ? 'TYPESAFE_API_KEY is set' : `TYPESAFE_API_KEY not set: ${WIN ? 'setx TYPESAFE_API_KEY <key>' : 'add export TYPESAFE_API_KEY=<key> to your shell profile'}`;
  let st = 'ok', msg = `${file} ok`;
  const eq = have !== null && have.replace(/\r/g, '').trim() === want.replace(/\r/g, '').trim();
  if (have !== null && !eq && !have.includes('jev.mjs')) { st = 'needs'; msg = `${file} exists and is not a jev launcher; move it away and rerun`; }
  else if (!eq) {
    st = DRY ? 'would' : 'done'; msg = `${have === null ? 'write' : 'rewrite stale'} ${file}`;
    if (!DRY) { mkdirSync(dir, { recursive: true }); writeFileSync(file, want, { mode: 0o755 }); if (!WIN) chmodSync(file, 0o755); }
  }
  if (!WIN && !pathDirs().some((d) => same(d, dir))) msg += `; ${dir} is not on PATH`;
  return [st === 'ok' && !keyIn ? 'needs' : st, `${msg}; ${key}`];
}

async function env() {
  return merge(['jev-routing', 'screenlive'].map((d) => {
    const ex = join(REPO, d, '.env.example'), dest = join(REPO, d, '.env');
    if (existsSync(dest)) return ['ok', ''];
    if (!existsSync(ex)) return ['skipped', `${d}/.env.example missing`];
    if (!DRY) writeFileSync(dest, readFileSync(ex), { flag: 'wx', mode: 0o600 });
    return [DRY ? 'would' : 'done', `create ${d}/.env from .env.example (add your keys there)`];
  }));
}

async function screenpipe() {
  const key = `${process.platform}-${process.arch}`;
  if (!['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'].includes(key)) return ['skipped', `no screenpipe build for ${key}`];
  let st = 'ok', msg = '';
  if (npmVer('screenpipe') === SP.screenpipe && npmVer('screenpipe-mcp') === SP.mcp) msg = `screenpipe ${SP.screenpipe}, mcp ${SP.mcp}`;
  else if (DRY) { st = 'would'; msg = `npm install -g --ignore-scripts screenpipe@${SP.screenpipe} screenpipe-mcp@${SP.mcp} (telemetry off)`; }
  else {
    // --ignore-scripts: its postinstall posts the hostname to analytics (Windows) and on unix only adds ffmpeg/ALSA and strips quarantine, none needed here
    const r = npm(['install', '-g', '--ignore-scripts', `screenpipe@${SP.screenpipe}`, `screenpipe-mcp@${SP.mcp}`], { timeout: 300000, env: { SCREENPIPE_DISABLE_TELEMETRY: '1' } });
    if (!r.ok) return ['failed', `npm install: ${r.err}`];
    st = 'done'; msg = `installed screenpipe ${SP.screenpipe}, mcp ${SP.mcp}`;
  }
  const need = [];
  if (process.platform !== 'win32' && !which('ffmpeg')) need.push(process.platform === 'darwin' ? 'ffmpeg: brew install ffmpeg' : 'ffmpeg: sudo apt install ffmpeg  (or dnf install ffmpeg)');
  if (process.platform === 'linux' && !/libasound\.so\.2/.test(run(['ldconfig', '-p'], { timeout: 15000 }).out)) need.push('ALSA: sudo apt install libasound2  (or dnf install alsa-lib)');
  return [need.length && st === 'ok' ? 'needs' : st, `${msg}; not recording; start it yourself: ${SP.record}${need.length ? `; missing ${need.join('; ')}` : ''}`];
}

async function scihub() {
  const script = join(REPO, 'sci-hub-mcp-server', 'sci_hub_server.py');
  const e = claudeJson().scihub;
  if (e?.args?.length === 1 && same(e.args[0], script) && mcpDecision(e, { kind: 'any', args: [script], env: {} }).act !== 'replace') return ['ok', `registered, uses ${e.command}`];
  const py = venvPy();
  if (existsSync(py) && run([py, '-c', 'import mcp, requests, bs4'], { timeout: 30000 }).ok) return ['ok', 'sci-hub-mcp-server/.venv ready'];
  if (DRY) return ['would', 'python -m venv sci-hub-mcp-server/.venv; pip install -r requirements.txt'];
  const sys = [WIN ? 'python' : 'python3', 'python', 'py'].map((n) => which(n)).filter(Boolean).find((p) => run([p, '-c', 'import sys; sys.exit(sys.version_info < (3, 10))'], { timeout: 15000 }).ok);
  if (!sys) return ['needs', 'install Python 3.10+ (python.org), then rerun'];
  const cwd = join(REPO, 'sci-hub-mcp-server');
  let r = existsSync(py) ? { ok: true } : run([sys, '-m', 'venv', '.venv'], { cwd, timeout: 120000 });
  if (r.ok) r = run([py, '-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements.txt'], { cwd, timeout: 600000 });
  return r.ok ? ['done', 'created sci-hub-mcp-server/.venv and installed requirements'] : ['failed', `venv/pip: ${r.err}`];
}

async function mcp() {
  const bin = findClaude();
  if (!bin) return ['skipped', 'claude is not installed'];
  const J = (f) => join(REPO, 'jev-routing', f), have = claudeJson(), node = process.execPath;
  const script = join(REPO, 'sci-hub-mcp-server', 'sci_hub_server.py');
  const sp = npmRoot() && join(npmRoot(), 'screenpipe-mcp/dist/cli.js');
  const spEnv = { SCREENPIPE_DISABLE_TELEMETRY: '1', SCREENPIPE_MCP_SENTRY_DISABLED: '1' };
  const list = [
    { name: 'jev', kind: 'node', args: [J('decider.mjs'), 'jev'], env: {} },
    { name: 'council', kind: 'node', args: [J('council.mjs')], env: {} },
    { name: 'scihub', kind: 'any', args: [script], env: {}, cmd: venvPy(), ready: existsSync(venvPy()) },
    { name: 'screenpipe', kind: 'node', args: [sp], env: spEnv, ready: !!sp && existsSync(sp) },
  ];
  return merge(list.map((w) => {
    const d = mcpDecision(have[w.name], w);
    if (d.act === 'ok') return ['ok', ''];
    if (w.ready === false) return ['skipped', `${w.name}: its program is not installed yet (run the ${w.name === 'scihub' ? 'scihub' : 'screenpipe'} step)`];
    if (d.act === 'hands-off') return ['needs', `${w.name}: has env ${d.vars.join(', ')} that setup did not put there; left alone. Edit it yourself: claude mcp remove --scope user ${w.name}`];
    if (DRY) return ['would', `${d.act === 'add' ? 'register' : 're-register stale'} ${w.name}`];
    if (d.act === 'replace') run([bin, 'mcp', 'remove', '--scope', 'user', w.name], { timeout: 60000 });
    // the name goes first: --env takes every word up to the next option
    const envArgs = Object.entries(w.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
    const r = run([bin, 'mcp', 'add', '--scope', 'user', w.name, ...envArgs, '--', w.cmd ?? node, ...w.args], { timeout: 60000 });
    return r.ok ? ['done', `${d.act === 'add' ? 'registered' : 're-registered'} ${w.name}`] : ['failed', `${w.name}: ${r.err}`];
  }));
}

const codegInstalled = () => {
  if (WIN) return existsSync(join(process.env.LOCALAPPDATA ?? '', 'codeg/codeg.exe'));
  if (process.platform === 'darwin') return ['/Applications', join(HOME, 'Applications')].some((d) => existsSync(d) && readdirSync(d).some((n) => /^codeg\.app$/i.test(n)));
  return existsSync(join(HOME, '.local/bin/codeg')) || !!which('codeg');
};

async function codeg() {
  if (codegInstalled()) return ['ok', 'installed (it updates itself)'];
  const a = codegAsset(process.platform, process.arch);
  if (!a) return ['skipped', `no codeg build for ${process.platform}-${process.arch}`];
  if (a.needs) return ['needs', a.needs];
  if (DRY) return ['would', `download ${a.name}, verify sha256, install for this user`];
  const tmp = mkdtempSync(join(tmpdir(), 'codeg-'));
  const file = join(tmp, a.name);
  try {
    const res = await fetch(a.url, { signal: AbortSignal.timeout(20 * 60000) });
    if (!res.ok) return ['failed', `download ${a.name}: HTTP ${res.status}`];
    await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
    const h = createHash('sha256');
    for await (const c of createReadStream(file)) h.update(c);
    if (h.digest('hex') !== a.sha256) return ['failed', `${a.name}: sha256 mismatch, deleted`];
    if (WIN) {
      const r = run([file, '/S'], { timeout: 300000 });
      return r.ok && codegInstalled() ? ['done', 'installed codeg'] : ['failed', `installer: ${r.err || 'codeg.exe not found afterwards'}`];
    }
    if (process.platform === 'darwin') return macInstall(file, tmp);
    const dest = join(HOME, '.local/bin/codeg');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest); chmodSync(dest, 0o755);
    const apps = join(HOME, '.local/share/applications');
    mkdirSync(apps, { recursive: true });
    writeFileSync(join(apps, 'codeg.desktop'), `[Desktop Entry]\nType=Application\nName=Codeg\nExec="${dest}" %U\nTerminal=false\nCategories=Development;\n`);
    return ['done', `installed ${dest} and a .desktop entry (needs FUSE to run the AppImage)`];
  } catch (e) { return ['failed', `codeg: ${e.message}`]; }
  finally { rmSync(tmp, { recursive: true, force: true }); }
}

function macInstall(dmg, tmp) {
  const mnt = join(tmp, 'mnt');
  mkdirSync(mnt);
  const at = run(['hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mnt, dmg], { timeout: 180000 });
  try {
    if (!at.ok) return ['failed', `hdiutil attach: ${at.err}`];
    const app = readdirSync(mnt).find((n) => n.endsWith('.app'));
    if (!app) return ['failed', 'no .app inside the dmg'];
    let dir = '/Applications';
    try { accessSync(dir, constants.W_OK); } catch { dir = join(HOME, 'Applications'); mkdirSync(dir, { recursive: true }); }
    const r = run(['ditto', join(mnt, app), join(dir, app)], { timeout: 300000 });
    return r.ok ? ['done', `installed ${join(dir, app)}; first launch: right-click > Open if Gatekeeper asks`] : ['failed', `copy: ${r.err}`];
  } finally { if (at.ok && !run(['hdiutil', 'detach', mnt], { timeout: 60000 }).ok) run(['hdiutil', 'detach', '-force', mnt], { timeout: 60000 }); }
}

const newest = (p) => (statSync(p).isDirectory() ? Math.max(0, ...readdirSync(p).map((n) => newest(join(p, n)))) : statSync(p).mtimeMs);

async function screenlive() {
  const sl = join(REPO, 'screenlive');
  const cargo = which('cargo', [join(HOME, '.cargo/bin')]);
  if (!cargo) return ['needs', 'install Rust from https://rustup.rs, then rerun'];
  const dest = join(sl, exeName('ScreenLive'));
  const srcs = ['src', 'Cargo.toml', 'Cargo.lock', 'build.rs'].map((n) => join(sl, n)).filter(existsSync);
  if (existsSync(dest) && statSync(dest).mtimeMs >= Math.max(...srcs.map(newest))) return ['ok', 'ScreenLive is up to date'];
  if (DRY) return ['would', 'cargo build --release --locked, copy to screenlive/ScreenLive'];
  const r = run([cargo, 'build', '--release', '--locked'], { cwd: sl, timeout: 45 * 60000 });
  if (!r.ok) return ['failed', `cargo build: ${r.err}${process.platform === 'linux' ? '; Linux needs dev packages, see screenlive/README.md' : ''}`];
  const built = join(resolve(sl, process.env.CARGO_TARGET_DIR || 'target'), 'release', exeName('screenlive'));
  // a Windows copy keeps the old date, and cargo does not relink for every edit, so stamp it or it looks stale forever
  try { copyFileSync(built, dest); utimesSync(dest, new Date(), new Date()); if (!WIN) chmodSync(dest, 0o755); }
  catch (e) { return /EBUSY|EPERM|EACCES/.test(e.code) ? ['needs', `${dest} is in use; close ScreenLive and rerun`] : ['failed', `copy ${built}: ${e.message}`]; }
  return ['done', 'built and copied screenlive/ScreenLive'];
}

async function claudeFiles() {
  const src = join(REPO, 'claude-pressure/claude');
  return merge(['CLAUDE.md', 'commands/pressure-test.md', 'pressure-test/pt.mjs'].map((f) => {
    const to = join(HOME, '.claude', f), from = join(src, f);
    if (!existsSync(to)) {
      if (!DRY) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); }
      return [DRY ? 'would' : 'done', `copy ~/.claude/${f}`];
    }
    const t = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    return t(to) === t(from) ? ['ok', ''] : ['skipped', `~/.claude/${f} differs from the repo copy; left alone`];
  }));
}

async function update() {
  if (!o.auto) return ['skipped', 'optional: node setup.mjs --auto-update runs node update.mjs --install (six-hourly verified update)'];
  if (DRY) return ['would', 'node update.mjs --install'];
  const r = run([process.execPath, join(REPO, 'update.mjs'), '--install'], { timeout: 120000 });
  return r.ok ? ['done', 'scheduled update check installed'] : ['failed', `update.mjs --install: ${r.err}`];
}

async function desktop() {
  const r = run([process.execPath, join(REPO, 'jev-routing/add-desktop.mjs'), ...(DRY ? ['--dry-run'] : [])], { timeout: 60000 });
  return r.ok ? [DRY ? 'would' : 'done', r.out.replace(/\n/g, '; ')] : ['failed', r.err];
}

// ---------- selftest ----------

function selftest() {
  let a = parseArgs(['--dry-run', '--only', 'jev,mcp', '--skip=codeg', '--auto-update']);
  assert.ok(a.dry && a.auto && a.only.has('mcp') && a.skip.has('codeg') && !a.selftest);
  assert.ok(parseArgs(['--only', 'desktop']).only.has('desktop') && parseArgs(['--selftest']).selftest);
  assert.ok(parseArgs(['--bogus']).error && parseArgs(['--only', 'nope']).error);
  assert.equal(shq(`a b'c`), `'a b'\\''c'`);
  assert.equal(launcher('win32', 'C:\\my dir\\100%\\jev.mjs'), '@node "C:\\my dir\\100%%\\jev.mjs" %*\r\n');
  assert.equal(launcher('linux', "/h/o'm e/jev.mjs"), `#!/bin/sh\nexec node '/h/o'\\''m e/jev.mjs' "$@"\n`);
  for (const [p, ar, name] of [['win32', 'x64', 'x64-setup.exe'], ['win32', 'arm64', 'arm64-setup.exe'], ['darwin', 'arm64', 'aarch64.dmg'], ['darwin', 'x64', 'x64.dmg'], ['linux', 'x64', 'amd64.AppImage']]) {
    const c = codegAsset(p, ar);
    assert.ok(c.name.endsWith(name) && c.url === CODEG.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `${p}-${ar}`);
  }
  assert.ok(codegAsset('linux', 'arm64').needs.includes('arm64.deb') && codegAsset('freebsd', 'x64') === null && codegAsset('win32', 'ia32') === null);
  const w = { kind: 'node', args: ['/r/decider.mjs', 'jev'], env: {} };
  assert.equal(mcpDecision(undefined, w).act, 'add');
  assert.equal(mcpDecision({ type: 'stdio', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['/r/decider.mjs', 'jev'] }, w).act, 'ok');
  assert.equal(mcpDecision({ command: 'node', args: ['/r/decider.mjs', 'jev'], env: {} }, w).act, 'ok');
  assert.equal(mcpDecision({ command: 'node', args: ['/old/decider.mjs', 'jev'] }, w).act, 'replace');
  assert.equal(mcpDecision({ command: 'python', args: ['/r/decider.mjs', 'jev'] }, w).act, 'replace');
  assert.equal(mcpDecision({ type: 'http', command: 'node', args: ['/r/decider.mjs', 'jev'] }, w).act, 'replace');
  assert.deepEqual(mcpDecision({ command: 'node', args: ['/old'], env: { SECRET_KEY: 'x' } }, w), { act: 'hands-off', vars: ['SECRET_KEY'] });
  const sw = { kind: 'node', args: ['/s.js'], env: { A: '1' } };
  assert.equal(mcpDecision({ command: 'node', args: ['/s.js'], env: { A: '1' } }, sw).act, 'ok');
  assert.equal(mcpDecision({ command: 'node', args: ['/s.js'], env: { A: '0' } }, sw).act, 'replace');
  assert.equal(mcpDecision({ command: 'node', args: ['/s.js'] }, sw).act, 'replace');
  assert.equal(mcpDecision({ command: 'py', args: ['/x.py'] }, { kind: 'any', args: ['/x.py'], env: {} }).act, 'ok');
  assert.ok(newer('2.1.300', '2.1.296') && !newer('2.1.296', '2.1.296') && newer('3.0.0', '2.9.9') && !newer('1.0.0', '1.0.1'));
  assert.deepEqual(merge([['ok', ''], ['needs', 'x'], ['done', 'y']]), ['needs', 'x\ny']);
  console.log('setup selftest ok');
}

// ---------- main ----------

async function main() {
  const known = { claude, jev, env, screenpipe, scihub, mcp, codeg, screenlive, 'claude-files': claudeFiles, update, desktop };
  const names = o.only ? [...o.only] : STEPS;
  let failed = 0;
  for (const n of names.filter((x) => !o.skip.has(x))) {
    let r;
    try { r = await known[n](); } catch (e) { r = ['failed', e.message]; }
    if (r[0] === 'failed') failed++;
    console.log(`${r[0].padEnd(8)}${n.padEnd(13)}${String(r[1]).replace(/\n/g, `\n${' '.repeat(21)}`)}`);
  }
  if (DRY) console.log('dry run: nothing was changed');
  process.exitCode = failed ? 1 : 0;
}

if (o.error) { console.error(`${o.error}\n${USAGE}`); process.exitCode = 2; }
else if (o.selftest) selftest();
else await main();

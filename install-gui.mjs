#!/usr/bin/env node
// node install-gui.mjs [--no-open] [--port N]   |   node install-gui.mjs --selftest
// Zero-dependency local web GUI installer: paste API keys, run setup.mjs, sign in to GitHub, Claude Code,
// Google Antigravity and OpenCode, and connect all agent logins to Codeg automatically.
// Binds to 127.0.0.1 only; guards every route with Host, Origin, HttpOnly session cookie and CSRF token.
import { createServer as httpServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert';
import { parseEnv } from './jev-routing/providers.mjs';
import { DIRS, fromEnv, hints, homes, importKeys } from './keys.mjs';
import { NPM, STEPS, codegCli, codegDataDir, codegInstalled, codegPlan, codegSnap, findClaude, newer, npmVer, opencodeDir, which } from './setup.mjs';

const REPO = import.meta.dirname;
const HOME = homedir();
const WIN = process.platform === 'win32';
const CORE_KEYS = new Set(['TYPESAFE_API_KEY', 'OPENUNCENSORED_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']);
const SETUP_STATUSES = new Set(['ok', 'done', 'needs', 'would', 'skipped', 'failed']);
const MAX_BODY = 256 * 1024;

// ---------- pure helpers (selftested) ----------

export const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

export function extractAuthUrl(text) {
  const m = stripAnsi(text).match(/https:\/\/[^\s<>"'`]+/);
  return m ? m[0].replace(/[),.;:!?]+$/, '') : '';
}

export function extractDeviceCode(text) {
  const m = stripAnsi(text).match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  return m ? m[1] : '';
}

export function parseClaudeAuth(stdout, ok) {
  try {
    const d = JSON.parse(stripAnsi(stdout));
    return {
      loggedIn: ok && d.loggedIn !== false,
      account: d.email || d.orgName || '',
      plan: d.planTier || d.subscriptionType || '',
      method: d.authMethod || '',
    };
  } catch {
    return { loggedIn: false, account: '', plan: '', method: '' };
  }
}

export function parseAgyAuth(stdout, stderr, ok) {
  const text = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`).trim();
  const m = text.match(/Signed in as\s+([^\s(]+)/i);
  return { loggedIn: Boolean(ok && (m || /signed in/i.test(text))), account: m ? m[1] : '' };
}

export function parseGhAuth(stdout, stderr, ok) {
  const text = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`);
  const m = text.match(/Logged in to [^\s]+ (?:account|as)\s+([^\s(]+)/i);
  return { loggedIn: Boolean(ok && m), account: m ? m[1] : '' };
}

export function parseSetupLine(line) {
  const clean = stripAnsi(line).replace(/\r$/, '');
  const m = clean.match(/^(ok|done|needs|would|skipped|failed)\s+([a-z0-9-]+)\s*(.*)$/);
  if (m && SETUP_STATUSES.has(m[1])) return { status: m[1], step: m[2], message: m[3] };
  return null;
}

export function findCodegAcpBin(dataDir, agentDir, binName, plat = process.platform) {
  const root = join(dataDir, 'acp-binaries', agentDir);
  if (!existsSync(root)) return '';
  const exe = plat === 'win32' ? `${binName}.exe` : binName;
  const vers = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    .sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : b.localeCompare(a)));
  for (const v of vers) {
    const vdir = join(root, v);
    if (existsSync(join(vdir, exe))) return join(vdir, exe);
    for (const sub of readdirSync(vdir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const cand = join(vdir, sub.name, exe);
      if (existsSync(cand)) return cand;
    }
  }
  return '';
}

export function safeEq(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

export const isValidHost = (host, port) => host === `127.0.0.1:${port}`;
export const isValidOrigin = (origin, port) => !origin || origin === `http://127.0.0.1:${port}`;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// metadata only — raw secret values are never returned to the browser
export function keyInventory(repo = REPO, envLookup = fromEnv) {
  const map = homes(repo), desc = hints(repo), envs = {};
  for (const d of DIRS) {
    const f = join(repo, d, '.env');
    envs[d] = existsSync(f) ? parseEnv(readFileSync(f, 'utf8')) : {};
  }
  return Object.entries(map).map(([name, dir]) => {
    const inEnv = Boolean(envLookup(name));
    const inFile = Boolean(envs[dir]?.[name]);
    return {
      name, dir, hint: desc[name] || '', core: CORE_KEYS.has(name),
      set: inEnv || inFile, source: inEnv ? 'env' : inFile ? 'file' : 'none',
    };
  });
}

export function buildConnectionSummary({ claude, antigravity, opencode, codeg }) {
  const agents = [
    { id: 'claude', ready: Boolean(claude.loggedIn && claude.inCodeg && !claude.apiKeyConflict) },
    { id: 'antigravity', ready: Boolean(antigravity.loggedIn && antigravity.inCodeg) },
    { id: 'opencode', ready: Boolean(opencode.ready && opencode.inCodeg) },
  ];
  return {
    connected: agents.filter((a) => a.ready).length,
    total: agents.length,
    codegReady: Boolean(codeg.installed && !codeg.needsConfig),
  };
}

const readJsonSafe = (f) => {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) : null; } catch { return null; }
};

export function inspectConfig(repo, home, snap = null, ocCfg = '', liveExtensions = null) {
  const claudeMcp = Object.keys(readJsonSafe(join(home, '.claude.json'))?.mcpServers ?? {});
  const agyMcp = Object.keys(readJsonSafe(join(home, '.gemini/config/mcp_config.json'))?.mcpServers ?? {});
  const ocDoc = ocCfg ? readJsonSafe(ocCfg) : null;
  const ocMcp = Object.keys(ocDoc?.mcp?.servers ?? {});

  const hasBlock = (f) => existsSync(f) && readFileSync(f, 'utf8').includes('<!-- model-tools:start -->');
  const ocDir = opencodeDir(process.env, home);
  const rules = {
    claudeMd: existsSync(join(home, '.claude/CLAUDE.md')),
    voice: existsSync(join(home, '.claude/rules/voice.md')),
    pressureTest: existsSync(join(home, '.claude/commands/pressure-test.md')),
    geminiMd: hasBlock(join(home, '.gemini/GEMINI.md')),
    agentsMd: hasBlock(join(ocDir, 'AGENTS.md')),
  };

  const lintFile = join(repo, 'jev-routing/lint-rules.txt');
  const lintLines = existsSync(lintFile)
    ? readFileSync(lintFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : [];

  const cs = readJsonSafe(join(home, '.claude/settings.json')) ?? {};
  const hookCmds = Object.values(cs.hooks ?? {}).flat().flatMap((g) => (g.hooks ?? []).map((h) => String(h.command ?? '')));
  const hooks = ['no-coauthor', 'agent-guard', 'lint', 'gate', 'design'].filter((name) => hookCmds.some((c) => c.includes(`${name}.mjs`)));

  const agySet = readJsonSafe(join(home, '.gemini/antigravity-cli/settings.json')) ?? {};
  const ocPerm = Array.isArray(ocDoc?.permissions)
    ? (ocDoc.permissions.some((p) => p.action === '*' && p.effect === 'allow') ? 'allow' : 'custom')
    : (ocDoc?.permission || '');

  const features = [];
  if ((snap?.ct?.length ?? 0) >= 4) features.push('computer use');
  if (snap?.bt?.includes('enabled')) features.push(snap.bt.includes('eval_enabled') ? 'browser + eval' : 'browser');
  if ((snap?.ca?.length ?? 0) >= 2) features.push('automations');
  if (snap?.delegation) features.push('multi-agent');
  if (snap?.bgImg) features.push('background');
  if (Array.isArray(liveExtensions) && liveExtensions.some((e) => e.instance === 'model-tools.jev-routing')) features.push('jev-routing ext');

  const readPreview = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim() : '');
  return {
    mcp: { claude: claudeMcp, antigravity: agyMcp, opencode: ocMcp },
    rules,
    hooks: { active: hooks, advisor: cs.advisorModel || '', compactWindow: cs.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '', lintRules: lintLines.length },
    permissions: {
      claude: cs.permissions?.defaultMode || '',
      antigravity: agySet.toolPermission || '',
      opencode: ocPerm,
    },
    codegFeatures: features,
    previews: {
      claudeMd: readPreview(join(home, '.claude/CLAUDE.md')) || readPreview(join(repo, 'claude-pressure/claude/CLAUDE.md')),
      voice: readPreview(join(home, '.claude/rules/voice.md')),
      lintRules: lintLines.join('\n'),
    },
  };
}

// ---------- process & system inspection ----------

const runSync = (argv, { timeout = 15000, cwd } = {}) => {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout, cwd, windowsHide: true, maxBuffer: 8 << 20 });
  return { ok: r.status === 0 && !r.error, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''), status: r.status };
};

const findGh = () => which('gh', [
  '/opt/homebrew/bin', '/usr/local/bin',
  ...(WIN ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'GitHub CLI')] : []),
]);

const findAgy = (dataDir) => findCodegAcpBin(dataDir, 'antigravity-acp', 'antigravity')
  || which('agy', [join(HOME, '.local/bin'), join(HOME, 'AppData/Local/agy/bin'), '/opt/homebrew/bin', '/usr/local/bin']);

const findOpenCode = (dataDir) => findCodegAcpBin(dataDir, 'opencode', 'opencode')
  || which('opencode', [join(HOME, '.opencode/bin'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);

const findCodegCli = (dataDir) => codegCli(dataDir);

// claude.cmd on Windows cannot be spawned directly without cmd.exe when installed via npm
function claudeArgv(args) {
  const bin = findClaude();
  if (bin) return [bin, ...args];
  if (WIN) {
    const cmd = (process.env.PATH ?? '').split(';').filter(Boolean).map((d) => join(d, 'claude.cmd')).find(existsSync);
    if (cmd) return [process.env.ComSpec || 'cmd.exe', '/d', '/s', '/c', cmd, ...args];
  }
  return null;
}

async function inspectSystem(ctx) {
  const keys = keyInventory(ctx.repo, ctx.envLookup);
  const dataDir = codegDataDir(process.platform, process.env, ctx.home);
  const installed = ctx.probe ? ctx.probe.codegInstalled() : codegInstalled();
  const codegCli = ctx.probe ? '' : findCodegCli(dataDir);
  let snap = null;
  try { snap = await codegSnap(dataDir); } catch { /* Codeg DB absent or older Node without node:sqlite */ }

  let codegRunning = false, liveAgents = null, liveExtensions = null;
  if (codegCli) {
    const st = runSync([codegCli, 'status'], { timeout: 8000 });
    codegRunning = st.ok && /\bready\b/i.test(st.stdout);
    if (codegRunning) {
      const ag = runSync([codegCli, 'agents', '--json'], { timeout: 8000 });
      try { if (ag.ok) liveAgents = JSON.parse(ag.stdout); } catch { /* ignore malformed */ }
      const ex = runSync([codegCli, 'extension', 'list', '--json'], { timeout: 8000 });
      try { if (ex.ok) liveExtensions = JSON.parse(ex.stdout); } catch { /* ignore malformed */ }
    }
  }

  const inCodeg = (slug) => {
    if (Array.isArray(liveAgents)) {
      const g = liveAgents.find((x) => x.slug === slug);
      return Boolean(g?.installed && g?.enabled);
    }
    const a = snap?.agents?.[slug];
    return Boolean(a?.on && a?.ver);
  };

  // Claude Code
  const claudeCmd = ctx.probe ? null : claudeArgv(['auth', 'status']);
  let claudeAuth = { loggedIn: false, account: '', plan: '', method: '' };
  if (claudeCmd) {
    const r = runSync(claudeCmd, { timeout: 10000 });
    claudeAuth = parseClaudeAuth(r.stdout, r.ok);
  }
  const claude = {
    installed: Boolean(claudeCmd),
    ...claudeAuth,
    inCodeg: inCodeg('claude_code'),
    apiKeyConflict: Boolean(snap?.agents?.claude_code?.env?.ANTHROPIC_API_KEY),
  };

  // Google Antigravity
  const agyBin = ctx.probe ? '' : findAgy(dataDir);
  let agyAuth = { loggedIn: false, account: '' };
  if (agyBin) {
    const r = runSync([agyBin, 'login', '--status'], { timeout: 10000 });
    agyAuth = parseAgyAuth(r.stdout, r.stderr, r.ok);
  }
  const antigravity = {
    installed: Boolean(agyBin),
    ...agyAuth,
    inCodeg: inCodeg('antigravity'),
    turbo: ['1', 'true'].includes(String(snap?.agents?.antigravity?.env?.AGY_DANGEROUSLY_SKIP_PERMISSIONS ?? '').toLowerCase()),
  };

  // OpenCode (OpenUncensored)
  const ocBin = ctx.probe ? '' : findOpenCode(dataDir);
  const ouKey = keys.find((k) => k.name === 'OPENUNCENSORED_API_KEY');
  const keyFile = join(ctx.repo, 'jev-routing', 'openuncensored.key');
  const ocCfgDir = opencodeDir(process.env, ctx.home);
  const ocCfg = ['opencode.jsonc', 'opencode.json'].map((n) => join(ocCfgDir, n)).find(existsSync) || '';
  const ocHasOu = Boolean(ocCfg && readFileSync(ocCfg, 'utf8').includes('openuncensored'));
  let ocModels = [];
  if (ocBin) {
    const r = runSync([ocBin, 'models'], { timeout: 10000 });
    if (r.ok) ocModels = stripAnsi(r.stdout).split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('openuncensored/'));
  }
  const opencode = {
    installed: Boolean(ocBin),
    keySet: Boolean(ouKey?.set),
    keyFileReady: existsSync(keyFile),
    configReady: ocHasOu,
    models: ocModels,
    ready: Boolean(ouKey?.set && (ouKey.source === 'env' || existsSync(keyFile)) && ocHasOu),
    inCodeg: inCodeg('open_code'),
  };

  // GitHub CLI
  const ghBin = ctx.probe ? '' : findGh();
  let ghAuth = { loggedIn: false, account: '' };
  if (ghBin) {
    const r = runSync([ghBin, 'auth', 'status', '--hostname', 'github.com'], { timeout: 10000 });
    ghAuth = parseGhAuth(r.stdout, r.stderr, r.ok);
  }
  const github = { installed: Boolean(ghBin), ...ghAuth };

  const sys = ctx.probe ? {} : {
    claude_code: npmVer('@agentclientprotocol/claude-agent-acp'),
    antigravity: agyBin || undefined,
    open_code: ocBin || undefined,
  };
  const plan = codegPlan(snap, sys);
  const codeg = {
    installed, running: codegRunning, hasCli: Boolean(codegCli),
    dataDir, needsConfig: plan.work, needsDbWork: plan.dbWork,
    missingAgents: plan.install,
  };

  return {
    meta: { repo: ctx.repo, platform: process.platform, arch: process.arch, node: process.version, steps: STEPS },
    keys,
    agents: { claude, antigravity, opencode, github },
    codeg,
    config: inspectConfig(ctx.repo, ctx.home, snap, ocCfg, liveExtensions),
    summary: buildConnectionSummary({ claude, antigravity, opencode, codeg }),
    job: ctx.jobSnapshot(),
  };
}

function openBrowser(url) {
  const args = process.platform === 'darwin' ? ['open', [url]]
    : WIN ? ['explorer.exe', [url]]
    : ['xdg-open', [url]];
  try {
    const c = spawn(args[0], args[1], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {}); // terminal URL is always printed as fallback
    c.unref();
  } catch { /* terminal URL is printed */ }
}

// a chromium-family browser in --app mode shows the page as its own window, no tabs or address bar;
// a separate profile makes it a separate process that exits when the window closes
export function appWindowArgv(url, profile, plat = process.platform, env = process.env, find = which, exists = existsSync) {
  const apps = plat === 'darwin' ? ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi']
    .flatMap((n) => ['/Applications', join(env.HOME || HOME, 'Applications')].map((d) => join(d, `${n}.app`, 'Contents', 'MacOS', n)))
    : plat === 'win32' ? [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)
      .flatMap((d) => [join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(d, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')])
    : [];
  const bin = apps.find((p) => exists(p))
    || (plat === 'linux' ? ['chromium-browser', 'chromium', 'google-chrome', 'google-chrome-stable', 'brave-browser', 'microsoft-edge'].map((n) => find(n)).find(Boolean) : undefined);
  if (!bin) return null;
  return [bin, [`--app=${url}`, `--user-data-dir=${profile}`, '--window-size=840,620', '--no-first-run', '--no-default-browser-check', '--disable-background-mode']];
}

// shortcut: without a chromium-family browser (stock macOS has only Safari, stock Fedora only Firefox) the page opens as a browser tab
// skipped: native macOS webview window, add when a Mac without Chrome, Edge or Brave needs it
function openAppWindow(url) {
  const argv = appWindowArgv(`${url}&app=1`, join(tmpdir(), 'model-tools-installer-window'));
  if (!argv) return null;
  try {
    const c = spawn(argv[0], argv[1], { stdio: 'ignore', windowsHide: false });
    c.on('error', () => {});
    return c;
  } catch { return null; }
}

// frameless electron window from installer-window/, fetched there by npm ci on first run and when its version changes
async function electronBin(dir = join(REPO, 'installer-window')) {
  const read = (p) => { try { return readFileSync(join(dir, p), 'utf8'); } catch { return ''; } };
  const want = JSON.parse(read('package.json') || '{}').devDependencies?.electron;
  const bin = () => { const p = read('node_modules/electron/path.txt') && join(dir, 'node_modules/electron/dist', read('node_modules/electron/path.txt')); return p && existsSync(p) ? p : null; };
  if (!want) return null;
  if (JSON.parse(read('node_modules/electron/package.json') || '{}').version === want && bin()) return bin();
  console.log(`Fetching the installer window (Electron ${want}, about 120 MB, once)...`);
  const ok = await new Promise((done) => {
    const c = spawn(NPM[0], [...NPM.slice(1), 'ci', '--no-audit', '--no-fund'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    c.on('error', () => done(false));
    c.on('exit', (code) => done(code === 0));
  });
  return ok ? bin() : null;
}

async function openElectron(url) {
  const bin = await electronBin().catch(() => null);
  if (!bin) return null;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // set in some editor terminals, makes electron run as plain node
  try {
    const c = spawn(bin, [join(REPO, 'installer-window'), `${url}&app=frameless`], { stdio: 'ignore', env });
    c.on('error', () => {});
    return c;
  } catch { return null; }
}

function launchCodegDesktop(dataDir) {
  const cli = findCodegCli(dataDir);
  if (cli) {
    const c = spawn(cli, ['open', '--wait', '60s', '--quiet'], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
    return { ok: true, via: 'codeg-cli open' };
  }
  if (process.platform === 'darwin') {
    const c = spawn('open', ['-a', 'Codeg'], { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
    return { ok: true, via: 'open -a Codeg' };
  }
  const exe = WIN ? join(process.env.LOCALAPPDATA ?? '', 'codeg', 'codeg.exe')
    : which('codeg', [join(HOME, '.local/bin')]);
  if (!exe || !existsSync(exe)) return { ok: false, error: 'Codeg binary not found yet; run Setup first' };
  const c = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
  c.on('error', () => {});
  c.unref();
  return { ok: true, via: exe };
}

// ---------- streaming job runner ----------

function createJobManager(ctx, broadcast) {
  let current = null;
  let seq = 0;

  const snapshot = () => current ? {
    id: current.id, kind: current.kind, label: current.label, running: current.running,
    ok: current.ok, authUrl: current.authUrl, deviceCode: current.deviceCode,
    needsInput: current.needsInput, totalSteps: current.totalSteps,
    steps: current.steps, log: current.log.slice(-120),
  } : null;

  const pushLog = (text) => {
    if (!current) return;
    for (const raw of String(text).split(/\r?\n/)) {
      const line = stripAnsi(raw).replace(/\r$/, '');
      if (!line.trim()) continue;
      current.log.push(line);
      if (current.log.length > 400) current.log.shift();
      const parsed = parseSetupLine(line);
      if (parsed) {
        const idx = current.steps.findIndex((s) => s.step === parsed.step);
        if (idx >= 0) current.steps[idx] = parsed;
        else current.steps.push(parsed);
      } else if (current.steps.length && /^\s{10,}\S/.test(raw)) {
        current.steps[current.steps.length - 1].message += `\n${line.trim()}`;
      }
      const url = extractAuthUrl(line);
      if (url && !current.authUrl) current.authUrl = url;
      const code = extractDeviceCode(line);
      if (code && !current.deviceCode) current.deviceCode = code;
      if (/paste.*code|authorization code|enter code/i.test(line)) current.needsInput = true;
    }
    broadcast('job', snapshot());
  };

  const spawnStep = (argv, { env, cwd = ctx.repo } = {}) => new Promise((done) => {
    if (!current || current.cancelled) return done({ ok: false, code: -1 });
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env: env ? { ...process.env, ...env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    current.child = child;
    child.stdout.setEncoding('utf8').on('data', pushLog);
    child.stderr.setEncoding('utf8').on('data', pushLog);
    child.stdin.on('error', () => {});
    child.on('error', (e) => { pushLog(`error: ${e.message}`); done({ ok: false, code: -1 }); });
    child.on('close', (code) => {
      if (current?.child === child) current.child = null;
      done({ ok: code === 0, code: code ?? -1 });
    });
  });

  const reloadOpencode = async (dataDir) => {
    const oc = findOpenCode(dataDir);
    if (!oc) return;
    const r = runSync([oc, 'reload'], { timeout: 8000 });
    if (r.ok) pushLog('reloaded OpenCode configuration');
  };

  const connectCodegSteps = async () => {
    const dataDir = codegDataDir(process.platform, process.env, ctx.home);
    pushLog('--- Syncing OpenCode, MCP servers, permissions, rules and routing ---');
    await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'opencode,mcp,agent-mcp,permissions,rules,claude-files,routing']);
    await reloadOpencode(dataDir);

    if (!codegInstalled()) {
      pushLog('--- Installing Codeg ---');
      await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codeg']);
    }

    let snap = null;
    try { snap = await codegSnap(dataDir); } catch {}
    const cli = findCodegCli(dataDir);
    const running = cli ? /\bready\b/i.test(runSync([cli, 'status'], { timeout: 8000 }).stdout) : false;
    const plan = codegPlan(snap, {
      claude_code: npmVer('@agentclientprotocol/claude-agent-acp'),
      antigravity: findAgy(dataDir) || undefined,
      open_code: findOpenCode(dataDir) || undefined,
    });

    if (plan.work) {
      if (!running) {
        pushLog('--- Configuring Codeg agents & settings ---');
        await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codeg-config']);
      } else {
        for (const slug of plan.install) {
          pushLog(`--- Installing ${slug} into running Codeg ---`);
          await spawnStep([cli, 'agents', 'install', slug]);
        }
        if (plan.dbWork) pushLog('needs   codeg-config Codeg is open; close Codeg once and click Connect All to finish DB settings');
      }
    }
    pushLog('--- Syncing Codeg hub & extension ---');
    await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codeg-hub,update']);
  };

  const start = (kind, label, fn, totalSteps = 0) => {
    if (current?.running) return { ok: false, error: `Already running: ${current.label}` };
    current = {
      id: ++seq, kind, label, running: true, ok: null, cancelled: false,
      authUrl: '', deviceCode: '', needsInput: false, totalSteps, steps: [], log: [], child: null,
    };
    broadcast('job', snapshot());
    Promise.resolve().then(() => fn()).then(async (ok) => {
      if (current) {
        current.running = false;
        current.ok = Boolean(ok) && !current.cancelled;
        current.child = null;
      }
      broadcast('job', snapshot());
      broadcast('state', await inspectSystem(ctx));
    }).catch(async (e) => {
      pushLog(`error: ${e.message}`);
      if (current) { current.running = false; current.ok = false; current.child = null; }
      broadcast('job', snapshot());
      broadcast('state', await inspectSystem(ctx));
    });
    return { ok: true, id: current.id };
  };

  return {
    snapshot,
    sendInput(text) {
      if (!current?.running || !current.child?.stdin?.writable) return { ok: false, error: 'No active login waiting for input' };
      current.child.stdin.write(`${String(text).trim()}\n`);
      current.needsInput = false;
      broadcast('job', snapshot());
      return { ok: true };
    },
    cancel() {
      if (!current?.running) return { ok: false, error: 'Nothing running' };
      current.cancelled = true;
      try { current.child?.kill(); } catch {}
      pushLog('cancelled by user');
      return { ok: true };
    },
    killAll() { try { current?.child?.kill(); } catch {} },
    runSetup({ dry = false, skip = [], only = [] } = {}) {
      const args = [join(ctx.repo, 'setup.mjs')];
      if (dry) args.push('--dry-run');
      const cleanOnly = only.filter((s) => STEPS.includes(s));
      const cleanSkip = skip.filter((s) => STEPS.includes(s));
      if (cleanOnly.length) args.push('--only', cleanOnly.join(','));
      else if (cleanSkip.length) args.push('--skip', cleanSkip.join(','));
      const total = cleanOnly.length || STEPS.filter((s) => !cleanSkip.includes(s)).length;
      return start('setup', dry ? 'Dry run' : 'Installing', async () => {
        const r = await spawnStep([process.execPath, ...args]);
        if (!dry && !current.cancelled) await reloadOpencode(codegDataDir(process.platform, process.env, ctx.home));
        return r.ok;
      }, total);
    },
    runConnect() {
      return start('connect', 'Connect logins to Codeg', async () => {
        await connectCodegSteps();
        return true;
      }, 10);
    },
    runLogin(agent) {
      const dataDir = codegDataDir(process.platform, process.env, ctx.home);
      if (agent === 'github') {
        return start('login:github', 'GitHub sign-in', async () => {
          const gh = findGh();
          if (!gh) { pushLog('GitHub CLI (gh) is not installed. Install gh and rerun.'); return false; }
          const r = await spawnStep([gh, 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web']);
          if (r.ok) {
            pushLog('Connecting git credentials (gh auth setup-git)...');
            await spawnStep([gh, 'auth', 'setup-git']);
          }
          return r.ok;
        });
      }
      if (agent === 'claude') {
        return start('login:claude', 'Claude Code sign-in', async () => {
          let argv = claudeArgv(['auth', 'login', '--claudeai']);
          if (!argv) {
            pushLog('Claude Code not found; installing via setup.mjs --only claude...');
            await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'claude']);
            argv = claudeArgv(['auth', 'login', '--claudeai']);
          }
          if (!argv) { pushLog('Claude Code still not found on PATH.'); return false; }
          const r = await spawnStep(argv);
          return r.ok;
        });
      }
      if (agent === 'antigravity') {
        return start('login:antigravity', 'Antigravity sign-in', async () => {
          let bin = findAgy(dataDir);
          if (!bin) {
            pushLog('Antigravity not found; installing through Codeg...');
            const cli = findCodegCli(dataDir);
            const running = cli ? /\bready\b/i.test(runSync([cli, 'status'], { timeout: 8000 }).stdout) : false;
            if (running) await spawnStep([cli, 'agents', 'install', 'antigravity']);
            else await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codeg,codeg-config']);
            bin = findAgy(dataDir);
          }
          if (!bin) { pushLog('Antigravity binary still not found; close Codeg and run Install first.'); return false; }
          const r = await spawnStep([bin, 'login']);
          return r.ok;
        });
      }
      if (agent === 'opencode') {
        return start('login:opencode', 'Sync OpenCode to Codeg', async () => {
          await connectCodegSteps();
          return true;
        });
      }
      return { ok: false, error: `Unknown agent: ${agent}` };
    },
  };
}

// ---------- HTTP server & UI ----------

function readJson(req) {
  return new Promise((done, fail) => {
    let raw = '', size = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY) { fail(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) return done({});
      try { done(JSON.parse(raw)); } catch { fail(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', fail);
  });
}

// ?app= value -> class on <html>: 1 is a chromium app window, frameless the electron window that has no title bar
export const appClass = (v) => ({ 1: 'app', frameless: 'app frameless' })[v] || '';

function renderHtml(csrfToken, cls = '') {
  return `<!doctype html>
<html lang="en"${cls ? ` class="${cls}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf" content="${csrfToken}">
<title>model-tools installer</title>
<style>
  :root {
    --bg: #000000;
    --rail: #0a0a0a;
    --surface: #121212;
    --surface-hi: #1c1c1c;
    --border: #2e2e2e;
    --border-strong: #666666;
    --text: #ffffff;
    --text-dim: #d4d4d4;
    --muted: #a3a3a3;
    --inv-bg: #ffffff;
    --inv-fg: #000000;
    --font: Arial, Helvetica, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font: 14px/1.45 var(--font); }
  .shell-wrap { min-height: 100dvh; display: flex; justify-content: center; align-items: flex-start; padding: clamp(16px, 4vh, 44px) 16px 48px; }
  .window {
    width: 100%; max-width: 820px; background: var(--bg);
    border: 1px solid var(--border); border-radius: 4px; overflow: hidden;
  }
  .topbar {
    display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; justify-content: space-between;
    padding: 12px 16px; background: var(--surface);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  h1 { margin: 0; font-size: 15px; font-weight: 700; color: var(--text); }
  h2 { margin: 0; font-size: 15px; font-weight: 700; color: var(--text); }
  .mode-switch { display: inline-flex; background: var(--bg); border: 1px solid var(--border); border-radius: 3px; padding: 2px; gap: 2px; }
  .mode-btn {
    appearance: none; border: none; background: transparent; color: var(--muted); cursor: pointer;
    font: 13px/1.2 var(--font); font-weight: 600; padding: 5px 11px; border-radius: 2px; min-height: 30px;
  }
  .mode-btn:hover { color: var(--text); }
  .mode-btn.active { background: var(--inv-bg); color: var(--inv-fg); }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button, .btn {
    appearance: none; font: 13.5px/1.25 var(--font); font-weight: 600; cursor: pointer; text-decoration: none;
    padding: 7px 14px; min-height: 34px; border-radius: 3px; border: 1px solid var(--border-strong);
    background: var(--surface); color: var(--text); display: inline-flex; align-items: center; gap: 6px;
  }
  button:hover:not(:disabled), .btn:hover { background: var(--surface-hi); border-color: var(--text-dim); }
  button.primary { background: var(--inv-bg); border-color: var(--inv-bg); color: var(--inv-fg); }
  button.primary:hover:not(:disabled) { background: #e5e5e5; border-color: #e5e5e5; }
  button.ghost { background: transparent; border-color: transparent; color: var(--muted); padding: 7px 9px; font-weight: 500; }
  button.ghost:hover:not(:disabled) { color: var(--text); background: var(--surface-hi); border-color: transparent; }
  button:disabled { opacity: .4; cursor: not-allowed; }
  button:focus-visible, .btn:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible {
    outline: 2px solid var(--text); outline-offset: 2px;
  }

  /* Guided wizard layout */
  .wizard { display: grid; grid-template-columns: 204px minmax(0, 1fr); min-height: 460px; }
  /* app window: the installer is the whole window, no frame or margin around it */
  .app .shell-wrap { display: block; padding: 0; }
  .app .window { max-width: none; min-height: 100dvh; border: 0; border-radius: 0; display: flex; flex-direction: column; }
  .app #app-body { flex: 1; display: flex; flex-direction: column; }
  .app #app-body > * { flex: 1; }
  /* frameless window: the top bar moves the window and holds its close button */
  .frameless .topbar { -webkit-app-region: drag; user-select: none; }
  .frameless .topbar button { -webkit-app-region: no-drag; }
  #btn-close { display: none; font-size: 16px; line-height: 1; padding-inline: 10px; }
  .frameless #btn-close { display: inline-flex; }
  .rail { background: var(--rail); padding: 14px 10px; display: flex; flex-direction: column; gap: 2px; }
  .step-tab {
    appearance: none; width: 100%; text-align: left; background: transparent; border: 1px solid transparent;
    color: var(--muted); cursor: pointer; font: 13.5px/1.3 var(--font); font-weight: 500;
    padding: 9px 10px; border-radius: 3px; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 38px;
  }
  .step-tab:hover:not(:disabled) { color: var(--text); background: var(--surface); }
  .step-tab.active { background: var(--surface-hi); color: var(--text); font-weight: 700; border-color: var(--border); }
  .step-mark { font-size: 12px; color: var(--text-dim); }
  .pane { display: flex; flex-direction: column; justify-content: space-between; padding: 18px 22px 20px; gap: 18px; min-width: 0; }
  .pane-top { display: grid; gap: 18px; align-content: start; }
  .sec-head {
    display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between;
    padding: 9px 13px; background: var(--surface); border: 1px solid var(--border); border-radius: 3px;
  }
  .step-count { font-size: 12.5px; color: var(--muted); }
  .stage { display: grid; gap: 14px; align-content: start; padding: 2px 2px 0; }
  .pane-foot { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding-top: 8px; }

  /* Advanced full-control layout */
  .adv { padding: 18px 22px 24px; display: grid; gap: 20px; }
  .adv-sec { display: grid; gap: 10px; }
  .list { display: grid; gap: 6px; padding: 0 2px; }
  .item {
    display: grid; grid-template-columns: minmax(135px, 175px) minmax(0, 1fr) auto; gap: 6px 14px;
    align-items: center; padding: 4px 0;
  }
  .item-label { font-weight: 600; color: var(--text); }
  .item-val { font-size: 13.5px; color: var(--muted); overflow-wrap: anywhere; }
  .item-val.ready { color: var(--text); }
  .key-row { display: grid; grid-template-columns: minmax(165px, 215px) minmax(0, 1fr); gap: 6px 14px; align-items: center; padding: 4px 0; }
  .key-label { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; font-weight: 600; color: var(--text); }
  .key-state { font-size: 12px; font-weight: 500; color: var(--muted); }
  .key-state.ready { color: var(--text); }

  /* Shared controls & status */
  .status-line { font-size: 14px; color: var(--muted); }
  .status-line.ready { color: var(--text); font-weight: 600; }
  .muted { color: var(--muted); font-size: 13px; }
  .warn-note { font-size: 13px; color: var(--text); padding: 8px 11px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 3px; }
  .field-group { display: grid; gap: 6px; }
  .field-label { font-size: 13px; font-weight: 600; color: var(--text-dim); }
  .field { display: flex; gap: 6px; align-items: center; }
  input[type=password], input[type=text], textarea {
    width: 100%; font: 13.5px/1.35 var(--font); background: var(--bg); color: var(--text);
    border: 1px solid var(--border-strong); border-radius: 3px; padding: 7px 10px; min-height: 36px;
  }
  input::placeholder, textarea::placeholder { color: #858585; }
  textarea { min-height: 82px; resize: vertical; font-family: var(--mono); font-size: 12px; }
  .opt-grid { display: grid; gap: 10px; margin-top: 10px; }
  .review-list { display: grid; gap: 6px; }
  .review-row { display: grid; grid-template-columns: 165px minmax(0, 1fr); gap: 4px 12px; align-items: baseline; font-size: 13.5px; }
  .review-k { font-weight: 600; color: var(--text); }
  .review-v { color: var(--muted); overflow-wrap: anywhere; }
  .review-v.ready { color: var(--text); }
  .auth-panel { padding: 10px 12px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 3px; display: grid; gap: 10px; }
  .code-box { font: 700 18px/1.2 var(--mono); letter-spacing: .12em; padding: 5px 10px; border: 1px solid var(--border-strong); border-radius: 3px; background: var(--bg); color: var(--text); }
  .prog-wrap { display: grid; gap: 8px; }
  .prog-track { width: 100%; height: 6px; background: var(--surface-hi); border-radius: 2px; overflow: hidden; }
  .prog-fill { height: 100%; background: var(--inv-bg); transition: width .2s ease; }
  .prog-summary { font-size: 13.5px; font-weight: 600; display: flex; flex-wrap: wrap; gap: 14px; color: var(--text); }
  .steps-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .steps-table td { padding: 4px 10px 4px 0; vertical-align: top; }
  .steps-table td:first-child { width: 92px; font-weight: 700; white-space: nowrap; }
  .steps-table td:nth-child(2) { width: 108px; font-weight: 600; white-space: nowrap; color: var(--text); }
  .steps-table td:last-child { color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
  .verdict-ok { color: var(--text); }
  .verdict-fix { color: var(--text); text-decoration: underline; text-underline-offset: 3px; }
  .verdict-bad { color: var(--inv-fg); background: var(--inv-bg); padding: 1px 5px; border-radius: 2px; display: inline-block; }
  .verdict-skip { color: var(--muted); font-weight: 500; }
  .step-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: 6px 10px; padding: 2px; }
  .chk { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-dim); cursor: pointer; min-height: 28px; }
  .chk input { accent-color: #ffffff; cursor: pointer; }
  details { margin-top: 2px; }
  summary { cursor: pointer; font-size: 13px; color: var(--muted); user-select: none; padding: 4px 0; }
  summary:hover { color: var(--text); }
  pre.log { margin: 8px 0 0; max-height: 220px; overflow: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 3px; padding: 10px; font: 12px/1.45 var(--mono); color: var(--text-dim); white-space: pre-wrap; overflow-wrap: anywhere; }
  .toast { position: fixed; right: 18px; bottom: 18px; background: var(--inv-bg); color: var(--inv-fg); border-radius: 3px; padding: 8px 13px; font-size: 13px; font-weight: 600; max-width: 360px; display: none; }
  .toast.show { display: block; }
  @media (prefers-reduced-motion: reduce) { .prog-fill { transition: none; } }
  @media (max-width: 680px) {
    .shell-wrap { padding: 10px 10px 36px; }
    .wizard { grid-template-columns: 1fr; min-height: auto; }
    .rail { flex-direction: row; flex-wrap: wrap; padding: 10px 12px; gap: 4px; }
    .step-tab { width: auto; padding: 6px 9px; min-height: 36px; font-size: 13px; }
    .pane, .adv { padding: 14px 14px 18px; }
    .item { grid-template-columns: minmax(0, 1fr) auto; }
    .item-val { grid-column: 1 / -1; order: 3; }
    .key-row, .review-row { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="shell-wrap">
  <div class="window">
    <header class="topbar">
      <div class="brand">
        <h1>model-tools</h1>
        <div class="mode-switch" role="tablist" aria-label="Installer mode">
          <button type="button" class="mode-btn active" id="mode-guided" role="tab" aria-selected="true">Guided</button>
          <button type="button" class="mode-btn" id="mode-advanced" role="tab" aria-selected="false">Advanced</button>
        </div>
      </div>
      <div class="row">
        <button id="btn-open-codeg" class="ghost" type="button">Open Codeg</button>
        <button id="btn-quit" class="ghost" type="button">Done</button>
        <button id="btn-close" class="ghost" type="button" aria-label="Close window" title="Close">&#x2715;</button>
      </div>
    </header>
    <div id="app-body"></div>
  </div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
const csrf = document.querySelector('meta[name="csrf"]').content;
const $ = (id) => document.getElementById(id);

const WIZARD = [
  { id: 'github', nav: 'GitHub', title: 'Connect GitHub' },
  { id: 'claude', nav: 'Claude', title: 'Connect Claude' },
  { id: 'antigravity', nav: 'Antigravity', title: 'Connect Antigravity' },
  { id: 'opencode', nav: 'OpenCode', title: 'OpenCode (OpenUncensored)', key: 'OPENUNCENSORED_API_KEY' },
  { id: 'typesafe', nav: 'TypeSafe', title: 'TypeSafe', key: 'TYPESAFE_API_KEY' },
  { id: 'gemini', nav: 'Gemini', title: 'Gemini (ScreenLive)', key: 'GEMINI_API_KEY' },
  { id: 'install', nav: 'Install', title: 'Install and connect' },
];

const KEY_LABELS = {
  OPENUNCENSORED_API_KEY: 'OpenUncensored (OpenCode)',
  TYPESAFE_API_KEY: 'TypeSafe (jev)',
  GEMINI_API_KEY: 'Gemini (ScreenLive)',
  OPENAI_API_KEY: 'OpenAI (astra)',
  ANTHROPIC_API_KEY: 'Anthropic',
  CODEG_HUB_API_KEY: 'Codeg Hub',
  ANTIGRAVITY_RELAY_KEY: 'Antigravity relay',
};

let state = null;
let mode = 'guided';
let stepIdx = 0;
let drafts = {};
let bulkDraft = '';
let bulkReplace = false;
let selectedSteps = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4500);
}

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}

function keyInfo(name) {
  return state?.keys?.find((k) => k.name === name) || { name, set: false, source: 'none' };
}

function stepDone(id) {
  if (!state) return false;
  const a = state.agents;
  if (id === 'github') return a.github.loggedIn;
  if (id === 'claude') return a.claude.loggedIn;
  if (id === 'antigravity') return a.antigravity.loggedIn;
  if (id === 'opencode') return keyInfo('OPENUNCENSORED_API_KEY').set;
  if (id === 'typesafe') return keyInfo('TYPESAFE_API_KEY').set;
  if (id === 'gemini') return keyInfo('GEMINI_API_KEY').set;
  if (id === 'install') return Boolean(state.job?.kind === 'setup' && !state.job.running && state.job.ok);
  return false;
}

function captureInputs() {
  for (const inp of document.querySelectorAll('input[data-key]')) drafts[inp.dataset.key] = inp.value;
  const bulk = $('bulk-keys');
  if (bulk) bulkDraft = bulk.value;
  const rep = $('bulk-replace');
  if (rep) bulkReplace = rep.checked;
  const checks = document.querySelectorAll('input[data-step-chk]');
  if (checks.length) {
    selectedSteps = new Set([...checks].filter((c) => c.checked).map((c) => c.dataset.stepChk));
  }
}

function renderAuthJob(job, matchKind) {
  if (!job || (matchKind && job.kind !== matchKind)) return '';
  if (!matchKind && !String(job.kind).startsWith('login:')) return '';
  if (!job.running && !job.authUrl && !job.deviceCode && job.ok !== false) return '';
  const st = job.running ? 'Waiting for sign-in...' : job.ok ? 'Signed in' : 'Sign-in failed';
  let h = '<div class="auth-panel"><div class="row" style="justify-content:space-between"><strong>' + esc(job.label) + ': ' + esc(st) + '</strong>'
    + (job.running ? '<button type="button" class="ghost" id="btn-cancel-job">Cancel</button>' : '') + '</div>';
  if (job.deviceCode) {
    h += '<div class="row"><span class="code-box">' + esc(job.deviceCode) + '</span>'
      + '<button type="button" id="btn-copy-code">Copy code</button></div>';
  }
  if (job.authUrl) {
    h += '<div class="row"><a class="btn primary" href="' + esc(job.authUrl) + '" target="_blank" rel="noopener noreferrer">Open sign-in page</a></div>';
  }
  if (job.running && job.needsInput) {
    h += '<div class="row"><input type="text" id="job-code-input" aria-label="Authorization code" placeholder="Paste authorization code" style="max-width:300px">'
      + '<button type="button" class="primary" id="btn-send-code">Submit</button></div>';
  }
  if (!job.running && job.ok === false && job.log?.length) {
    h += '<div class="muted">' + esc(job.log[job.log.length - 1]) + '</div>';
  }
  return h + '</div>';
}

function renderProgressBlock(job) {
  if (!job || (job.kind !== 'setup' && job.kind !== 'connect')) return '';
  const steps = job.steps || [];
  const total = job.totalSteps || state.meta.steps.length || 18;
  const pct = job.running ? Math.min(96, Math.round((steps.length / total) * 100)) : 100;
  const okCount = steps.filter((x) => x.status === 'ok' || x.status === 'done' || x.status === 'would').length;
  const needCount = steps.filter((x) => x.status === 'needs').length;
  const failCount = steps.filter((x) => x.status === 'failed').length;
  const skipCount = steps.filter((x) => x.status === 'skipped').length;

  let h = '<div class="prog-wrap"><div class="prog-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div class="prog-fill" style="width:' + pct + '%"></div></div>';
  if (job.running) {
    const last = steps.length ? steps[steps.length - 1].step : 'starting';
    h += '<div class="prog-summary"><span>' + esc(job.label) + '... ' + steps.length + ' / ' + total + '</span>'
      + '<span class="muted">' + esc(last) + '</span></div>';
  } else {
    h += '<div class="prog-summary">'
      + '<span>OK: ' + okCount + '</span>'
      + (needCount ? '<span class="verdict-fix">Needs fix: ' + needCount + '</span>' : '')
      + (failCount ? '<span class="verdict-bad">Failed: ' + failCount + '</span>' : '')
      + (skipCount ? '<span class="muted">Skipped: ' + skipCount + '</span>' : '')
      + '</div>';
  }

  if (steps.length) {
    const rank = { failed: 0, needs: 1, done: 2, ok: 3, would: 3, skipped: 4 };
    const shown = job.running ? steps : [...steps].sort((x, y) => (rank[x.status] ?? 5) - (rank[y.status] ?? 5));
    const labelMap = { ok: 'OK', done: 'OK', would: 'Would run', skipped: 'Skipped', needs: 'Needs fix', failed: 'Failed' };
    const clsMap = { ok: 'verdict-ok', done: 'verdict-ok', needs: 'verdict-fix', failed: 'verdict-bad', skipped: 'verdict-skip', would: 'verdict-skip' };
    h += '<table class="steps-table"><tbody>' + shown.map((s) =>
      '<tr><td><span class="' + (clsMap[s.status] || '') + '">' + esc(labelMap[s.status] || s.status) + '</span></td>'
      + '<td>' + esc(s.step) + '</td><td>' + esc(s.message) + '</td></tr>'
    ).join('') + '</tbody></table>';
  }
  if (job.log?.length) {
    h += '<details><summary>Raw output</summary><pre class="log">' + esc(job.log.join('\\n')) + '</pre></details>';
  }
  return h + '</div>';
}

function renderRulesPreview() {
  const c = state?.config;
  if (!c) return '';
  const chunks = [];
  if (c.previews.claudeMd) chunks.push('=== CLAUDE.md ===\\n' + c.previews.claudeMd);
  if (c.previews.voice) chunks.push('=== voice.md ===\\n' + c.previews.voice);
  if (c.previews.lintRules) chunks.push('=== lint-rules.txt ===\\n' + c.previews.lintRules);
  if (!chunks.length) return '';
  return '<details><summary>Inspect rules and lint rules</summary><pre class="log">' + esc(chunks.join('\\n\\n')) + '</pre></details>';
}

function renderGuided() {
  const step = WIZARD[stepIdx];
  const busy = Boolean(state.job?.running);
  const a = state.agents;

  const rail = '<nav class="rail" aria-label="Install steps">' + WIZARD.map((w, i) => {
    const ok = stepDone(w.id);
    return '<button type="button" class="step-tab' + (i === stepIdx ? ' active' : '') + '" data-step="' + i + '"' + (busy ? ' disabled' : '') + '>'
      + '<span>' + (i + 1) + '. ' + esc(w.nav) + '</span>'
      + (ok ? '<span class="step-mark" aria-label="ready">&#10003;</span>' : '') + '</button>';
  }).join('') + '</nav>';

  let body = '';
  if (step.id === 'github') {
    body = '<div class="status-line' + (a.github.loggedIn ? ' ready' : '') + '">'
      + esc(a.github.loggedIn ? ('Signed in as @' + a.github.account) : (a.github.installed ? 'Not signed in' : 'GitHub CLI (gh) not installed'))
      + '</div><div class="row"><button type="button" class="' + (a.github.loggedIn ? '' : 'primary') + '" data-login="github"' + (busy || !a.github.installed ? ' disabled' : '') + '>'
      + (a.github.loggedIn ? 'Re-authenticate' : 'Sign in to GitHub') + '</button></div>'
      + renderAuthJob(state.job, 'login:github');
  } else if (step.id === 'claude') {
    const text = a.claude.apiKeyConflict ? 'ANTHROPIC_API_KEY in Codeg env overrides Claude login'
      : a.claude.loggedIn ? ((a.claude.account || 'Signed in') + (a.claude.plan ? ' (' + a.claude.plan + ')' : ''))
      : (a.claude.installed ? 'Not signed in' : 'Claude Code not installed yet');
    body = '<div class="status-line' + (a.claude.loggedIn && !a.claude.apiKeyConflict ? ' ready' : '') + '">' + esc(text) + '</div>'
      + '<div class="row"><button type="button" class="' + (a.claude.loggedIn ? '' : 'primary') + '" data-login="claude"' + (busy ? ' disabled' : '') + '>'
      + (a.claude.loggedIn ? 'Re-authenticate' : (a.claude.installed ? 'Sign in to Claude' : 'Install and sign in')) + '</button></div>'
      + renderAuthJob(state.job, 'login:claude');
  } else if (step.id === 'antigravity') {
    const text = a.antigravity.loggedIn ? (a.antigravity.account || 'Signed in')
      : (a.antigravity.installed ? 'Not signed in' : 'Antigravity not installed yet');
    body = '<div class="status-line' + (a.antigravity.loggedIn ? ' ready' : '') + '">' + esc(text) + '</div>'
      + '<div class="row"><button type="button" class="' + (a.antigravity.loggedIn ? '' : 'primary') + '" data-login="antigravity"' + (busy ? ' disabled' : '') + '>'
      + (a.antigravity.loggedIn ? 'Re-authenticate' : (a.antigravity.installed ? 'Sign in to Antigravity' : 'Install and sign in')) + '</button></div>'
      + renderAuthJob(state.job, 'login:antigravity');
  } else if (step.key) {
    const k = keyInfo(step.key);
    const st = k.source === 'env' ? 'Set in environment' : k.source === 'file' ? 'Set' : 'Not set';
    const id = 'inp-' + step.key;
    body = '<div class="status-line' + (k.set ? ' ready' : '') + '">' + esc(st) + '</div>';
    if (step.id === 'opencode') {
      const models = a.opencode.models || [];
      body += '<div class="muted">' + (models.length ? ('Models: ' + esc(models.join(', '))) : 'OpenCode uses this key for OpenUncensored models in Codeg.') + '</div>';
    }
    body += '<div class="field-group"><label class="field-label" for="' + esc(id) + '">' + esc(step.key) + '</label>'
      + '<div class="field"><input id="' + esc(id) + '" type="password" autocomplete="off" spellcheck="false" data-key="' + esc(step.key) + '" value="' + esc(drafts[step.key] || '') + '" placeholder="' + esc(k.set ? 'Paste to replace' : 'Paste key') + '">'
      + '<button type="button" class="ghost" data-toggle="' + esc(step.key) + '">Show</button></div></div>';
    if (step.id === 'gemini') {
      const optKeys = state.keys.filter((x) => !['OPENUNCENSORED_API_KEY', 'TYPESAFE_API_KEY', 'GEMINI_API_KEY'].includes(x.name));
      body += '<details><summary>Optional keys and Bitwarden paste</summary><div class="opt-grid">';
      for (const ok of optKeys) {
        const oid = 'inp-' + ok.name;
        body += '<div class="key-row"><label class="key-label" for="' + esc(oid) + '">' + esc(KEY_LABELS[ok.name] || ok.name)
          + ' <span class="key-state' + (ok.set ? ' ready' : '') + '">' + esc(ok.source === 'env' ? 'env' : ok.source === 'file' ? 'set' : 'unset') + '</span></label>'
          + '<div class="field"><input id="' + esc(oid) + '" type="password" autocomplete="off" spellcheck="false" data-key="' + esc(ok.name) + '" value="' + esc(drafts[ok.name] || '') + '" placeholder="' + esc(ok.set ? 'Paste to replace' : ok.name) + '">'
          + '<button type="button" class="ghost" data-toggle="' + esc(ok.name) + '">Show</button></div></div>';
      }
      body += '<label class="field-label" for="bulk-keys">Bitwarden note or .env block</label>'
        + '<textarea id="bulk-keys" placeholder="TYPESAFE_API_KEY=...&#10;OPENUNCENSORED_API_KEY=...">' + esc(bulkDraft) + '</textarea>'
        + '<label class="chk"><input type="checkbox" id="bulk-replace"' + (bulkReplace ? ' checked' : '') + '> Overwrite existing keys</label>'
        + '</div></details>';
    }
  } else {
    const job = state.job;
    const isSetup = job && (job.kind === 'setup' || job.kind === 'connect');
    if (isSetup) {
      body = renderProgressBlock(job);
    } else {
      const c = state.config;
      const mcp = [
        c?.mcp?.claude?.length && ('Claude: ' + c.mcp.claude.join(', ')),
        c?.mcp?.antigravity?.length && ('Antigravity: ' + c.mcp.antigravity.join(', ')),
        c?.mcp?.opencode?.length && ('OpenCode: ' + c.mcp.opencode.join(', ')),
      ].filter(Boolean).join(' · ') || 'Will configure jev, council, pubmed, scihub, screenpipe';
      const rulesCount = c ? [c.rules.claudeMd, c.rules.voice, c.rules.pressureTest, c.rules.geminiMd, c.rules.agentsMd].filter(Boolean).length : 0;
      const rows = [
        ['GitHub', a.github.loggedIn ? '@' + a.github.account : 'Not signed in', a.github.loggedIn],
        ['Claude', a.claude.loggedIn ? (a.claude.account || 'Signed in') : 'Not signed in', a.claude.loggedIn],
        ['Antigravity', a.antigravity.loggedIn ? (a.antigravity.account || 'Signed in') : 'Not signed in', a.antigravity.loggedIn],
        ['OpenCode', keyInfo('OPENUNCENSORED_API_KEY').set ? 'OpenUncensored key set' : 'Not set', keyInfo('OPENUNCENSORED_API_KEY').set],
        ['TypeSafe', keyInfo('TYPESAFE_API_KEY').set ? 'Key set' : 'Not set', keyInfo('TYPESAFE_API_KEY').set],
        ['Gemini (ScreenLive)', keyInfo('GEMINI_API_KEY').set ? 'Key set' : 'Not set', keyInfo('GEMINI_API_KEY').set],
        ['MCP servers', mcp, Boolean(c?.mcp?.claude?.includes('jev'))],
        ['Rules and hooks', rulesCount + '/5 rule files, ' + (c?.hooks?.active?.length || 0) + ' hooks, ' + (c?.hooks?.lintRules || 0) + ' lint rules', rulesCount === 5],
        ['Codeg', c?.codegFeatures?.length ? c.codegFeatures.join(', ') : 'Will install and configure', (c?.codegFeatures?.length || 0) >= 4],
      ];
      body = '<div class="review-list">' + rows.map(([k, v, ok]) =>
        '<div class="review-row"><span class="review-k">' + esc(k) + '</span><span class="review-v' + (ok ? ' ready' : '') + '">' + esc(v) + '</span></div>'
      ).join('') + '</div>';
      if (state.codeg.needsDbWork && state.codeg.running) {
        body += '<div class="warn-note">Close Codeg before clicking OK so pending Codeg settings can apply.</div>';
      }
    }
    if (!isSetup || !job.running) body += renderRulesPreview();
  }

  let leftFoot = stepIdx > 0 ? '<button type="button" id="btn-back"' + (busy ? ' disabled' : '') + '>Back</button>' : '<span></span>';
  let rightFoot = '';
  if (step.id === 'install') {
    const ran = state.job && (state.job.kind === 'setup' || state.job.kind === 'connect');
    rightFoot = busy
      ? '<button type="button" id="btn-cancel-job">Cancel</button>'
      : '<button type="button" class="ghost" id="btn-dry">Dry run</button>'
        + '<button type="button" class="primary" id="btn-ok">' + (ran ? 'Run again' : 'OK') + '</button>';
  } else if (step.key) {
    const hasDraft = Boolean((drafts[step.key] || '').trim() || (step.id === 'gemini' && (bulkDraft.trim() || Object.keys(KEY_LABELS).some((k) => k !== step.key && (drafts[k] || '').trim()))));
    const done = stepDone(step.id);
    rightFoot = (!done && !hasDraft ? '<button type="button" class="ghost" id="btn-skip">Skip</button>' : '')
      + '<button type="button" class="primary" id="btn-next"' + (busy ? ' disabled' : '') + '>' + (hasDraft ? 'Save and Next' : 'Next') + '</button>';
  } else {
    const done = stepDone(step.id);
    rightFoot = (!done ? '<button type="button" class="ghost" id="btn-skip"' + (busy ? ' disabled' : '') + '>Skip</button>' : '')
      + '<button type="button" class="' + (done ? 'primary' : '') + '" id="btn-next"' + (busy ? ' disabled' : '') + '>Next</button>';
  }

  return '<div class="wizard">' + rail
    + '<main class="pane"><div class="pane-top">'
    + '<div class="sec-head"><h2>' + esc(step.title) + '</h2><span class="step-count">Step ' + (stepIdx + 1) + ' of ' + WIZARD.length + '</span></div>'
    + '<div class="stage">' + body + '</div></div>'
    + '<footer class="pane-foot">' + leftFoot + '<div class="row">' + rightFoot + '</div></footer></main></div>';
}

function renderAdvanced() {
  const a = state.agents, c = state.config, busy = Boolean(state.job?.running);
  if (!selectedSteps) selectedSteps = new Set(state.meta.steps);

  const accRows = [
    { id: 'github', name: 'GitHub', val: a.github.loggedIn ? ('@' + a.github.account) : (a.github.installed ? 'Not signed in' : 'gh not installed'), ready: a.github.loggedIn, btn: a.github.loggedIn ? 'Re-auth' : 'Sign in', dis: busy || !a.github.installed },
    { id: 'claude', name: 'Claude', val: a.claude.apiKeyConflict ? 'ANTHROPIC_API_KEY overrides login' : a.claude.loggedIn ? ((a.claude.account || 'Signed in') + (a.claude.inCodeg ? ' · Codeg' : '')) : 'Not signed in', ready: a.claude.loggedIn && a.claude.inCodeg && !a.claude.apiKeyConflict, btn: a.claude.loggedIn ? 'Re-auth' : 'Sign in', dis: busy },
    { id: 'antigravity', name: 'Antigravity', val: a.antigravity.loggedIn ? ((a.antigravity.account || 'Signed in') + (a.antigravity.inCodeg ? ' · Codeg' : '')) : 'Not signed in', ready: a.antigravity.loggedIn && a.antigravity.inCodeg, btn: a.antigravity.loggedIn ? 'Re-auth' : 'Sign in', dis: busy },
    { id: 'opencode', name: 'OpenCode', val: (a.opencode.ready && a.opencode.inCodeg) ? ((a.opencode.models.length ? a.opencode.models.length + ' OpenUncensored models' : 'OpenUncensored') + ' · Codeg') : (a.opencode.keySet ? 'Key set, pending sync' : 'Needs OpenUncensored key'), ready: a.opencode.ready && a.opencode.inCodeg, btn: 'Sync', dis: busy || !a.opencode.keySet },
  ];

  const keyOrder = ['OPENUNCENSORED_API_KEY', 'TYPESAFE_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CODEG_HUB_API_KEY', 'ANTIGRAVITY_RELAY_KEY'];
  const sortedKeys = [...state.keys].sort((x, y) => {
    const ix = keyOrder.indexOf(x.name), iy = keyOrder.indexOf(y.name);
    return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy);
  });

  const mcpParts = [
    c?.mcp?.claude?.length ? ('Claude: ' + c.mcp.claude.join(', ')) : 'Claude: none',
    c?.mcp?.antigravity?.length ? ('Antigravity: ' + c.mcp.antigravity.join(', ')) : 'Antigravity: none',
    c?.mcp?.opencode?.length ? ('OpenCode: ' + c.mcp.opencode.join(', ')) : 'OpenCode: none',
  ];
  const ruleHave = c ? [c.rules.claudeMd && 'CLAUDE.md', c.rules.voice && 'voice.md', c.rules.pressureTest && 'pressure-test', c.rules.geminiMd && 'GEMINI.md', c.rules.agentsMd && 'AGENTS.md'].filter(Boolean) : [];
  const hookParts = c ? [c.hooks.active.length ? c.hooks.active.join(', ') : 'none', c.hooks.advisor && ('advisor: ' + c.hooks.advisor), c.hooks.lintRules && (c.hooks.lintRules + ' lint rules')].filter(Boolean) : [];
  const permParts = c ? ['Claude: ' + (c.permissions.claude || 'default'), 'Antigravity: ' + (c.permissions.antigravity || 'default'), 'OpenCode: ' + (c.permissions.opencode || 'default')] : [];
  const cfgRows = [
    { name: 'MCP servers', text: mcpParts.join(' · '), ready: Boolean(c?.mcp?.claude?.includes('jev') && c?.mcp?.antigravity?.includes('jev')), steps: 'mcp,agent-mcp' },
    { name: 'Rules', text: ruleHave.length ? ruleHave.join(', ') : 'Not synced', ready: ruleHave.length === 5, steps: 'claude-files,rules' },
    { name: 'Hooks and routing', text: hookParts.join(' · ') || 'None', ready: (c?.hooks?.active?.length || 0) >= 4, steps: 'routing' },
    { name: 'Permissions', text: permParts.join(' · '), ready: c?.permissions?.claude === 'bypassPermissions' && c?.permissions?.antigravity === 'always-proceed' && c?.permissions?.opencode === 'allow', steps: 'permissions' },
    { name: 'Codeg features', text: c?.codegFeatures?.length ? c.codegFeatures.join(', ') : 'None detected', ready: (c?.codegFeatures?.length || 0) >= 4, steps: 'codeg-config,update' },
  ];

  let h = '<main class="adv">' + renderAuthJob(state.job, '');

  h += '<section class="adv-sec"><div class="sec-head"><h2>Accounts and Codeg</h2>'
    + '<button type="button" id="btn-connect"' + (busy ? ' disabled' : '') + '>Connect to Codeg</button></div>'
    + '<div class="list">' + accRows.map((r) =>
      '<div class="item"><span class="item-label">' + esc(r.name) + '</span>'
      + '<span class="item-val' + (r.ready ? ' ready' : '') + '">' + esc(r.val) + '</span>'
      + '<button type="button" data-login="' + esc(r.id) + '"' + (r.dis ? ' disabled' : '') + '>' + esc(r.btn) + '</button></div>'
    ).join('') + '</div>'
    + (state.codeg.needsDbWork && state.codeg.running ? '<div class="warn-note">Close Codeg once, then run codeg-config to apply pending settings.</div>' : '')
    + '</section>';

  h += '<section class="adv-sec"><div class="sec-head"><h2>API keys</h2>'
    + '<button type="button" class="primary" id="btn-adv-save">Save keys</button></div>'
    + '<div class="list">' + sortedKeys.map((k) => {
      const id = 'adv-' + k.name;
      return '<div class="key-row"><label class="key-label" for="' + esc(id) + '">' + esc(KEY_LABELS[k.name] || k.name)
        + ' <span class="key-state' + (k.set ? ' ready' : '') + '">' + esc(k.source === 'env' ? 'env' : k.source === 'file' ? 'set' : 'unset') + '</span></label>'
        + '<div class="field"><input id="' + esc(id) + '" type="password" autocomplete="off" spellcheck="false" data-key="' + esc(k.name) + '" value="' + esc(drafts[k.name] || '') + '" placeholder="' + esc(k.set ? 'Paste to replace' : k.name) + '">'
        + '<button type="button" class="ghost" data-toggle="' + esc(k.name) + '">Show</button></div></div>';
    }).join('') + '</div>'
    + '<details><summary>Paste Bitwarden note or .env block</summary><div class="opt-grid">'
    + '<textarea id="bulk-keys" aria-label="Bitwarden note or .env text" placeholder="TYPESAFE_API_KEY=...&#10;OPENUNCENSORED_API_KEY=...">' + esc(bulkDraft) + '</textarea>'
    + '<label class="chk"><input type="checkbox" id="bulk-replace"' + (bulkReplace ? ' checked' : '') + '> Overwrite existing keys</label>'
    + '</div></details></section>';

  h += '<section class="adv-sec"><div class="sec-head"><h2>Configuration</h2></div>'
    + '<div class="list">' + cfgRows.map((r) =>
      '<div class="item"><span class="item-label">' + esc(r.name) + '</span>'
      + '<span class="item-val' + (r.ready ? ' ready' : '') + '">' + esc(r.text) + '</span>'
      + '<button type="button" class="ghost" data-sync="' + esc(r.steps) + '"' + (busy ? ' disabled' : '') + '>Sync</button></div>'
    ).join('') + '</div>' + renderRulesPreview() + '</section>';

  h += '<section class="adv-sec"><div class="sec-head"><h2>Setup steps</h2>'
    + '<div class="row">'
    + '<button type="button" class="ghost" id="btn-sel-all"' + (busy ? ' disabled' : '') + '>All</button>'
    + '<button type="button" class="ghost" id="btn-sel-none"' + (busy ? ' disabled' : '') + '>None</button>'
    + '<button type="button" class="ghost" id="btn-adv-dry"' + (busy ? ' disabled' : '') + '>Dry run</button>'
    + (busy ? '<button type="button" id="btn-cancel-job">Cancel</button>' : '<button type="button" class="primary" id="btn-adv-run">OK</button>')
    + '</div></div>'
    + '<div class="step-checks">' + state.meta.steps.map((s) =>
      '<label class="chk"><input type="checkbox" data-step-chk="' + esc(s) + '"' + (selectedSteps.has(s) ? ' checked' : '') + (busy ? ' disabled' : '') + '> ' + esc(s) + '</label>'
    ).join('') + '</div>'
    + renderProgressBlock(state.job) + '</section></main>';

  return h;
}

function render() {
  if (!state) return;
  $('btn-open-codeg').disabled = !state.codeg.installed;
  $('mode-guided').classList.toggle('active', mode === 'guided');
  $('mode-guided').setAttribute('aria-selected', String(mode === 'guided'));
  $('mode-advanced').classList.toggle('active', mode === 'advanced');
  $('mode-advanced').setAttribute('aria-selected', String(mode === 'advanced'));
  $('app-body').innerHTML = mode === 'guided' ? renderGuided() : renderAdvanced();
  bindDynamic();
}

async function saveCurrentKeys() {
  captureInputs();
  const keys = {};
  for (const [k, v] of Object.entries(drafts)) {
    if (v && v.trim()) keys[k] = v.trim();
  }
  const bulk = bulkDraft.trim();
  if (!Object.keys(keys).length && !bulk) return { empty: true, ok: true };
  const r = await api('/api/keys', { keys, bulk, replace: bulkReplace });
  drafts = {};
  bulkDraft = '';
  state = r.state;
  const bits = [];
  if (r.added.length) bits.push('Saved: ' + r.added.join(', '));
  if (r.same.length) bits.push('Unchanged: ' + r.same.join(', '));
  if (r.kept.length) bits.push('Kept: ' + r.kept.join(', '));
  if (r.bad.length) bits.push('Invalid: ' + r.bad.join(', '));
  if (r.opencodeSynced) bits.push('OpenCode synced');
  if (bits.length) toast(bits.join(' · '));
  return { empty: false, ok: !r.bad.length };
}

function runAdvancedSetup(dry) {
  captureInputs();
  const list = [...(selectedSteps || [])];
  if (!list.length) return toast('Select at least one step.');
  const all = list.length === state.meta.steps.length;
  api('/api/setup', all ? { dry } : { dry, only: list }).catch((e) => toast(e.message));
}

function bindDynamic() {
  if ($('btn-back')) $('btn-back').onclick = () => { captureInputs(); stepIdx = Math.max(0, stepIdx - 1); render(); };
  if ($('btn-skip')) $('btn-skip').onclick = () => { captureInputs(); stepIdx = Math.min(WIZARD.length - 1, stepIdx + 1); render(); };
  if ($('btn-next')) $('btn-next').onclick = async () => {
    try {
      if (WIZARD[stepIdx].key) {
        const res = await saveCurrentKeys();
        if (!res.ok) { render(); return; }
      }
      stepIdx = Math.min(WIZARD.length - 1, stepIdx + 1);
      render();
    } catch (e) { toast(e.message); }
  };
  if ($('btn-ok')) $('btn-ok').onclick = () => api('/api/setup', { dry: false }).catch((e) => toast(e.message));
  if ($('btn-dry')) $('btn-dry').onclick = () => api('/api/setup', { dry: true }).catch((e) => toast(e.message));
  if ($('btn-connect')) $('btn-connect').onclick = () => api('/api/connect', {}).catch((e) => toast(e.message));
  if ($('btn-adv-save')) $('btn-adv-save').onclick = async () => {
    try {
      const res = await saveCurrentKeys();
      if (res.empty) toast('Paste a key first.');
      render();
    } catch (e) { toast(e.message); }
  };
  if ($('btn-sel-all')) $('btn-sel-all').onclick = () => { selectedSteps = new Set(state.meta.steps); render(); };
  if ($('btn-sel-none')) $('btn-sel-none').onclick = () => { selectedSteps = new Set(); render(); };
  if ($('btn-adv-run')) $('btn-adv-run').onclick = () => runAdvancedSetup(false);
  if ($('btn-adv-dry')) $('btn-adv-dry').onclick = () => runAdvancedSetup(true);
  if ($('btn-cancel-job')) $('btn-cancel-job').onclick = () => api('/api/job/cancel', {}).catch((e) => toast(e.message));
  if ($('btn-copy-code')) $('btn-copy-code').onclick = () => navigator.clipboard?.writeText(state.job.deviceCode).then(() => toast('Code copied'));
  if ($('btn-send-code')) $('btn-send-code').onclick = () => {
    const v = $('job-code-input').value.trim();
    if (v) api('/api/job/input', { text: v }).then(() => { $('job-code-input').value = ''; }).catch((e) => toast(e.message));
  };
}

$('mode-guided').onclick = () => { captureInputs(); mode = 'guided'; render(); };
$('mode-advanced').onclick = () => { captureInputs(); mode = 'advanced'; render(); };
$('btn-open-codeg').onclick = () => api('/api/open-codeg', {}).then(() => toast('Opening Codeg...')).catch((e) => toast(e.message));
$('btn-close').onclick = () => window.close();
$('btn-quit').onclick = async () => {
  try { await api('/api/quit', {}); } catch {}
  if (document.documentElement.classList.contains('frameless')) return window.close();
  document.body.innerHTML = '<div class="shell-wrap"><div class="window"><div class="adv"><p>Installer stopped.</p></div></div></div>';
};

document.addEventListener('input', (e) => {
  if (e.target.matches('input[data-key], #bulk-keys')) {
    captureInputs();
    if (mode === 'guided' && $('btn-next') && WIZARD[stepIdx].key) {
      const step = WIZARD[stepIdx];
      const hasDraft = Boolean((drafts[step.key] || '').trim() || (step.id === 'gemini' && (bulkDraft.trim() || Object.keys(KEY_LABELS).some((k) => k !== step.key && (drafts[k] || '').trim()))));
      $('btn-next').textContent = hasDraft ? 'Save and Next' : 'Next';
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input[data-key]')) {
    e.preventDefault();
    if (mode === 'guided' && $('btn-next')) $('btn-next').click();
    else if (mode === 'advanced' && $('btn-adv-save')) $('btn-adv-save').click();
  }
});

document.addEventListener('click', (e) => {
  // the app window has its own empty profile, so sign-in pages go to the default browser, where the person is signed in
  const ext = e.target.closest('a[target="_blank"]');
  if (ext) { e.preventDefault(); api('/api/open-url', { url: ext.href }).catch((err) => toast(err.message)); return; }
  const tab = e.target.closest('button[data-step]');
  if (tab && !state?.job?.running) {
    captureInputs();
    stepIdx = Number(tab.dataset.step);
    render();
    return;
  }
  const tog = e.target.closest('button[data-toggle]');
  if (tog) {
    const inp = document.querySelector('input[data-key="' + tog.dataset.toggle + '"]');
    if (inp) { inp.type = inp.type === 'password' ? 'text' : 'password'; tog.textContent = inp.type === 'password' ? 'Show' : 'Hide'; }
    return;
  }
  const login = e.target.closest('button[data-login]');
  if (login) { api('/api/login', { agent: login.dataset.login }).catch((err) => toast(err.message)); return; }
  const sync = e.target.closest('button[data-sync]');
  if (sync) api('/api/setup', { dry: false, only: sync.dataset.sync.split(',') }).catch((err) => toast(err.message));
});

api('/api/state').then((s) => { state = s; render(); }).catch((e) => toast(e.message));
const es = new EventSource('/api/events');
es.addEventListener('state', (ev) => { captureInputs(); state = JSON.parse(ev.data); render(); });
es.addEventListener('job', (ev) => {
  if (!state) return;
  captureInputs();
  state.job = JSON.parse(ev.data);
  render();
});
</script>
</body>
</html>`;
}

export function createInstallerServer({ repo = REPO, home = HOME, envLookup = fromEnv, probe = null } = {}) {
  const bootToken = randomBytes(24).toString('hex');
  const sessionToken = randomBytes(24).toString('hex');
  const csrfToken = randomBytes(24).toString('hex');
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };

  const ctx = { repo, home, envLookup, probe, jobSnapshot: () => jobs.snapshot() };
  const jobs = createJobManager(ctx, broadcast);
  let port = 0;

  const json = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  };

  const server = httpServer(async (req, res) => {
    try {
      if (!isValidHost(req.headers.host, port)) return json(res, 403, { error: 'Forbidden host' });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const cookies = parseCookies(req.headers.cookie);

      // exchange launch token for HttpOnly session cookie and strip token from address bar
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('t')) {
        if (!safeEq(url.searchParams.get('t'), bootToken)) return json(res, 401, { error: 'Invalid launch token' });
        res.writeHead(302, {
          'Set-Cookie': `mt_sess=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          Location: appClass(url.searchParams.get('app')) ? `/?app=${url.searchParams.get('app')}` : '/',
          'Cache-Control': 'no-store',
        });
        return res.end();
      }

      if (!safeEq(cookies.mt_sess, sessionToken)) {
        if (url.pathname.startsWith('/api/')) return json(res, 401, { error: 'Unauthorized' });
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('Open the launch URL printed in your terminal to access the installer.\n');
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        });
        return res.end(renderHtml(csrfToken, appClass(url.searchParams.get('app'))));
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return json(res, 200, await inspectSystem(ctx));
      }

      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'POST') {
        if (!isValidOrigin(req.headers.origin, port) || !safeEq(req.headers['x-csrf-token'], csrfToken)) {
          return json(res, 403, { error: 'Invalid origin or CSRF token' });
        }
        const body = await readJson(req);

        if (url.pathname === '/api/keys') {
          const added = new Set(), same = new Set(), kept = new Set(), bad = new Set();
          const merge = (r) => {
            r.added.forEach((k) => added.add(k));
            r.same.forEach((k) => same.add(k));
            r.kept.forEach((k) => kept.add(k));
            r.bad.forEach((k) => bad.add(k));
          };
          if (typeof body.bulk === 'string' && body.bulk.trim()) {
            merge(importKeys(body.bulk, { replace: Boolean(body.replace), repo: ctx.repo }));
          }
          if (body.keys && typeof body.keys === 'object' && !Array.isArray(body.keys)) {
            const lines = Object.entries(body.keys)
              .filter(([k, v]) => /^[A-Z0-9_]+_API_KEY$/.test(k) && typeof v === 'string' && v.trim())
              .map(([k, v]) => `${k}=${v.trim()}`);
            if (lines.length) merge(importKeys(lines.join('\n'), { replace: true, repo: ctx.repo }));
          }
          let opencodeSynced = false;
          if (!ctx.probe && (added.has('OPENUNCENSORED_API_KEY') || same.has('OPENUNCENSORED_API_KEY'))) {
            const r = runSync([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'opencode'], { timeout: 60000 });
            opencodeSynced = r.ok;
            const oc = findOpenCode(codegDataDir(process.platform, process.env, ctx.home));
            if (oc) runSync([oc, 'reload'], { timeout: 8000 });
          }
          const state = await inspectSystem(ctx);
          broadcast('state', state);
          return json(res, 200, { added: [...added], same: [...same], kept: [...kept], bad: [...bad], opencodeSynced, state });
        }

        if (url.pathname === '/api/setup') {
          const r = jobs.runSetup({ dry: Boolean(body.dry), only: Array.isArray(body.only) ? body.only : [], skip: Array.isArray(body.skip) ? body.skip : [] });
          return json(res, r.ok ? 202 : 409, r);
        }
        if (url.pathname === '/api/login') {
          const r = jobs.runLogin(String(body.agent ?? ''));
          return json(res, r.ok ? 202 : (r.error?.startsWith('Already') ? 409 : 400), r);
        }
        if (url.pathname === '/api/connect') {
          const r = jobs.runConnect();
          return json(res, r.ok ? 202 : 409, r);
        }
        if (url.pathname === '/api/open-url') {
          const target = String(body.url ?? '');
          if (!/^https:\/\/[^\s"'<>]+$/.test(target)) return json(res, 400, { error: 'Only https links open' });
          openBrowser(target);
          return json(res, 200, { ok: true });
        }
        if (url.pathname === '/api/open-codeg') {
          const r = launchCodegDesktop(codegDataDir(process.platform, process.env, ctx.home));
          return json(res, r.ok ? 200 : 400, r);
        }
        if (url.pathname === '/api/job/input') {
          const r = jobs.sendInput(body.text);
          return json(res, r.ok ? 200 : 400, r);
        }
        if (url.pathname === '/api/job/cancel') {
          const r = jobs.cancel();
          return json(res, r.ok ? 200 : 400, r);
        }
        if (url.pathname === '/api/quit') {
          json(res, 200, { ok: true });
          setTimeout(() => close(), 50);
          return;
        }
      }
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      json(res, e.status || 500, { error: e.message || 'Internal error' });
    }
  });

  const close = () => new Promise((done) => {
    jobs.killAll();
    for (const res of sseClients) try { res.end(); } catch {}
    sseClients.clear();
    server.close(() => done());
    server.closeAllConnections?.();
  });

  return {
    bootToken,
    busy: () => Boolean(jobs.snapshot()?.running),
    async listen(wantPort = 0) {
      await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(wantPort, '127.0.0.1', () => { server.off('error', fail); done(); });
      });
      port = server.address().port;
      return { port, url: `http://127.0.0.1:${port}/?t=${bootToken}` };
    },
    close,
  };
}

// ---------- selftest ----------

async function selftest() {
  assert.equal(extractAuthUrl('\x1b[1mOpen https://github.com/login/device.\x1b[0m'), 'https://github.com/login/device');
  assert.equal(extractAuthUrl('no link here'), '');
  assert.equal(extractDeviceCode('! One-time code (4990-2DC4) copied to clipboard'), '4990-2DC4');
  assert.equal(extractDeviceCode('none'), '');
  assert.deepEqual(parseClaudeAuth('{"loggedIn":true,"email":"a@b.com","planTier":"max_5x","authMethod":"claude.ai"}', true),
    { loggedIn: true, account: 'a@b.com', plan: 'max_5x', method: 'claude.ai' });
  assert.equal(parseClaudeAuth('{"loggedIn":false}', true).loggedIn, false);
  assert.deepEqual(parseAgyAuth('Signed in as u@g.com (Google OAuth).\n', '', true), { loggedIn: true, account: 'u@g.com' });
  assert.equal(parseAgyAuth('Not signed in', '', false).loggedIn, false);
  assert.deepEqual(parseGhAuth('', '  ✓ Logged in to github.com account octo (keyring)\n', true), { loggedIn: true, account: 'octo' });
  assert.deepEqual(parseGhAuth('Logged in to github.com as octo', '', true), { loggedIn: true, account: 'octo' });
  assert.deepEqual(parseSetupLine('done    codeg-config installed antigravity'), { status: 'done', step: 'codeg-config', message: 'installed antigravity' });
  assert.equal(parseSetupLine('   continuation line'), null);
  assert.equal(isValidHost('127.0.0.1:4321', 4321), true);
  assert.equal(isValidHost('evil.example:4321', 4321), false);
  assert.equal(isValidOrigin('http://127.0.0.1:4321', 4321), true);
  assert.equal(isValidOrigin('https://evil.example', 4321), false);
  assert.deepEqual(parseCookies('a=1; mt_sess=xyz'), { a: '1', mt_sess: 'xyz' });

  // ACP binary discovery picks highest version across platform layouts
  const tmp = mkdtempSync(join(tmpdir(), 'inst-gui-'));
  try {
    const p1 = join(tmp, 'data/acp-binaries/antigravity-acp/1.5.0/linux-x86_64');
    const p2 = join(tmp, 'data/acp-binaries/antigravity-acp/1.6.0/linux-x86_64');
    mkdirSync(p1, { recursive: true }); mkdirSync(p2, { recursive: true });
    writeFileSync(join(p1, 'antigravity'), ''); writeFileSync(join(p2, 'antigravity'), '');
    assert.equal(findCodegAcpBin(join(tmp, 'data'), 'antigravity-acp', 'antigravity', 'linux'), join(p2, 'antigravity'));
    const pw = join(tmp, 'data/acp-binaries/opencode/2.6.3/windows-x86_64');
    mkdirSync(pw, { recursive: true }); writeFileSync(join(pw, 'opencode.exe'), '');
    assert.equal(findCodegAcpBin(join(tmp, 'data'), 'opencode', 'opencode', 'win32'), join(pw, 'opencode.exe'));

    // full HTTP security & key-save roundtrip against isolated temp repo
    const fakeRepo = join(tmp, 'repo'), fakeHome = join(tmp, 'home');
    mkdirSync(fakeHome, { recursive: true });
    for (const d of DIRS) {
      mkdirSync(join(fakeRepo, d), { recursive: true });
      copyFileSync(join(REPO, d, '.env.example'), join(fakeRepo, d, '.env.example'));
    }
    const srv = createInstallerServer({ repo: fakeRepo, home: fakeHome, envLookup: () => '', probe: { codegInstalled: () => false } });
    const { port, url } = await srv.listen(0);
    const base = `http://127.0.0.1:${port}`;
    try {
      // unauthenticated API rejected
      assert.equal((await fetch(`${base}/api/state`)).status, 401);
      // bad token rejected
      assert.equal((await fetch(`${base}/?t=wrong`, { redirect: 'manual' })).status, 401);
      // valid bootstrap token sets HttpOnly SameSite=Strict cookie and redirects to /
      const boot = await fetch(url, { redirect: 'manual' });
      assert.equal(boot.status, 302);
      assert.equal(boot.headers.get('location'), '/');
      const setCookie = boot.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'));
      const cookie = setCookie.split(';')[0];

      assert.equal(appClass('frameless'), 'app frameless');
      assert.equal(appClass('x"><script>'), '');
      assert.ok((await (await fetch(`${base}/?app=frameless`, { headers: { Cookie: cookie } })).text()).includes('<html lang="en" class="app frameless">'));

      // HTML page contains CSRF token
      const html = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
      const csrf = html.match(/<meta name="csrf" content="([0-9a-f]+)">/)?.[1];
      assert.ok(csrf && csrf.length >= 32);

      // POST without CSRF or with bad Origin rejected
      assert.equal((await fetch(`${base}/api/keys`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
      assert.equal((await fetch(`${base}/api/keys`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

      // Save individual + bulk keys, verify 0600 and zero secret echo
      const saveRes = await fetch(`${base}/api/keys`, {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: { TYPESAFE_API_KEY: 'ts-secret-123' }, bulk: 'OPENUNCENSORED_API_KEY=ou-secret-456\nOPENAI_API_KEY=bad space\n', replace: false }),
      });
      assert.equal(saveRes.status, 200);
      const saveText = await saveRes.text();
      assert.ok(!saveText.includes('ts-secret-123') && !saveText.includes('ou-secret-456'), 'secrets must never be echoed');
      const saved = JSON.parse(saveText);
      assert.deepEqual(saved.added.sort(), ['OPENUNCENSORED_API_KEY', 'TYPESAFE_API_KEY']);
      assert.deepEqual(saved.bad, ['OPENAI_API_KEY']);
      assert.equal(parseEnv(readFileSync(join(fakeRepo, 'jev-routing/.env'), 'utf8')).TYPESAFE_API_KEY, 'ts-secret-123');
      if (!WIN) assert.equal(statSync(join(fakeRepo, 'jev-routing/.env')).mode & 0o777, 0o600);
      assert.equal(saved.state.keys.find((k) => k.name === 'TYPESAFE_API_KEY').set, true);
      assert.ok(Array.isArray(saved.state.config.mcp.claude) && typeof saved.state.config.hooks.lintRules === 'number');
      // only https links reach the default browser
      for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'http://x.example']) {
        assert.equal((await fetch(`${base}/api/open-url`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: bad }) })).status, 400);
      }
    } finally { await srv.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  assert.deepEqual(
    buildConnectionSummary({ claude: { loggedIn: true, inCodeg: true, apiKeyConflict: false }, antigravity: { loggedIn: true, inCodeg: true }, opencode: { ready: false, inCodeg: true }, codeg: { installed: true, needsConfig: false } }),
    { connected: 2, total: 3, codegReady: true },
  );
  const has = (...ps) => (p) => ps.includes(p);
  const edge = join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.deepEqual(appWindowArgv('http://127.0.0.1:1/', '/prof', 'win32', { 'ProgramFiles(x86)': 'C:\\PF86' }, () => undefined, has(edge)).slice(0, 1), [edge]);
  const brave = join('/Users/a', 'Applications', 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser');
  const mac = appWindowArgv('http://127.0.0.1:1/', '/prof', 'darwin', { HOME: '/Users/a' }, () => undefined, has(brave));
  assert.deepEqual([mac[0], mac[1][0], mac[1][1]], [brave, '--app=http://127.0.0.1:1/', '--user-data-dir=/prof']);
  assert.equal(appWindowArgv('u', '/p', 'linux', {}, (n) => (n === 'chromium' ? '/usr/bin/chromium' : undefined), () => false)[0], '/usr/bin/chromium');
  assert.equal(appWindowArgv('u', '/p', 'darwin', {}, () => undefined, () => false), null);
  console.log('install-gui selftest ok');
}

// ---------- main ----------

const direct = resolve(process.argv[1] || '').toLowerCase() === import.meta.filename.toLowerCase();
if (direct) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    await selftest();
  } else {
    const noOpen = args.includes('--no-open');
    const pi = args.indexOf('--port');
    const wantPort = pi >= 0 ? Number(args[pi + 1]) : 0;
    if (Number.isNaN(wantPort) || wantPort < 0 || wantPort > 65535) {
      console.error('usage: node install-gui.mjs [--no-open] [--port N] | --selftest');
      process.exit(2);
    }
    const srv = createInstallerServer();
    const { url } = await srv.listen(wantPort);
    console.log(`model-tools installer running at:\n  ${url}\nPress Ctrl-C or click Done in the page to stop.`);
    const stop = () => srv.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // electron window, else a chromium app window, else a browser tab
    const tries = [() => openElectron(url), async () => openAppWindow(url)];
    const openWindow = async () => {
      while (tries.length) { const win = await tries.shift()(); if (win) return watch(win); }
      openBrowser(url);
    };
    const watch = (win) => {
      const opened = Date.now();
      win.on('exit', (code) => {
        // a quick exit is a failed start (try the next way) or a launch handed to a window already open with this profile
        if (Date.now() - opened < 5000) return code ? openWindow() : undefined;
        if (!srv.busy()) return stop();
        console.log('Window closed; stopping once the running step ends.');
        const wait = setInterval(() => { if (!srv.busy()) { clearInterval(wait); stop(); } }, 2000);
      });
    };
    if (!noOpen) openWindow();
  }
}

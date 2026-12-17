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
import { STEPS, codegDataDir, codegInstalled, codegPlan, codegSnap, findClaude, newer, npmVer, opencodeDir, which } from './setup.mjs';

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
  const hooks = ['no-coauthor', 'agent-guard', 'lint', 'gate'].filter((name) => hookCmds.some((c) => c.includes(`${name}.mjs`)));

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
  || which('agy', [join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);

const findOpenCode = (dataDir) => findCodegAcpBin(dataDir, 'opencode', 'opencode')
  || which('opencode', [join(HOME, '.opencode/bin'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);

const findCodegCli = (dataDir) => which('codeg-cli', [join(dataDir, 'cli/bin')]);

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
    needsInput: current.needsInput, steps: current.steps, log: current.log.slice(-120),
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

  const start = (kind, label, fn) => {
    if (current?.running) return { ok: false, error: `Already running: ${current.label}` };
    current = {
      id: ++seq, kind, label, running: true, ok: null, cancelled: false,
      authUrl: '', deviceCode: '', needsInput: false, steps: [], log: [], child: null,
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
      return start('setup', dry ? 'Setup (dry run)' : 'Full setup', async () => {
        const r = await spawnStep([process.execPath, ...args]);
        if (!dry && !current.cancelled) await reloadOpencode(codegDataDir(process.platform, process.env, ctx.home));
        return r.ok;
      });
    },
    runConnect() {
      return start('connect', 'Connect logins to Codeg', async () => {
        await connectCodegSteps();
        return true;
      });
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
          if (r.ok && !current.cancelled) await connectCodegSteps();
          return r.ok;
        });
      }
      if (agent === 'antigravity') {
        return start('login:antigravity', 'Google Antigravity sign-in', async () => {
          let bin = findAgy(dataDir);
          if (!bin) {
            pushLog('Antigravity not found; installing through Codeg...');
            const cli = findCodegCli(dataDir);
            const running = cli ? /\bready\b/i.test(runSync([cli, 'status'], { timeout: 8000 }).stdout) : false;
            if (running) await spawnStep([cli, 'agents', 'install', 'antigravity']);
            else await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codeg,codeg-config']);
            bin = findAgy(dataDir);
          }
          if (!bin) { pushLog('Antigravity binary still not found; close Codeg and run Setup first.'); return false; }
          const r = await spawnStep([bin, 'login']);
          if (r.ok && !current.cancelled) await connectCodegSteps();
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

function renderHtml(csrfToken) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="csrf" content="${csrfToken}">
<title>model-tools</title>
<style>
  :root {
    --bg: #111214; --surface: #181a1f; --border: #262930; --border-strong: #363a44;
    --text: #eceef2; --muted: #9ca3af; --accent: #3b82f6; --accent-fg: #ffffff;
    --ok: #3fb950; --warn: #e3b341; --bad: #f87171;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #ffffff; --surface: #f5f6f8; --border: #e5e7eb; --border-strong: #cbd2d9;
      --text: #111318; --muted: #57606a; --accent: #0969da; --accent-fg: #ffffff;
      --ok: #1a7f37; --warn: #9a6700; --bad: #cf222e;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13.5px/1.45 var(--font); background: var(--bg); color: var(--text); }
  .wrap { max-width: 700px; margin: 0 auto; padding: 28px 20px 56px; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: baseline; justify-content: space-between; padding-bottom: 18px; border-bottom: 1px solid var(--border); }
  h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -.01em; }
  h2 { margin: 0; font-size: 15px; font-weight: 600; color: var(--text); }
  section { padding: 20px 0; border-bottom: 1px solid var(--border); }
  section:last-of-type { border-bottom: none; }
  .sec-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button, .btn {
    appearance: none; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; text-decoration: none;
    padding: 5px 11px; border-radius: 4px; border: 1px solid var(--border-strong);
    background: var(--surface); color: var(--text); display: inline-flex; align-items: center; gap: 6px;
  }
  button:hover:not(:disabled), .btn:hover { border-color: var(--muted); }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
  button.primary:hover:not(:disabled) { filter: brightness(1.08); }
  button.ghost { background: transparent; border-color: transparent; color: var(--muted); padding: 5px 8px; }
  button.ghost:hover:not(:disabled) { color: var(--text); }
  button:disabled { opacity: .45; cursor: not-allowed; }
  button:focus-visible, .btn:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 2px;
  }
  .list { display: grid; }
  .item {
    display: grid; grid-template-columns: minmax(140px, 190px) 1fr auto; gap: 6px 14px;
    align-items: center; padding: 6px 0;
  }
  .item-label { font-weight: 500; }
  .item-status { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
  .key-item {
    display: grid; grid-template-columns: minmax(170px, 230px) 1fr; gap: 6px 14px;
    align-items: center; padding: 6px 0;
  }
  .key-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
  .key-tag { font-size: 12px; color: var(--muted); }
  .st-ok { color: var(--ok); }
  .st-warn { color: var(--warn); }
  .st-bad { color: var(--bad); }
  .field { display: flex; gap: 6px; align-items: center; }
  input[type=password], input[type=text], textarea {
    width: 100%; font: 13px/1.4 var(--font); background: var(--bg); color: var(--text);
    border: 1px solid var(--border-strong); border-radius: 4px; padding: 6px 9px;
  }
  textarea { min-height: 84px; resize: vertical; font-family: var(--mono); font-size: 12px; }
  details { margin-top: 10px; }
  summary { cursor: pointer; font-size: 12.5px; color: var(--muted); user-select: none; padding: 4px 0; }
  summary:hover { color: var(--text); }
  .notice { margin-top: 10px; font-size: 12.5px; color: var(--warn); }
  .banner { border-left: 3px solid var(--accent); padding: 10px 0 10px 14px; margin: 16px 0 4px; display: grid; gap: 8px; }
  .code-box { font: 600 18px/1.2 var(--mono); letter-spacing: .1em; padding: 3px 8px; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--surface); }
  .steps { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 4px; }
  .steps td { padding: 5px 8px 5px 0; border-top: 1px solid var(--border); vertical-align: top; }
  .steps td:first-child { width: 64px; font-weight: 500; }
  .steps td:nth-child(2) { width: 112px; font-weight: 500; }
  .steps td:last-child { color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
  pre.log { margin: 8px 0 0; max-height: 220px; overflow: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 4px; padding: 10px; font: 12px/1.45 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  .toast { position: fixed; right: 18px; bottom: 18px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 4px; padding: 8px 12px; font-size: 13px; max-width: 360px; display: none; }
  .toast.show { display: block; }
  @media (max-width: 580px) {
    .item { grid-template-columns: 1fr auto; }
    .item-status { grid-column: 1 / -1; order: 3; }
    .key-item { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>model-tools</h1>
    <div class="row">
      <button id="btn-refresh" class="ghost" type="button">Refresh</button>
      <button id="btn-open-codeg" type="button">Open Codeg</button>
      <button id="btn-quit" class="ghost" type="button">Done</button>
    </div>
  </header>

  <div class="banner" id="job-banner" style="display:none"></div>

  <section>
    <div class="sec-head">
      <h2>Accounts &amp; Codeg</h2>
      <button id="btn-connect" type="button">Connect to Codeg</button>
    </div>
    <div class="list" id="agent-list"></div>
    <div class="notice" id="codeg-notice" style="display:none"></div>
  </section>

  <section>
    <div class="sec-head">
      <h2>API keys</h2>
      <button class="primary" id="btn-save-keys" type="button">Save Keys</button>
    </div>
    <div class="list" id="core-keys"></div>
    <details>
      <summary>More keys</summary>
      <div class="list" id="opt-keys" style="margin-top:4px"></div>
    </details>
    <details>
      <summary>Paste .env or Bitwarden note</summary>
      <div style="display:grid;gap:8px;margin-top:8px">
        <textarea id="bulk-keys" placeholder="TYPESAFE_API_KEY=...&#10;OPENUNCENSORED_API_KEY=..."></textarea>
        <label class="row" style="font-size:12.5px;color:var(--muted)">
          <input type="checkbox" id="bulk-replace"> Overwrite existing keys
        </label>
      </div>
    </details>
  </section>

  <section>
    <div class="sec-head">
      <h2>Configuration</h2>
    </div>
    <div class="list" id="config-list"></div>
    <details>
      <summary>Inspect rules &amp; lint rules</summary>
      <pre class="log" id="rules-preview"></pre>
    </details>
  </section>

  <section>
    <div class="sec-head">
      <h2>Setup</h2>
      <div class="row">
        <button id="btn-dry" class="ghost" type="button">Dry run</button>
        <button id="btn-setup" type="button">Run setup</button>
      </div>
    </div>
    <div id="setup-steps-wrap" style="display:none">
      <table class="steps"><tbody id="setup-steps"></tbody></table>
    </div>
    <details id="log-details" style="display:none">
      <summary>Output</summary>
      <pre class="log" id="job-log"></pre>
    </details>
  </section>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
const csrf = document.querySelector('meta[name="csrf"]').content;
const $ = (id) => document.getElementById(id);
const LABELS = {
  TYPESAFE_API_KEY: 'TypeSafe',
  OPENUNCENSORED_API_KEY: 'OpenUncensored',
  OPENAI_API_KEY: 'OpenAI',
  GEMINI_API_KEY: 'Gemini (ScreenLive)',
  ANTHROPIC_API_KEY: 'Anthropic',
  CODEG_HUB_API_KEY: 'Codeg Hub',
  ANTIGRAVITY_RELAY_KEY: 'Antigravity relay',
};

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

function renderKeyRows(container, list) {
  const existing = {};
  for (const inp of container.querySelectorAll('input[data-key]')) existing[inp.dataset.key] = inp.value;
  container.innerHTML = list.map((k) => {
    const label = LABELS[k.name] || k.name;
    const tag = k.source === 'env' ? '<span class="key-tag st-ok">env</span>'
      : k.source === 'file' ? '<span class="key-tag st-ok">set</span>'
      : '<span class="key-tag">unset</span>';
    const ph = k.set ? 'Paste to replace' : k.name;
    return '<div class="key-item">'
      + '<div class="key-meta" title="' + esc(k.name + (k.hint ? ' — ' + k.hint : '')) + '">'
      + '<span class="item-label">' + esc(label) + '</span> ' + tag + '</div>'
      + '<div class="field"><input type="password" autocomplete="off" spellcheck="false" data-key="' + esc(k.name) + '" placeholder="' + esc(ph) + '">'
      + '<button type="button" class="ghost" data-toggle="' + esc(k.name) + '">Show</button></div></div>';
  }).join('');
  for (const inp of container.querySelectorAll('input[data-key]')) {
    if (existing[inp.dataset.key]) inp.value = existing[inp.dataset.key];
  }
}

function renderJob(job) {
  const banner = $('job-banner');
  const busy = Boolean(job && job.running);
  for (const id of ['btn-setup', 'btn-dry', 'btn-connect']) $(id).disabled = busy;
  if (!job) { banner.style.display = 'none'; return; }
  if (job.steps && job.steps.length) {
    $('setup-steps-wrap').style.display = '';
    const cls = { ok: 'st-ok', done: 'st-ok', needs: 'st-warn', failed: 'st-bad' };
    $('setup-steps').innerHTML = job.steps.map((s) =>
      '<tr><td class="' + (cls[s.status] || '') + '">' + esc(s.status) + '</td><td>' + esc(s.step) + '</td><td>' + esc(s.message) + '</td></tr>'
    ).join('');
  }
  if (job.log && job.log.length) {
    $('log-details').style.display = '';
    $('job-log').textContent = job.log.join('\\n');
    $('job-log').scrollTop = $('job-log').scrollHeight;
  }
  if (busy || job.authUrl || job.deviceCode || job.ok === false) {
    banner.style.display = '';
    const st = busy ? '<span class="st-warn">Running</span>' : job.ok ? '<span class="st-ok">Done</span>' : '<span class="st-bad">Failed</span>';
    let html = '<div class="sec-head" style="margin:0"><div class="row"><strong>' + esc(job.label) + '</strong> ' + st + '</div>'
      + (busy ? '<button type="button" class="ghost" id="btn-cancel-job">Cancel</button>' : '') + '</div>';
    if (job.deviceCode) {
      html += '<div class="row"><span class="code-box">' + esc(job.deviceCode) + '</span>'
        + '<button type="button" id="btn-copy-code">Copy code</button></div>';
    }
    if (job.authUrl) {
      html += '<div class="row"><a class="btn" href="' + esc(job.authUrl) + '" target="_blank" rel="noopener noreferrer">Open sign-in page</a></div>';
    }
    if (busy && job.needsInput) {
      html += '<div class="row"><input type="text" id="job-code-input" placeholder="Authorization code" style="max-width:300px">'
        + '<button type="button" class="primary" id="btn-send-code">Submit</button></div>';
    }
    banner.innerHTML = html;
    if ($('btn-cancel-job')) $('btn-cancel-job').onclick = () => api('/api/job/cancel', {}).catch((e) => toast(e.message));
    if ($('btn-copy-code')) $('btn-copy-code').onclick = () => navigator.clipboard?.writeText(job.deviceCode).then(() => toast('Code copied'));
    if ($('btn-send-code')) $('btn-send-code').onclick = () => {
      const v = $('job-code-input').value.trim();
      if (v) api('/api/job/input', { text: v }).then(() => { $('job-code-input').value = ''; }).catch((e) => toast(e.message));
    };
  } else {
    banner.style.display = 'none';
  }
}

function renderState(s) {
  const busy = Boolean(s.job && s.job.running);
  $('btn-open-codeg').disabled = !s.codeg.installed;
  renderKeyRows($('core-keys'), s.keys.filter((k) => k.core));
  renderKeyRows($('opt-keys'), s.keys.filter((k) => !k.core));

  const a = s.agents;
  const rows = [
    {
      id: 'github', name: 'GitHub',
      status: a.github.loggedIn ? ('@' + a.github.account) : (a.github.installed ? 'Not signed in' : 'gh not installed'),
      cls: a.github.loggedIn ? 'st-ok' : (a.github.installed ? 'st-warn' : 'st-bad'),
      btn: a.github.loggedIn ? 'Re-auth' : 'Sign in',
      disabled: busy || !a.github.installed,
    },
    {
      id: 'claude', name: 'Claude Code',
      status: a.claude.apiKeyConflict ? 'ANTHROPIC_API_KEY overrides login in Codeg'
        : a.claude.loggedIn ? ((a.claude.account || 'Signed in') + (a.claude.inCodeg ? ' · Codeg' : ' · pending Codeg'))
        : (a.claude.installed ? 'Not signed in' : 'Not installed'),
      cls: a.claude.apiKeyConflict ? 'st-bad' : (a.claude.loggedIn && a.claude.inCodeg) ? 'st-ok' : 'st-warn',
      btn: a.claude.loggedIn ? 'Re-auth' : (a.claude.installed ? 'Sign in' : 'Install & sign in'),
      disabled: busy,
    },
    {
      id: 'antigravity', name: 'Antigravity',
      status: a.antigravity.loggedIn
        ? ((a.antigravity.account || 'Signed in') + (a.antigravity.inCodeg ? ' · Codeg' : ' · pending Codeg'))
        : (a.antigravity.installed ? 'Not signed in' : 'Not installed'),
      cls: (a.antigravity.loggedIn && a.antigravity.inCodeg) ? 'st-ok' : 'st-warn',
      btn: a.antigravity.loggedIn ? 'Re-auth' : (a.antigravity.installed ? 'Sign in' : 'Install & sign in'),
      disabled: busy,
    },
    {
      id: 'opencode', name: 'OpenCode',
      status: (a.opencode.ready && a.opencode.inCodeg)
        ? ((a.opencode.models.length ? a.opencode.models.length + ' models' : 'OpenUncensored') + ' · Codeg')
        : (a.opencode.keySet ? 'Key set · pending sync' : 'Needs OpenUncensored key'),
      cls: (a.opencode.ready && a.opencode.inCodeg) ? 'st-ok' : 'st-warn',
      btn: 'Sync',
      disabled: busy || !a.opencode.keySet,
    },
  ];
  $('agent-list').innerHTML = rows.map((r) =>
    '<div class="item"><span class="item-label">' + esc(r.name) + '</span>'
    + '<span class="item-status ' + r.cls + '">' + esc(r.status) + '</span>'
    + '<button type="button" data-login="' + esc(r.id) + '"' + (r.disabled ? ' disabled' : '') + '>' + esc(r.btn) + '</button></div>'
  ).join('');

  const notice = $('codeg-notice');
  if (s.codeg.needsDbWork && s.codeg.running) {
    notice.style.display = '';
    notice.textContent = 'Close Codeg once, then click Connect to Codeg to apply pending settings.';
  } else {
    notice.style.display = 'none';
  }

  const c = s.config;
  if (c) {
    const mcpParts = [
      c.mcp.claude.length ? ('Claude: ' + c.mcp.claude.join(', ')) : 'Claude: none',
      c.mcp.antigravity.length ? ('Antigravity: ' + c.mcp.antigravity.join(', ')) : 'Antigravity: none',
      c.mcp.opencode.length ? ('OpenCode: ' + c.mcp.opencode.join(', ')) : 'OpenCode: none',
    ];
    const ruleHave = [
      c.rules.claudeMd && 'CLAUDE.md',
      c.rules.voice && 'voice.md',
      c.rules.pressureTest && 'pressure-test',
      c.rules.geminiMd && 'GEMINI.md',
      c.rules.agentsMd && 'AGENTS.md',
    ].filter(Boolean);
    const hookParts = [
      c.hooks.active.length ? c.hooks.active.join(', ') : 'no hooks',
      c.hooks.advisor && ('advisor: ' + c.hooks.advisor),
      c.hooks.lintRules && (c.hooks.lintRules + ' lint rules'),
    ].filter(Boolean);
    const permParts = [
      'Claude: ' + (c.permissions.claude || 'default'),
      'Antigravity: ' + (c.permissions.antigravity || 'default'),
      'OpenCode: ' + (c.permissions.opencode || 'default'),
    ];
    const cfgRows = [
      { name: 'MCP servers', text: mcpParts.join(' · '), ok: c.mcp.claude.includes('jev') && c.mcp.antigravity.includes('jev'), steps: 'mcp,agent-mcp' },
      { name: 'Rules', text: ruleHave.length ? ruleHave.join(', ') : 'Not synced', ok: ruleHave.length === 5, steps: 'claude-files,rules' },
      { name: 'Hooks & routing', text: hookParts.join(' · '), ok: c.hooks.active.length >= 4, steps: 'routing' },
      { name: 'Permissions', text: permParts.join(' · '), ok: c.permissions.claude === 'bypassPermissions' && c.permissions.antigravity === 'always-proceed' && c.permissions.opencode === 'allow', steps: 'permissions' },
      { name: 'Codeg features', text: c.codegFeatures.length ? c.codegFeatures.join(', ') : 'None detected', ok: c.codegFeatures.length >= 4, steps: 'codeg-config,update' },
    ];
    $('config-list').innerHTML = cfgRows.map((r) =>
      '<div class="item"><span class="item-label">' + esc(r.name) + '</span>'
      + '<span class="item-status ' + (r.ok ? 'st-ok' : '') + '">' + esc(r.text) + '</span>'
      + '<button type="button" class="ghost" data-sync="' + esc(r.steps) + '"' + (busy ? ' disabled' : '') + '>Sync</button></div>'
    ).join('');
    const chunks = [];
    if (c.previews.claudeMd) chunks.push('=== CLAUDE.md ===\\n' + c.previews.claudeMd);
    if (c.previews.voice) chunks.push('=== voice.md ===\\n' + c.previews.voice);
    if (c.previews.lintRules) chunks.push('=== lint-rules.txt ===\\n' + c.previews.lintRules);
    $('rules-preview').textContent = chunks.join('\\n\\n') || 'No rule files found yet.';
  }
  renderJob(s.job);
}

document.addEventListener('click', (e) => {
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

$('btn-save-keys').onclick = async () => {
  const keys = {};
  for (const inp of document.querySelectorAll('input[data-key]')) {
    const v = inp.value.trim();
    if (v) keys[inp.dataset.key] = v;
  }
  const bulk = $('bulk-keys').value.trim();
  const replace = $('bulk-replace').checked;
  if (!Object.keys(keys).length && !bulk) return toast('Paste a key first.');
  try {
    const r = await api('/api/keys', { keys, bulk, replace });
    for (const inp of document.querySelectorAll('input[data-key]')) inp.value = '';
    $('bulk-keys').value = '';
    const bits = [];
    if (r.added.length) bits.push('Saved: ' + r.added.join(', '));
    if (r.same.length) bits.push('Unchanged: ' + r.same.join(', '));
    if (r.kept.length) bits.push('Kept: ' + r.kept.join(', '));
    if (r.bad.length) bits.push('Invalid: ' + r.bad.join(', '));
    if (r.opencodeSynced) bits.push('OpenCode synced');
    toast(bits.join(' · ') || 'No matching keys');
    renderState(r.state);
  } catch (err) { toast(err.message); }
};

$('btn-setup').onclick = () => api('/api/setup', { dry: false }).catch((e) => toast(e.message));
$('btn-dry').onclick = () => api('/api/setup', { dry: true }).catch((e) => toast(e.message));
$('btn-connect').onclick = () => api('/api/connect', {}).catch((e) => toast(e.message));
$('btn-refresh').onclick = () => api('/api/state').then(renderState).catch((e) => toast(e.message));
$('btn-open-codeg').onclick = () => api('/api/open-codeg', {}).then(() => toast('Opening Codeg…')).catch((e) => toast(e.message));
$('btn-quit').onclick = async () => {
  try { await api('/api/quit', {}); } catch {}
  document.body.innerHTML = '<div class="wrap"><p>Installer stopped.</p></div>';
};

api('/api/state').then(renderState).catch((e) => toast(e.message));
const es = new EventSource('/api/events');
es.addEventListener('state', (ev) => renderState(JSON.parse(ev.data)));
es.addEventListener('job', (ev) => renderJob(JSON.parse(ev.data)));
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
          Location: '/',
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
        return res.end(renderHtml(csrfToken));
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
    } finally { await srv.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  assert.deepEqual(
    buildConnectionSummary({ claude: { loggedIn: true, inCodeg: true, apiKeyConflict: false }, antigravity: { loggedIn: true, inCodeg: true }, opencode: { ready: false, inCodeg: true }, codeg: { installed: true, needsConfig: false } }),
    { connected: 2, total: 3, codegReady: true },
  );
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
    if (!noOpen) openBrowser(url);
    const stop = () => srv.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
}

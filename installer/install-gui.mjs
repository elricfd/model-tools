#!/usr/bin/env node
// node installer/install-gui.mjs [--no-open] [--port N]   |   node installer/install-gui.mjs --selftest
// Zero-dependency local web GUI installer: paste API keys, run setup.mjs, sign in to GitHub, Codex,
// Google Antigravity and Claude, install OpenCode Desktop and connect local desktop control.
// Binds to 127.0.0.1 only; guards every route with Host, Origin, HttpOnly session cookie and CSRF token.
import { createServer as httpServer } from 'node:http';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import assert from 'node:assert';
import { parseEnv } from '../jev-routing/providers.mjs';
import { DIRS, OPENCODE_API_PROVIDERS, fromEnv, hints, homes, importKeys } from './keys.mjs';
import { desktopExecutable, peekabooApp } from './desktop.mjs';
import { desktopStatus, providerDenied } from './opencode-config.mjs';
import { liveStatus } from './oc-live.mjs';
import { buddyStatus } from './oc-buddy.mjs';
import { findRustDesk, rustDeskPrivate } from './rustdesk.mjs';
import { remoteAction, remoteStatus } from './remote.mjs';
import { NPM, npmAuthFailed, publicNpmEnv } from './npm.mjs';
import { openNativeWindow } from './window.mjs';
import { STEPS, EXTRAS, claudeAuth, configuredOpenCodeApiProviders, disallowRoot, findClaude, findCodex, opencodeDir, parseClaudeAuth, which } from '../setup.mjs';

const REPO = resolve(import.meta.dirname, '..');
const HOME = homedir();
const WIN = process.platform === 'win32';
// Desktop extras belong to interactive installs. Keep unattended updates and CLI defaults unchanged.
const GUI_STEPS = [...STEPS, ...EXTRAS];
const CORE_KEYS = new Set(['TYPESAFE_API_KEY', 'OPENUNCENSORED_API_KEY', 'GEMINI_API_KEY']);
const OPENCODE_KEYS = new Set(Object.values(OPENCODE_API_PROVIDERS).map(({ key }) => key));
const SETUP_STATUSES = new Set(['ok', 'done', 'needs', 'would', 'skipped', 'failed']);
const MAX_BODY = 256 * 1024;

// ---------- pure helpers (selftested) ----------

export const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

export function extractAuthUrl(text) {
  const m = stripAnsi(text).match(/https:\/\/[^\s<>"'`]+/);
  return m ? m[0].replace(/[),.;:!?]+$/, '') : '';
}

export function extractDeviceCode(text) {
  const m = stripAnsi(text).match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/);
  return m ? m[1] : '';
}

export function parseCodexAuth(stdout, stderr, ok) {
  if (!ok) return { loggedIn: false, method: '' };
  const text = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`);
  const method = text.match(/^Logged in using (?:an? )?(ChatGPT|API key)\b/m)?.[1]
    || (/^API key configured\b/m.test(text) ? 'API key' : '');
  return { loggedIn: true, method };
}

function parseCodexMcp(stdout) {
  try {
    return JSON.parse(stdout).filter((server) => server.enabled && typeof server.name === 'string').map((server) => server.name);
  } catch {
    return [];
  }
}

export function parseAgyAuth(stdout, stderr, ok) {
  const text = stripAnsi(`${stdout ?? ''}\n${stderr ?? ''}`).trim();
  if (/\bnot signed in\b/i.test(text)) return { loggedIn: false, account: '' };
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

export function buildConnectionSummary({ claude, codex, antigravity, opencode }) {
  const local = [claude.subscription, codex.subscription, antigravity.subscription, opencode.ready];
  return { localReady: local.filter(Boolean).length, total: local.length };
}

const readJsonSafe = (f) => {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) : null; } catch { return null; }
};

export function inspectConfig(repo, home, ocCfg = '', codexMcp = []) {
  const codexHome = process.env.CODEX_HOME || join(home, '.codex');
  const codexRules = join(codexHome, 'AGENTS.md');
  const codexCfg = join(codexHome, 'config.toml');
  const agyMcp = Object.keys(readJsonSafe(join(home, '.gemini/config/mcp_config.json'))?.mcpServers ?? {});
  const ocDoc = ocCfg ? readJsonSafe(ocCfg) : null;
  const ocMcp = Object.keys(ocDoc?.mcp?.servers ?? {});

  const hasBlock = (f) => existsSync(f) && readFileSync(f, 'utf8').includes('<!-- model-tools:start -->');
  const ocDir = opencodeDir(process.env, home);
  const rules = {
    codexMd: hasBlock(codexRules),
    pressureTest: existsSync(join(home, '.agents/skills/pressure-test/SKILL.md')),
    geminiMd: hasBlock(join(home, '.gemini/GEMINI.md')),
    agentsMd: hasBlock(join(ocDir, 'AGENTS.md')),
  };

  const lintFile = join(repo, 'jev-routing/lint-rules.txt');
  const lintLines = existsSync(lintFile)
    ? readFileSync(lintFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : [];

  const cs = readJsonSafe(join(codexHome, 'hooks.json')) ?? {};
  const hookCmds = Object.values(cs.hooks ?? {}).flat().flatMap((g) => (g.hooks ?? []).map((h) => String(h.command ?? '')));
  const routingHooks = ['no-coauthor', 'agent-guard', 'lint', 'gate', 'design'];
  const hooks = routingHooks.filter((name) => hookCmds.some((c) => c.includes(`${name}.mjs`)));

  const agySet = readJsonSafe(join(home, '.gemini/antigravity-cli/settings.json')) ?? {};
  const ocPerm = Array.isArray(ocDoc?.permissions)
    ? (ocDoc.permissions.some((p) => p.action === '*' && p.effect === 'allow') ? 'allow' : 'custom')
    : (ocDoc?.permission || '');

  const readPreview = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim() : '');
  return {
    mcp: { codex: codexMcp, antigravity: agyMcp, opencode: ocMcp },
    rules,
    hooks: { active: hooks, ready: hooks.length === routingHooks.length, lintRules: lintLines.length },
    permissions: {
      codex: readPreview(codexCfg).split(/^\s*\[/m, 1)[0].match(/^\s*approval_policy\s*=\s*["']([^"']+)["']/m)?.[1] || '',
      antigravity: agySet.toolPermission || '',
      opencode: ocPerm,
    },
    previews: {
      codexMd: readPreview(codexRules) || readPreview(join(repo, 'codex-pressure/AGENTS.md')),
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

const findAgy = () => which('agy', [join(HOME, '.local/bin'), join(process.env.LOCALAPPDATA || join(HOME, 'AppData/Local'), 'agy/bin'), '/opt/homebrew/bin', '/usr/local/bin']);

async function installAgy(run, find = findAgy, windows = WIN) {
  if (!find()) {
    const command = windows
      ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
        "$ErrorActionPreference = 'Stop'; Invoke-Expression (Invoke-RestMethod https://antigravity.google/cli/install.ps1)"]
      : ['bash', '-c', 'script=$(curl -fsSL --proto "=https" --proto-redir "=https" https://antigravity.google/cli/install.sh) && bash -c "$script"'];
    if (!(await run(command)).ok) return false;
  }
  const bin = find();
  return Boolean(bin && (await run([bin, '--version'])).ok);
}
const findOpenCode = () => {
  const app = desktopExecutable();
  if (app) {
    const candidates = process.platform === 'darwin' ? [join(app, 'Contents/Resources/opencode-cli')]
      : WIN ? [join(dirname(app), 'opencode-cli.exe'), join(dirname(app), 'resources/opencode-cli.exe')]
      : ['/usr/share/opencode/opencode-cli', '/opt/OpenCode/opencode-cli'];
    const bundled = candidates.find(existsSync);
    if (bundled) return bundled;
  }
  return which('opencode', [join(HOME, '.opencode/bin'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);
};

function claudeUsesSubscription(auth, env = process.env) {
  if (!auth?.loggedIn || auth.method !== 'Claude') return false;
  const value = (name) => String(env[name] ?? '').trim();
  if (['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'].some(value)) return false;
  return !['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((name) => /^(1|true)$/i.test(value(name)));
}

function codexUsesSubscription(home, settings = process.env) {
  if (['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'].some((key) => settings[key])) return false;
  if (settings.MODEL_PROVIDER && settings.MODEL_PROVIDER !== 'openai') return false;
  try {
    const overrides = JSON.parse(settings.CODEX_CONFIG || '{}');
    if (overrides.openai_base_url || overrides.chatgpt_base_url || (overrides.model_provider && overrides.model_provider !== 'openai')) return false;
    const config = join(settings.CODEX_HOME || join(home, '.codex'), 'config.toml');
    if (!existsSync(config)) return true;
    const text = readFileSync(config, 'utf8');
    return !/^\s*(?:openai_base_url|chatgpt_base_url)\s*=/m.test(text)
      && !/^\s*model_provider\s*=\s*(?!\s*["']openai["'])/m.test(text);
  } catch { return false; }
}

function antigravityUsesAccount(home, settings = process.env) {
  if (settings.AGY_LLM_GATEWAY_URL || settings.AGY_ADC_AUTH === 'true') return false;
  const dir = join(settings.GEMINI_HOME || join(home, '.gemini'), 'antigravity-cli');
  const config = join(dir, 'settings.json');
  const cli = readJsonSafe(config);
  if (cli?.modelProvider || (!cli && existsSync(config))) return false;
  const cache = join(dir, 'cache/acp-auth-state.json');
  const method = settings.AGY_AUTH_METHOD || readJsonSafe(cache)?.methodId;
  return typeof method === 'string' ? ['oauth-personal', 'oauth-business', 'terminal-login'].includes(method.trim()) : !existsSync(cache);
}

const opencodeConfig = (home) => {
  const dir = opencodeDir(process.env, home);
  return ['opencode.jsonc', 'opencode.json'].map((name) => join(dir, name)).find(existsSync) || '';
};

function opencodeModels(result, providers) {
  if (!result.ok) return [];
  return [...new Set(stripAnsi(result.stdout).split(/\r?\n/).map((line) => line.trim())
    .filter((model) => /^[\w.-]+\/[\w./:+-]+$/.test(model) && providers.includes(model.split('/')[0])))];
}

// An account can be connected without offering Sol.
async function hasOpenAI(bin, models, probe = probeCli) {
  if (opencodeModels(models, ['openai']).length) return true;
  if (!bin || !models.ok) return null;
  const auth = await probe(bin, ['auth', 'list', '--standalone'], 8000);
  return auth.ok ? /^\s*OpenAI\s+/im.test(stripAnsi(auth.stdout)) : null;
}

function hasCustomOpenAI(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const keys = Object.keys(entry);
  if (!keys.length) return true;
  if (keys.some((key) => key !== 'models')) return true;
  if (!entry.models || typeof entry.models !== 'object' || Array.isArray(entry.models)) return true;
  return Object.values(entry.models).some((m) => !m || typeof m !== 'object' || Object.keys(m).some((k) => k !== 'disabled'));
}

function offerChatGPT(codex, desktop, doc, hasKey) {
  return codex.subscription && desktop.installed && desktop.openAI === false && !hasKey
    && !hasCustomOpenAI(doc?.providers?.openai) && !doc?.provider?.openai && !doc?.disabled_providers?.includes?.('openai')
    && !doc?.enabled_providers && !providerDenied(doc?.policies, 'openai');
}

function probeCli(bin, args, timeout = 5000) {
  if (!bin) return Promise.resolve({ ok: false, stdout: '', stderr: '' });
  return new Promise((done) => {
    execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 2 << 20 },
      (error, stdout, stderr) => done({ ok: !error, stdout, stderr }));
  });
}

// The Desktop service reports its URL when running. Reload must not start a stopped service.
const runningService = (s) => /^(?:https?:\/\/|running\b)/i.test(s.trim());
async function reloadIfRunning() {
  const oc = findOpenCode();
  const status = await probeCli(oc, ['service', 'status'], 4000);
  if (!status.ok || !runningService(status.stdout)) return;
  return (await probeCli(oc, ['reload'], 8000)).ok;
}

function chatGPTAuthorization(line) {
  try {
    const url = new URL(extractAuthUrl(line));
    const callback = new URL(url.searchParams.get('redirect_uri'));
    if (url.origin === 'https://auth.openai.com' && url.pathname === '/api/accounts/authorize'
        && !url.username && !url.password && callback.protocol === 'http:' && callback.hostname === '127.0.0.1'
        && callback.port && callback.pathname === '/auth/callback' && !callback.username && !callback.password) return url.href;
  } catch { /* Other CLI output */ }
  return '';
}

async function providerStatus() {
  const routes = [];
  const cfg = opencodeConfig(HOME);
  const providers = configuredOpenCodeApiProviders(cfg, REPO);
  const [codexResult, agyResult, ocResult, claudeResult] = await Promise.all([
    probeCli(codexUsesSubscription(HOME) ? findCodex() : '', ['login', 'status']),
    probeCli(antigravityUsesAccount(HOME) ? findAgy() : '', ['login', '--status']),
    probeCli(providers.length ? findOpenCode() : '', ['models', '--standalone']),
    probeCli(findClaude(), ['auth', 'status', '--json']),
  ]);
  if (parseCodexAuth(codexResult.stdout, codexResult.stderr, codexResult.ok).method === 'ChatGPT') {
    routes.push({ agent: 'codex', billing: 'subscription' });
  }
  if (claudeUsesSubscription(parseClaudeAuth(claudeResult.stdout, claudeResult.ok))) {
    routes.push({ agent: 'claude_code', billing: 'subscription' });
  }
  if (parseAgyAuth(agyResult.stdout, agyResult.stderr, agyResult.ok).loggedIn) {
    routes.push({ agent: 'antigravity', billing: 'subscription' });
  }
  for (const model of opencodeModels(ocResult, providers)) routes.push({ agent: 'open_code', billing: 'api', model });
  return { version: 1, routes };
}

const findTailscale = () => which('tailscale', [
  '/Applications/Tailscale.app/Contents/MacOS', '/opt/homebrew/bin', '/usr/local/bin',
  ...(WIN ? [join(process.env.ProgramFiles || 'C:/Program Files', 'Tailscale')] : []),
]);

async function inspectSystem(ctx) {
  const keys = keyInventory(ctx.repo, ctx.envLookup);
  const ocBin = ctx.probe ? '' : findOpenCode();
  const models = probeCli(ocBin, ['models', '--standalone'], 8000);
  const doc = readJsonSafe(opencodeConfig(ctx.home));
  const ts = !ctx.probe && findTailscale();
  const { ip, peerIP, access } = await remoteStatus(probeCli, ts);
  const desktop = {
    tailscale: Boolean(ts), access, ip, phone: Boolean(peerIP),
    rust: !ctx.probe && Boolean(findRustDesk()),
    restricted: Boolean(peerIP && rustDeskPrivate({ peerIP })),
    live: liveStatus(doc, opencodeConfig(ctx.home), ctx.repo),
    buddy: buddyStatus(doc),
    installed: ctx.probe ? ctx.probe.desktopInstalled() : Boolean(desktopExecutable()),
    peekaboo: !ctx.probe && process.platform === 'darwin' && Boolean(peekabooApp()),
    ...desktopStatus(doc, ctx.repo),
  };

  const claudeBin = ctx.probe ? '' : findClaude();
  const claudeStatus = claudeBin ? claudeAuth(claudeBin) : { loggedIn: false, method: '' };
  const claude = {
    installed: Boolean(claudeBin),
    ...claudeStatus,
    subscription: claudeUsesSubscription(claudeStatus),
  };

  const codexBin = ctx.probe ? '' : findCodex();
  let codexAuth = { loggedIn: false, method: '' };
  let codexMcp = [];
  if (codexBin) {
    const status = runSync([codexBin, 'login', 'status'], { timeout: 10000 });
    codexAuth = parseCodexAuth(status.stdout, status.stderr, status.ok);
    const mcp = runSync([codexBin, 'mcp', 'list', '--json'], { timeout: 10000 });
    if (mcp.ok) codexMcp = parseCodexMcp(mcp.stdout);
  }
  const codex = {
    installed: Boolean(codexBin),
    ...codexAuth,
    subscription: codexAuth.method === 'ChatGPT' && codexUsesSubscription(ctx.home),
  };

  // Google Antigravity
  const agyBin = ctx.probe ? '' : findAgy();
  let agyAuth = { loggedIn: false, account: '' };
  if (agyBin) {
    const r = runSync([agyBin, 'login', '--status'], { timeout: 10000 });
    agyAuth = parseAgyAuth(r.stdout, r.stderr, r.ok);
  }
  const antigravity = {
    installed: Boolean(agyBin),
    ...agyAuth,
    subscription: agyAuth.loggedIn && antigravityUsesAccount(ctx.home),
  };

  // OpenCode (OpenUncensored)
  const ocCfg = opencodeConfig(ctx.home);
  const result = await models;
  desktop.openAI = await hasOpenAI(ocBin, result);
  desktop.offerChatGPT = offerChatGPT(codex, desktop, doc, keys.some(key => key.name === 'OPENAI_API_KEY' && key.set));
  desktop.geminiApi = result.ok && opencodeModels(result, ['google']).length > 0;
  desktop.geminiPlan = result.ok && opencodeModels(result, ['google-ai-plan']).length > 0;
  desktop.sol = result.ok ? opencodeModels(result, ['openai']).includes('openai/gpt-6.2-sol') : null;
  const providers = configuredOpenCodeApiProviders(ocCfg, ctx.repo);
  const opencode = {
    installed: Boolean(ocBin),
    keySet: keys.some((key) => key.set && OPENCODE_KEYS.has(key.name)),
    providers: providers.map((id) => OPENCODE_API_PROVIDERS[id].name),
    ready: Boolean(desktop.openAI || ((ocBin || desktop.installed) && providers.length)),
  };

  // GitHub CLI
  const ghBin = ctx.probe ? '' : findGh();
  let ghAuth = { loggedIn: false, account: '' };
  if (ghBin) {
    const r = runSync([ghBin, 'auth', 'status', '--hostname', 'github.com'], { timeout: 10000 });
    ghAuth = parseGhAuth(r.stdout, r.stderr, r.ok);
  }
  const github = { installed: Boolean(ghBin), ...ghAuth };

  return {
    meta: { repo: ctx.repo, platform: process.platform, arch: process.arch, node: process.version, steps: GUI_STEPS },
    keys,
    agents: { claude, codex, antigravity, opencode, github },
    desktop,
    config: inspectConfig(ctx.repo, ctx.home, ocCfg, codexMcp),
    summary: buildConnectionSummary({ claude, codex, antigravity, opencode }),
    job: ctx.jobSnapshot(),
  };
}

export const isHttpsUrl = (url) => /^https:\/\/[^\s"'<>]+$/.test(String(url ?? ''));

export function recordAuthUrl(job, url, openUrl) {
  if (!job || job.cancelled || job.authUrl || !isHttpsUrl(url)) return false;
  job.authUrl = url;
  Promise.resolve(openUrl?.(url)).catch(() => {});
  return true;
}

export function openBrowserArgv(url, plat = process.platform) {
  if (plat === 'darwin') return ['open', [url]];
  // explorer.exe drops long Windows OAuth URLs; FileProtocolHandler passes the full URL to the default browser.
  if (plat === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

function openBrowser(url) {
  const [bin, args] = openBrowserArgv(url);
  return new Promise((done) => {
    try {
      const c = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true });
      c.once('error', () => done(false));
      c.once('spawn', () => { c.unref(); done(true); });
    } catch { done(false); }
  });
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

// Used only when the system web view cannot open.
function openAppWindow(url) {
  const argv = appWindowArgv(`${url}&app=1`, join(tmpdir(), 'model-tools-installer-window'));
  if (!argv) return null;
  try {
    const c = spawn(argv[0], argv[1], { stdio: 'ignore', windowsHide: false });
    c.on('error', () => {});
    return c;
  } catch { return null; }
}

function desktopArgv(exe, plat = process.platform) {
  if (!exe) return null;
  return plat === 'darwin' ? ['open', [exe]] : [exe, []];
}

async function launchDesktop(exe) {
  const argv = desktopArgv(exe);
  if (!argv) return { ok: false, error: 'Install the app first.' };
  const [bin, args] = argv;
  if (process.platform === 'darwin') {
    const { ok } = await probeCli(bin, args);
    return ok ? { ok } : { ok, error: 'macOS could not open the app.' };
  }
  return new Promise((done) => {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.once('error', () => done({ ok: false, error: 'Could not launch OpenCode.' }));
    child.once('spawn', () => { child.unref(); done({ ok: true }); });
  });
}

// ---------- streaming job runner ----------

function createJobManager(ctx, broadcast) {
  let current = null;
  let seq = 0;

  const snapshot = () => current ? {
    id: current.id, kind: current.kind, label: current.label, running: current.running,
    ok: current.ok, authUrl: current.authUrl, deviceCode: current.deviceCode,
    needsInput: current.needsInput, authenticating: Boolean(current.authenticating), totalSteps: current.totalSteps,
    steps: current.steps, log: current.log.slice(-120), reopen: Boolean(current.reopen), cancelled: current.cancelled,
  } : null;

  const pushLog = (text, captureAuth = false) => {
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
      if (captureAuth) {
        recordAuthUrl(current, extractAuthUrl(line), ctx.openUrl);
        const code = extractDeviceCode(line);
        if (code && !current.deviceCode) current.deviceCode = code;
        if (/paste.*code|enter (?:the |your )?(?:authorization )?code here/i.test(line)) current.needsInput = true;
      }
    }
    broadcast('job', snapshot());
  };

  const spawnStep = (argv, { env, cwd = ctx.repo, captureAuth = false, privateLogin = false } = {}) => new Promise((done) => {
    if (!current || current.cancelled) return done({ ok: false, code: -1 });
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env: env ? { ...process.env, ...env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    current.child = child;
    if (captureAuth || privateLogin) {
      current.authenticating = true;
      broadcast('job', snapshot());
    }
    for (const input of [child.stdout, child.stderr]) {
      if (privateLogin) {
        // Never put OpenCode authorization links or CLI output into the job history.
        createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
          if (current?.child !== child) return;
          if (!recordAuthUrl(current, chatGPTAuthorization(line), ctx.openUrl)) return;
          broadcast('job', snapshot());
        });
      } else if (captureAuth) {
        createInterface({ input, crlfDelay: Infinity }).on('line', (line) => pushLog(line, true));
        // A CLI can wait for a pasted code before ending the prompt line.
        input.on('data', (chunk) => {
          if (/paste.*code|enter (?:the |your )?(?:authorization )?code here/i.test(stripAnsi(chunk)) && !current.needsInput) {
            current.needsInput = true;
            broadcast('job', snapshot());
          }
        });
      } else input.setEncoding('utf8').on('data', pushLog);
    }
    child.stdin.on('error', () => {});
    child.on('error', (e) => { pushLog(`error: ${e.message}`); done({ ok: false, code: -1 }); });
    child.on('close', (code) => {
      if (current?.child === child) {
        current.child = null;
        current.authenticating = false;
        current.authUrl = '';
        if (current.retry && !current.cancelled && code !== 0) {
          current.retry = false;
          current.deviceCode = '';
          current.needsInput = false;
          return done(spawnStep(argv, { env, cwd, captureAuth, privateLogin }));
        }
      }
      done({ ok: code === 0, code: code ?? -1 });
    });
  });

  const reloadOpencode = async () => {
    const reloaded = await reloadIfRunning();
    if (reloaded === true) pushLog('Reloaded OpenCode');
    if (reloaded === false) current.reopen = true;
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
      // Send the setup result with fresh desktop checks, never with pre-install flags.
      if (kind !== 'setup') broadcast('job', snapshot());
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
    retryLogin(id) {
      if (current?.id !== id || !current?.authenticating || current.cancelled || current.authUrl || current.retry) return false;
      current.retry = current.child.kill();
      return current.retry;
    },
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
      const allowed = [...GUI_STEPS, ...(WIN ? ['windows-mcp', 'backdesk'] : [])];
      if ([...only, ...skip].some((s) => !allowed.includes(s))) return { ok: false, error: 'Unknown setup step' };
      const selected = [...new Set(only.length ? only : GUI_STEPS)].filter(s => !skip.includes(s));
      if (!selected.length) return { ok: false, error: 'Select at least one step' };
      args.push('--only', selected.join(','));
      return start('setup', dry ? 'Dry run' : 'Installing', async () => {
        const r = await spawnStep([process.execPath, ...args]);
        if (!dry && !current.cancelled && current.steps.some(s => s.status === 'done' &&
          ['opencode', 'oc-jev', 'oc-buddy', 'oc-live', 'computer-use', 'windows-mcp', 'backdesk', 'agent-mcp', 'rules', 'permissions'].includes(s.step))) await reloadOpencode();
        return r.ok;
      }, selected.length);
    },
    runLogin(agent) {
      if (agent === 'install-agy' && !ctx.probe) {
        return start('install:antigravity', 'Antigravity CLI', async () => {
          const ok = await installAgy(spawnStep);
          if (!ok && !current.cancelled) pushLog('Could not install or verify agy. Check the installer output below and retry.');
          return ok;
        });
      }
      if (agent === 'opencode-chatgpt') {
        const bin = ctx.probe ? '' : findOpenCode();
        if (!bin) return { ok: false, error: 'In OpenCode, connect OpenAI and choose Sign in with ChatGPT.' };
        return start('login:opencode-chatgpt', 'OpenCode', async () => {
          const login = await spawnStep([bin, 'auth', 'login', '--standalone', 'openai', '--method', 'chatgpt-token-sharing'], { privateLogin: true });
          if (!login.ok || current.cancelled) {
            pushLog('In OpenCode, connect OpenAI and choose Sign in with ChatGPT.');
            return false;
          }
          await reloadOpencode();
          return true;
        });
      }
      if (agent === 'github') {
        return start('login:github', 'GitHub sign-in', async () => {
          const gh = findGh();
          if (!gh) { pushLog('GitHub CLI (gh) is not installed. Install gh and rerun.'); return false; }
          const r = await spawnStep([gh, 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'], { captureAuth: true });
          if (r.ok) {
            pushLog('Connecting git credentials (gh auth setup-git)...');
            await spawnStep([gh, 'auth', 'setup-git']);
          }
          return r.ok;
        });
      }
      if (agent === 'claude') {
        return start('login:claude', 'Claude sign-in', async () => {
          let bin = findClaude();
          if (!bin) {
            pushLog('Installing the Claude Code CLI…');
            const argv = [...NPM, 'install', '-g', '@anthropic-ai/claude-code'];
            let install = await spawnStep(argv);
            if (!install.ok && !current.cancelled && npmAuthFailed(current.log.join('\n'))) {
              pushLog('npm rejected its saved sign-in. Retrying the public registry without it.');
              install = await spawnStep(argv, { env: publicNpmEnv() });
            }
            if (!install.ok) return false;
            bin = findClaude();
          }
          if (!bin) { pushLog('Claude Code CLI was not found. Open a new terminal and run claude auth login --claudeai.'); return false; }
          const login = await spawnStep([bin, 'auth', 'login', '--claudeai'], { captureAuth: true });
          if (!login.ok) return false;
          if (claudeAuth(bin).method !== 'Claude') {
            pushLog('Claude Code did not report a Claude account sign-in. Check its auth mode and any API key in its environment.');
            return false;
          }
          return true;
        });
      }
      if (agent === 'codex' || agent === 'codex-device') {
        return start('login:codex', 'Codex sign-in', async () => {
          let bin = findCodex();
          if (!bin) {
            pushLog('Codex not found; installing via setup.mjs --only codex...');
            await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'codex']);
            bin = findCodex();
          }
          if (!bin) { pushLog('Codex CLI was not found. In a new terminal run codex --version.'); return false; }
          const args = agent === 'codex-device' ? ['login', '--device-auth'] : ['login'];
          const login = await spawnStep([bin, ...args], { captureAuth: true });
          if (!login.ok) return false;
          const status = runSync([bin, 'login', 'status'], { timeout: 10000 });
          if (parseCodexAuth(status.stdout, status.stderr, status.ok).method !== 'ChatGPT') {
            pushLog('Codex did not report a ChatGPT sign-in.');
            return false;
          }
          return true;
        });
      }
      if (agent === 'antigravity') {
        return start('login:antigravity', 'Antigravity sign-in', async () => {
          const bin = findAgy();
          if (!bin) { pushLog('Install the Antigravity CLI (agy), then try signing in again.'); return false; }
          const login = await spawnStep([bin, 'login'], { captureAuth: true });
          return login.ok;
        });
      }
      if (agent === 'opencode') {
        return start('login:opencode', 'Sync OpenCode providers', async () => {
          const sync = await spawnStep([process.execPath, join(ctx.repo, 'setup.mjs'), '--only', 'opencode']);
          if (!sync.ok || current.cancelled) return false;
          await reloadOpencode();
          return configuredOpenCodeApiProviders(opencodeConfig(ctx.home), ctx.repo).length > 0;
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

// win: the page draws the title bar, because the Windows host has none
export const appClass = (v) => new Map([['1', 'app'], ['native', 'app native'], ['win', 'app native frameless']]).get(v) ?? '';

function renderHtml(csrfToken, cls = '', desktopOnly = false) {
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
  [hidden] { display: none !important; }
  h1 { margin: 0; font-size: 15px; font-weight: 700; color: var(--text); }
  h2 { margin: 0; font-size: 15px; font-weight: 700; color: var(--text); }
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
  .overview { width: min(100%, 660px); margin: 0 auto; padding: 26px 24px; display: flex; flex-direction: column; gap: 14px; }
  .overview h2 { font-size: 22px; letter-spacing: -.4px; }
  .components { margin: 0; }
  .components > div { display: grid; grid-template-columns: 34% 1fr; gap: 5px 12px; padding: 8px 0; border-bottom: 1px solid var(--border); }
  .components dt { font-weight: 600; }
  .components dd, .step-checks small { margin: 0; color: var(--muted); }
  .overview .pane-foot { margin-top: auto; }
  .wizard { display: grid; grid-template-columns: 204px minmax(0, 1fr); min-height: 460px; }
  /* app window: the installer is the whole window, no frame or margin around it */
  .app .shell-wrap { display: block; padding: 0; }
  .app .window { max-width: none; min-height: 100dvh; border: 0; border-radius: 0; display: flex; flex-direction: column; }
  .window-controls { display: none; }
  .frameless .topbar { position: sticky; top: 0; z-index: 1; padding: 0 0 0 16px; min-height: 44px; flex-wrap: nowrap; app-region: drag; user-select: none; }
  .frameless .topbar button { app-region: no-drag; }
  .frameless .window-controls { display: flex; align-self: stretch; margin-left: 8px; }
  .window-controls button { width: 46px; min-height: 44px; padding: 0; justify-content: center; border: 0; border-radius: 0; background: transparent; }
  .window-controls button:focus-visible { outline-offset: -3px; }
  .window-controls svg { width: 10px; height: 10px; fill: none; stroke: currentColor; }
  .app #app-body { flex: 1; display: flex; flex-direction: column; }
  .app #app-body > * { flex: 1; }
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
  .oc { display: grid; align-content: start; gap: 18px; padding: 26px; }
  .oc .review-list { gap: 0; }
  .oc .review-row { grid-template-columns: 155px minmax(0, 1fr) auto; align-items: center; border-bottom: 1px solid var(--border); min-height: 54px; padding: 8px 0; }
  .oc .review-row .btn, .oc .review-row button { justify-self: start; }
  dialog { color: var(--text); background: var(--bg); border: 1px solid var(--border-strong); max-width: min(390px, 92vw); padding: 22px; text-align: center; }
  dialog::backdrop { background: #0009; }
  #phone-code canvas { max-width: 100%; height: auto; }
  #chatgpt-offer .row { justify-content: center; }
  dialog p { line-height: 1.5; }
  .oc .review-v { font-size: 14px; }
  .oc h2 { font-size: 18px; }
  .oc .foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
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
  .warn-note { overflow-wrap: anywhere; font-size: 13px; color: var(--text); padding: 8px 11px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 3px; }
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
  .steps-table td:nth-child(2) { width: 130px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .steps-table td:last-child { color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
  .verdict-ok { color: var(--text); }
  .verdict-fix { color: var(--text); text-decoration: underline; text-underline-offset: 3px; }
  .verdict-bad { color: var(--inv-fg); background: var(--inv-bg); padding: 1px 5px; border-radius: 2px; display: inline-block; }
  .verdict-skip { color: var(--muted); font-weight: 500; }
  .step-checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); gap: 8px 12px; }
  .step-checks small { display: block; font-size: 12.5px; }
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
    .key-row, .review-row, .oc .review-row { grid-template-columns: 1fr; }
    .oc { padding: 14px; }
    .overview { padding: 18px 16px; }
    .components > div { grid-template-columns: 1fr; gap: 1px; }
    .oc .review-row { gap: 7px; padding: 12px 0; }
  }
</style>
</head>
<body>
<div class="shell-wrap">
  <div class="window">
    <header class="topbar">
      <h1>model-tools</h1>
      <div class="row">
        <button id="mode-guided" class="ghost" type="button" hidden>Guided install</button>
        <button id="mode-desktop" class="ghost" type="button" hidden>OpenCode settings</button>
        <button id="btn-open-desktop" class="ghost" type="button" hidden>Launch OpenCode</button>
        <button id="btn-quit" class="ghost" type="button">Done</button>
        <div class="window-controls">
          <button type="button" data-window="minimize" aria-label="Minimize"><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10"/></svg></button>
          <button type="button" data-window="maximize" aria-label="Maximize or restore"><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M.5.5h9v9h-9z"/></svg></button>
          <button type="button" data-window="close" aria-label="Close"><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10"/></svg></button>
        </div>
      </div>
    </header>
    <div id="app-body">
      <main class="overview">
        <p id="boot-status" role="status">Checking installed tools…</p>
        <div><button type="button" id="btn-retry" hidden>Try again</button></div>
      </main>
    </div>
    <dialog id="chatgpt-offer" aria-labelledby="chatgpt-title" aria-describedby="chatgpt-detail">
      <h2 id="chatgpt-title">Connect ChatGPT to OpenCode?</h2>
      <p id="chatgpt-detail">You're signed in to Codex. Sign in separately to use your ChatGPT plan in OpenCode.</p>
      <form method="dialog" class="row">
        <button value="skip">Not now</button>
        <button class="primary" value="connect">Sign in with ChatGPT</button>
      </form>
    </dialog>
    <dialog id="phone-code" aria-labelledby="pair-title">
      <h2 id="pair-title">Pair OpenCode</h2>
      <p>Connect your iPhone to Tailscale. Scan in OpenCode to give it access to this server.</p>
      <canvas id="pair-grid" aria-label="One-time OpenCode pairing QR code"></canvas>
      <form method="dialog"><button>Close</button></form>
    </dialog>
  </div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
const csrf = document.querySelector('meta[name="csrf"]').content;
const $ = (id) => document.getElementById(id);

const WIZARD = [
  { id: 'overview', nav: 'Overview', title: 'Guided install' },
  { id: 'github', nav: 'GitHub', title: 'Connect GitHub' },
  { id: 'claude', nav: 'Claude', title: 'Claude subscription' },
  { id: 'codex', nav: 'Codex', title: 'Codex sign-in' },
  { id: 'antigravity', nav: 'Google', title: 'Google account for Antigravity' },
  { id: 'keys', nav: 'API keys', title: 'Optional API keys' },
  { id: 'install', nav: 'Install', title: 'Install model-tools and OpenCode' },
];

const KEY_LABELS = {
  ANTHROPIC_API_KEY: 'Claude API',
  OPENAI_API_KEY: 'OpenAI API',
  GEMINI_API_KEY: 'Gemini API',
  OPENUNCENSORED_API_KEY: 'OpenUncensored',
  OPENROUTER_API_KEY: 'OpenRouter API',
  TYPESAFE_API_KEY: 'TypeSafe (jev)',
  ANTIGRAVITY_RELAY_KEY: 'Antigravity relay',
};

const API_PROVIDERS = ${JSON.stringify(Object.values(OPENCODE_API_PROVIDERS))};

const COMPONENTS = {
  'oc-desktop': ['OpenCode Desktop', 'Coding workspace and chats'],
  codex: ['Codex', 'Terminal coding agent'],
  jev: ['Jev', 'Model selection per prompt'],
  'computer-use': ['Desktop control', 'App actions with approval'],
  'oc-live': ['ScreenLive', 'Screen sharing with Gemini Live'],
  'oc-buddy': ['OpenCode pet', 'Floating pig that searches the web for you'],
  rustdesk: ['RustDesk', 'Remote desktop, off by default'],
  screenpipe: ['Screenpipe', 'Searchable screen history, recording off'],
  env: ['Key files', 'Local API key storage'],
  welib: ['WeLib', 'Research paper lookup'],
  mcp: ['Codex tools', 'Routing, research and screen history'],
  tmux: ['tmux', 'Persistent terminal sessions'],
  screenlive: ['ScreenLive service', 'Local screen capture engine'],
  'codex-files': ['Codex extensions', 'Pressure tests and commit checks'],
  rules: ['Agent instructions', 'Shared coding and writing preferences'],
  'agent-mcp': ['Agent tools', 'Jev, Council and research connectors'],
  opencode: ['Model providers', 'Saved API keys in OpenCode'],
  permissions: ['Permissions', 'Default agent access rules'],
  'oc-jev': ['Jev for OpenCode', 'Automatic model routing in chats'],
  design: ['Design skills', 'Interface design guidance'],
  routing: ['Codex hooks', 'Model routing and code checks'],
  'lint-check': ['Hook verification', 'Hook approval and lint test'],
  update: ['Updates', 'Automatic checks every six hours'],
};

function component(step) {
  if (step === 'computer-use') {
    if (state.meta.platform === 'darwin') return ['Peekaboo', 'Mac app control with approval'];
    if (state.meta.platform === 'win32') return [state.desktop.control || 'Backdesk', 'Windows app control with approval'];
    if (state.meta.platform === 'linux') return [state.desktop.control || 'Wayland', 'Linux app control with approval'];
  }
  return COMPONENTS[step] || [step, ''];
}

let state = null;
let mode = '${desktopOnly ? 'desktop' : 'guided'}';
let stepIdx = 0;
let drafts = {};
let bulkDraft = '';
let bulkReplace = false;
let selectedSteps = null;
let offeredChatGPT = false;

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

function unverifiedSteps() {
  const { job, meta, desktop } = state;
  const checks = {
    'oc-desktop': desktop.installed, 'oc-jev': desktop.plugin,
    'computer-use': desktop.control && desktop.approval,
    'oc-live': desktop.live, 'oc-buddy': desktop.buddy, rustdesk: desktop.rust,
  };
  return meta.steps.filter(id => !job.steps.some(s => s.step === id) || (Object.hasOwn(checks, id) && !checks[id]));
}

function guidedOutcome() {
  const { job, meta } = state;
  if (job?.kind !== 'setup' || job.totalSteps !== meta.steps.length) return 'idle';
  if (job.running) return 'running';
  if (job.cancelled) return 'cancelled';
  const failed = !job.ok || job.steps.some(s => s.status === 'failed');
  if (job.label === 'Dry run') return failed || job.steps.length !== job.totalSteps ? 'previewFailed' : 'preview';
  if (failed) return 'failed';
  if (job.steps.some(s => !['ok', 'done', 'skipped'].includes(s.status))) return 'review';
  return unverifiedSteps().length ? 'incomplete' : 'complete';
}

function stepDone(id) {
  if (!state) return false;
  const a = state.agents;
  if (id === 'github') return a.github.loggedIn;
  if (id === 'claude' || id === 'codex' || id === 'antigravity') return a[id].subscription;
  if (id === 'keys') return state.keys.some((key) => key.set);
  if (id === 'install') return guidedOutcome() === 'complete';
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

function canReopen(agent) {
  const job = state.job;
  return job?.running && !job.cancelled && job.authenticating && job.kind === 'login:' + agent;
}

function loginButton(agent, label, disabled, style = '') {
  const reopen = canReopen(agent);
  return '<button type="button" class="' + style + '" data-login="' + esc(agent) + '"'
    + (disabled && !reopen ? ' disabled' : '') + '>' + esc(reopen ? (state.job.authUrl ? 'Reopen sign-in page' : 'Restart sign-in') : label) + '</button>';
}

function renderAuthJob(job, matchKind) {
  if (job?.kind === 'install:antigravity' && (!matchKind || matchKind === 'login:antigravity')) {
    if (job.running) return '<div class="auth-panel" role="status">Installing Antigravity CLI… <button id="btn-cancel-job">Cancel</button></div>';
    if (job.cancelled) return '<p>Installation cancelled.</p>';
    if (job.ok) return '<p role="status">Antigravity CLI installed.</p>';
    return '<div role="alert">Antigravity CLI installation failed.<pre>' + esc(job.log.slice(-6).join('\\n')) + '</pre></div>';
  }
  if (!job || (matchKind && job.kind !== matchKind)) return '';
  if (!matchKind && !String(job.kind).startsWith('login:')) return '';
  if (!job.running && !job.authUrl && !job.deviceCode && job.ok !== false) return '';
  const st = job.kind === 'login:opencode' ? (job.running ? 'Syncing…' : job.ok ? 'Synced' : 'Sync failed')
    : job.running ? 'Waiting for sign-in...' : job.ok ? 'Signed in' : 'Sign-in failed';
  let h = '<div class="auth-panel"><div class="row" style="justify-content:space-between"><strong>' + esc(job.label) + ': ' + esc(st) + '</strong>'
    + (job.running ? '<button type="button" class="ghost" id="btn-cancel-job">Cancel</button>' : '') + '</div>';
  if (job.deviceCode) {
    h += '<div class="row"><span class="code-box">' + esc(job.deviceCode) + '</span>'
      + '<button type="button" id="btn-copy-code">Copy code</button></div>';
  }
  if (job.running && !job.cancelled && job.authUrl) {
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
  if (job?.kind !== 'setup') return '';
  const steps = job.steps || [];
  const total = job.totalSteps || state.meta.steps.length || 18;
  const pct = Math.min(job.running ? 96 : 100, Math.round((steps.length / total) * 100));
  const okCount = steps.filter((x) => x.status === 'ok' || x.status === 'done' || x.status === 'would').length;
  const needCount = steps.filter((x) => x.status === 'needs').length;
  const failCount = steps.filter((x) => x.status === 'failed').length;
  const skipCount = steps.filter((x) => x.status === 'skipped').length;

  let h = '<div class="prog-wrap"><div class="prog-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><div class="prog-fill" style="width:' + pct + '%"></div></div>';
  if (job.running) {
    const last = steps.length ? component(steps[steps.length - 1].step)[0] : 'Starting';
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
      + '<td>' + esc(component(s.step)[0]) + '</td><td>' + esc(s.message) + '</td></tr>'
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
  if (c.previews.codexMd) chunks.push('=== Codex AGENTS.md ===\\n' + c.previews.codexMd);
  if (c.previews.lintRules) chunks.push('=== lint-rules.txt ===\\n' + c.previews.lintRules);
  if (!chunks.length) return '';
  return '<details><summary>Inspect rules and lint rules</summary><pre class="log">' + esc(chunks.join('\\n\\n')) + '</pre></details>';
}

function accountStatus(account) {
  if (account.subscription) return 'Signed in locally';
  if (account.loggedIn) return account.method === 'API key' ? 'API key configured' : 'Check the CLI authentication settings';
  return account.installed ? 'Not signed in' : 'CLI not found';
}

function installGuide(agent) {
  if (state.agents[agent].installed) return '';
  if (agent === 'antigravity') return loginButton('install-agy', 'Install Antigravity CLI (agy)', state.job?.running, 'primary');
  return '<a class="btn" href="https://opencode.ai/docs/" target="_blank" rel="noopener noreferrer">Install OpenCode CLI</a>';
}

function renderDesktop() {
  const { installed, control, approval, plugin, peekaboo, sol } = state.desktop;
  const mac = state.meta.platform === 'darwin';
  const windows = state.meta.platform === 'win32';
  const haveKey = keyInfo('TYPESAFE_API_KEY').set;
  const ready = installed && control && approval && plugin;
  const disabled = state.job?.running ? ' disabled' : '';
  const button = (attr, text, style = '') => '<button type="button" class="' + style + '" ' + attr + disabled + '>' + esc(text) + '</button>';
  const row = (name, value, action = '') => '<div class="review-row"><span class="review-k">' + esc(name) + '</span>'
    + '<span class="review-v">' + esc(value) + '</span>' + action + '</div>';
  const setup = button('data-sync="oc-desktop,opencode,oc-jev,computer-use"', ready ? 'Sync OpenCode' : 'Set up OpenCode', ready ? '' : 'primary');
  const signin = installed && state.agents.opencode.installed && !state.desktop.openAI
    ? loginButton('opencode-chatgpt', 'Sign in with ChatGPT', disabled, ready ? 'primary' : '') : '';
  const provider = sol ? 'GPT-6.2 Sol available' : state.desktop.openAI ? 'Connected'
    : state.desktop.openAI === null ? 'Connection not verified' : 'Not connected';
  const tool = control || (mac ? 'Peekaboo' : windows ? 'Backdesk' : 'Wayland');
  const switchTool = windows ? button('data-sync="' + (control === 'Windows-MCP' ? 'backdesk' : 'windows-mcp') + '"',
    control === 'Windows-MCP' ? 'Use Backdesk' : 'Use Windows-MCP (foreground)') : '';
  const d = state.desktop;
  const gemini = [d.geminiApi && 'API billing', d.geminiPlan && 'Google AI Ultra'].filter(Boolean).join(' · ');
  const phone = d.access === 'on' ? 'Tailscale on' : d.access === 'off' ? 'Off' : d.access === 'conflict' ? 'Check Tailscale Serve' : 'Connect Tailscale';
  const agy = state.agents.antigravity;
  const agyAction = agy.subscription ? (mac ? button('id="open-agy"', 'Open in Terminal') : '')
    : agy.loggedIn ? '' : loginButton('antigravity', 'Sign in with Google', disabled);
  const phoneActions = d.access && d.access !== 'conflict'
    ? '<div class="row">' + (d.access === 'on' ? button('data-remote="off"', 'Turn off') : '')
      + button('data-remote="pair"', d.access === 'on' ? 'Pair iPhone' : 'Enable and pair') + '</div>'
    : !d.tailscale ? '<a class="btn" target="_blank" rel="noopener noreferrer" href="https://tailscale.com/download">Install Tailscale</a>'
    : '<a class="btn" target="_blank" rel="noopener noreferrer" href="https://tailscale.com/docs/reference/tailscale-cli/serve">Setup help</a>';
  const host = !d.rust ? 'Not installed' : d.restricted ? d.ip + ':21118 · Ask each time'
    : mac && !d.phone ? 'Connect one iPhone to Tailscale' : 'Installed';
  const hostActions = !d.rust ? button('data-sync="rustdesk"', 'Install RustDesk')
    : mac && d.phone && !d.restricted ? button('data-remote="rustdesk"', 'Allow iPhone')
    : button('id="btn-rustdesk"', 'Open RustDesk');
  const routing = !plugin ? 'Not configured' : !haveKey ? 'Add a TypeSafe key' : sol ? 'Select GPT-6.2 Sol → jev' : 'Installed';
  let h = '<main class="oc"><div class="foot"><h2>OpenCode Desktop</h2>' + setup + '</div>'
    + '<div class="review-list">'
    + row('Desktop app', installed ? 'Installed' : 'Not installed')
    + row('OpenAI', provider, signin)
    + row('Gemini in OpenCode', gemini || 'Not connected')
    + (agy.installed ? row('Antigravity', agy.subscription ? (mac ? 'Google account' : 'Google account · Run agy') : accountStatus(agy), agyAction) : '')
    + row('Jev routing', routing)
    + row(tool, control ? (approval ? 'Ask before use' : 'Review permissions') : 'Not configured',
      peekaboo ? button('id="btn-peekaboo"', 'Open Peekaboo') : switchTool || button('data-sync="computer-use"', control ? 'Sync' : 'Install'))
    + row('Screen sharing', !keyInfo('GEMINI_API_KEY').set ? 'Add a Gemini API key' : d.live ? 'Installed · Gemini API' : 'Gemini Live API',
      button('data-sync="oc-live"', d.live ? 'Sync' : 'Install'))
    + row('OpenCode remote', phone, phoneActions)
    + row('RustDesk', host, hostActions)
    + row('OpenCode pet', d.buddy ? 'Installed' : 'Not installed', d.buddy ? '' : button('data-sync="oc-buddy"', 'Install pet'))
    + '</div>';
  if (!haveKey) h += '<div class="field-group">' + renderKeyField(keyInfo('TYPESAFE_API_KEY')) + '<div class="row">' + button('id="btn-save-jev"', 'Save key') + '</div></div>';
  h += renderAuthJob(state.job, '');
  const job = state.job;
  if (job?.reopen) h += '<div class="warn-note">Finish any system prompts, then reopen OpenCode.</div>';
  const progress = renderProgressBlock(job);
  h += job?.kind === 'setup' && job.label !== 'Dry run' && !job.running && job.ok && job.steps.length === job.totalSteps && job.steps.every(s => ['ok', 'done'].includes(s.status))
    ? '<details><summary>Setup complete</summary>' + progress + '</details>' : progress;
  if (state.job?.running && state.job.kind === 'setup') h += '<div class="row"><button type="button" id="btn-cancel-job">Cancel</button></div>';
  return h + '<div class="foot"><a class="btn" href="https://opencode.ai/mobile" target="_blank" rel="noopener noreferrer">iPhone setup</a>'
    + button('id="btn-recheck"', 'Refresh', 'ghost') + '</div></main>';
}

function renderKeyField(key) {
  const id = 'inp-' + key.name;
  return '<div class="key-row"><label class="key-label" for="' + esc(id) + '">' + esc(KEY_LABELS[key.name] || key.name)
    + ' <span class="key-state' + (key.set ? ' ready' : '') + '">' + esc(key.source === 'env' ? 'Environment' : key.set ? 'Saved' : '') + '</span></label>'
    + '<div class="field"><input id="' + esc(id) + '" type="password" autocomplete="off" spellcheck="false" data-key="' + esc(key.name)
    + '" value="' + esc(drafts[key.name] || '') + '" placeholder="' + (key.set ? 'Paste to replace' : 'Paste key') + '">'
    + '<button type="button" class="ghost" data-toggle="' + esc(key.name) + '">Show</button></div></div>';
}

function renderAccount(step, account, busy) {
  const names = { claude: 'Claude', codex: 'ChatGPT', antigravity: 'Google' };
  const login = 'Sign in with ' + names[step];
  return '<div class="status-line' + (account.subscription ? ' ready' : '') + '">' + esc(accountStatus(account)) + '</div>'
    + '<div class="row">' + (step === 'antigravity' && !account.installed ? installGuide(step)
      : loginButton(step, login, busy, account.subscription ? '' : 'primary'))
    + (step === 'codex' && !account.subscription ? '<button type="button" class="ghost" data-login="codex-device"'
      + (busy ? ' disabled' : '') + ' title="Requires device code login in ChatGPT security settings">Use a device code</button>' : '') + '</div>'
    + renderAuthJob(state.job, 'login:' + step);
}

function renderGuided() {
  const step = WIZARD[stepIdx];
  const busy = Boolean(state.job?.running);
  const a = state.agents;
  const outcome = step.id === 'install' ? guidedOutcome() : 'idle';
  const title = {
    running: state.job?.label === 'Dry run' ? 'Checking setup' : 'Installing',
    preview: 'Dry run complete', previewFailed: 'Dry run failed', complete: 'Setup complete', cancelled: 'Setup cancelled',
    review: 'Setup needs attention', failed: 'Setup failed', incomplete: 'Setup incomplete',
  }[outcome] || step.title;

  if (step.id === 'overview') {
    const featured = ['oc-desktop', 'codex', 'jev', 'computer-use', 'oc-live', 'oc-buddy', 'rustdesk', 'screenpipe'];
    const list = steps => '<dl class="components">' + steps.map(id => {
      const [name, detail] = component(id);
      return '<div><dt>' + esc(name) + '</dt><dd>' + esc(detail) + '</dd></div>';
    }).join('') + '</dl>';
    return '<main class="overview"><h2>' + esc(step.title) + '</h2>'
      + list(featured.filter(id => state.meta.steps.includes(id)))
      + '<details><summary>Other included tools</summary>' + list(state.meta.steps.filter(id => !featured.includes(id))) + '</details>'
      + '<footer class="pane-foot"><button id="mode-advanced" type="button">Custom install</button>'
      + '<button id="btn-next" class="primary" type="button">Continue</button></footer></main>';
  }

  const rail = '<nav class="rail" aria-label="Install steps">' + WIZARD.map((w, i) => {
    const ok = stepDone(w.id);
    return '<button type="button" class="step-tab' + (i === stepIdx ? ' active' : '') + '" data-step="' + i + '"' + (i === stepIdx ? ' aria-current="step"' : '') + (busy && !canReopen(w.id) ? ' disabled' : '') + '>'
      + '<span>' + (i + 1) + '. ' + esc(w.nav) + '</span>'
      + (ok ? '<span class="step-mark" aria-label="ready">&#10003;</span>' : '') + '</button>';
  }).join('') + '</nav>';

  let body = '';
  if (step.id === 'github') {
    body = '<div class="status-line' + (a.github.loggedIn ? ' ready' : '') + '">'
      + esc(a.github.loggedIn ? ('Signed in as @' + a.github.account) : (a.github.installed ? 'Not signed in' : 'GitHub CLI (gh) not installed'))
      + '</div><div class="row">' + loginButton('github', a.github.loggedIn ? 'Re-authenticate' : 'Sign in to GitHub',
        busy || !a.github.installed, a.github.loggedIn ? '' : 'primary') + '</div>'
      + renderAuthJob(state.job, 'login:github');
  } else if (step.id === 'claude' || step.id === 'codex' || step.id === 'antigravity') {
    body = renderAccount(step.id, a[step.id], busy);
  } else if (step.id === 'keys') {
    const modelKeys = new Set(API_PROVIDERS.map((provider) => provider.key));
    body = '<p class="muted">OpenCode uses each API provider’s billing.</p>'
      + '<div class="opt-grid">' + API_PROVIDERS.map((provider) => renderKeyField(keyInfo(provider.key))).join('') + '</div>'
      + '<details><summary>Tool keys and bulk import</summary><div class="opt-grid">'
      + state.keys.filter((key) => !modelKeys.has(key.name)).map(renderKeyField).join('')
      + '<label class="field-label" for="bulk-keys">Bitwarden note or .env block</label>'
      + '<textarea id="bulk-keys" placeholder="OPENAI_API_KEY=...">' + esc(bulkDraft) + '</textarea>'
      + '<label class="chk"><input type="checkbox" id="bulk-replace"' + (bulkReplace ? ' checked' : '') + '> Overwrite existing keys</label>'
      + '</div></details>';
  } else {
    const job = state.job;
    if (outcome === 'complete') {
      body = (job.reopen ? '<p>Reopen OpenCode to load the changes.</p>' : '')
        + '<details><summary>Installation details</summary>' + renderProgressBlock(job) + '</details>';
    } else if (outcome !== 'idle') {
      body = renderProgressBlock(job);
      if (outcome === 'incomplete') {
        const names = unverifiedSteps().map(id => component(id)[0]).join(', ');
        body = '<div class="row">Could not verify ' + esc(names) + '<button type="button" id="btn-recheck">Refresh</button></div>' + body;
      }
    } else {
      const rows = [
        ['GitHub', a.github.loggedIn ? '@' + a.github.account : 'Not signed in', a.github.loggedIn],
        ['Claude subscription', accountStatus(a.claude), a.claude.subscription],
        ['Codex', accountStatus(a.codex), a.codex.subscription],
        ['Google account', accountStatus(a.antigravity), a.antigravity.subscription],
        ['OpenCode API providers', a.opencode.providers.join(', ') || 'No keys synced', a.opencode.ready],
        ['TypeSafe', keyInfo('TYPESAFE_API_KEY').set ? 'Key set' : 'Not set', keyInfo('TYPESAFE_API_KEY').set],
        ['Desktop control', component('computer-use')[0], true],
        ['Included', 'ScreenLive, OpenCode pet, RustDesk', true],
      ];
      body = '<div class="review-list">' + rows.map(([k, v, ok]) =>
        '<div class="review-row"><span class="review-k">' + esc(k) + '</span><span class="review-v' + (ok ? ' ready' : '') + '">' + esc(v) + '</span></div>'
      ).join('') + '</div>';
    }
    if (!busy && outcome !== 'complete') body += renderRulesPreview();
  }

  let leftFoot = stepIdx > 0 ? '<button type="button" id="btn-back"' + (busy ? ' disabled' : '') + '>Back</button>' : '<span></span>';
  let rightFoot = '';
  if (step.id === 'install') {
    if (outcome === 'complete') {
      rightFoot = '<button type="button" class="primary" id="btn-finish">Done</button>';
    } else if (busy) {
      rightFoot = '<button type="button" id="btn-cancel-job">Cancel</button>';
    } else {
      const action = outcome === 'idle' || state.job.label === 'Dry run' ? 'Install all' : 'Retry setup';
      rightFoot = '<button type="button" class="ghost" id="btn-dry">Dry run</button>'
        + '<button type="button" class="primary" id="btn-ok">' + action + '</button>';
    }
  } else if (step.id === 'keys') {
    rightFoot = '<button type="button" class="primary" id="btn-next"' + (busy ? ' disabled' : '') + '>Save and continue</button>';
  } else {
    const done = stepDone(step.id);
    rightFoot = '<button type="button" class="' + (done ? 'primary' : '') + '" id="btn-next"' + (busy ? ' disabled' : '') + '>' + (done ? 'Next' : 'Skip') + '</button>';
  }

  return '<div class="wizard">' + rail
    + '<main class="pane"><div class="pane-top">'
    + '<div class="sec-head"><h2 aria-live="polite">' + esc(title) + '</h2><span class="step-count">Step ' + (stepIdx + 1) + ' of ' + WIZARD.length + '</span></div>'
    + '<div class="stage">' + body + '</div></div>'
    + '<footer class="pane-foot">' + leftFoot + '<div class="row">' + rightFoot + '</div></footer></main></div>';
}

function renderAdvanced() {
  const a = state.agents, c = state.config, busy = Boolean(state.job?.running);
  if (!selectedSteps) selectedSteps = new Set(state.meta.steps);

  const accRows = [
    { id: 'github', name: 'GitHub', val: a.github.loggedIn ? ('@' + a.github.account) : (a.github.installed ? 'Not signed in' : 'gh not installed'), ready: a.github.loggedIn, btn: a.github.loggedIn ? 'Re-auth' : 'Sign in', dis: busy || !a.github.installed },
    ...[['claude', 'Claude subscription'], ['codex', 'Codex'], ['antigravity', 'Google account']].map(([id, name]) => ({
      id, name, val: accountStatus(a[id]), ready: a[id].subscription, btn: 'Sign in', dis: busy,
    })),
    { id: 'opencode', name: 'OpenCode API providers', val: a.opencode.providers.join(', ') || (a.opencode.keySet ? 'Key saved · sync pending' : 'No API keys'), ready: a.opencode.ready, btn: 'Sync', dis: busy || !a.opencode.keySet },
  ];

  const keyOrder = Object.keys(KEY_LABELS);
  const sortedKeys = [...state.keys].sort((x, y) => {
    const ix = keyOrder.indexOf(x.name), iy = keyOrder.indexOf(y.name);
    return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy);
  });

  const mcpParts = [
    c?.mcp?.codex?.length ? ('Codex: ' + c.mcp.codex.join(', ')) : 'Codex: none',
    c?.mcp?.antigravity?.length ? ('Antigravity: ' + c.mcp.antigravity.join(', ')) : 'Antigravity: none',
    c?.mcp?.opencode?.length ? ('OpenCode: ' + c.mcp.opencode.join(', ')) : 'OpenCode: none',
  ];
  const ruleHave = c ? [c.rules.codexMd && 'Codex AGENTS.md', c.rules.pressureTest && 'pressure-test', c.rules.geminiMd && 'GEMINI.md', c.rules.agentsMd && 'OpenCode AGENTS.md'].filter(Boolean) : [];
  const hookParts = c ? [c.hooks.active.length ? c.hooks.active.join(', ') : 'none', c.hooks.lintRules && (c.hooks.lintRules + ' lint rules')].filter(Boolean) : [];
  const permParts = c ? ['Codex: ' + (c.permissions.codex || 'default'), 'Antigravity: ' + (c.permissions.antigravity || 'default'), 'OpenCode: ' + (c.permissions.opencode || 'default') + (state.desktop.approval ? ', ask for desktop' : '')] : [];
  const cfgRows = [
    { name: 'MCP servers', text: mcpParts.join(' · '), ready: Boolean(c?.mcp?.codex?.includes('jev') && c?.mcp?.antigravity?.includes('jev')), steps: 'mcp,agent-mcp' },
    { name: 'Rules', text: ruleHave.length ? ruleHave.join(', ') : 'Not synced', ready: ruleHave.length === 4, steps: 'codex-files,rules' },
    { name: 'Hooks and routing', text: hookParts.length ? hookParts.join(' · ') + ' · See lint-check for live verification' : 'None', ready: Boolean(c?.hooks?.ready), steps: 'codex-files,routing,lint-check' },
    { name: 'Permissions', text: permParts.join(' · '), ready: c?.permissions?.antigravity === 'always-proceed' && c?.permissions?.opencode === 'allow', steps: 'permissions' },
  ];

  let h = '<main class="adv">' + renderAuthJob(state.job, '');

  h += '<section class="adv-sec"><div class="sec-head"><h2>Custom install</h2>'
    + '<div class="row">'
    + '<button type="button" class="ghost" id="btn-sel-all"' + (busy ? ' disabled' : '') + '>All</button>'
    + '<button type="button" class="ghost" id="btn-sel-none"' + (busy ? ' disabled' : '') + '>None</button>'
    + '<button type="button" class="ghost" id="btn-adv-dry"' + (busy ? ' disabled' : '') + '>Dry run</button>'
    + (busy ? '<button type="button" id="btn-cancel-job">Cancel</button>' : '<button type="button" class="primary" id="btn-adv-run">Install selected</button>')
    + '</div></div>'
    + renderProgressBlock(state.job)
    + '<div class="step-checks">' + state.meta.steps.map(id => {
      const [name, detail] = component(id);
      return '<label class="chk"><input type="checkbox" data-step-chk="' + esc(id) + '"' + (selectedSteps.has(id) ? ' checked' : '')
        + (busy ? ' disabled' : '') + '><span>' + esc(name) + '<small>' + esc(detail) + '</small></span></label>';
    }).join('') + '</div></section>';

  h += '<section class="adv-sec"><div class="sec-head"><h2>Local accounts</h2></div>'
    + '<div class="list">' + accRows.map((r) =>
      '<div class="item"><span class="item-label">' + esc(r.name) + '</span>'
      + '<span class="item-val' + (r.ready ? ' ready' : '') + '">' + esc(r.val) + '</span>'
      + (r.id === 'antigravity' && !a.antigravity.installed ? installGuide(r.id) : loginButton(r.id, r.btn, r.dis)) + '</div>'
    ).join('') + '</div>'
    + '<div class="row">' + installGuide('opencode') + '</div>'
    + '</section><section class="adv-sec"><div class="sec-head"><h2>Desktop</h2></div>'
    + '<button type="button" data-desktop>OpenCode setup</button>'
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

  return h + '</main>';
}

function render() {
  if (!state) return;
  $('mode-guided').hidden = mode === 'guided';
  $('mode-desktop').hidden = mode === 'desktop' || !state.desktop.installed;
  $('btn-open-desktop').hidden = !state.desktop.installed;
  for (const id of ['mode-guided', 'mode-desktop', 'btn-open-desktop']) $(id).disabled = Boolean(state.job?.running);
  $('app-body').innerHTML = mode === 'desktop' ? renderDesktop() : mode === 'guided' ? renderGuided() : renderAdvanced();
  $('btn-quit').hidden = Boolean($('btn-finish'));
  bindDynamic();
  if ((mode === 'desktop' || state.job?.kind === 'setup') && state.desktop.offerChatGPT && !offeredChatGPT && !state.job?.running && !state.job?.cancelled
      && state.job?.label !== 'Dry run' && !$('phone-code').open) {
    offeredChatGPT = true;
    $('chatgpt-offer').showModal();
  }
}

$('chatgpt-offer').onclose = () => {
  if ($('chatgpt-offer').returnValue !== 'connect') return;
  $('mode-desktop').click();
  api('/api/login', { agent: 'opencode-chatgpt' }).catch(err => toast(err.message));
};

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
  if (r.opencodePending) bits.push('Keys saved. Check existing OpenCode settings before syncing.');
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
  if ($('btn-finish')) $('btn-finish').onclick = () => $('btn-quit').click();
  if ($('mode-advanced')) $('mode-advanced').onclick = () => { captureInputs(); mode = 'advanced'; render(); };
  if ($('btn-recheck')) $('btn-recheck').onclick = async () => {
    $('btn-recheck').disabled = true;
    try { const s = await api('/api/state'); captureInputs(); state = s; }
    catch (e) { toast(e.message); }
    render();
  };
  if ($('btn-save-jev')) $('btn-save-jev').onclick = async () => {
    captureInputs();
    const key = drafts.TYPESAFE_API_KEY?.trim();
    if (!key) return toast('Paste your TypeSafe key first.');
    try {
      const saved = await api('/api/keys', { keys: { TYPESAFE_API_KEY: key } });
      state = saved.state;
      delete drafts.TYPESAFE_API_KEY;
      render();
      toast(keyInfo('TYPESAFE_API_KEY').set ? 'TypeSafe key saved' : 'Check your TypeSafe key');
    } catch (e) { toast(e.message); }
  };
  if ($('btn-back')) $('btn-back').onclick = () => { captureInputs(); stepIdx = Math.max(0, stepIdx - 1); render(); };
  if ($('btn-next')) $('btn-next').onclick = async () => {
    try {
      if (WIZARD[stepIdx].id === 'keys') {
        const res = await saveCurrentKeys();
        if (!res.ok) { render(); return; }
      }
      stepIdx = Math.min(WIZARD.length - 1, stepIdx + 1);
      render();
    } catch (e) { toast(e.message); }
  };
  if ($('btn-ok')) $('btn-ok').onclick = () => api('/api/setup', { dry: false }).catch((e) => toast(e.message));
  if ($('btn-dry')) $('btn-dry').onclick = () => api('/api/setup', { dry: true }).catch((e) => toast(e.message));
  if ($('btn-adv-save')) $('btn-adv-save').onclick = async () => {
    try {
      const res = await saveCurrentKeys();
      if (res.empty) toast('Paste a key first.');
      render();
    } catch (e) { toast(e.message); }
  };
  for (const id of ['btn-sel-all', 'btn-sel-none']) {
    if ($(id)) $(id).onclick = () => {
      for (const input of document.querySelectorAll('input[data-step-chk]')) input.checked = id === 'btn-sel-all';
      captureInputs();
    };
  }
  if ($('btn-adv-run')) $('btn-adv-run').onclick = () => runAdvancedSetup(false);
  if ($('btn-adv-dry')) $('btn-adv-dry').onclick = () => runAdvancedSetup(true);
  if ($('btn-cancel-job')) $('btn-cancel-job').onclick = () => api('/api/job/cancel', {}).catch((e) => toast(e.message));
  if ($('btn-copy-code')) $('btn-copy-code').onclick = () => navigator.clipboard?.writeText(state.job.deviceCode).then(() => toast('Code copied'));
  if ($('btn-send-code')) $('btn-send-code').onclick = () => {
    const v = $('job-code-input').value.trim();
    if (v) api('/api/job/input', { text: v }).then(() => { $('job-code-input').value = ''; }).catch((e) => toast(e.message));
  };
}

$('mode-desktop').onclick = () => { captureInputs(); mode = 'desktop'; render(); };
$('mode-guided').onclick = () => { captureInputs(); mode = 'guided'; render(); };
$('btn-open-desktop').onclick = () => api('/api/open-desktop', {}).then(() => toast('Opening OpenCode…')).catch((e) => toast(e.message));
$('btn-quit').onclick = async () => {
  const complete = Boolean($('btn-finish'));
  try { await api('/api/quit', {}); } catch {}
  es.close();
  document.body.innerHTML = '<div class="shell-wrap"><div class="window"><div class="adv"><p>'
    + (complete ? 'Setup complete. You can close this window.' : 'Installer stopped.') + '</p></div></div></div>';
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input[data-key]')) {
    e.preventDefault();
    if (mode === 'desktop' && $('btn-save-jev')) $('btn-save-jev').click();
    else if (mode === 'guided' && $('btn-next')) $('btn-next').click();
    else if (mode === 'advanced' && $('btn-adv-save')) $('btn-adv-save').click();
  }
});

let pairTimer;
$('phone-code').onclose = () => { clearTimeout(pairTimer); $('pair-grid').width = 0; };
async function changeRemote(button) {
  const action = button.dataset.remote;
  button.disabled = true;
  try {
    const { grid } = await api('/api/remote', { action });
    if (grid) {
      const canvas = $('pair-grid');
      const scale = Math.max(3, Math.floor(300 / (grid.length + 8)));
      canvas.width = canvas.height = scale * (grid.length + 8);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'black';
      grid.forEach((row, y) => row.forEach((dark, x) => {
        if (dark) ctx.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
      }));
      $('phone-code').showModal();
      pairTimer = setTimeout(() => $('phone-code').close(), 60000);
    }
    state = await api('/api/state');
    captureInputs();
    render();
  } finally { button.disabled = false; }
}

document.addEventListener('click', (e) => {
  const control = e.target.closest('button[data-window]');
  if (control) { window.chrome?.webview?.postMessage(control.dataset.window); return; }
  const remote = e.target.closest('button[data-remote]');
  if (remote) { changeRemote(remote).catch(err => toast(err.message)); return; }
  if (e.target.closest('#open-agy')) {
    api('/api/open-agy', {}).catch(err => toast(err.message));
    return;
  }
  if (e.target.closest('#btn-rustdesk')) {
    api('/api/open-rustdesk', {}).catch(err => toast(err.message));
    return;
  }
  // the installer window has its own empty profile, so sign-in pages go to the default browser, where the person is signed in
  const ext = e.target.closest('a[target="_blank"]');
  if (ext) { e.preventDefault(); api('/api/open-url', { url: ext.href }).catch((err) => toast(err.message)); return; }
  if (e.target.closest('button[data-desktop]')) return $('mode-desktop').click();
  const tab = e.target.closest('button[data-step]');
  const login = e.target.closest('button[data-login]');
  const agent = tab ? WIZARD[Number(tab.dataset.step)].id : login?.dataset.login;
  if (agent && canReopen(agent)) {
    const { authUrl, id } = state.job;
    const request = authUrl ? api('/api/open-url', { url: authUrl }) : api('/api/job/retry-login', { id });
    request.catch(err => toast(err.message));
    return;
  }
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
  if (login) { api('/api/login', { agent: login.dataset.login }).catch((err) => toast(err.message)); return; }
  if (e.target.closest('#btn-peekaboo')) {
    api('/api/open-peekaboo', {}).catch((err) => toast(err.message));
    return;
  }
  const sync = e.target.closest('button[data-sync]');
  if (sync) api('/api/setup', { dry: false, only: sync.dataset.sync.split(',') }).catch((err) => toast(err.message));
});

async function loadInstaller() {
  $('btn-retry').hidden = true;
  $('boot-status').textContent = 'Checking installed tools…';
  try {
    const initial = await api('/api/state');
    if (state) return;
    if (!initial.meta?.steps?.length) throw new Error('Missing install steps');
    state = initial;
    render();
  } catch {
    if (state) return;
    $('boot-status').textContent = 'Could not load setup. Retry or reopen the installer.';
    $('btn-retry').hidden = false;
  }
}
$('btn-retry').onclick = loadInstaller;
loadInstaller();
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

export function createInstallerServer({ repo = REPO, home = HOME, envLookup = fromEnv, probe = null, desktopOnly = false, openUrl = openBrowser } = {}) {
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

  const ctx = { repo, home, envLookup, probe, openUrl, jobSnapshot: () => jobs.snapshot() };
  const jobs = createJobManager(ctx, broadcast);
  let port = 0;
  let savingKeys = false, remoteBusy = false;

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

      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        });
        return res.end(renderHtml(csrfToken, appClass(url.searchParams.get('app')), desktopOnly));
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
        if ((savingKeys || remoteBusy) && ['/api/keys', '/api/setup', '/api/login'].includes(url.pathname)) {
          return json(res, 409, { error: 'Wait for setup to finish.' });
        }

        if (url.pathname === '/api/keys') {
          if (jobs.snapshot()?.running) return json(res, 409, { error: 'Wait for the current setup job before saving keys.' });
          savingKeys = true;
          try {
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
                .filter(([k, v]) => {
                  if (/^[\x21-\x7e]+$/.test(v.trim())) return true;
                  bad.add(k);
                  return false;
                })
                .map(([k, v]) => `${k}=${v.trim()}`);
              if (lines.length) merge(importKeys(lines.join('\n'), { replace: true, repo: ctx.repo }));
            }
            const modelKeys = [...added, ...same].filter((name) => OPENCODE_KEYS.has(name));
            let opencodeSynced = false, opencodePending = false;
            if (!ctx.probe && modelKeys.length) {
              const r = await probeCli(process.execPath, [join(ctx.repo, 'setup.mjs'), '--only', 'opencode'], 60000);
              const configured = configuredOpenCodeApiProviders(opencodeConfig(ctx.home), ctx.repo);
              const synced = new Set(configured.map((id) => OPENCODE_API_PROVIDERS[id].key));
              opencodeSynced = r.ok && !/^needs\s+opencode\b/m.test(r.stdout) && modelKeys.every((name) => synced.has(name));
              opencodePending = !opencodeSynced;
              if (r.ok && configured.length && !ctx.probe) await reloadIfRunning();
            }
            const state = await inspectSystem(ctx);
            broadcast('state', state);
            return json(res, 200, { added: [...added], same: [...same], kept: [...kept], bad: [...bad], opencodeSynced, opencodePending, state });
          } finally { savingKeys = false; }
        }

        if (url.pathname === '/api/setup') {
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              ('only' in body && (!Array.isArray(body.only) || !body.only.length)) || ('skip' in body && !Array.isArray(body.skip))) {
            return json(res, 400, { error: 'Invalid setup selection' });
          }
          const r = jobs.runSetup({ dry: Boolean(body.dry), only: body.only, skip: body.skip });
          return json(res, r.ok ? 202 : r.error.startsWith('Already') ? 409 : 400, r);
        }
        if (url.pathname === '/api/job/retry-login') {
          if (!jobs.retryLogin(body.id)) return json(res, 409, { error: 'Sign-in changed. Try again.' });
          return json(res, 202, { ok: true });
        }
        if (url.pathname === '/api/login') {
          const r = jobs.runLogin(String(body.agent ?? ''));
          return json(res, r.ok ? 202 : (r.error?.startsWith('Already') ? 409 : 400), r);
        }
        if (url.pathname === '/api/open-url') {
          const target = String(body.url ?? '');
          if (!isHttpsUrl(target)) return json(res, 400, { error: 'Only https links open' });
          const ok = await openUrl(target);
          return json(res, ok === false ? 500 : 200, ok === false ? { error: 'Could not open default browser' } : { ok: true });
        }
        if (url.pathname === '/api/remote') {
          if (ctx.probe || !['pair', 'off', 'rustdesk'].includes(body.action) || Object.keys(body).length !== 1)
            return json(res, 400, { error: 'Invalid remote action.' });
          if (remoteBusy || savingKeys || jobs.snapshot()?.running) return json(res, 409, { error: 'Setup in progress.' });
          remoteBusy = true;
          try { return json(res, 200, await remoteAction(body.action, probeCli, findTailscale(), findOpenCode())); }
          catch (e) { return json(res, 400, { error: e.message }); }
          finally { remoteBusy = false; }
        }
        if (url.pathname === '/api/open-agy') {
          const bin = !ctx.probe && process.platform === 'darwin' && findAgy();
          if (!bin || !antigravityUsesAccount(ctx.home)) return json(res, 400, { error: 'Check Antigravity sign-in.' });
          const { ok } = await probeCli('/usr/bin/open', ['-a', 'Terminal', bin]);
          return json(res, ok ? 200 : 400, ok ? { ok } : { error: 'Run agy in Terminal.' });
        }
        if (url.pathname === '/api/open-rustdesk') {
          const r = await launchDesktop(ctx.probe ? null : findRustDesk());
          return json(res, r.ok ? 200 : 400, r);
        }
        if (url.pathname === '/api/open-desktop' || url.pathname === '/api/open-peekaboo') {
          const app = url.pathname === '/api/open-desktop' ? desktopExecutable() : process.platform === 'darwin' && peekabooApp();
          const r = await launchDesktop(ctx.probe ? null : app);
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

  let closed;
  const stopped = new Promise((done) => { closed = done; });
  const close = () => new Promise((done) => {
    closed();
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
    stopped,
  };
}

// ---------- selftest ----------

async function selftest() {
  for (const windows of [false, true]) {
    const calls = [];
    const run = async argv => { calls.push(argv); return { ok: true }; };
    assert.ok(await installAgy(run, () => calls.length ? 'agy' : '', windows));
    assert.ok(calls[0].at(-1).includes('https://antigravity.google/cli/install.' + (windows ? 'ps1' : 'sh')));
    assert.deepEqual(calls[1], ['agy', '--version']);
    assert.equal(await installAgy(run, () => '', windows), false);
    assert.equal(await installAgy(async () => ({ ok: false }), () => 'agy', windows), false);
  }
  assert.ok(runningService('http://127.0.0.1:4096\n'));
  assert.ok(runningService('running'));
  assert.ok(!runningService('stopped'));
  const auth = 'https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A4111%2Fauth%2Fcallback';
  assert.equal(chatGPTAuthorization('Open ' + auth), auth);
  assert.equal(chatGPTAuthorization(auth.replace('openai.com', 'openai.com.example.org')), '');
  assert.equal(chatGPTAuthorization(auth.replace('127.0.0.1', 'example.com')), '');
  assert.equal(chatGPTAuthorization('https://auth.openai.com/other'), '');
  assert.deepEqual(openBrowserArgv(auth, 'win32'), ['rundll32.exe', ['url.dll,FileProtocolHandler', auth]]);
  assert.deepEqual(openBrowserArgv(auth, 'darwin'), ['open', [auth]]);
  assert.deepEqual(openBrowserArgv(auth, 'linux'), ['xdg-open', [auth]]);
  assert.ok(isHttpsUrl(auth) && !isHttpsUrl('http://example.com') && !isHttpsUrl('https://example.com/a b'));
  {
    const autoOpened = [];
    const job = { cancelled: false, authUrl: '' };
    assert.equal(recordAuthUrl(job, 'http://example.com', (u) => autoOpened.push(u)), false);
    assert.equal(recordAuthUrl({ cancelled: true, authUrl: '' }, auth, (u) => autoOpened.push(u)), false);
    assert.equal(recordAuthUrl(job, auth, (u) => autoOpened.push(u)), true);
    assert.equal(recordAuthUrl(job, 'https://example.com/second', (u) => autoOpened.push(u)), false);
    assert.equal(job.authUrl, auth);
    assert.deepEqual(autoOpened, [auth]);
    assert.equal(recordAuthUrl({ cancelled: false, authUrl: '' }, auth, () => Promise.reject(new Error('fail'))), true);
  }
  assert.equal(extractAuthUrl('\x1b[1mOpen https://github.com/login/device.\x1b[0m'), 'https://github.com/login/device');
  assert.equal(extractAuthUrl('no link here'), '');
  assert.equal(extractDeviceCode('! One-time code (4990-2DC4) copied to clipboard'), '4990-2DC4');
  assert.equal(extractDeviceCode('   \x1b[34mABCD-EFGHI\x1b[0m'), 'ABCD-EFGHI');
  assert.equal(extractDeviceCode('none'), '');
  assert.deepEqual(parseCodexAuth('Logged in using ChatGPT', '', true), { loggedIn: true, method: 'ChatGPT' });
  assert.deepEqual(parseCodexAuth('', 'Logged in using an API key - sk-example', true), { loggedIn: true, method: 'API key' });
  assert.deepEqual(parseCodexAuth('', 'API key configured - sk-example', true), { loggedIn: true, method: 'API key' });
  assert.deepEqual(parseCodexAuth('', 'Not logged in', false), { loggedIn: false, method: '' });
  assert.deepEqual(opencodeModels({ ok: true, stdout: 'anthropic/claude-sonnet\nopenrouter/anthropic/claude-sonnet\nopenai/model\nstatus text\n' }, ['anthropic', 'openrouter']),
    ['anthropic/claude-sonnet', 'openrouter/anthropic/claude-sonnet']);
  const missing = { ok: true, stdout: 'google/test' };
  assert.equal(await hasOpenAI('oc', { ok: true, stdout: 'openai/another-model' }), true);
  assert.equal(await hasOpenAI('oc', missing, async () => ({ ok: true, stdout: 'OpenAI   account    stored' })), true);
  assert.equal(await hasOpenAI('oc', missing, async () => ({ ok: false })), null);
  const disconnected = { installed: true, openAI: await hasOpenAI('oc', missing, async () => missing) };
  const signedIn = { subscription: true };
  assert.ok(offerChatGPT(signedIn, disconnected));
  assert.ok(!offerChatGPT({ subscription: false }, disconnected));
  for (const openAI of [true, null]) assert.ok(!offerChatGPT(signedIn, { ...disconnected, openAI }));
  assert.ok(!offerChatGPT(signedIn, disconnected, {}, true));
  assert.ok(!offerChatGPT(signedIn, disconnected, { providers: { openai: {} } }));
  assert.ok(offerChatGPT(signedIn, disconnected, { providers: { openai: { models: { 'gpt-6-luna': { disabled: true } } } } }));
  assert.ok(offerChatGPT(signedIn, disconnected, { policies: [{ action: 'provider.use', resource: 'opencode', effect: 'deny' }] }));
  assert.ok(!offerChatGPT(signedIn, disconnected, { policies: [{ action: 'provider.use', resource: 'openai', effect: 'deny' }] }));
  assert.ok(!offerChatGPT(signedIn, disconnected, { policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }] }));
  assert.ok(!offerChatGPT(signedIn, disconnected, { disabled_providers: ['openai'] }));
  const claude = { loggedIn: true, method: 'Claude' };
  assert.ok(claudeUsesSubscription(claude, {}));
  assert.ok(!claudeUsesSubscription(claude, { ANTHROPIC_API_KEY: 'test' }));
  assert.ok(!claudeUsesSubscription(claude, { CLAUDE_CODE_USE_VERTEX: 'true' }));
  assert.ok(!claudeUsesSubscription({ loggedIn: true, method: 'API key' }, {}));
  assert.ok(!codexUsesSubscription('/user', { CODEX_API_KEY: 'test' }));
  assert.ok(!codexUsesSubscription('/user', { CODEX_CONFIG: '{"model_provider":"custom"}' }));
  assert.ok(!antigravityUsesAccount('/user', { AGY_AUTH_METHOD: 'gemini-api-key' }));
  assert.deepEqual(parseCodexMcp('[{"name":"jev","enabled":true},{"name":"other","enabled":false}]'), ['jev']);
  assert.deepEqual(parseCodexMcp('invalid'), []);
  assert.deepEqual(parseAgyAuth('Signed in as u@g.com (Google OAuth).\n', '', true), { loggedIn: true, account: 'u@g.com' });
  assert.equal(parseAgyAuth('Not signed in', '', true).loggedIn, false);
  assert.deepEqual(parseGhAuth('', '  ✓ Logged in to github.com account octo (keyring)\n', true), { loggedIn: true, account: 'octo' });
  assert.deepEqual(parseGhAuth('Logged in to github.com as octo', '', true), { loggedIn: true, account: 'octo' });
  assert.deepEqual(parseSetupLine('done    oc-desktop installed app'), { status: 'done', step: 'oc-desktop', message: 'installed app' });
  assert.equal(parseSetupLine('   continuation line'), null);
  assert.equal(isValidHost('127.0.0.1:4321', 4321), true);
  assert.equal(isValidHost('evil.example:4321', 4321), false);
  assert.equal(isValidOrigin('http://127.0.0.1:4321', 4321), true);
  assert.equal(isValidOrigin('https://evil.example', 4321), false);
  assert.deepEqual(parseCookies('a=1; mt_sess=xyz'), { a: '1', mt_sess: 'xyz' });
  const { Script } = await import('node:vm');
  assert.doesNotThrow(() => new Script(renderHtml('fake-token', '').match(/<script>([\s\S]+)<\/script>/)[1]));

  assert.equal(desktopArgv(''), null);
  const app = '/Applications/OpenCode.app';
  assert.deepEqual(desktopArgv(app, 'darwin'), ['open', [app]]);
  for (const [plat, exe] of [['linux', '/opt/opencode-desktop'], ['win32', 'C:/Program Files/opencode-desktop.exe']]) {
    assert.deepEqual(desktopArgv(exe, plat), [exe, []]);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'inst-gui-'));
  try {
    // full HTTP security & key-save roundtrip against isolated temp repo
    const fakeRepo = join(tmp, 'repo'), fakeHome = join(tmp, 'home');
    mkdirSync(fakeHome, { recursive: true });
    for (const d of DIRS) {
      mkdirSync(join(fakeRepo, d), { recursive: true });
      copyFileSync(join(REPO, d, '.env.example'), join(fakeRepo, d, '.env.example'));
    }
    const fakeApp = join(fakeHome, '.local/bin', 'desktop');
    const openedUrls = [];
    let openResult = true;
    const srv = createInstallerServer({
      repo: fakeRepo, home: fakeHome, envLookup: () => '', probe: { desktopInstalled: () => existsSync(fakeApp) },
      openUrl: async (target) => { openedUrls.push(target); return openResult; },
    });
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

      assert.equal(appClass('1'), 'app');
      assert.equal(appClass('win'), 'app native frameless');
      assert.equal(appClass('x"><script>'), '');
      assert.equal(appClass('constructor'), '');
      assert.ok((await (await fetch(`${base}/?app=1`, { headers: { Cookie: cookie } })).text()).includes('<html lang="en" class="app">'));

      // HTML page contains CSRF token
      const html = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
      const csrf = html.match(/<meta name="csrf" content="([0-9a-f]+)">/)?.[1];
      assert.ok(csrf && csrf.length >= 32);

      // POST without CSRF or with bad Origin rejected
      assert.equal((await fetch(`${base}/api/keys`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
      assert.equal((await fetch(`${base}/api/keys`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

      const post = (path, body) => fetch(base + path, {
        method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.ok(html.includes('data-sync="oc-live"'));
      assert.ok(html.includes('Launch OpenCode') && html.includes('iPhone setup') && html.includes('Set up OpenCode') && html.includes('oc-desktop,opencode,oc-jev,computer-use'));
      assert.ok(html.includes('mode-desktop') && html.includes('Sign in with ChatGPT'));
      assert.ok(html.includes("let mode = 'guided'") && html.includes('Custom install'));
      assert.ok(renderHtml('test', '', true).includes("let mode = 'desktop'"));
      assert.equal((await post('/api/login', { agent: 'opencode-chatgpt', exe: '/untrusted' })).status, 400);
      assert.equal((await post('/api/open-desktop', { exe: '/untrusted' })).status, 400);
      assert.equal((await post('/api/setup', { only: ['removed-step'] })).status, 400);
      assert.equal((await post('/api/setup', { only: [] })).status, 400);
      assert.equal((await post('/api/setup', { skip: GUI_STEPS })).status, 400);
      assert.equal((await post('/api/remote', { action: 'pair', url: 'http://evil.example' })).status, 400);
      assert.equal((await post('/api/open-agy', { exe: '/untrusted' })).status, 400);
      assert.equal((await post('/api/open-rustdesk', { exe: '/untrusted' })).status, 400);
      const initial = await (await fetch(base + '/api/state', { headers: { Cookie: cookie } })).json();
      assert.deepEqual(initial.meta.steps, [...STEPS, 'oc-live', 'oc-buddy', 'rustdesk']);
      // Render the actual wizard with no network calls or installed applications.
      let click, request;
      const page = new Script(html.match(/<script>([\s\S]+)<\/script>/)[1] + `
        (input, step = 'install') => {
          stepIdx = WIZARD.findIndex(w => w.id === step);
          state = input;
          return renderGuided();
        }
      `).runInNewContext({
        document: { getElementById: () => ({}), querySelector: () => ({}), addEventListener(type, fn) { if (type === 'click') click = fn; } },
        fetch: (path, opts) => { if (opts.body) request = [path, JSON.parse(opts.body)]; return new Promise(() => {}); },
        EventSource: class { addEventListener() {} },
      });
      const press = (key, value) => click({ target: { closest: selector =>
        selector === 'button[data-' + key + ']' ? { dataset: { [key]: value } } : null } });
      assert.match(page(initial, 'antigravity'), /data-login="install-agy">Install Antigravity CLI/);
      press('login', 'install-agy');
      assert.deepEqual(request, ['/api/login', { agent: 'install-agy' }]);
      for (const agent of ['codex', 'claude', 'github', 'antigravity']) {
        const job = { id: 7, running: true, authenticating: true, kind: 'login:' + agent, authUrl: auth };
        const agents = { ...initial.agents, [agent]: { ...initial.agents[agent], installed: true } };
        const view = page({ ...initial, agents, job }, agent);
        assert.match(view, /Reopen sign-in page/);
        press('login', agent);
        assert.deepEqual(request, ['/api/open-url', { url: auth }]);
        request = null;
        press('step', view.match(/data-step="(\d+)" aria-current="step">/)[1]);
        assert.deepEqual(request, ['/api/open-url', { url: auth }]);
        job.authUrl = '';
        assert.match(page({ ...initial, agents, job }, agent), /Restart sign-in/);
        press('login', agent);
        assert.deepEqual(request, ['/api/job/retry-login', { id: 7 }]);
      }
      assert.equal((await post('/api/job/retry-login', { id: 7 })).status, 409);
      const ready = { installed: true, plugin: true, control: 'Peekaboo', approval: true, live: true, buddy: true, rust: true };
      const results = GUI_STEPS.map(step => ({ step, status: 'ok' }));
      const finish = (job, desktop = ready) => page({ ...initial, desktop, job: {
        kind: 'setup', label: 'Installing', totalSteps: results.length, steps: results, ok: true, ...job,
      } });
      assert.match(finish(), /Setup complete[\s\S]*Installation details[\s\S]*id="btn-finish">Done/);
      assert.doesNotMatch(finish(), /id="btn-ok"|Run full setup/);
      assert.match(finish({ label: 'Dry run' }), /Dry run complete[\s\S]*Install all/);
      assert.match(finish({ label: 'Dry run', ok: false }), /Dry run failed/);
      assert.match(finish({ running: true }), /btn-cancel-job/);
      assert.match(finish({ cancelled: true, ok: false }), /Setup cancelled/);
      assert.match(finish({ ok: false }), /Setup failed[\s\S]*Retry setup/);
      assert.match(finish({ steps: results.slice(1) }), /Setup incomplete/);
      assert.match(finish({}, { ...ready, approval: false }), /Setup incomplete/);
      assert.match(finish({ steps: [...results.slice(1), { step: 'codex', status: 'needs' }] }), /Setup needs attention/);
      assert.doesNotMatch(finish({ totalSteps: 1 }), /Setup complete/);
      // Exercise the same child command as the real installer without touching the host.
      writeFileSync(join(fakeRepo, 'setup.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));");
      const checkSetup = async (request, steps) => {
        assert.equal((await post('/api/setup', request)).status, 202);
        for (let i = 0; i < 200 && srv.busy(); i++) await new Promise(resolve => setTimeout(resolve, 25));
        const { job } = await (await fetch(base + '/api/state', { headers: { Cookie: cookie } })).json();
        assert.ok(job.ok && !job.running);
        assert.equal(job.totalSteps, steps.length);
        assert.deepEqual(JSON.parse(readFileSync(join(fakeRepo, 'args.json'), 'utf8')),
          [...(request.dry ? ['--dry-run'] : []), '--only', steps.join(',')]);
      };
      await checkSetup({ dry: true }, initial.meta.steps);
      await checkSetup({ dry: false }, initial.meta.steps);
      await checkSetup({ only: ['computer-use', 'oc-buddy'] }, ['computer-use', 'oc-buddy']);
      await checkSetup({ skip: ['rustdesk'] }, initial.meta.steps.filter(id => id !== 'rustdesk'));
      assert.deepEqual(initial.desktop, { installed: false, peekaboo: false, control: '', approval: false, plugin: false, sol: null, openAI: null, offerChatGPT: false,
        live: false, buddy: false, tailscale: false, rust: false, phone: false, restricted: false, geminiApi: false, geminiPlan: false });
      assert.equal((await post('/api/open-peekaboo', { exe: '/untrusted' })).status, 400);
      mkdirSync(join(fakeHome, '.local/bin'), { recursive: true });
      writeFileSync(fakeApp, '', { mode: 0o755 });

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
      assert.deepEqual(saved.state.desktop, { ...initial.desktop, installed: true });
      assert.deepEqual(saved.state.summary, { localReady: 0, total: 4 });
      assert.deepEqual(saved.added.sort(), ['OPENUNCENSORED_API_KEY', 'TYPESAFE_API_KEY']);
      assert.deepEqual(saved.bad, ['OPENAI_API_KEY']);
      assert.equal(parseEnv(readFileSync(join(fakeRepo, 'jev-routing/.env'), 'utf8')).TYPESAFE_API_KEY, 'ts-secret-123');
      if (!WIN) assert.equal(statSync(join(fakeRepo, 'jev-routing/.env')).mode & 0o777, 0o600);
      assert.equal(saved.state.keys.find((k) => k.name === 'TYPESAFE_API_KEY').set, true);
      assert.ok(Array.isArray(saved.state.config.mcp.codex) && typeof saved.state.config.hooks.lintRules === 'number');
      // only https links reach the default browser
      for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'http://x.example']) {
        assert.equal((await fetch(`${base}/api/open-url`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: bad }) })).status, 400);
      }
      assert.equal((await post('/api/open-url', { url: auth })).status, 200);
      assert.deepEqual(openedUrls, [auth]);
      openResult = false;
      assert.equal((await post('/api/open-url', { url: auth })).status, 500);
      assert.deepEqual(openedUrls, [auth, auth]);
    } finally { await srv.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  assert.deepEqual(
    buildConnectionSummary({ claude: { subscription: true }, codex: { loggedIn: true, method: 'API key' }, antigravity: { subscription: true }, opencode: { ready: false } }),
    { localReady: 2, total: 4 },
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
  } else if (args.length === 1 && args[0] === '--provider-status') {
    console.log(JSON.stringify(await providerStatus()));
  } else {
    if (disallowRoot(process.platform, process.getuid?.(), process.env)) {
      console.error('Run the installer as your normal user, not with sudo or as root.');
      process.exit(2);
    }
    const noOpen = args.includes('--no-open');
    const pi = args.indexOf('--port');
    const wantPort = pi >= 0 ? Number(args[pi + 1]) : 0;
    if (Number.isNaN(wantPort) || wantPort < 0 || wantPort > 65535) {
      console.error('usage: node installer/install-gui.mjs [--desktop] [--no-open] [--port N] | --selftest');
      process.exit(2);
    }
    const srv = createInstallerServer({ desktopOnly: args.includes('--desktop') });
    const { url } = await srv.listen(wantPort);
    console.log(`model-tools installer running at:\n  ${url}\nPress Ctrl-C or click Done in the page to stop.`);
    const stop = () => srv.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const native = () => openNativeWindow(`${url}&app=${WIN ? 'win' : 'native'}`);
    const tries = [native, openAppWindow];
    const openWindow = async () => {
      while (tries.length) {
        const open = tries.shift();
        const win = await Promise.resolve(open(url)).catch((e) => { console.error(`Installer window: ${e.message}`); });
        if (win) return watch(win, open === native);
      }
      openBrowser(url);
    };
    const watch = (win, isNative) => {
      const opened = Date.now();
      let quitting = false;
      if (isNative) srv.stopped.then(() => { quitting = true; win.kill(); });
      const retry = () => { win.removeAllListeners('exit'); openWindow(); };
      if (isNative) win.once('error', retry);
      win.on('exit', (code) => {
        if (quitting) return;
        if (isNative && code !== 0) return retry();
        // a quick exit is a failed start (try the next way) or a launch handed to a window already open with this profile
        if (!isNative && Date.now() - opened < 5000) return code ? openWindow() : undefined;
        if (!srv.busy()) return stop();
        console.log('Window closed; stopping once the running step ends.');
        const wait = setInterval(() => { if (!srv.busy()) { clearInterval(wait); stop(); } }, 2000);
      });
    };
    if (!noOpen) openWindow();
  }
}

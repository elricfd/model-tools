#!/usr/bin/env node
// node setup.mjs [--dry-run] [--only a,b] [--skip a,b]   |   node setup.mjs --selftest
// Idempotent setup for Windows, macOS and Linux. No dependencies. Never logs in, never asks for or prints a key,
// never starts a recording. One failed step does not stop the others; exit 1 if any failed.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import assert from 'node:assert';
import { VOICE } from './jev-routing/stances.mjs';
import { parseEnv } from './jev-routing/providers.mjs';
import { SKILLS_DIR } from './jev-routing/design.mjs';
import { OPENCODE_API_PROVIDERS, readKeys } from './installer/keys.mjs';

import { installHooks, selectHooks } from './jev-routing/install-hooks.mjs';
import { findCodex, MODELS } from './jev-routing/codex-bin.mjs';
export { findCodex };

const REPO = import.meta.dirname;
const HOME = homedir();
const WIN = process.platform === 'win32';
export const STEPS = ['codex', 'jev', 'env', 'screenpipe', 'scihub', 'mcp', 'deskfleet', 'tmux', 'screenlive', 'codex-files', 'rules', 'agent-mcp', 'opencode', 'permissions', 'design', 'routing', 'lint-check', 'update'];
const USAGE = `usage: node setup.mjs [--dry-run] [--only a,b] [--skip a,b] | --selftest\nsteps: ${STEPS.join(', ')}; "freefall" (voice and screen agent, pinned v0.3.0) run only when named in --only`;
const SP = { screenpipe: '0.4.60', mcp: '0.22.0', record: 'screenpipe record --disable-audio --disable-telemetry --retention-days 30 --retention-mode all' };
// each sha256 is the digest GitHub reports for the release asset
const DESKFLEET = { base: 'https://github.com/yet-another-ai/deskfleet/releases/download/v0.35.0/', files: {
  'win32-x64': ['deskfleet-0.35.0-win-x64.exe', '2500a59fae4b39741013146c0d07e9337bbc1e0100309a0e21c750ac48160f67'],
  'darwin-arm64': ['deskfleet-0.35.0-mac-arm64.zip', '06416dd052bf707df69c1be9c3b81900a3895c540fff9ceabd31e4b4958bb2b6'],
  'darwin-x64': ['deskfleet-0.35.0-mac-x64.zip', '2d72ff8a6c86c5c8a1e9fccd8efe3e97addaaefceabee978f5e4f0a8fe0236c5'],
  'linux-x64': ['deskfleet-0.35.0-linux-x86_64.AppImage', 'f7bd9f702602600a2bc20e276ccf776761769e96e5badf17fab42b67c18283c7'],
  'linux-arm64': ['deskfleet-0.35.0-linux-arm64.AppImage', '82caf030d643406abc687b967ec7298d6cd49abc1d7418d032a6a6c5adbf9562'],
} };
const PUBMED = 'https://pubmed.mcp.claude.com/mcp';
// Google's own Gmail MCP server; v1self is the variant without the send, reply and forward tools
const GMAIL = 'https://gmailmcp.googleapis.com/mcp/v1self';
const BLOCK = ['<!-- model-tools:start -->', '<!-- model-tools:end -->'];
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex');
const hookCmd = (...p) => `node "${join(...p).replace(/\\/g, '/')}"`;
const CODEX_ROUTE = {
  hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd(CODEX_HOME, 'hooks/no-coauthor.mjs') }] },
    // routing rules that must hold whatever the context has kept of AGENTS.md: model and effort on every Agent call, no jev_decide inside a subagent
    { matcher: 'Agent|spawn_agent|mcp__jev__jev_decide', hooks: [{ type: 'command', command: hookCmd(REPO, 'jev-routing/agent-guard.mjs') }] }],
    // codex also matches apply_patch through Edit and Write
    // semantic lint: substantial code, writing and UI edits go to Jev against jev-routing/lint*-rules.txt; runs from the repo so update.mjs keeps rules current
    PostToolUse: [{ matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: hookCmd(REPO, 'jev-routing/lint.mjs'), timeout: 30 }] },
      // stop gate: each edited file is noted here and checked when Codex stops (syntax, then its own --selftest), see jev-routing/gate.mjs
      { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: hookCmd(REPO, 'jev-routing/gate.mjs') }] }],
    Stop: [{ hooks: [{ type: 'command', command: hookCmd(REPO, 'jev-routing/gate.mjs'), timeout: 300 }] }],
    // one jev request for tier and design checks
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCmd(REPO, 'jev-routing/design.mjs'), timeout: 10 }] }] } };
// design skills for jev-routing/design.mjs, each at a commit whose skills/ was audited (scripts, hooks, instructions to the agent) before it was pinned here
const DESIGN = { 'taste-skill': ['https://github.com/Leonxlnx/taste-skill', '7de35f0ae302b709f3d3e402d637288bd0298632'] };
// freefall (voice and screen agent, github.com/walidboulanouar/freefall) at v0.3.0, source read at tag commit 8fc22dd
// each sha256 is the release's SHA256SUMS line and the digest GitHub reports for the asset; binaries are unsigned
const FREEFALL = { base: 'https://github.com/walidboulanouar/freefall/releases/download/v0.3.0/', files: {
  'win32-x64': ['Freefall-windows-x64.msi', '3d8e58fe9de50db96f83176f8855cac56ed002b3a0c885660820832f03c96da9'],
  'darwin-arm64': ['Freefall-macOS.dmg', '2a86c581c55e96d7a2e3fcbcff136808734fe26e5398c5364826ddaafe6a7a97'],
  'linux-x64': ['Freefall-linux-x86_64.AppImage', '40750bd353c954faa61611cdf4afc6e819dec972d1028a6199eb9b20e6834327'],
} };
const AGY_PERM = { agentMode: 'accept-edits', toolPermission: 'always-proceed', artifactReviewPolicy: 'always-proceed', allowNonWorkspaceAccess: true };
const OC_PERM = [{ action: '*', resource: '*', effect: 'allow' }];
const OU = { $schema: 'https://opencode.ai/config.json', providers: { openuncensored: { name: 'OpenUncensored', env: ['OPENUNCENSORED_API_KEY'], package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://api.openuncensored.com/v1', apiKey: `{file:${join(REPO, 'jev-routing/openuncensored.key').replace(/\\/g, '/')}}` }, models: {
  'deepseek-v4.1-flash-1214-uncensored': { name: 'DeepSeek V4.1 Flash 1214 Uncensored' }, 'kimi-k3.1-pro-uncensored': { name: 'Kimi K3.1 Pro Uncensored' }, 'ergo-uncensored': { name: 'Ergo Uncensored' } } } } };

// ---------- pure helpers (selftested) ----------

export function parseArgs(argv) {
  const o = { dry: false, only: null, skip: new Set(), selftest: false };
  // The updater that starts a fast-forward still passes the previous step name.
  const list = (v) => new Set(String(v ?? '').split(',').filter(Boolean).map((n) => n === 'claude-files' ? 'codex-files' : n));
  for (let i = 0; i < argv.length; i++) {
    const [k, eq] = argv[i].split(/=(.*)/s);
    const val = () => (eq !== undefined ? eq : argv[++i]);
    if (k === '--dry-run') o.dry = true;
    else if (k === '--selftest') o.selftest = true;
    else if (k === '--only') o.only = list(val());
    else if (k === '--skip') o.skip = list(val());
    else return { error: `unknown argument ${argv[i]}` };
  }
  // A previous updater can finish a full sync or a startup sync after pulling this revision.
  if (['codex-files,rules,permissions,routing,opencode,codeg-hub', 'opencode,codeg-hub'].includes([...(o.only ?? [])].join(','))) {
    o.only.delete('codeg-hub');
    o.only.add('update');
  }
  const bad = [...(o.only ?? []), ...o.skip].find((n) => ![...STEPS, 'freefall'].includes(n));
  return bad ? { error: `unknown step ${bad}` } : o;
}
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// .cmd: % must be doubled; a path cannot hold a quote on Windows
export const launcher = (plat, script) => plat === 'win32' ? `@node "${script.replace(/%/g, '%%')}" %*\r\n` : `#!/bin/sh\nexec node ${shq(script)} "$@"\n`;
function releaseAsset(release, plat, arch) {
  const f = release.files[`${plat}-${arch}`];
  return f ? { name: f[0], url: release.base + f[0], sha256: f[1] } : null;
}
export const deskfleetAsset = (plat, arch) => releaseAsset(DESKFLEET, plat, arch);
export const freefallAsset = (plat, arch) => releaseAsset(FREEFALL, plat, arch);
export const freefallToml = () => `# written once by model-tools setup.mjs (step freefall); setup never rewrites it
provider = "gemini:gemini-3.1-flash-lite"
# each risk check sends the current screen frame to api.typesafe.ai; "local" keeps the checks on this machine
decider = "jev"
`;
const norm = (p) => (WIN ? String(p).toLowerCase().replace(/\//g, '\\') : String(p));
export const same = (a, b) => norm(a) === norm(b);
// want: { kind: 'node'|'any', args: [...], env: {K: V} }. entry: the server as in codex mcp list --json, or undefined.
// ok = leave alone; add; replace = stale (re-register); hands-off = env we did not put there (may be keys), names only.
export function mcpDecision(entry, want) {
  if (!entry) return { act: 'add' };
  const extra = [...Object.keys(entry.env ?? {}).filter((k) => !(k in want.env)), ...(entry.env_vars ?? [])];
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
// our block in an agent rules file; text outside it is never touched. null = start marker without end.
export function putBlock(text, body) {
  const blk = `${BLOCK[0]}\n${body.trim()}\n${BLOCK[1]}`, a = text.indexOf(BLOCK[0]), b = text.indexOf(BLOCK[1], a);
  if (a >= 0) return b < 0 ? null : text.slice(0, a) + blk + text.slice(b + BLOCK[1].length);
  return text.trim() ? `${text.replace(/\s*$/, '')}\n\n${blk}\n` : `${blk}\n`;
}
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// add what is missing, never overwrite what is there
export function fill(to, from) {
  for (const [k, v] of Object.entries(from)) {
    if (!(k in to)) to[k] = structuredClone(v);
    else if (isObj(to[k]) && isObj(v)) fill(to[k], v);
  }
  return to;
}
// fill leaves a hooks list that is already there alone, so a hook CODEX_ROUTE gains later is appended here, told apart by its command
export function addHooks(doc, want) {
  for (const [event, entries] of Object.entries(want)) {
    const have = ((doc.hooks ??= {})[event] ??= []);
    for (const e of entries) {
      const existing = have.find((h) => h.hooks?.some((x) => x.command === e.hooks[0].command));
      if (!existing) have.push(structuredClone(e));
      else if (existing.matcher === 'Agent|mcp__jev__jev_decide' && existing.hooks.length === 1) existing.matcher = e.matcher;
    }
  }
  return doc;
}
// default auto-bypass permissions per agent, keeping explicit user choices intact
export function fillPermissions(doc, agent) {
  if (agent === 'antigravity') fill(doc, AGY_PERM);
  else if (agent === 'opencode' && !('permissions' in doc) && !('permission' in doc)) doc.permissions = structuredClone(OC_PERM);
  return [];
}
// put wants into doc at path; shape 'antigravity' or 'opencode' (a want with a url is a remote server); 'opencode' is {type:'local', command:[node, ...args]}, else {command, args}. Returns notes for entries left alone.
export function mergeServers(doc, path, wants, node, shape) {
  let at = doc;
  for (const k of path) { if (at[k] === undefined) at[k] = {}; if (!isObj(at[k])) throw new Error(`${path.join('.')} is not an object`); at = at[k]; }
  const notes = [];
  for (const w of wants) {
    if (w.url) { if (at[w.name] === undefined) at[w.name] = { antigravity: { serverUrl: w.url, ...w.extra }, opencode: { type: 'remote', url: w.url } }[shape]; continue; } // remote: any existing entry stays
    const e = at[w.name], c = e?.command;
    const cmd = w.cmd ?? node;
    const d = mcpDecision(shape === 'opencode' && e ? { type: e.type === 'local' ? 'stdio' : e.type, command: c?.[0], args: c?.slice(1), env: e.environment } : e, w);
    if (d.act === 'hands-off') notes.push(`${w.name}: has env ${d.vars.join(', ')} that setup did not put there; left alone`);
    else if (d.act !== 'ok') at[w.name] = shape === 'opencode' ? { type: 'local', command: [cmd, ...w.args] } : { command: cmd, args: w.args };
  }
  return notes;
}
export const opencodeDir = (env, home) => env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
// one text for Antigravity and OpenCode, from the Codex rules and voice; no slash commands or Codex-only toggles
export function buildRules(codexMd, voice) {
  codexMd = codexMd.replace(/\r\n/g, '\n');
  const sec = (n) => codexMd.split(/^(?=## )/m).find((x) => x.startsWith(`## ${n}\n`))?.trim().split('\n')
    .map((l) => l.split(/(?<=[.!?])\s+/).filter((t) => !/(^|\s)\/[a-z]/.test(t) && !/set_session_connector_enabled/.test(t)).join(' ')).filter(Boolean).join('\n');
  const routing = '## Routing tools\njev_decide (MCP server jev) picks one of the options you give it, from the text you send and nothing else; use it as the Jev section says.\njev_check (MCP server jev) runs writing (no-ai-slop), UI design (anti-slop) and code checks on demand (mode:"brief" before starting, mode:"check" before delivering) so those rulebooks stay out of memory.\nask_model and deliberate (MCP server council) put a self-contained question to another model; skip for trivial work, inline what it needs, and check its answer before acting on it.';
  return [sec('Jev'), routing, sec('Code'), sec('Terminals'), sec('Connectors'), sec('Agreement bias'), `## Voice\n${voice}`].filter(Boolean).join('\n\n');
}
const RANK = { failed: 0, needs: 1, done: 2, would: 2, skipped: 3, ok: 4 };
const worst = (rs) => rs.reduce((a, r) => (RANK[r[0]] < RANK[a[0]] ? r : a));
const merge = (rs) => [worst(rs)[0], rs.map((r) => r[1]).filter(Boolean).join('\n')];

// ---------- process helpers ----------

const direct = resolve(process.argv[1] || '').toLowerCase() === import.meta.filename.toLowerCase();
const o = direct ? parseArgs(process.argv.slice(2)) : { dry: false, only: null, skip: new Set(), selftest: false };
const DRY = !!o.dry;
const exeName = (n) => (WIN ? `${n}.exe` : n);
const pathDirs = () => (process.env.PATH ?? '').split(delimiter).filter(Boolean);
export const which = (n, extra = []) => [...pathDirs(), ...extra].map((d) => join(d, exeName(n))).find(existsSync);
// spawn without a shell; env additions only; never logs env
function run(argv, { env, cwd, timeout = 120000 } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout, cwd, env: env ? { ...process.env, ...env } : process.env, windowsHide: true, maxBuffer: 64 << 20 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { ok: r.status === 0 && !r.error, out, stdout: String(r.stdout ?? '').trim(), err: r.error?.code === 'ETIMEDOUT' ? 'timed out' : r.error?.message ?? (r.status !== 0 ? tail(out) : '') };
}
const tail = (s) => String(s).trim().split('\n').slice(-3).join(' | ').slice(0, 400);
// npm.cmd cannot be spawned without a shell, so run npm's own script with this node
export const NPM = (() => {
  const d = dirname(process.execPath);
  const cli = [join(d, 'node_modules/npm/bin/npm-cli.js'), join(d, '../lib/node_modules/npm/bin/npm-cli.js')].find(existsSync);
  return cli ? [process.execPath, cli] : [WIN ? 'npm.cmd' : 'npm'];
})();
const npm = (args, opt) => run([...NPM, ...args], opt);
let rootCache;
const npmRoot = () => (rootCache ??= (() => { const r = npm(['root', '-g'], { timeout: 30000 }); return r.ok ? r.stdout.split('\n').pop().trim() : ''; })());
export function findClaude() {
  const installed = which('claude', [join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  if (installed) return installed;
  const root = npmRoot();
  const binary = root && join(root, '@anthropic-ai/claude-code/bin/claude.exe');
  return binary && existsSync(binary) ? binary : undefined;
}
export function parseClaudeAuth(stdout, ok) {
  let status;
  try { status = JSON.parse(stdout); } catch {}
  if (!ok || status?.loggedIn !== true) return { loggedIn: false, method: '' };
  let method = '';
  if (status.authMethod === 'claude.ai') method = 'Claude';
  if (['api_key', 'api_key_helper'].includes(status.authMethod)) method = 'API key';
  return { loggedIn: true, method };
}
export function claudeAuth(bin = findClaude()) {
  const status = bin && run([bin, 'auth', 'status', '--json'], { timeout: 10000 });
  return parseClaudeAuth(status?.stdout, status?.ok);
}
function codexServers(bin) {
  const r = run([bin, 'mcp', 'list', '--json'], { timeout: 60000 });
  if (!r.ok) throw new Error('Cannot read Codex MCP configuration. Run codex mcp list to diagnose.');
  return Object.fromEntries(JSON.parse(r.stdout).map((s) => [s.name, s.transport]));
}
const venvPy = () => join(REPO, 'sci-hub-mcp-server', '.venv', WIN ? 'Scripts/python.exe' : 'bin/python');
const fileKey = (n) => { try { return parseEnv(readFileSync(join(REPO, 'jev-routing/.env'), 'utf8'))[n] || ''; } catch { return ''; } };
const keySet = (n) => !!(process.env[n] || fileKey(n) || (WIN && run(['reg', 'query', 'HKCU\\Environment', '/v', n], { timeout: 15000 }).ok));
// edit a JSON file in place: fn(doc) changes it and returns notes for what it left alone. not plain JSON = needs, untouched
function editJson(file, hint, fn) {
  let doc = {};
  try {
    const t = existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : '';
    if (t.trim()) doc = JSON.parse(t);
    if (!isObj(doc)) throw new Error('not an object');
  } catch { return ['needs', `${file} is not plain JSON (comments?); left alone, add by hand: ${hint}`]; }
  const before = JSON.stringify(doc);
  let notes;
  try { notes = fn(doc); } catch (e) { return ['needs', `${file}: ${e.message}; left alone, add by hand: ${hint}`]; }
  let r = ['ok', ''];
  if (JSON.stringify(doc) !== before) {
    if (!DRY) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`); }
    r = [DRY ? 'would' : 'done', `write ${file}`];
  }
  return notes.length ? merge([r, ['needs', notes.join('; ')]]) : r;
}
export const npmVer = (pkg) => { try { return JSON.parse(readFileSync(join(npmRoot(), pkg, 'package.json'), 'utf8')).version; } catch {} };

// ---------- steps: each returns [status, message] ----------

async function codex() {
  let bin = findCodex(), did = '';
  if (!bin) {
    if (DRY) return ['would', 'npm install -g @openai/codex'];
    const r = npm(['install', '-g', '@openai/codex'], { timeout: 300000 });
    if (!r.ok) return ['failed', `npm install -g @openai/codex: ${r.err}`];
    rootCache = undefined;
    if (!(bin = findCodex())) return ['failed', 'installed, but codex is not on PATH; open a new terminal'];
    did = 'installed; ';
  }
  const v = run([bin, '--version'], { timeout: 30000 }).stdout.split(/\s+/).at(-1);
  const latest = npm(['view', '@openai/codex', 'version'], { timeout: 30000 });
  const upd = latest.ok && v && newer(latest.stdout, v) ? `; update available ${latest.stdout}: npm install -g @openai/codex@latest` : '';
  const loggedIn = run([bin, 'login', 'status'], { timeout: 30000 }).ok;
  return loggedIn ? [did ? 'done' : 'ok', `${did}codex ${v}${upd}`] : ['needs', `${did}codex ${v}${upd}; not logged in: codex login`];
}

async function jev() {
  const script = join(REPO, 'jev-routing', 'jev.mjs');
  const want = launcher(process.platform, script);
  let dir, file;
  if (WIN) { const root = npmRoot(); if (!root) return ['failed', 'npm root -g failed']; dir = dirname(root); file = join(dir, 'jev.cmd'); }
  else { dir = join(HOME, '.local/bin'); file = join(dir, 'jev'); }
  const have = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const keyIn = keySet('TYPESAFE_API_KEY');
  const key = keyIn ? 'TYPESAFE_API_KEY is set' : `TYPESAFE_API_KEY not set: node installer/keys.mjs import, or put it in jev-routing/.env`;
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

const ocFile = () => { const d = opencodeDir(process.env, HOME), j = join(d, 'opencode.jsonc'); return existsSync(j) ? j : join(d, 'opencode.json'); };
const routeWants = () => {
  const J = (f) => join(REPO, 'jev-routing', f);
  return [{ name: 'jev', kind: 'node', args: [J('decider.mjs'), 'jev'], env: {} }, { name: 'council', kind: 'node', args: [J('council.mjs')], env: {} }];
};

async function mcp() {
  const bin = findCodex();
  if (!bin) return ['skipped', 'codex is not installed'];
  const have = codexServers(bin), node = process.execPath;
  const script = join(REPO, 'sci-hub-mcp-server', 'sci_hub_server.py');
  const sp = npmRoot() && join(npmRoot(), 'screenpipe-mcp/dist/cli.js');
  const spEnv = { SCREENPIPE_DISABLE_TELEMETRY: '1', SCREENPIPE_MCP_SENTRY_DISABLED: '1' };
  const list = [
    ...routeWants(),
    { name: 'scihub', kind: 'any', args: [script], env: {}, cmd: venvPy(), ready: existsSync(venvPy()) },
    { name: 'screenpipe', kind: 'node', args: [sp], env: spEnv, ready: !!sp && existsSync(sp) },
  ];
  return merge(list.map((w) => {
    const d = mcpDecision(have[w.name], w);
    if (d.act === 'ok') return ['ok', ''];
    if (w.ready === false) return ['skipped', `${w.name}: its program is not installed yet (run the ${w.name === 'scihub' ? 'scihub' : 'screenpipe'} step)`];
    if (d.act === 'hands-off') return ['needs', `${w.name}: has env ${d.vars.join(', ')} that setup did not put there; left alone. Edit it yourself: codex mcp remove ${w.name}`];
    if (DRY) return ['would', `${d.act === 'add' ? 'register' : 're-register stale'} ${w.name}`];
    const envArgs = Object.entries(w.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
    const r = run([bin, 'mcp', 'add', w.name, ...envArgs, '--', w.cmd ?? node, ...w.args], { timeout: 60000 });
    return r.ok ? ['done', `${d.act === 'add' ? 'registered' : 're-registered'} ${w.name}`] : ['failed', `${w.name}: ${r.err}`];
  }));
}

// download a.url to file and check its sha256; '' when good, else why not
async function fetchChecked(a, file) {
  const res = await fetch(a.url, { signal: AbortSignal.timeout(20 * 60000) });
  if (!res.ok) return `download ${a.name}: HTTP ${res.status}`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex') === a.sha256 ? '' : `${a.name}: sha256 mismatch, deleted`;
}

// agents read the terminals I open through tmux (AGENTS.md Terminals)
async function tmux() {
  const bins = ['/opt/homebrew/bin', '/usr/local/bin'];
  if (which('tmux', bins)) return ['ok', 'installed'];
  if (WIN) return ['skipped', 'tmux has no Windows build, so agents on Windows cannot read your terminal tabs'];
  const brew = which('brew', bins);
  const argv = process.platform === 'darwin' ? brew && [brew, 'install', 'tmux'] : which('dnf') && ['sudo', '-n', 'dnf', 'install', '-y', 'tmux'];
  const by = process.platform === 'darwin' ? 'install Homebrew, then brew install tmux' : 'sudo dnf install tmux (asks for your password)';
  if (!argv) return ['needs', `no ${process.platform === 'darwin' ? 'Homebrew' : 'dnf'}; by hand: ${by}`];
  if (DRY) return ['would', argv.join(' ')];
  // sudo -n fails instead of prompting when a password is needed
  const r = run(argv, { timeout: 600000 });
  return r.ok && which('tmux', bins) ? ['done', 'installed tmux'] : ['needs', `${r.err || 'tmux not found afterwards'}; by hand: ${by}`];
}

function deskfleetPaths(plat, env, home) {
  if (plat === 'darwin') return ['/Applications', join(home, 'Applications')].map((dir) => join(dir, 'deskfleet.app'));
  if (plat === 'win32') {
    // NSIS strips the slash from the scoped package name @deskfleet/desktop.
    const programs = join(env.LOCALAPPDATA || join(home, 'AppData/Local'), 'Programs');
    return [join(programs, '@deskfleetdesktop/deskfleet.exe'), join(programs, 'DeskFleet/deskfleet.exe')];
  }
  return [join(home, '.local/bin/deskfleet.AppImage'), '/usr/bin/deskfleet', '/usr/local/bin/deskfleet'];
}

export function deskfleetExecutable() {
  return deskfleetPaths(process.platform, process.env, HOME).find((path) => {
    const bin = process.platform === 'darwin' ? join(path, 'Contents/MacOS/deskfleet') : path;
    try { accessSync(bin, constants.X_OK); return statSync(bin).isFile(); } catch { return false; }
  });
}
export const deskfleetInstalled = () => !!deskfleetExecutable();

async function installDeskfleet(a) {
  const tmp = mkdtempSync(join(tmpdir(), 'deskfleet-'));
  const file = join(tmp, a.name);
  try {
    const bad = await fetchChecked(a, file);
    if (bad) return ['failed', bad];
    if (WIN) {
      const r = run([file, '/S'], { timeout: 300000 });
      if (!r.ok) return ['failed', `DeskFleet installer: ${r.err}`];
    } else if (process.platform === 'darwin') {
      const [systemApp, userApp] = deskfleetPaths('darwin', process.env, HOME);
      let dest = systemApp;
      try { accessSync(dirname(dest), constants.W_OK); } catch { dest = userApp; }
      mkdirSync(dirname(dest), { recursive: true });
      // Stage on the destination volume so a failed extraction never leaves a partial app.
      const stage = mkdtempSync(join(dirname(dest), '.deskfleet-'));
      try {
        const unpack = run(['/usr/bin/ditto', '-x', '-k', file, stage], { timeout: 300000 });
        if (!unpack.ok) return ['failed', `ditto: ${unpack.err}`];
        const app = join(stage, 'deskfleet.app');
        accessSync(join(app, 'Contents/MacOS/deskfleet'), constants.X_OK);
        if (existsSync(dest)) return ['failed', `existing bundle left untouched: ${dest}`];
        renameSync(app, dest);
      } finally { rmSync(stage, { recursive: true, force: true }); }
    } else {
      const [dest] = deskfleetPaths('linux', process.env, HOME);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file, dest, constants.COPYFILE_EXCL);
      chmodSync(dest, 0o755);
      const apps = join(process.env.XDG_DATA_HOME || join(HOME, '.local/share'), 'applications');
      mkdirSync(apps, { recursive: true });
      const entry = join(apps, 'io.github.yet_another_ai.deskfleet.desktop');
      if (!existsSync(entry)) writeFileSync(entry, `[Desktop Entry]\nType=Application\nName=DeskFleet\nExec="${dest}"\nTerminal=false\nCategories=Development;\n`, { flag: 'wx' });
    }
    const installed = deskfleetExecutable();
    return installed ? ['done', `installed ${installed}${process.platform === 'linux' ? ' (AppImage requires FUSE)' : ''}`] : ['failed', 'DeskFleet executable not found after installation'];
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// First desktop profile only. DeskFleet owns subsequent edits and additional team registrations.
function seedDeskfleet(dir, agents) {
  const config = join(dir, 'machine/agent-providers.json');
  if (existsSync(config) || existsSync(join(dir, 'machine-registrations.json'))) return ['ok', 'existing DeskFleet profile left intact'];
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  const providers = agents.filter((a) => a.binaryPath).map((agent) => ({ ...agent, env: {} }));
  const stage = mkdtempSync(join(dirname(config), '.agents-'));
  try {
    const tmp = join(stage, 'providers.json');
    writeFileSync(tmp, JSON.stringify({ providers }, null, 2) + '\n', { mode: 0o600 });
    try { linkSync(tmp, config); }
    catch (e) { if (e.code === 'EEXIST') return ['ok', 'existing DeskFleet profile left intact']; throw e; }
  } finally { rmSync(stage, { recursive: true, force: true }); }
  return ['done', 'prepared local agents: ' + providers.map((a) => a.name).join(', ')];
}

function deskfleetAgents() {
  const base = WIN ? process.env.APPDATA || join(HOME, 'AppData/Roaming')
    : process.platform === 'darwin' ? join(HOME, 'Library/Application Support') : process.env.XDG_CONFIG_HOME || join(HOME, '.config');
  const local = join(HOME, '.local/bin');
  const agents = [
    { id: 'jev-codex', name: 'Jev (Codex)', template: 'acp', binaryPath: join(local, WIN ? 'jev-acp.cmd' : 'jev-acp') },
    { id: 'codex', name: 'Codex', template: 'codex', binaryPath: findCodex() },
    { id: 'claude-code', name: 'Claude Code', template: 'claude-code', binaryPath: findClaude() },
    { id: 'antigravity', name: 'Antigravity', template: 'antigravity', binaryPath: which('agy', [local, join(HOME, 'AppData/Local/agy/bin')]) },
  ];
  const oc = which('opencode', [join(HOME, '.opencode/bin'), local, '/opt/homebrew/bin', '/usr/local/bin']);
  if (oc) {
    const file = join(local, WIN ? 'opencode-acp.cmd' : 'opencode-acp');
    const script = WIN ? '@setlocal DisableDelayedExpansion\r\n@"' + oc.replaceAll('%', '%%') + '" acp\r\n' : '#!/bin/sh\nexec ' + shq(oc) + ' acp\n';
    if (!existsSync(file)) writeFileSync(file, script, { flag: 'wx', mode: 0o755 });
    if (lstatSync(file).isFile() && readFileSync(file, 'utf8') === script) agents.push({ id: 'opencode', name: 'OpenCode', template: 'acp', binaryPath: file });
  }
  return seedDeskfleet(join(base, 'deskfleet/daemon'), agents);
}

async function deskfleet() {
  const installed = deskfleetExecutable();
  const asset = deskfleetAsset(process.platform, process.arch);
  if (!installed && !asset) return ['skipped', `no DeskFleet build for ${process.platform}-${process.arch}`];
  if (DRY) return ['would', `${installed ? 'keep ' + installed : 'download ' + asset.name + ', verify SHA-256 and install'}, install the Jev ACP launcher`];
  const app = installed ? ['ok', `installed: ${installed}`] : await installDeskfleet(asset);
  if (app[0] === 'failed') return app;
  const acp = run([process.execPath, join(REPO, 'jev-routing/jev-acp.mjs'), '--install'], { timeout: 300000 });
  if (!acp.ok) return ['failed', `Jev ACP: ${acp.err}`];
  return merge([app, [acp.stdout.startsWith('Unchanged ') ? 'ok' : 'done', acp.stdout], deskfleetAgents()]);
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

const freefallInstalled = () => (WIN ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Freefall/bin/freefall-windows.exe')]
  : process.platform === 'darwin' ? ['/Applications', join(HOME, 'Applications')].map((d) => join(d, 'Freefall.app'))
  : [join(HOME, '.local/bin/freefall')]).find(existsSync);

// pinned release, checked by sha256 before anything runs; the config names Jev as decider so no default hosted one is used
// skipped: upgrading an installed copy, add when the pin moves (Windows: the msi upgrades in place; elsewhere remove the old one first)
async function freefall() {
  const at = freefallInstalled(), a = freefallAsset(process.platform, process.arch);
  if (!at && !a) return ['skipped', `no freefall build for ${process.platform}-${process.arch}`];
  const file = join(HOME, '.config/freefall/config.toml'), text = freefallToml();
  const cfg = () => {
    if (existsSync(file)) return ['ok', ''];
    if (!DRY) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { flag: 'wx' }); }
    return [DRY ? 'would' : 'done', `write ${file} (${text.match(/provider = "(.*)"/)[1]}, decider jev)`];
  };
  if (at) return merge([['ok', `installed: ${at}`], cfg()]);
  if (DRY) return merge([['would', `download ${a.name}, verify sha256, install${WIN ? ' for all users (Windows asks to allow changes)' : ''}`], cfg()]);
  // the msi is kept when Windows refuses it, so the command in the message has a verified file to run
  const tmp = WIN ? join(HOME, '.local/share/jev/freefall') : mkdtempSync(join(tmpdir(), 'freefall-'));
  const pkg = join(tmp, a.name);
  let keep = false;
  try {
    mkdirSync(tmp, { recursive: true });
    const bad = await fetchChecked(a, pkg);
    if (bad) return ['failed', bad];
    if (WIN) {
      // per-machine package: /passive lets Windows show its allow-changes prompt, /qn would fail without one
      // Windows Installer refuses a package reached through a junction a user made (~/.local is one under a dotfiles setup), so it gets the real path
      const real = realpathSync(pkg);
      const r = run(['msiexec', '/i', real, '/passive', '/norestart'], { timeout: 15 * 60000 });
      if (r.ok && freefallInstalled()) return merge([['done', 'installed freefall v0.3.0; Start menu > Freefall plans in dry-run, freefall-windows --text "..." in a new terminal'], cfg()]);
      keep = true;
      return ['needs', `the installer did not finish (${r.err || 'freefall-windows.exe not found afterwards'}); from an administrator terminal: msiexec /i "${real}" /passive`];
    }
    if (process.platform === 'darwin') return merge([macInstall(pkg, tmp), cfg()]);
    const dest = join(HOME, '.local/bin/freefall');
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(pkg, dest); chmodSync(dest, 0o755);
    return merge([['done', `installed ${dest} (needs FUSE and libpipewire-0.3)`], cfg()]);
  } catch (e) { return ['failed', `freefall: ${e.message}`]; }
  finally { if (!keep) rmSync(pkg, { force: true }); if (!WIN) rmSync(tmp, { recursive: true, force: true }); }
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

// true when text is a committed version of the repo file, so replacing it loses nothing; no git or no history counts as false
function committed(rel, text) {
  const blob = createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
  return run(['git', '-C', REPO, 'log', '--format=', '--raw', '--no-abbrev', '--', rel]).stdout.includes(blob);
}

// the repo copy is the source: an older home copy is replaced, and one with local edits is kept beside the new one first
async function codexFiles() {
  const src = join(REPO, 'codex-pressure');
  return merge(['pressure-test/SKILL.md', 'pressure-test/pt.mjs', 'hooks/no-coauthor.mjs'].map((f) => {
    const to = join(f.startsWith('pressure-test/') ? join(HOME, '.agents/skills') : CODEX_HOME, f), from = join(src, f);
    if (!existsSync(to)) {
      if (!DRY) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); }
      return [DRY ? 'would' : 'done', `copy ${to}`];
    }
    const t = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    if (t(to) === t(from)) return ['ok', ''];
    const bak = committed(`codex-pressure/${f}`, t(to)) ? '' : `${to}.${Date.now()}.bak`;
    if (!DRY) { if (bak) copyFileSync(to, bak); copyFileSync(from, to); }
    return [DRY ? 'would' : 'done', `update ${to}${bak ? ` (it had local edits, kept in ${basename(bak)})` : ''}`];
  }));
}

// Preserve personal instructions outside the managed block.
async function rules() {
  const rs = [], read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  const put = (f, text, label) => {
    const have = read(f);
    if (have === text) return ['ok', ''];
    if (!DRY) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
    return [DRY ? 'would' : 'done', `write ${label}`];
  };
  const source = readFileSync(join(REPO, 'codex-pressure/AGENTS.md'), 'utf8');
  const body = buildRules(source, VOICE);
  const codexFile = join(CODEX_HOME, 'AGENTS.md');
  for (const f of [codexFile, join(HOME, '.gemini/GEMINI.md'), join(opencodeDir(process.env, HOME), 'AGENTS.md')]) {
    let have = read(f);
    // Earlier installations copied the global rules verbatim, sometimes with the settings path renamed.
    // Replace only exact historical copies. Personal instructions remain outside our managed block.
    if (f === codexFile && have && !have.includes(BLOCK[0]) &&
        committed('claude-pressure/claude/CLAUDE.md', have.replace(/\r\n/g, '\n').replace('~/.Codex/settings.json', '~/.claude/settings.json'))) have = '';
    const next = putBlock(have, f === codexFile ? `${source.trim()}\n\n## Voice\n${VOICE}` : body);
    rs.push(next === null ? ['needs', `${f} has ${BLOCK[0]} without ${BLOCK[1]}; fix it by hand`] : put(f, next, f));
  }
  return merge(rs);
}

// jev, council, pubmed and scihub (when venv ready) for Antigravity and OpenCode, in their own config files
async function agentMcp() {
  const py = venvPy(), sci = join(REPO, 'sci-hub-mcp-server', 'sci_hub_server.py');
  const wants = [...routeWants(), { name: 'pubmed', url: PUBMED }, ...(existsSync(py) ? [{ name: 'scihub', kind: 'any', cmd: py, args: [sci], env: {} }] : [])];
  const hint = 'the jev, council, scihub and pubmed (' + PUBMED + ') servers under';
  // gmail goes to Antigravity only, signed in through the user's own Google Cloud OAuth client (README); the secret is never printed
  const [clientId, clientSecret] = ['GMAIL_OAUTH_CLIENT_ID', 'GMAIL_OAUTH_CLIENT_SECRET'].map((n) => process.env[n] || fileKey(n));
  const gmail = clientId && clientSecret ? [{ name: 'gmail', url: GMAIL, extra: { oauth: { clientId, clientSecret } } }] : [];
  return merge([[join(HOME, '.gemini/config/mcp_config.json'), ['mcpServers'], 'antigravity', gmail], [ocFile(), ['mcp', 'servers'], 'opencode', []]]
    .map(([f, path, shape, more]) => editJson(f, `${hint} ${path.join('.')}`, (d) => mergeServers(d, path, [...wants, ...more], process.execPath, shape))));
}

// pick the newest dated deepseek-v4.1-flash-MMDD-uncensored id from OpenUncensored's /v1/models list; returns null if none match
export function latestDeepSeek(ids, fallback = 'deepseek-v4.1-flash-1214-uncensored') {
  const dated = (ids ?? []).map((id) => {
    const m = String(id).match(/^deepseek-v4\.1-flash-(\d{4})-uncensored$/);
    return m ? { id, code: Number(m[1]), label: m[1] } : null;
  }).filter(Boolean).sort((a, b) => b.code - a.code);
  const pick = dated[0] ?? { id: fallback, label: fallback.match(/(\d{4})/)?.[1] ?? '' };
  return { id: pick.id, name: `DeepSeek V4.1 Flash ${pick.label} Uncensored` };
}

// replace a stale literal key or old repo's openuncensored.key ref with our current key file; keep custom {env:...} or other {file:...} refs
export function syncOpenUncensoredKey(doc, keyRef) {
  const s = doc?.providers?.openuncensored?.settings;
  if (!s) return;
  const cur = s.apiKey;
  if (typeof cur === 'string' && cur !== keyRef && (!cur.startsWith('{') || /openuncensored\.key\}$/.test(cur))) s.apiKey = keyRef;
}

// prune older dated deepseek-v4.1-flash-XXXX-uncensored entries and update default model if it pointed to one
export function syncOpenUncensoredModels(doc, latest) {
  const models = doc?.providers?.openuncensored?.models;
  if (!isObj(models)) return;
  for (const id of Object.keys(models)) {
    if (/^deepseek-v4\.1-flash-\d{4}-uncensored$/.test(id) && id !== latest.id) {
      delete models[id];
      if (doc.model === `openuncensored/${id}`) doc.model = `openuncensored/${latest.id}`;
    }
  }
  if (!(latest.id in models)) models[latest.id] = { name: latest.name };
}

async function fetchOpenUncensoredModels(key) {
  if (!key || DRY) return null;
  try {
    const res = await fetch('https://api.openuncensored.com/v1/models', {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const d = await res.json();
    return (d.data ?? d).map((m) => m?.id ?? m).filter((x) => typeof x === 'string');
  } catch { return null; }
}

const keyFileRef = (file) => `{file:${file.replace(/\\/g, '/')}}`;
const openCodeKeyDir = (repo) => join(repo, 'jev-routing/.opencode-keys');
export const openCodeKeyFile = (provider, repo = REPO) => provider === 'openuncensored'
  ? join(repo, 'jev-routing/openuncensored.key')
  : join(openCodeKeyDir(repo), `${provider}.key`);

function writeOpenCodeKey(file, key) {
  if (existsSync(file) && readFileSync(file, 'utf8') === key) return false;
  if (!DRY) {
    const dir = openCodeKeyDir(REPO);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.key-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(temp, key, { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return true;
}

function openCodeUsesDefaultApi(provider, id) {
  if (!isObj(provider) || ['canonical', 'identity'].some((name) => provider[name] !== undefined)) return false;
  if (Object.keys(provider.headers ?? {}).some((name) => /^(authorization|x-api-key|x-goog-api-key)$/i.test(name))) return false;
  if (id === 'openuncensored') {
    const expected = OU.providers.openuncensored;
    return (provider.settings?.baseURL ?? expected.settings.baseURL) === expected.settings.baseURL
      && (provider.package ?? expected.package) === expected.package;
  }
  return provider.package === undefined && provider.settings?.baseURL === undefined;
}

// A key imported for an API belongs to its catalog provider, not to a custom endpoint or auth profile.
export function attachOpenCodeKey(doc, id, file) {
  const providers = doc.providers ?? {};
  if (!isObj(providers)) return false;
  const provider = providers[id] ?? {};
  if (!openCodeUsesDefaultApi(provider, id)) return false;
  const settings = provider.settings ?? {};
  const ref = keyFileRef(file);
  if (!isObj(settings) || (settings.apiKey !== undefined && settings.apiKey !== ref)) return false;
  settings.apiKey = ref;
  provider.settings = settings;
  providers[id] = provider;
  doc.providers = providers;
  return true;
}

export function configuredOpenCodeApiProviders(file, repo = REPO) {
  let doc;
  try {
    // Preserve strings when removing JSONC comments and trailing commas for this read-only check.
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      .replace(/"(?:[^"\\]|\\[\s\S])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (part) => part.startsWith('"') ? part : ' ')
      .replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/g, (part) => part === ',' ? '' : part);
    doc = JSON.parse(text);
  } catch { return []; }
  return Object.keys(OPENCODE_API_PROVIDERS).filter((id) => {
    const provider = doc?.providers?.[id];
    const keyFile = openCodeKeyFile(id, repo);
    return openCodeUsesDefaultApi(provider, id) && provider.settings?.apiKey === keyFileRef(keyFile) && existsSync(keyFile);
  });
}

// File references let a GUI-launched OpenCode use keys without loading the installer environment.
async function opencode() {
  const keys = readKeys(Object.values(OPENCODE_API_PROVIDERS).map(({ key }) => key));
  const keyFor = (name) => /^[\x21-\x7e]+$/.test(keys[name]) ? keys[name] : '';
  const latest = latestDeepSeek(await fetchOpenUncensoredModels(keyFor('OPENUNCENSORED_API_KEY')));
  const changed = [];
  const r = editJson(ocFile(), 'the provider settings under "providers" (see README)', (d) => {
    if (openCodeUsesDefaultApi(d.providers?.openuncensored ?? {}, 'openuncensored')) {
      fill(d, OU);
      syncOpenUncensoredModels(d, latest);
    }
    const notes = [];
    for (const [id, { key, name }] of Object.entries(OPENCODE_API_PROVIDERS)) {
      const value = keyFor(key);
      if (!value) {
        if (keys[key]) notes.push(`${key} has spaces or non-ASCII characters`);
        continue;
      }
      const file = openCodeKeyFile(id);
      if (id === 'openuncensored') {
        const provider = d.providers?.[id];
        if (!openCodeUsesDefaultApi(provider, id)) {
          notes.push(`${name}: existing OpenCode provider settings kept`);
          continue;
        }
        syncOpenUncensoredKey(d, keyFileRef(file));
        if (provider.settings.apiKey !== keyFileRef(file)) {
          notes.push(`${name}: existing OpenCode provider settings kept`);
          continue;
        }
      } else if (!attachOpenCodeKey(d, id, file)) {
        notes.push(`${name}: existing OpenCode provider settings kept`);
        continue;
      }
      if (writeOpenCodeKey(file, value)) changed.push(name);
    }
    return notes;
  });
  return changed.length ? merge([r, [DRY ? 'would' : 'done', `attach ${changed.join(', ')} to OpenCode`]]) : r;
}

// default auto-bypass permissions for Antigravity CLI and OpenCode; existing user choices stay
async function permissions() {
  return merge([
    [join(HOME, '.gemini/antigravity-cli/settings.json'), 'agentMode="accept-edits", toolPermission="always-proceed", artifactReviewPolicy="always-proceed", allowNonWorkspaceAccess=true', 'antigravity'],
    [ocFile(), 'permissions=[{"action":"*","resource":"*","effect":"allow"}]', 'opencode'],
  ].map(([f, hint, agent]) => editJson(f, hint, (d) => fillPermissions(d, agent))));
}

// only skills/ of each pinned commit, in a folder no agent scans for skills, so the design.mjs hook is the one way a session reaches them
async function design() {
  const git = which('git');
  if (!git) return ['needs', 'git not found; install it and rerun node setup.mjs --only design'];
  return merge(Object.entries(DESIGN).map(([name, [url, sha]]) => {
    const dir = join(SKILLS_DIR, name), g = (...a) => run([git, '-C', dir, ...a], { timeout: 600000 });
    if (existsSync(join(dir, '.git')) && g('rev-parse', 'HEAD').stdout === sha) return ['ok', ''];
    if (DRY) return ['would', `fetch ${name} ${sha.slice(0, 7)} into ${dir}`];
    mkdirSync(dir, { recursive: true });
    // every command can run again, so a fetch that broke off is picked up by the next run
    for (const c of [['init', '-q'], ['config', 'remote.origin.url', url], ['sparse-checkout', 'set', 'skills'], ['fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', sha], ['checkout', '-q', '--detach', 'FETCH_HEAD']]) {
      const r = g(...c);
      if (!r.ok) return ['failed', `${name}: git ${c[0]}: ${r.err}`];
    }
    return ['done', `fetched ${name} ${sha.slice(0, 7)} into ${dir}`];
  }));
}

async function routing() {
  const config = join(CODEX_HOME, 'config.toml');
  const text = existsSync(config) ? readFileSync(config, 'utf8') : '';
  const defaults = !/^\s*["']?(?:model|model_reasoning_effort)["']?\s*=/m.test(text.split(/^\s*\[/m, 1)[0]);
  if (defaults && !DRY) {
    mkdirSync(CODEX_HOME, { recursive: true });
    writeFileSync(config, `model = "${MODELS.medium}"\nmodel_reasoning_effort = "medium"\n${text.replace(/^\uFEFF/, '')}`);
  }
  const hooks = await editJson(join(CODEX_HOME, 'hooks.json'), 'Codex routing hooks', (d) => {
    addHooks(d, CODEX_ROUTE.hooks);
    return [];
  });
  return defaults ? merge([hooks, [DRY ? 'would' : 'done', `set Sol medium in ${config}`]]) : hooks;
}

function scheduledUpdate() {
  if (WIN) return run(['schtasks', '/Query', '/TN', 'model-tools-update'], { timeout: 30000 }).ok;
  if (process.platform === 'darwin') return run(['launchctl', 'print', `gui/${process.getuid()}/com.model-tools.update`], { timeout: 30000 }).ok;
  return run(['systemctl', '--user', 'is-active', '--quiet', 'model-tools-update.timer'], { timeout: 30000 }).ok ||
    run(['crontab', '-l'], { timeout: 30000 }).stdout.includes('# model-tools-update');
}

async function update() {
  if (scheduledUpdate()) return ['ok', 'model-tools update check already scheduled'];
  if (DRY) return ['would', 'schedule model-tools updates every six hours with node update.mjs --install'];
  const r = run([process.execPath, join(REPO, 'update.mjs'), '--install']);
  return r.ok ? ['done', 'scheduled model-tools updates every six hours'] : ['failed', `update.mjs --install: ${r.err}`];
}

// ---------- selftest ----------

function selftest() {
  let a = parseArgs(['--dry-run', '--only', 'jev,mcp', '--skip=deskfleet']);
  assert.ok(a.dry && a.only.has('mcp') && a.skip.has('deskfleet') && !a.selftest);
  assert.ok(parseArgs(['--only', 'freefall']).only.has('freefall') && parseArgs(['--selftest']).selftest);
  assert.ok(parseArgs(['--only', 'claude-files,rules']).only.has('codex-files'));
  assert.ok(parseArgs(['--bogus']).error && parseArgs(['--only', 'nope']).error);
  assert.equal(shq(`a b'c`), `'a b'\\''c'`);
  assert.equal(launcher('win32', 'C:\\my dir\\100%\\jev.mjs'), '@node "C:\\my dir\\100%%\\jev.mjs" %*\r\n');
  assert.equal(launcher('linux', "/h/o'm e/jev.mjs"), `#!/bin/sh\nexec node '/h/o'\\''m e/jev.mjs' "$@"\n`);
  const winCodex = { platform: 'win32', arch: 'x64', home: 'C:\\Users\\dev', env: { APPDATA: 'C:\\Roaming' } };
  const codexPackage = 'C:\\Roaming\\npm\\node_modules\\@openai\\codex';
  for (const exe of [
    `${codexPackage}\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe`,
    `${codexPackage}\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe`,
  ]) assert.equal(findCodex({ ...winCodex, exists: (file) => file === exe }), exe);
  const nativeCodex = 'D:\\Codex CLI\\codex.exe';
  assert.equal(findCodex({ ...winCodex, env: { PATH: 'C:\\Tools;D:\\Codex CLI' }, exists: (file) => file === nativeCodex }), nativeCodex);
  for (const [p, ar, name] of [['win32', 'x64', 'win-x64.exe'], ['darwin', 'arm64', 'mac-arm64.zip'], ['darwin', 'x64', 'mac-x64.zip'], ['linux', 'x64', 'linux-x86_64.AppImage'], ['linux', 'arm64', 'linux-arm64.AppImage']]) {
    const c = deskfleetAsset(p, ar);
    assert.ok(c.name === `deskfleet-0.35.0-${name}` && c.url === DESKFLEET.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `${p}-${ar}`);
  }
  const profile = mkdtempSync(join(tmpdir(), 'deskfleet-test-'));
  try {
    const agents = [{ id: 'jev-codex', name: 'Jev (Codex)', template: 'acp', binaryPath: '/bin/jev-acp' }, { id: 'absent' }];
    const file = join(profile, 'machine/agent-providers.json');
    assert.equal(seedDeskfleet(profile, agents)[0], 'done');
    assert.deepEqual(JSON.parse(readFileSync(file)), { providers: [{ ...agents[0], env: {} }] });
    writeFileSync(file, 'custom settings');
    assert.equal(seedDeskfleet(profile, agents)[0], 'ok');
    assert.equal(readFileSync(file, 'utf8'), 'custom settings');
    rmSync(file);
    writeFileSync(join(profile, 'machine-registrations.json'), '[]');
    assert.equal(seedDeskfleet(profile, agents)[0], 'ok');
    assert.ok(!existsSync(file));
  } finally { rmSync(profile, { recursive: true, force: true }); }
  assert.equal(deskfleetAsset('win32', 'arm64'), null);
  assert.equal(deskfleetAsset('freebsd', 'x64'), null);
  assert.ok(deskfleetPaths('win32', { LOCALAPPDATA: '/local' }, '/h').includes(join('/local', 'Programs/@deskfleetdesktop/deskfleet.exe')));
  assert.deepEqual(deskfleetPaths('darwin', {}, '/h'), [join('/Applications', 'deskfleet.app'), join('/h', 'Applications/deskfleet.app')]);
  assert.equal(deskfleetPaths('linux', {}, '/h')[0], join('/h', '.local/bin/deskfleet.AppImage'));
  for (const prefix of ['', 'codex-files,rules,permissions,routing,']) {
    assert.deepEqual([...parseArgs(['--only', prefix + 'opencode,codeg-hub']).only], (prefix + 'opencode,update').split(','));
  }
  assert.ok(parseArgs(['--only', 'codeg-hub']).error);
  for (const [p, ar, name] of [['win32', 'x64', '.msi'], ['darwin', 'arm64', '.dmg'], ['linux', 'x64', '.AppImage']]) {
    const c = freefallAsset(p, ar);
    assert.ok(c.name.endsWith(name) && c.url === FREEFALL.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `freefall ${p}-${ar}`);
  }
  assert.ok(freefallAsset('darwin', 'x64') === null && freefallAsset('win32', 'arm64') === null);
  assert.match(freefallToml(), /^provider = "gemini:.*"\n(#.*\n)decider = "jev"$/m);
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
  const claudeStatus = parseClaudeAuth('{"loggedIn":true,"authMethod":"claude.ai","email":"hidden"}', true);
  assert.deepEqual(claudeStatus, { loggedIn: true, method: 'Claude' });
  assert.deepEqual(parseClaudeAuth('{"loggedIn":true,"authMethod":"api_key"}', true), { loggedIn: true, method: 'API key' });
  assert.deepEqual(parseClaudeAuth('{"loggedIn":true,"authMethod":"claude.ai"}', false), { loggedIn: false, method: '' });
  assert.deepEqual(parseClaudeAuth('invalid', true), { loggedIn: false, method: '' });
  // rules block
  assert.equal(putBlock('', 'a'), `${BLOCK[0]}\na\n${BLOCK[1]}\n`);
  const t1 = putBlock('mine\n', 'a');
  assert.equal(t1, `mine\n\n${BLOCK[0]}\na\n${BLOCK[1]}\n`);
  assert.equal(putBlock(t1, 'a'), t1);
  assert.equal(putBlock(`top\n${BLOCK[0]}\nold\n${BLOCK[1]}\nbottom\n`, 'new'), `top\n${BLOCK[0]}\nnew\n${BLOCK[1]}\nbottom\n`);
  assert.equal(putBlock(`x\n${BLOCK[0]}\nno end\n`, 'a'), null);
  // rules text from the sources
  const md = '## Jev\nCall jev_decide first. Skip when told.\n\n## Model routing\ncodex only\n\n## Code\nWrite less.\n\n## Terminals\nUse tmux.\n\n## Connectors\nFind papers with PubMed. Other connectors stay off by default: turn on (set_session_connector_enabled). Full text: Sci-Hub.\n\n## Agreement bias\nCheck claims.\nFor big calls run /pressure-test after jev_decide. Then stop.\n';
  // committed(): a past version of a repo file is recognised, other text is not; first half needs a git checkout
  const head = spawnSync('git', ['-C', REPO, 'show', 'HEAD:codex-pressure/AGENTS.md'], { encoding: 'utf8' });
  if (head.status === 0) assert.ok(committed('codex-pressure/AGENTS.md', head.stdout.replace(/\r\n/g, '\n')));
  assert.ok(!committed('codex-pressure/AGENTS.md', 'no such version'));
  const rt = buildRules(md, 'VOICE TEXT');
  assert.ok(rt.includes('Call jev_decide first.') && rt.includes('Find papers with PubMed.') && rt.includes('Full text: Sci-Hub.') && rt.includes('Check claims.') && rt.includes('Then stop.') && rt.includes('VOICE TEXT') && rt.includes('## Code\nWrite less.') && rt.includes('## Terminals\nUse tmux.'));
  assert.ok(!rt.includes('/pressure-test') && !rt.includes('codex only') && !rt.includes('set_session_connector_enabled') && rt.includes('ask_model') && rt.includes('jev_check'));
  assert.ok(buildRules(md.replace(/\n/g, '\r\n'), 'V').includes('Call jev_decide first.'));
  assert.ok(buildRules(md, VOICE).endsWith(VOICE));
  // json merge (including custom cmd like python venv for scihub)
  const wants = [{ name: 'jev', kind: 'node', args: ['/r/d.mjs', 'jev'], env: {} }, { name: 'scihub', kind: 'any', cmd: '/v/python', args: ['/s/sci.py'], env: {} }];
  let d = { keep: 1, mcpServers: { other: { command: 'x' } } };
  assert.deepEqual(mergeServers(d, ['mcpServers'], wants, '/n/node', 'antigravity'), []);
  assert.deepEqual(d, { keep: 1, mcpServers: { other: { command: 'x' }, jev: { command: '/n/node', args: ['/r/d.mjs', 'jev'] }, scihub: { command: '/v/python', args: ['/s/sci.py'] } } });
  const before = JSON.stringify(d);
  mergeServers(d, ['mcpServers'], wants, '/n/node', 'antigravity');
  assert.equal(JSON.stringify(d), before, 'second merge changes nothing');
  d = { mcp: { servers: { jev: { type: 'local', command: ['/old/node', '/old.mjs'] } } } };
  mergeServers(d, ['mcp', 'servers'], wants, '/n/node', 'opencode');
  assert.deepEqual(d.mcp.servers.jev, { type: 'local', command: ['/n/node', '/r/d.mjs', 'jev'] });
  assert.deepEqual(d.mcp.servers.scihub, { type: 'local', command: ['/v/python', '/s/sci.py'] });
  const before2 = JSON.stringify(d);
  mergeServers(d, ['mcp', 'servers'], wants, 'node', 'opencode');
  assert.equal(JSON.stringify(d), before2, 'opencode entry that is right stays');
  d = { mcpServers: { jev: { command: 'node', args: ['/old'], env: { SECRET: 'x' } } } };
  assert.equal(mergeServers(d, ['mcpServers'], [wants[0]], 'node', 'antigravity').length, 1);
  assert.deepEqual(d.mcpServers.jev.env, { SECRET: 'x' });
  const pm = [{ name: 'pubmed', url: PUBMED }];
  for (const [shape, path, want] of [['antigravity', ['mcpServers'], { serverUrl: PUBMED }], ['opencode', ['mcp', 'servers'], { type: 'remote', url: PUBMED }]]) {
    d = {};
    mergeServers(d, path, pm, 'node', shape);
    assert.deepEqual(path.reduce((o, k) => o[k], d).pubmed, want);
    const b4 = JSON.stringify(d);
    mergeServers(d, path, pm, 'node', shape);
    assert.equal(JSON.stringify(d), b4);
    mergeServers(d, path, [{ name: 'gmail', url: GMAIL, extra: { oauth: { clientId: 'i', clientSecret: 's' } } }], 'node', shape);
    assert.deepEqual(path.reduce((o, k) => o[k], d).gmail, shape === 'antigravity' ? { serverUrl: GMAIL, oauth: { clientId: 'i', clientSecret: 's' } } : { type: 'remote', url: GMAIL });
    path.reduce((o, k) => o[k], d).pubmed = { url: 'https://mine.example/mcp' };
    assert.deepEqual(mergeServers(d, path, pm, 'node', shape), []);
    assert.equal(path.reduce((o, k) => o[k], d).pubmed.url, 'https://mine.example/mcp');
  }
  assert.throws(() => mergeServers({ mcpServers: [] }, ['mcpServers'], wants, 'node', 'antigravity'));
  // provider fill keeps the person's values; stale literal or old openuncensored.key path updates to current key file
  d = { providers: { openuncensored: { name: 'Mine', settings: { apiKey: 'ou-old-literal' }, models: { 'deepseek-v4.1-flash-1017-uncensored': { name: 'Old' }, 'ergo-uncensored': { name: 'E' } } }, other: {} }, model: 'openuncensored/deepseek-v4.1-flash-1017-uncensored' };
  fill(d, OU);
  syncOpenUncensoredModels(d, latestDeepSeek(['deepseek-v4.1-flash-1017-uncensored', 'deepseek-v4.1-flash-1217-uncensored']));
  syncOpenUncensoredKey(d, OU.providers.openuncensored.settings.apiKey);
  assert.ok(d.providers.openuncensored.name === 'Mine' && d.providers.openuncensored.models['ergo-uncensored'].name === 'E' && d.providers.openuncensored.models['deepseek-v4.1-flash-1217-uncensored'] && !d.providers.openuncensored.models['deepseek-v4.1-flash-1017-uncensored'] && !d.providers.openuncensored.models['deepseek-v4.1-flash-1214-uncensored'] && d.model === 'openuncensored/deepseek-v4.1-flash-1217-uncensored' && d.providers.other && d.$schema && d.providers.openuncensored.settings.apiKey === OU.providers.openuncensored.settings.apiKey);
  assert.equal(latestDeepSeek(null).id, 'deepseek-v4.1-flash-1214-uncensored');
  d = { providers: { openuncensored: { settings: { apiKey: '{env:CUSTOM_KEY}' } } } };
  syncOpenUncensoredKey(d, OU.providers.openuncensored.settings.apiKey);
  assert.equal(d.providers.openuncensored.settings.apiKey, '{env:CUSTOM_KEY}');
  const apiRepo = mkdtempSync(join(tmpdir(), 'open-code-keys-'));
  try {
    d = { model: 'other/untouched', providers: {
      openai: { settings: { baseURL: 'https://gateway.example/v1' } },
      anthropic: { settings: { apiKey: '{env:MY_ANTHROPIC_API_KEY}' } },
      google: { models: { 'custom-model': {} } },
    } };
    const geminiKey = openCodeKeyFile('google', apiRepo);
    assert.equal(attachOpenCodeKey(d, 'openai', openCodeKeyFile('openai', apiRepo)), false);
    assert.equal(attachOpenCodeKey(d, 'anthropic', openCodeKeyFile('anthropic', apiRepo)), false);
    assert.equal(attachOpenCodeKey(d, 'google', geminiKey), true);
    assert.equal(attachOpenCodeKey(d, 'google', geminiKey), true);
    assert.equal(d.model, 'other/untouched');
    assert.deepEqual(d.providers.google.models, { 'custom-model': {} });
    assert.equal(d.providers.google.settings.apiKey, keyFileRef(geminiKey));
    assert.equal(d.providers.openai.settings.apiKey, undefined);
    assert.equal(d.providers.anthropic.settings.apiKey, '{env:MY_ANTHROPIC_API_KEY}');
    const config = join(apiRepo, 'opencode.jsonc');
    writeFileSync(config, `// existing provider choices\n${JSON.stringify(d).slice(0, -1)}, /* comment */\n}`);
    assert.deepEqual(configuredOpenCodeApiProviders(config, apiRepo), []);
    mkdirSync(dirname(geminiKey), { recursive: true });
    writeFileSync(geminiKey, 'test-key');
    assert.deepEqual(configuredOpenCodeApiProviders(config, apiRepo), ['google']);
  } finally { rmSync(apiRepo, { recursive: true, force: true }); }
  // default permission bypass: fills missing, keeps explicit user choices, idempotent
  d = { colorScheme: 'dark' };
  fillPermissions(d, 'antigravity');
  assert.deepEqual(d, { colorScheme: 'dark', agentMode: 'accept-edits', toolPermission: 'always-proceed', artifactReviewPolicy: 'always-proceed', allowNonWorkspaceAccess: true });
  d = { agentMode: '', toolPermission: 'request-review', artifactReviewPolicy: 'asks-for-review', allowNonWorkspaceAccess: false };
  fillPermissions(d, 'antigravity');
  assert.deepEqual(d, { agentMode: '', toolPermission: 'request-review', artifactReviewPolicy: 'asks-for-review', allowNonWorkspaceAccess: false });
  d = { providers: {} };
  fillPermissions(d, 'opencode');
  assert.deepEqual(d.permissions, OC_PERM);
  d = { permissions: [{ action: 'shell', resource: '*', effect: 'ask' }] };
  fillPermissions(d, 'opencode');
  assert.equal(d.permissions[0].effect, 'ask');
  d = { permission: 'ask' };
  fillPermissions(d, 'opencode');
  assert.ok(!('permissions' in d) && d.permission === 'ask');
  assert.ok(parseArgs(['--only', 'permissions']).only.has('permissions'));
  d = addHooks({}, CODEX_ROUTE.hooks);
  assert.match(d.hooks.PostToolUse[0].hooks[0].command, /jev-routing\/lint\.mjs"$/);
  const want = { PostToolUse: [CODEX_ROUTE.hooks.PostToolUse[0]] };
  const lintHook = { eventName: 'postToolUse', handlerType: 'command', command: want.PostToolUse[0].hooks[0].command,
    source: 'user', sourcePath: 'hooks.json', matcher: 'Edit|Write|MultiEdit', timeoutSec: 30, enabled: true,
    currentHash: 'sha256:' + 'a'.repeat(64), trustStatus: 'untrusted' };
  const select = (...hooks) => selectHooks(want, hooks, 'hooks.json');
  assert.deepEqual(select({ ...lintHook, command: 'mine' }, lintHook), [lintHook]);
  assert.throws(() => select(lintHook, lintHook), /Review/);
  for (const override of [{ enabled: false }, { trustStatus: 'modified' }, { source: 'plugin' }, { async: true },
    { eventName: 'preToolUse' }, { matcher: '.*' }, { timeoutSec: 600 }, { sourcePath: 'other' }, { command: 'mine' }]) {
    assert.throws(() => select({ ...lintHook, ...override }), /Review/);
  }
  // a settings file from before a hook existed gains it once, beside the hooks it already has
  d = addHooks({ hooks: { PreToolUse: [CODEX_ROUTE.hooks.PreToolUse[0], { matcher: 'Read', hooks: [{ type: 'command', command: 'mine' }] }] } }, CODEX_ROUTE.hooks);
  assert.deepEqual([d.hooks.PreToolUse.length, d.hooks.PostToolUse.length, d.hooks.Stop.length, d.hooks.UserPromptSubmit.length], [3, 2, 1, 1]);
  assert.match(d.hooks.UserPromptSubmit[0].hooks[0].command, /jev-routing\/design\.mjs"$/);
  assert.match(d.hooks.PreToolUse[2].hooks[0].command, /jev-routing\/agent-guard\.mjs"$/);
  assert.match(d.hooks.Stop[0].hooks[0].command, /jev-routing\/gate\.mjs"$/);
  assert.equal(JSON.stringify(addHooks(structuredClone(d), CODEX_ROUTE.hooks)), JSON.stringify(d));
  // co-author hook: refuses a Codex co-author on a commit, passes everything else
  const hook = (command) => spawnSync(process.execPath, [join(REPO, 'codex-pressure/hooks/no-coauthor.mjs')], { input: JSON.stringify({ tool_input: { command } }) }).status;
  assert.equal(hook('git commit -m "x\n\nCo-Authored-By: Codex <noreply@openai.com>"'), 2);
  assert.equal(hook('git commit -m "x\n\nCo-authored-by: Ana <ana@example.com>"'), 0);
  assert.equal(hook('git log --grep codex'), 0);
  assert.equal(opencodeDir({ OPENCODE_CONFIG_DIR: '/c' }, '/h'), '/c');
  assert.equal(opencodeDir({ XDG_CONFIG_HOME: '/x' }, '/h'), join('/x', 'opencode'));
  assert.equal(opencodeDir({}, '/h'), join('/h', '.config', 'opencode'));
  // Older updaters still run this entry point when verifying a new checkout.
  for (const script of ['keys.mjs', 'install-gui.mjs']) {
    const test = spawnSync(process.execPath, [join(REPO, 'installer', script), '--selftest'], { stdio: 'inherit', timeout: 60000 });
    assert.equal(test.status, 0, test.error?.message ?? script);
  }
  console.log('setup selftest ok');
}

// ---------- main ----------

async function main() {
  const known = { codex, jev, env, screenpipe, scihub, mcp, deskfleet, tmux, screenlive, freefall, 'codex-files': codexFiles, rules, 'agent-mcp': agentMcp, opencode, permissions, design, routing,
    'lint-check': () => DRY ? ['would', 'Approve model-tools hooks and check Codex routing and lint with Jev'] : installHooks(CODEX_HOME, CODEX_ROUTE.hooks), update };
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

if (direct) {
  if (o.error) { console.error(`${o.error}\n${USAGE}`); process.exitCode = 2; }
  else if (o.selftest) selftest();
  else await main();
}

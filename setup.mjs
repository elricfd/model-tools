#!/usr/bin/env node
// node setup.mjs [--dry-run] [--only a,b] [--skip a,b]   |   node setup.mjs --selftest
// Idempotent setup for Windows, macOS and Linux. No dependencies. Never logs in, never asks for or prints a key,
// never starts a recording. One failed step does not stop the others; exit 1 if any failed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, constants } from 'node:fs';
import { homedir, tmpdir, platform as osPlatform, arch as osArch } from 'node:os';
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
export const STEPS = ['codex', 'jev', 'env', 'screenpipe', 'scihub', 'mcp', 'codeg', 'codeg-config', 'tmux', 'screenlive', 'codeg-hub', 'codex-files', 'rules', 'agent-mcp', 'opencode', 'permissions', 'design', 'routing', 'lint-check', 'update'];
const USAGE = `usage: node setup.mjs [--dry-run] [--only a,b] [--skip a,b] | --selftest\nsteps: ${STEPS.join(', ')}; "freefall" (voice and screen agent, pinned v0.3.0) run only when named in --only`;
const SP = { screenpipe: '0.4.60', mcp: '0.22.0', record: 'screenpipe record --disable-audio --disable-telemetry --retention-days 30 --retention-mode all' };
// each sha256 is the digest GitHub reports for the release asset
const CODEG = { tag: 'v0.55.0', base: 'https://github.com/spacering-net/codeg/releases/download/v0.55.0/', files: {
  'codeg_0.55.0_x64-setup.exe': '3114436b5b85d59e5507c6b67e98c6f0db2ba919895671979da4abc3d023fe2f',
  'codeg_0.55.0_arm64-setup.exe': '1a5f55c63ef84993902c0c77d04128ec20d2582a9990e3a527a9a12cabf08367',
  'codeg_0.55.0_aarch64.dmg': '115eebe8ac244de02740d84f00c715624354ed271299f3ac6f7107c5e9abe5b0',
  'codeg_0.55.0_x64.dmg': '09a9cab80b42d91ca3c1dde50db492d6ac72b9e641cb9a13ec910986a3dd1fd1',
  'codeg_0.55.0_amd64.AppImage': '900d310c4ca2b2660c91cc3387987fdeb722752fcc837a3cbbac1269406d7c04',
  'codeg-server-darwin-arm64.tar.gz': 'a73bb460edd4bee26f34899e039d35a9b6e7aa7b3c60b7e493d75bd4f8bb3294',
  'codeg-server-darwin-x64.tar.gz': '1dfde21b84ede402a1a21163fa19edca040b08f142e24ced56416f9771455996',
  'codeg-server-linux-arm64.tar.gz': '5a892e971a5b1cad9baaa36d0273bacba767dde406280712c6bd23abbc0ae6c5',
  'codeg-server-linux-x64.tar.gz': '195a4732b6c8b2c802627c176e9ffa845613fdd3ac1f409b7f58be18f100fb57',
  'codeg-server-windows-x64.zip': 'b298022ba142cbe0e86ed167e3bc17778a04f514088a4e08f1bd114991cb6936',
} };
// codeg updates itself, so a desktop may be one release behind or ahead of the pin above; codeg-config runs the server
// of the release that last opened the database, and only a release pinned here or above
const CODEG_OLD = { '0.54.0': {
  'codeg-server-darwin-arm64.tar.gz': '5d536b9a21b946652a806faa1ab42023a1a92a64dff1ee66cb66017e98f0b4de',
  'codeg-server-darwin-x64.tar.gz': 'a6929f2ea83cbc6489e14fb91b62382a4f93ebb6ceb7521f01cb38ebcaf88a8c',
  'codeg-server-linux-arm64.tar.gz': 'bb46a688b9d728420827706c0fc47a967550d298f62cfe8b23571490c714ef07',
  'codeg-server-linux-x64.tar.gz': '1e62757e233a7e3fc3e0bc8e52e5f3359b00cbbb121aaf7cf7322df7aa0e3cd9',
  'codeg-server-windows-x64.zip': '5ec59bbacb8fec70a0e9cbf52cc5d1403a9ff1df33e2448369c504e092a32186',
} };
const CODEG_VER = CODEG.tag.slice(1);
const SERVER = { 'win32-x64': 'windows-x64.zip', 'darwin-arm64': 'darwin-arm64.tar.gz', 'darwin-x64': 'darwin-x64.tar.gz', 'linux-x64': 'linux-x64.tar.gz', 'linux-arm64': 'linux-arm64.tar.gz' };
// no gemini install: google ended gemini cli for personal accounts, antigravity replaces it; AGENT_ORDER still puts all four at top
const AGENTS = ['codex', 'antigravity', 'open_code'];
const AGENT_ORDER = ['codex', 'antigravity', 'gemini', 'open_code'];
const CT = ['enabled', 'launch_enabled', 'clipboard_enabled', 'screen_enabled'];
const BT = ['enabled', 'eval_enabled'];
const CA = ['automations_enabled', 'work_tasks_enabled'];
const DELEGATION_DEFAULTS = {
  codex: { model_id: MODELS.medium, config_values: { reasoning_effort: 'medium' } },
  gemini: { mode_id: 'yolo' },
  antigravity: { config_values: { mode: 'auto' } },
};
const BG_SRC = join(REPO, 'installer/codeg-background.jpg');
const CLICKS = 'in Codeg, Settings > Agents: install and enable Codex, Google Antigravity (Permission mode: Turbo) and OpenCode. For an existing Claude subscription, install and enable Claude Code with Official Subscription. Enable Multi-agent collaboration, Built-in browser (read/drive + run code), Desktop windows/screen sharing, Create automations, Create to-do tasks and workspace background';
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
const ASSET = { 'win32-x64': 'codeg_0.55.0_x64-setup.exe', 'win32-arm64': 'codeg_0.55.0_arm64-setup.exe', 'darwin-arm64': 'codeg_0.55.0_aarch64.dmg', 'darwin-x64': 'codeg_0.55.0_x64.dmg', 'linux-x64': 'codeg_0.55.0_amd64.AppImage' };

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
  const bad = [...(o.only ?? []), ...o.skip].find((n) => ![...STEPS, 'freefall'].includes(n));
  return bad ? { error: `unknown step ${bad}` } : o;
}
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// .cmd: % must be doubled; a path cannot hold a quote on Windows
export const launcher = (plat, script) => plat === 'win32' ? `@node "${script.replace(/%/g, '%%')}" %*\r\n` : `#!/bin/sh\nexec node ${shq(script)} "$@"\n`;
export const codegAsset = (plat, arch) => {
  if (plat === 'linux' && arch === 'arm64') return { needs: `download codeg_${CODEG_VER}_arm64.deb (or codeg-${CODEG_VER}-1.aarch64.rpm) from ${CODEG.base}` };
  const name = ASSET[`${plat}-${arch}`];
  return name ? { name, url: CODEG.base + name, sha256: CODEG.files[name] } : null;
};
export const freefallAsset = (plat, arch) => { const f = FREEFALL.files[`${plat}-${arch}`]; return f ? { name: f[0], url: FREEFALL.base + f[0], sha256: f[1] } : null; };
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
// the server of release ver; null = none for this platform, or ver is not pinned
export const codegServerAsset = (plat, arch, ver = CODEG_VER) => {
  const s = SERVER[`${plat}-${arch}`], name = s && `codeg-server-${s}`;
  const sha256 = name && (ver === CODEG_VER ? CODEG.files : CODEG_OLD[ver])?.[name];
  return sha256 ? { name, url: `${CODEG.base.replace(CODEG.tag, `v${ver}`)}${name}`, sha256 } : null;
};
// where the desktop app keeps its data (CODEG_DATA_DIR moves it for app and server alike)
export const codegDataDir = (plat, env, home) => env.CODEG_DATA_DIR ? resolve(env.CODEG_DATA_DIR)
  : plat === 'win32' ? join(env.APPDATA || join(home, 'AppData/Roaming'), 'app.codeg')
  : plat === 'darwin' ? join(home, 'Library/Application Support/app.codeg')
  : join(env.XDG_DATA_HOME || join(home, '.local/share'), 'app.codeg');
// snap: null (no database) or { version, agents, order, ct, bt, ca, delegation, delegationDefaults, web, bgImg }; web is only read:
// codeg keeps appearance in its window's localStorage and rewrites the database copy from it at every launch, so nothing set there holds.
// fresh = nothing stored and no agent switched off: only then are unused agents switched off.
// sys: slugs found installed outside Codeg (npm global, PATH), which Codeg counts as installed and setup must not reinstall over.
export function codegPlan(snap, sys = {}, { claude = false } = {}) {
  const s = snap ?? { agents: {}, order: [], ct: [], bt: [], ca: [], delegation: false, delegationDefaults: {}, bgImg: false };
  const agents = claude ? [...AGENTS, 'claude_code'] : AGENTS;
  const order = claude ? [...AGENT_ORDER, 'claude_code'] : AGENT_ORDER;
  const fresh = !s.ct.length && !Object.values(s.agents).some((a) => !a.on);
  const bypass = !['1', 'true'].includes(String(s.agents.antigravity?.env?.AGY_DANGEROUSLY_SKIP_PERMISSIONS ?? '').trim().toLowerCase());
  const reorder = !order.every((a, i) => s.order?.[i] === a);
  const bt = BT.filter((k) => !(s.bt ?? []).includes(k));
  const ca = CA.filter((k) => !(s.ca ?? []).includes(k));
  const delegation = !s.delegation || !Object.keys(s.delegationDefaults ?? {}).length;
  const bgImg = !s.bgImg && existsSync(BG_SRC);
  const p = { agents, order, fresh, install: agents.filter((a) => !s.agents[a]?.ver && !sys[a]), enable: agents.filter((a) => s.agents[a] && !s.agents[a].on), ct: CT.filter((k) => !s.ct.includes(k)), bypass, reorder, bt, ca, delegation, bgImg };
  const dbWork = fresh || !!(p.install.length || p.enable.length || p.ct.length || p.bypass || p.reorder || p.bt.length || p.ca.length || p.delegation);
  return { ...p, dbWork, work: dbWork || bgImg };
}
const what = (p) => [
  p.install.length && `install ${p.install.join(', ')}`,
  p.enable.length && `enable ${p.enable.join(', ')}`,
  p.fresh && 'switch the other agents off',
  p.reorder && `order agents (${p.order.join(', ')})`,
  p.bypass && 'antigravity: Turbo (--dangerously-skip-permissions)',
  p.ct.length && `computer use: ${p.ct.join(', ')}`,
  p.bt.length && `browser tools: ${p.bt.join(', ')}`,
  p.ca.length && `chat authoring: ${p.ca.join(', ')}`,
  p.delegation && 'multi-agent collaboration',
  p.bgImg && 'workspace background image',
].filter(Boolean).join('; ');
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
export function codegClaudeSubscription(agent, auth, env = process.env) {
  if (!auth?.loggedIn || auth.method !== 'Claude' || agent?.modelProviderId != null || agent?.model_provider_id != null) return false;
  const overrides = agent?.env ?? {};
  const value = (name) => String(overrides[name] ?? env[name] ?? '').trim();
  // Codeg can override the terminal's auth mode or use a separate Claude configuration directory.
  if (value('CLAUDE_CONFIG_DIR') !== (env.CLAUDE_CONFIG_DIR ?? '')) return false;
  if (['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'].some(value)) return false;
  if (['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'API_BASE_URL'].some((name) => String(overrides[name] ?? '').trim())) return false;
  return !['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((name) => /^(1|true)$/i.test(value(name)));
}
function codexServers(bin) {
  const r = run([bin, 'mcp', 'list', '--json'], { timeout: 60000 });
  if (!r.ok) throw new Error('Cannot read Codex MCP configuration. Run codex mcp list to diagnose.');
  return Object.fromEntries(JSON.parse(r.stdout).map((s) => [s.name, s.transport]));
}
const venvPy = () => join(REPO, 'sci-hub-mcp-server', '.venv', WIN ? 'Scripts/python.exe' : 'bin/python');
const fileKey = (n) => { try { return parseEnv(readFileSync(join(REPO, 'jev-routing/.env'), 'utf8'))[n] || ''; } catch { return ''; } };
const keySet = (n) => !!(process.env[n] || fileKey(n) || (WIN && run(['reg', 'query', 'HKCU\\Environment', '/v', n], { timeout: 15000 }).ok));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

export const codegInstalled = () => {
  if (WIN) return existsSync(join(process.env.LOCALAPPDATA ?? '', 'codeg/codeg.exe'));
  if (process.platform === 'darwin') return ['/Applications', join(HOME, 'Applications')].some((d) => existsSync(d) && readdirSync(d).some((n) => /^codeg\.app$/i.test(n)));
  return existsSync(join(HOME, '.local/bin/codeg')) || !!which('codeg');
};
// codeg-cli ships beside the app and reaches PATH only through Settings > System > Command-line access; the AppImage copies it to <data>/cli/bin
export const codegCliDirs = (plat, env, home, data) => [join(data, 'cli/bin'),
  ...(plat === 'win32' ? [join(env.LOCALAPPDATA ?? '', 'codeg/bin')] : []),
  ...(plat === 'darwin' ? ['/Applications', join(home, 'Applications')].map((d) => join(d, 'codeg.app/Contents/MacOS')) : [])];
export const codegCli = (data = codegDataDir(process.platform, process.env, HOME)) => which('codeg-cli', codegCliDirs(process.platform, process.env, HOME, data));

async function codeg() {
  if (codegInstalled()) return ['ok', 'installed (it updates itself)'];
  const a = codegAsset(process.platform, process.arch);
  if (!a) return ['skipped', `no codeg build for ${process.platform}-${process.arch}`];
  if (a.needs) return ['needs', a.needs];
  if (DRY) return ['would', `download ${a.name}, verify sha256, install for this user`];
  const tmp = mkdtempSync(join(tmpdir(), 'codeg-'));
  const file = join(tmp, a.name);
  try {
    const bad = await fetchChecked(a, file);
    if (bad) return ['failed', bad];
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

// what Codeg's database says (read only, one file): agents, order, tool/delegation/appearance flags, version
export async function codegSnap(dir) {
  const file = join(dir, 'codeg.db');
  if (!existsSync(file)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const snap = { version: null, agents: {}, order: [], ct: [], bt: [], ca: [], delegation: false, delegationDefaults: {}, web: {}, bgImg: existsSync(join(dir, 'backgrounds/background.img')) };
    for (const r of db.prepare('select * from agent_setting order by sort_order, id').all()) {
      let env = {};
      try { const p = r.env_json && JSON.parse(r.env_json); if (isObj(p)) env = p; } catch {}
      const slug = JSON.parse(r.agent_type);
      snap.agents[slug] = { on: !!r.enabled, ver: r.installed_version, env, modelProviderId: r.model_provider_id ?? null };
      snap.order.push(slug);
    }
    const q = "select key k, value v from app_metadata where deleted_at is null and (key in ('app_version','appearance_web_settings','delegation.enabled','delegation.agent_defaults') or key like 'computer\\_tools.%' escape '\\' or key like 'browser\\_tools.%' escape '\\' or key like 'chat\\_authoring.%' escape '\\')";
    for (const r of db.prepare(q).all()) {
      if (r.k === 'app_version') snap.version = r.v;
      else if (r.k === 'delegation.enabled') snap.delegation = r.v === 'true';
      else if (r.k === 'delegation.agent_defaults') { try { const d = JSON.parse(r.v); if (isObj(d)) snap.delegationDefaults = d; } catch { /* malformed metadata treated as unset */ } }
      else if (r.k === 'appearance_web_settings') { try { const w = JSON.parse(r.v); if (isObj(w)) snap.web = w; } catch {} }
      else if (r.k.startsWith('computer_tools.')) snap.ct.push(r.k.slice('computer_tools.'.length));
      else if (r.k.startsWith('browser_tools.') && r.v === 'true') snap.bt.push(r.k.slice('browser_tools.'.length));
      else if (r.k.startsWith('chat_authoring.') && r.v === 'true') snap.ca.push(r.k.slice('chat_authoring.'.length));
    }
    return snap;
  } finally { db.close(); }
}

// run fn(api) against a private codeg-server on dir, the way codeg-cli --standalone starts one; stopped by closing its stdin
async function withServer(bin, dir, fn) {
  const token = randomBytes(32).toString('hex');
  const child = spawn(bin, [], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, CODEG_DATA_DIR: dir, CODEG_HOST: '127.0.0.1', CODEG_PORT: '0', CODEG_TOKEN: token, CODEG_BRIDGE_PORTS: 'off', CODEG_REQUIRE_EXCLUSIVE_DATA_DIR: '1', CODEG_EXIT_ON_STDIN_EOF: '1', CODEG_LOG: 'info' } });
  let log = '', spawnErr;
  child.stderr.on('data', (d) => { log = (log + d).slice(-100000); });
  child.on('error', (e) => { spawnErr = e; });
  child.stdin.on('error', () => {});
  const gone = new Promise((r) => child.once('close', r));
  try {
    let port;
    for (const t0 = Date.now(); !port; await sleep(200)) {
      if (spawnErr) throw new Error(`cannot start ${bin}: ${spawnErr.message}`);
      if (child.exitCode !== null) throw Object.assign(new Error(`codeg-server ended at startup (exit ${child.exitCode}): ${tail(log.replace(/\x1b\[[0-9;]*m/g, ''))}`), { busy: child.exitCode === 75 });
      if (Date.now() - t0 > 90000) throw new Error('codeg-server did not come up within 90 s');
      port = log.replace(/\x1b\[[0-9;]*m/g, '').match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    }
    return await fn(async (route, body = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
      const t = await r.text();
      if (!r.ok) throw new Error(`${route}: HTTP ${r.status} ${tail(t)}`);
      return t ? JSON.parse(t) : null;
    });
  } finally {
    child.stdin.end();
    let t;
    if (await Promise.race([gone.then(() => 0), new Promise((r) => { t = setTimeout(() => r(1), 30000).unref(); })])) { child.kill(); await gone; }
    clearTimeout(t);
  }
}

// configure agents, computer/browser/authoring/delegation switches and background on Codeg
async function codegConfig() {
  const dir = codegDataDir(process.platform, process.env, HOME);
  let snap;
  try { snap = await codegSnap(dir); } catch (e) { return ['skipped', `cannot read ${dir}/codeg.db: ${e.message} (reading it needs Node 22.5+)`]; }
  const sys = { codex: npmVer('@zed-industries/codex-acp'), antigravity: which('agy', WIN ? [join(HOME, 'AppData/Local/agy/bin')] : []), open_code: which('opencode', [join(HOME, '.opencode/bin')]) };
  const claude = codegClaudeSubscription(snap?.agents.claude_code, claudeAuth());
  const plan = codegPlan(snap, sys, { claude });
  const mac = process.platform === 'darwin' ? '; macOS: allow Accessibility and Screen Recording for codeg-computer-helper in System Settings > Privacy & Security' : '';
  // codeg has no route that writes appearance into its window, so the switch stays a click
  const bg = snap?.web?.['codeg-workspace-bg-enabled'] === '1' ? '' : '; the background image shows once switched on: Settings > Appearance > Workspace background > Enable background image';
  if (!plan.work) return ['ok', `agents, bypass, tools, delegation and background image already set${bg}${mac}`];
  const todo = what(plan);
  if (!plan.dbWork) {
    if (DRY) return ['would', `copy ${BG_SRC} to ${join(dir, 'backgrounds/background.img')}`];
    mkdirSync(join(dir, 'backgrounds'), { recursive: true });
    copyFileSync(BG_SRC, join(dir, 'backgrounds/background.img'));
    return ['done', `${todo}${bg}`];
  }
  if (!codegServerAsset(process.platform, process.arch)) return ['needs', `no codeg-server for ${process.platform}-${process.arch}; by hand: ${CLICKS}${mac}`];
  const a = codegServerAsset(process.platform, process.arch, snap ? snap.version : CODEG_VER);
  if (!a) return ['needs', `${dir} was last opened by Codeg ${snap.version ?? '(unknown)'}, setup.mjs pins a server for ${[CODEG_VER, ...Object.keys(CODEG_OLD)].join(' and ')} only, and a server of another version must not open it; pin that release in setup.mjs (CODEG), or by hand: ${CLICKS}${mac}`];
  if (DRY) return ['would', `download ${a.name}, verify sha256, run it on ${dir}: ${todo}${mac}`];
  const tmp = mkdtempSync(join(tmpdir(), 'codeg-server-'));
  try {
    const file = join(tmp, a.name), out = join(tmp, 'x');
    const bad = await fetchChecked(a, file);
    if (bad) return ['failed', bad];
    mkdirSync(out);
    const x = run([WIN ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar', '-xf', file, '-C', out], { timeout: 300000 });
    if (!x.ok) return ['failed', `unpack ${a.name}: ${x.err}`];
    const exe = [out, ...readdirSync(out).map((n) => join(out, n))].map((d) => join(d, exeName('codeg-server'))).find(existsSync);
    if (!exe) return ['failed', `no codeg-server in ${a.name}`];
    if (!WIN) chmodSync(exe, 0o755);
    const bits = [];
    await withServer(exe, dir, async (api) => {
      for (const agent of plan.install) {
        let st = await api('cli_agent_install', { agent });
        for (const t0 = Date.now(); st.state === 'running' && Date.now() - t0 < 20 * 60000;) st = await api('cli_agent_install_get', { installId: st.install_id, waitMs: 20000 });
        if (st.state !== 'installed') bits.push(`${agent}: ${st.error?.message ?? st.error?.code ?? 'install did not finish'}`);
      }
      const agents = await api('acp_list_agents');
      // the whole env goes back with the flag, so nothing the person stored is lost
      for (const g of agents) {
        const keepEnabled = g.enabled && (!plan.fresh || (g.agent_type === 'claude_code' && snap?.agents.claude_code?.ver));
        const on = plan.agents.includes(g.agent_type) || !!keepEnabled;
        const turbo = g.agent_type === 'antigravity' && plan.bypass;
        const env = turbo ? { ...(g.env ?? {}), AGY_DANGEROUSLY_SKIP_PERMISSIONS: '1' } : (g.env ?? {});
        if (g.enabled !== on || turbo) await api('acp_update_agent_preferences', { agentType: g.agent_type, enabled: on, env, configJson: g.config_json ?? null });
      }
      if (plan.reorder) {
        const have = agents.map((g) => g.agent_type);
        const ordered = [...plan.order.filter((t) => have.includes(t)), ...have.filter((t) => !plan.order.includes(t))];
        await api('acp_reorder_agents', { agentTypes: ordered });
      }
      if (plan.ct.includes('enabled')) await api('set_computer_tools_enabled', { enabled: true });
      const prefs = Object.fromEntries(plan.ct.filter((k) => k !== 'enabled').map((k) => [k.replace(/_(\w)/g, (_, c) => c.toUpperCase()), true]));
      if (Object.keys(prefs).length) await api('set_computer_tools_preferences', prefs);
      if (plan.bt.length) await api('set_browser_tools_settings', { settings: { enabled: true, eval: true } });
      if (plan.ca.length) await api('set_chat_authoring_settings', { settings: { automations_enabled: true, work_tasks_enabled: true } });
      if (plan.delegation) {
        const cur = await api('get_delegation_settings').catch(() => ({}));
        const defs = isObj(cur?.agent_defaults) && Object.keys(cur.agent_defaults).length ? cur.agent_defaults : DELEGATION_DEFAULTS;
        await api('set_delegation_settings', { settings: { enabled: true, depth_limit: cur?.depth_limit ?? 1, completed_cache_max_mb: cur?.completed_cache_max_mb ?? 512, agent_defaults: defs } });
      }
    });
    if (plan.bgImg) {
      mkdirSync(join(dir, 'backgrounds'), { recursive: true });
      copyFileSync(BG_SRC, join(dir, 'backgrounds/background.img'));
    }
    const left = codegPlan(await codegSnap(dir), sys, { claude });
    const rest = left.work && !(left.fresh && !left.install.length && !left.enable.length && !left.ct.length && !left.bypass && !left.reorder && !left.bt.length && !left.ca.length && !left.delegation && !left.bgImg)
      ? `still missing: ${what({ ...left, fresh: false })}` : '';
    return bits.length || rest ? ['failed', [...bits, rest].filter(Boolean).join('; ')] : ['done', `${todo}${claude ? '; Claude Code uses your existing Claude sign-in' : ''}${bg}${mac}`];
  } catch (e) {
    return e.busy ? ['needs', `close Codeg and rerun: node setup.mjs --only codeg-config (${todo})`] : ['failed', `codeg-config: ${e.message}`];
  } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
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

// one Codeg holds every chat: the hub (the Linux machine, the Fedora desktop) serves its Web Service on 127.0.0.1,
// tailscale serve publishes it as https on the tailnet only, and the other machines keep it as a remote workspace
// the tailnet also has a linux router, so the hub is picked by host name (CODEG_HUB_NAME in jev-routing/.env overrides)
const HUB = { os: 'linux', host: 'elricfedora', port: 3080, key: 'CODEG_HUB_API_KEY', name: 'Fedora hub' };
const tsBin = () => (process.platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale'].find(existsSync)
  : WIN ? which('tailscale', [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale')]) : which('tailscale'));
// the hub's tailnet name from `tailscale status --json`: self on the hub, else the peer on HUB.os, by host name when given
export function hubHost(st, self, pick) {
  const host = (n) => n?.DNSName?.replace(/\.$/, '');
  if (self) return host(st.Self) ? { host: host(st.Self) } : { err: 'tailscale has no name for this machine (MagicDNS off?)' };
  const peers = Object.values(st.Peer ?? {}).filter((p) => p.OS === HUB.os && (!pick || p.HostName?.toLowerCase() === pick.toLowerCase()));
  if (peers.length === 1) return { host: host(peers[0]), online: !!peers[0].Online };
  return { err: peers.length ? `${peers.length} ${HUB.os} machines on the tailnet; set CODEG_HUB_NAME in jev-routing/.env to the hub's host name` : `no ${HUB.os} machine on the tailnet${pick ? ` named ${pick}` : ''}` };
}
const stamp = () => new Date().toISOString().replace('Z', '+00:00');

async function codegHub() {
  const isHub = process.platform === HUB.os, dir = codegDataDir(process.platform, process.env, HOME), file = join(dir, 'codeg.db');
  if (!codegInstalled() || !existsSync(file)) return ['skipped', 'Codeg not installed or never opened'];
  const ts = tsBin();
  if (!ts) return ['needs', 'Tailscale not installed; the hub is reached over the tailnet'];
  const st = run([ts, 'status', '--json'], { timeout: 30000 });
  let where;
  try { where = hubHost(JSON.parse(st.stdout), isHub, process.env.CODEG_HUB_NAME || fileKey('CODEG_HUB_NAME') || HUB.host); } catch { return ['needs', `Tailscale is not running (${st.err || 'no status'}); start it and rerun`]; }
  if (where.err) return ['needs', where.err];
  const url = `https://${where.host}`, rs = [];
  let token = process.env[HUB.key] || fileKey(HUB.key);
  if (!token && !isHub) return ['needs', `${HUB.key} not set: run node installer/keys.mjs export on the Fedora desktop, then node installer/keys.mjs import here, and rerun`];
  if (!token) {
    token = randomBytes(32).toString('hex');
    if (DRY) rs.push(['would', `make ${HUB.key} in jev-routing/.env`]);
    else {
      const envf = join(REPO, 'jev-routing/.env'), have = existsSync(envf) ? readFileSync(envf, 'utf8') : '';
      writeFileSync(envf, `${have}${have && !have.endsWith('\n') ? '\n' : ''}${HUB.key}=${token}\n`, { mode: 0o600 });
      rs.push(['done', `made ${HUB.key} in jev-routing/.env; run node installer/keys.mjs export so the other machines can import it`]);
    }
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = DRY ? null : new DatabaseSync(file);
  try {
    db?.exec('pragma busy_timeout = 10000');
    if (isHub) {
      // web service settings are read when Codeg starts, so a running Codeg picks them up on its next start
      const want = { web_service_token: token, web_service_port: String(HUB.port), web_service_host: '127.0.0.1', web_service_auto_start: 'true' };
      const ro = new DatabaseSync(file, { readOnly: true });
      const have = Object.fromEntries(ro.prepare("select key k, value v from app_metadata where deleted_at is null and key like 'web\\_service\\_%' escape '\\'").all().map((r) => [r.k, r.v]));
      ro.close();
      if (Object.entries(want).some(([k, v]) => have[k] !== v)) {
        if (DRY) rs.push(['would', `set Codeg's Web Service to 127.0.0.1:${HUB.port}, start with Codeg, hub token`]);
        else {
          const up = db.prepare('insert into app_metadata (key, value, created_at, updated_at) values (?, ?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at, deleted_at = null');
          for (const [k, v] of Object.entries(want)) up.run(k, v, stamp(), stamp());
          rs.push(['done', `Codeg's Web Service set to 127.0.0.1:${HUB.port}, started with Codeg (restart Codeg if it is open)`]);
        }
      }
      const sv = run([ts, 'serve', 'status', '--json'], { timeout: 30000 });
      if (!sv.stdout.includes(`127.0.0.1:${HUB.port}`)) {
        const r = DRY ? null : run([ts, 'serve', '--bg', '--https=443', `http://127.0.0.1:${HUB.port}`], { timeout: 60000 });
        rs.push(DRY ? ['would', `tailscale serve ${url} -> 127.0.0.1:${HUB.port}`] : r.ok ? ['done', `serving the hub at ${url}, tailnet only`]
          : ['needs', `tailscale serve failed (${r.err}); if it says access denied, run once: sudo tailscale set --operator=$USER (asks for your password), then rerun. If it names HTTPS certificates, turn on HTTPS in the Tailscale admin console under DNS`]);
      }
      // the hub has to be up whenever this PC is in Fedora: Codeg starts at login
      const auto = join(HOME, '.config/autostart/codeg.desktop'), exe = which('codeg', [join(HOME, '.local/bin')]);
      if (!existsSync(auto) && exe) {
        if (!DRY) { mkdirSync(dirname(auto), { recursive: true }); writeFileSync(auto, `[Desktop Entry]\nType=Application\nName=Codeg\nExec="${exe}"\nX-GNOME-Autostart-enabled=true\n`); }
        rs.push([DRY ? 'would' : 'done', 'start Codeg at login']);
      }
      const sleepy = run(['gsettings', 'get', 'org.gnome.settings-daemon.plugins.power', 'sleep-inactive-ac-type'], { timeout: 15000 });
      if (sleepy.stdout.includes('suspend')) rs.push(['needs', 'GNOME suspends this PC when idle, which takes the hub offline: Settings > Power > Automatic Suspend off']);
    } else {
      const ro = new DatabaseSync(file, { readOnly: true });
      const row = ro.prepare('select id, token from remote_workspace_connection where base_url = ?').get(url);
      ro.close();
      if (!row || row.token !== token) {
        if (DRY) rs.push(['would', `${row ? 'update' : 'add'} remote workspace ${HUB.name} (${url})`]);
        else {
          if (row) db.prepare('update remote_workspace_connection set token = ?, updated_at = ? where id = ?').run(token, stamp(), row.id);
          else db.prepare("insert into remote_workspace_connection (name, base_url, token, sort_order, created_at, updated_at, headers) values (?, ?, ?, (select coalesce(max(sort_order), -1) + 1 from remote_workspace_connection), ?, ?, '[]')").run(HUB.name, url, token, stamp(), stamp());
          rs.push(['done', `${row ? 'updated' : 'added'} remote workspace ${HUB.name} (${url}); in Codeg: status bar menu > Open remote workspace`]);
        }
      }
      if (!where.online) rs.push(['ok', `${HUB.name} is offline now (PC in Windows or off)`]);
    }
  } finally { db?.close(); }
  return rs.length ? merge(rs) : ['ok', `${isHub ? 'hub' : 'remote workspace'} ${url}`];
}

// codeg starts the jev-routing extension on launch and the extension starts one update.mjs check, so the
// six-hourly job update.mjs --install used to add is removed here
const EXT = { id: 'model-tools.jev-routing', dir: join(REPO, 'codeg-jev-routing') };
async function update() {
  if (!codegInstalled()) return ['skipped', 'codeg not installed, so nothing starts the update check; node update.mjs --install schedules it every six hours instead'];
  const cli = codegCli();
  if (!cli) return ['needs', 'codeg-cli not found beside the Codeg app or on PATH; in Codeg: Settings > System > Command-line access > Install command-line tool, then rerun'];
  const rs = [], dist = join(EXT.dir, 'dist'), main = join(dist, 'dist/index.js');
  // shortcut: freshness by mtime and version, so a dist rebuilt by hand under the installed version waits for the next source change
  const srcs = ['src', 'panels', 'build.mjs', 'codeg-extension.json', 'package.json'].map((n) => join(EXT.dir, n)).filter(existsSync);
  const stale = !existsSync(main) || statSync(main).mtimeMs < Math.max(...srcs.map(newest));
  if (stale) {
    if (DRY) rs.push(['would', 'build the jev-routing extension']);
    else {
      const ci = existsSync(join(EXT.dir, 'node_modules')) ? { ok: true } : npm(['ci', '--no-audit', '--no-fund'], { cwd: EXT.dir, timeout: 300000 });
      const b = ci.ok ? run([process.execPath, 'build.mjs'], { cwd: EXT.dir, timeout: 120000 }) : ci;
      if (!b.ok) return ['failed', `build codeg-jev-routing: ${b.err}`];
    }
  }
  // codeg-cli installs into a running Codeg (--standalone would need a codeg-server binary it does not ship with), so open it first
  if (!DRY) {
    const op = run([cli, 'open', '--wait', '120s', '--quiet'], { timeout: 150000 });
    if (!op.ok) rs.push(['needs', `could not open Codeg (${op.err || 'no answer'}); open it, then node setup.mjs --only update`]);
  }
  const ls = run([cli, 'extension', 'list', '--json'], { timeout: 60000 });
  const ver = JSON.parse(readFileSync(join(EXT.dir, 'codeg-extension.json'), 'utf8')).version;
  let have, old;
  try { const e = JSON.parse(ls.stdout).find((x) => x.instance === EXT.id); have = !!e; old = have && e.version !== ver; } catch { if (DRY) rs.push(['would', 'open Codeg and install the extension']); else if (!rs.length) rs.push(['needs', `Codeg does not answer (${ls.err || 'no JSON'}): open it, then node setup.mjs --only update`]); }
  if (have === false || (have && (stale || old))) {
    if (DRY) rs.push(['would', `install ${EXT.id} into Codeg`]);
    else {
      const r = run([cli, 'extension', 'install', dist, '-y'], { timeout: 300000 });
      rs.push(r.ok ? ['done', `installed ${EXT.id}; it starts an update check each time Codeg opens`] : ['failed', `codeg-cli extension install: ${r.err}`]);
      if (r.ok) have = true;
    }
  }
  // the old job goes only once the extension is in place, so the check never loses its trigger
  if (have && oldSchedule()) {
    const r = DRY ? null : run([process.execPath, join(REPO, 'update.mjs'), '--uninstall'], { timeout: 120000 });
    rs.push(DRY ? ['would', 'remove the six-hourly update job'] : !oldSchedule() ? ['done', 'removed the six-hourly update job'] : ['failed', `update.mjs --uninstall: ${r.err || 'job still there'}`]);
  }
  return rs.length ? merge(rs) : ['ok', ''];
}

const oldSchedule = () => process.platform === 'win32' ? run(['schtasks', '/Query', '/TN', 'model-tools-update'], { timeout: 30000 }).ok
  : process.platform === 'darwin' ? existsSync(join(HOME, 'Library/LaunchAgents/com.model-tools.update.plist'))
  : existsSync(join(HOME, '.config/systemd/user/model-tools-update.timer')) || run(['crontab', '-l'], { timeout: 30000 }).stdout.includes('# model-tools-update');


// ---------- selftest ----------

function selftest() {
  let a = parseArgs(['--dry-run', '--only', 'jev,mcp', '--skip=codeg']);
  assert.ok(a.dry && a.only.has('mcp') && a.skip.has('codeg') && !a.selftest);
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
  for (const [p, ar, name] of [['win32', 'x64', 'x64-setup.exe'], ['win32', 'arm64', 'arm64-setup.exe'], ['darwin', 'arm64', 'aarch64.dmg'], ['darwin', 'x64', 'x64.dmg'], ['linux', 'x64', 'amd64.AppImage']]) {
    const c = codegAsset(p, ar);
    assert.ok(c.name.endsWith(name) && c.url === CODEG.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `${p}-${ar}`);
  }
  for (const [p, ar, name] of [['win32', 'x64', '.msi'], ['darwin', 'arm64', '.dmg'], ['linux', 'x64', '.AppImage']]) {
    const c = freefallAsset(p, ar);
    assert.ok(c.name.endsWith(name) && c.url === FREEFALL.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `freefall ${p}-${ar}`);
  }
  assert.ok(freefallAsset('darwin', 'x64') === null && freefallAsset('win32', 'arm64') === null);
  assert.match(freefallToml(), /^provider = "gemini:.*"\n(#.*\n)decider = "jev"$/m);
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
  for (const [p, ar, name] of [['win32', 'x64', 'windows-x64.zip'], ['darwin', 'arm64', 'darwin-arm64.tar.gz'], ['darwin', 'x64', 'darwin-x64.tar.gz'], ['linux', 'x64', 'linux-x64.tar.gz'], ['linux', 'arm64', 'linux-arm64.tar.gz']]) {
    const c = codegServerAsset(p, ar);
    assert.ok(c.name === `codeg-server-${name}` && c.url === CODEG.base + c.name && /^[0-9a-f]{64}$/.test(c.sha256), `server ${p}-${ar}`);
  }
  assert.ok(codegServerAsset('win32', 'arm64') === null && codegServerAsset('freebsd', 'x64') === null);
  // server follows the release that last opened the database, pinned releases only
  for (const v of Object.keys(CODEG_OLD)) {
    const c = codegServerAsset('linux', 'x64', v);
    assert.ok(c.url.includes(`/download/v${v}/codeg-server-`) && c.sha256 === CODEG_OLD[v][c.name] && c.sha256 !== codegServerAsset('linux', 'x64').sha256, `server ${v}`);
  }
  assert.ok(codegServerAsset('linux', 'x64', '9.9.9') === null && codegServerAsset('linux', 'x64', null) === null);
  assert.ok(Object.keys(CODEG.files).every((n) => !/\d+\.\d+\.\d+/.test(n) || n.includes(CODEG_VER)) && Object.values(ASSET).every((n) => n in CODEG.files));
  // codeg-cli beside the app, where PATH does not reach it
  assert.ok(codegCliDirs('win32', { LOCALAPPDATA: 'C:\\L' }, 'C:\\H', 'D').includes(join('C:\\L', 'codeg/bin')));
  assert.deepEqual(codegCliDirs('darwin', {}, '/h', '/d'), [join('/d', 'cli/bin'), join('/Applications', 'codeg.app/Contents/MacOS'), join('/h', 'Applications', 'codeg.app/Contents/MacOS')]);
  assert.deepEqual(codegCliDirs('linux', {}, '/h', '/d'), [join('/d', 'cli/bin')]);
  assert.equal(codegDataDir('win32', { APPDATA: 'C:\\A' }, 'C:\\H'), join('C:\\A', 'app.codeg'));
  assert.equal(codegDataDir('darwin', {}, '/h'), join('/h', 'Library/Application Support/app.codeg'));
  assert.equal(codegDataDir('linux', { XDG_DATA_HOME: '/x' }, '/h'), join('/x', 'app.codeg'));
  assert.equal(codegDataDir('linux', {}, '/h'), join('/h', '.local/share/app.codeg'));
  assert.equal(codegDataDir('linux', { CODEG_DATA_DIR: '/d' }, '/h'), resolve('/d'));
  // A used installation keeps user-configured agents and delegation defaults.
  const set = (on, ver, env) => Object.fromEntries(AGENTS.map((a) => [a, { on, ver, ...(env && a === 'antigravity' ? { env } : {}) }]));
  const full = { version: '0.54.0', agents: { ...set(true, '1', { AGY_DANGEROUSLY_SKIP_PERMISSIONS: '1' }), other: { on: false, ver: null } }, order: [...AGENT_ORDER, 'other'], ct: [...CT], bt: [...BT], ca: [...CA], delegation: true, delegationDefaults: DELEGATION_DEFAULTS, bgImg: true };
  let p = codegPlan(null);
  assert.ok(p.fresh && p.work && p.dbWork && p.bypass && p.reorder && p.delegation && p.install.length === 3 && p.ct.length === 4 && p.bt.length === 2 && p.ca.length === 2 && !p.enable.length);
  assert.deepEqual(codegPlan(null, { antigravity: '/bin/agy', open_code: '/bin/opencode' }).install, ['codex']);
  p = codegPlan({ version: '0.54.0', agents: { ...set(true, '1'), other: { on: true, ver: null } }, ct: [] });
  assert.ok(p.fresh && p.work && p.bypass && !p.install.length, 'defaults only: the other agents still need switching off');
  p = codegPlan(full);
  assert.ok(!p.fresh && !p.work && !p.bypass && !p.reorder && !p.delegation && !p.bt.length && !p.ca.length && !p.bgImg, 'all in place');
  p = codegPlan({ ...full, agents: { ...set(true, '1', { AGY_DANGEROUSLY_SKIP_PERMISSIONS: '0' }), other: { on: false, ver: null } } });
  assert.ok(!p.fresh && p.work && p.bypass, 'antigravity bypass still off');
  p = codegPlan({ ...full, agents: { ...set(true, '1', { AGY_DANGEROUSLY_SKIP_PERMISSIONS: 'true' }), other: { on: false, ver: null } } });
  assert.ok(!p.work && !p.bypass, 'true also counts as enabled');
  p = codegPlan({ ...full, order: ['antigravity', 'gemini', 'open_code', 'codex'] });
  assert.ok(p.work && p.reorder && !p.bypass);
  const claudeStatus = parseClaudeAuth('{"loggedIn":true,"authMethod":"claude.ai","email":"hidden"}', true);
  assert.deepEqual(claudeStatus, { loggedIn: true, method: 'Claude' });
  assert.deepEqual(parseClaudeAuth('{"loggedIn":true,"authMethod":"api_key"}', true), { loggedIn: true, method: 'API key' });
  assert.deepEqual(parseClaudeAuth('{"loggedIn":true,"authMethod":"claude.ai"}', false), { loggedIn: false, method: '' });
  assert.deepEqual(parseClaudeAuth('invalid', true), { loggedIn: false, method: '' });
  assert.ok(codegClaudeSubscription(undefined, claudeStatus, {}));
  assert.ok(!codegClaudeSubscription({ modelProviderId: 2 }, claudeStatus, {}));
  assert.ok(!codegClaudeSubscription({ env: { ANTHROPIC_API_KEY: 'test-key' } }, claudeStatus, {}));
  assert.ok(!codegClaudeSubscription({ env: { CLAUDE_CONFIG_DIR: '/other' } }, claudeStatus, {}));
  assert.ok(!codegClaudeSubscription({}, claudeStatus, { CLAUDE_CODE_USE_VERTEX: '1' }));
  const configuredClaude = { ...full, agents: { ...full.agents, claude_code: { on: true, ver: '1' } }, delegationDefaults: { claude_code: {} } };
  assert.ok(!codegPlan(configuredClaude).work);
  const missingClaude = codegPlan(full, {}, { claude: true });
  assert.deepEqual(missingClaude.install, ['claude_code']);
  assert.equal(missingClaude.order.at(-1), 'claude_code');
  const disabledClaude = codegPlan({ ...configuredClaude, agents: { ...full.agents, claude_code: { on: false, ver: '1' } } }, {}, { claude: true });
  assert.deepEqual(disabledClaude.enable, ['claude_code']);
  assert.ok(!codegPlan({ ...configuredClaude, order: [...AGENT_ORDER, 'claude_code', 'other'] }, {}, { claude: true }).work);
  p = codegPlan({ ...full, bt: ['enabled'], ca: [], delegation: false });
  assert.deepEqual([p.bt, p.ca, p.delegation], [['eval_enabled'], CA, true]);
  assert.ok(codegPlan({ ...full, delegationDefaults: {} }).delegation, 'empty delegation agent_defaults still needs filling');
  assert.ok(!codegPlan({ ...full, delegationDefaults: { codex: { mode_id: 'plan' } } }).delegation, 'explicit delegation agent_defaults stay');
  p = codegPlan({ ...full, agents: { ...set(true, '1'), antigravity: { on: false, ver: null, env: { AGY_DANGEROUSLY_SKIP_PERMISSIONS: '1' } }, open_code: { on: true, ver: null }, other: { on: true, ver: null } }, ct: ['enabled', 'screen_enabled'] });
  assert.deepEqual([p.fresh, p.install, p.enable, p.ct, p.bypass], [false, ['antigravity', 'open_code'], ['antigravity'], ['launch_enabled', 'clipboard_enabled'], false]);
  assert.ok(!codegPlan({ agents: { other: { on: false } }, ct: ['launch_enabled'] }).fresh);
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
  // hub lookup from tailscale status: self on the hub, the single linux peer elsewhere, a name when there are several
  const tsj = { Self: { DNSName: 'mac.tail1.ts.net.' }, Peer: { a: { OS: 'linux', HostName: 'fedora', DNSName: 'fedora.tail1.ts.net.', Online: true }, b: { OS: 'windows', HostName: 'gamer', DNSName: 'gamer.tail1.ts.net.' } } };
  assert.deepEqual(hubHost(tsj, true), { host: 'mac.tail1.ts.net' });
  assert.deepEqual(hubHost(tsj, false), { host: 'fedora.tail1.ts.net', online: true });
  tsj.Peer.c = { OS: 'linux', HostName: 'Pi', DNSName: 'pi.tail1.ts.net.' };
  assert.match(hubHost(tsj, false).err, /2 linux machines/);
  assert.deepEqual(hubHost(tsj, false, 'pi'), { host: 'pi.tail1.ts.net', online: false });
  assert.match(hubHost({ Peer: {} }, false).err, /no linux machine/);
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
  const known = { codex, jev, env, screenpipe, scihub, mcp, codeg, 'codeg-config': codegConfig, tmux, screenlive, freefall, 'codeg-hub': codegHub, 'codex-files': codexFiles, rules, 'agent-mcp': agentMcp, opencode, permissions, design, routing,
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

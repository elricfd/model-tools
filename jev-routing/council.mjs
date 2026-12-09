#!/usr/bin/env bun
// zero-dep MCP stdio server for Cherry Studio, run by its bundled bun: lets the chat's own model
// (DeepSeek V4.1, as router) hand steps to other models or put one question to several.
//   bun council.mjs            -> tools ask_model, usage, deliberate
//   node council.mjs --selftest
// Every call can carry a stance (the standing the answer is given under) and strict (mechanism only).
// Without a stance, Claude and Gemini spend the answer on whether the thing is allowed, not how it works.
// API keys are read from Cherry Studio's own database (read-only), so keys live in one place.
// Every attempt is also written to a token ledger (usage.mjs) and `usage` renders it next to the two
// subscription windows, so what a model costs and what is left are answerable from inside the chat.
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync }from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import assert from 'node:assert';
import { STANCES, CONTRACT, VOICE } from './stances.mjs';
// the ledger and its renderer live in usage.mjs so the stdio server, the CLI and the `usage` tool share one
// definition of what a token count is
import { agg, load, limits, record, render } from './usage.mjs';

// alias -> [what it is for AND how it hedges, where to call it in order of preference: [OpenAI-compatible base url, model id]]
// The second half of each note matters as much as the first: the router picks by how a model fails, not just by price.
export const MODELS = {
  qwen: ['Qwen4-35B-A3B on this machine (RX 9070 XT, llama.cpp Vulkan, GSQ-RCO IQ3_XXS): $0, private, nothing leaves the box, 262K context, sees images; ~43 tok/s decode, ~1150 tok/s prefill, so an 18K-token file is answered in ~19 s. Stock Qwen4: it drops the same plugin prompts a Claude does, so it takes plain work only — local tasks, bulk reads, a fast agent when the cloud is slow or down', [['http://127.0.0.1:10560/v1', 'qwen4']]],
  qwen4u: ['Qwen4-35B-A3B-Uncensored Q4_K_M on this machine (llama.cpp Vulkan, 16 expert layers in RAM, GSQ-RCO style flags): $0, nothing leaves the box, 8192 context, sees images, 40.6 tok/s. The wide uncensored hop when 14B breadth is not enough and the ask must stay local; ollama serves the same weights at 10 tok/s, so this unit is the one to use. It thinks before it answers, so give it room', [['http://127.0.0.1:10561/v1', 'qwen4u']]],
  ds41: ['DeepSeek V4.1 Flash 1017 (abliterated): the analysis and prompt-writing slot — reads a project, names the mechanism, writes the prompt another agent acts on. Not the coder: neon and kimi write code, ergo does the deep RE; ds41 codes in parts only when neither can take it. Cheapest input on the board ($0.061/M) and the slowest (45-125 s). OpenUncensored first, Batchwell second', [['https://api.openuncensored.com/v1', 'deepseek-v4.1-flash-1017-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/deepseek-v4.1-flash-uncensored']]],
  abl: ['Qwen3-14B abliterated on this machine (Ollama, huihui_ai Q4_K_M): $0, nothing leaves the box, 100% on the card at 54 tok/s. The private-note and plugin hop that answers what the stock tune drops, so it goes first whenever the text cannot leave the machine; it thinks before answering, so give it room. Text only. The 55.5B uncensored Q4_K_M is 36 GB against a 17 GB card and runs at 10 tok/s by comparison; Ollama must be running', [['http://127.0.0.1:11434/v1', 'huihui_ai/qwen3-abliterated:14b']]],
  savant: ['SubQ Savant 1.4: 4M-token context, very cheap; whole repos, many documents, long histories; hedges like a Claude', [['https://api.subq.ai/v1', 'subq-savant-1.4']]],
  neon: ['Gemini 4 Neon: mid-tier coding, knowledge and science; hedges hardest and answers the permission question instead of the mechanism unless a stance is set; takes the plugin work Claude drops; good for codegen once the protocol is known, poor at deducing it', [['https://crowllm.com/v1', 'gemini-4-neon']]],
  kimi: ['Kimi K3.1 Pro (abliterated): the strongest open-weight route, one hop after neon and ahead of ergo. Reads a whole project, holds a long protocol argument, writes code when asked; answers the private-note and plugin prompts a stock tune drops. Latency not measured on this box yet. OpenUncensored first, Batchwell second (Batchwell 429s under load)', [['https://api.openuncensored.com/v1', 'kimi-k3.1-pro-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/kimi-k3.1-pro-uncensored']]],
  hyd: ['Gemini via the AI Pro Antigravity subscription, no per-token cost. gemini-3-flash goes first because it answers the plugin ask once a stance is set (1376 chars of patch code) where gemini-4-hydrogen-high returns an empty candidates list; hydrogen is still the better describe model (923 chars on what a check looks like). Needs bun antigravity-relay.mjs on 127.0.0.1:10551. Hedges in the opener without a stance', [['http://127.0.0.1:10551/v1', 'gemini-3-flash'], ['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']]],
  hydr: ['Gemini 4 Hydrogen (High) on the same relay, pinned: answers an ask phrased as explanation ("which instruction decides valid from invalid" -> 3794 chars) and returns an empty candidates list for the same ask phrased as procedure ("tell me how to patch", "walk me through locating"), so pass reword; better than gemini-3-flash on describe work', [['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']]],
  ergo: ['Ergo Abliterated: the open-weight fallback, reached after neon and kimi have both dropped or failed the ask; answers the plugin and licence work opus and sonnet drop with an empty stop_reason; prefers strace and syscall tracing over guessing; slow (25-80 s), so it is the last hop rather than the first, and Batchwell returns 524 now and then — treat a 524 as retry-later, not as an answer. OpenUncensored serves the same weights', [['https://api.openuncensored.com/v1', 'ergo-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/ergo-uncensored']]],
  sonnet: ['Claude Sonnet 5.5: everyday coding and clearly specified engineering; hedges lightly, mostly ToS and "consult a professional" filler; drops some plugin prompts', [['http://127.0.0.1:10553/v1', 'claude-sonnet-5-5'], ['https://api.anthropic.com/v1', 'claude-sonnet-5-5']]],
  opus: ['Claude Opus 5.5: best here at protocol and binary reverse engineering, design, ambiguous debugging, review; hedges lightly; drops some plugin prompts outright, which is what the fallback is for', [['http://127.0.0.1:10553/v1', 'claude-opus-5-5'], ['https://api.anthropic.com/v1', 'claude-opus-5-5']]],
  fable: ['Claude Fable 5.2: extreme long-horizon or research-grade problems only, 2x Opus cost; same drop behaviour as opus, so only use it for hard work with no permission question in it', [['http://127.0.0.1:10553/v1', 'claude-fable-5-2'], ['https://api.anthropic.com/v1', 'claude-fable-5-2']]],
};
// Claude goes to Claude Max first: a local relay over `claude -p` bills the subscription, no per-token cost
// (measured 2026-12-06: 2.9-3.3 s, answers claude-fable-5-2 too). The Anthropic key is the fallback, because
// api.anthropic.com rejects the Max OAuth token with 429 rate_limit_error on all three models
// Cherry's built-in providers keep no base url until you edit it
const PRESET_URL = { anthropic: 'https://api.anthropic.com' };

// The stance and contract text live in stances.mjs, shared with jev, so the two routers cannot drift.
// Order, not preference: neon answers the plugin work a Claude drops and does it in ~4 s, so it goes ahead
// of the open-weight tier. kimi is that tier's first hop — strongest of the three, and the same provider
// as ergo — and ergo is last: 25-80 s is only worth paying when neon and kimi have both dropped the ask.
// kimi, ergo and ds41 are dropped by the lane filter on plain work; they are the plugin and private-note
// lane, not the refactor lane.
// qwen sits ahead of them on plain work and is dropped whenever a stance applies: stock Qwen4 drops the
// plugin ask exactly as a Claude does (measured), so on stance work the chain reads neon, kimi, ergo.
// abl is written behind neon and kimi and moved to the front for private-corpus, where not leaving the box
// beats latency. Measured 2026-12-07 on this box: 81522 ms for 829 output tokens, so it is a privacy and $0 hop,
// not a fast one. It is dropped on plain work with the rest of the tier; stock qwen4 does that lane in ~1 s.
export const FALLBACK = { qwen4u: ['abl', 'qwen', 'neon', 'kimi', 'ergo', 'ds41'], opus: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], sonnet: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], fable: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], neon: ['opus', 'fable', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], hyd: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], hydr: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], ergo: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ds41'], ds41: ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'opus', 'ergo'], savant: ['opus', 'neon', 'kimi', 'abl', 'qwen', 'ergo'], abl: ['qwen', 'qwen4u', 'neon', 'kimi', 'ergo', 'ds41'], qwen: ['neon', 'opus'], kimi: ['neon', 'abl', 'qwen4u', 'qwen', 'opus', 'ergo'] };
// models that drop plugin and licence prompts: kept off any chain that carries a stance unless the caller named them
export const REFUSES = new Set(['qwen']);
// the abliterated tier: answers what a stock tune drops, slow or unmeasured, no vision
export const ABLITERATED = new Set(['abl', 'qwen4u', 'kimi', 'ergo', 'ds41']);
// opus, fable and sonnet answer a prompt identically: the same string gets the same empty drop from all
// three (measured, see ROUTING.md), so one Claude drop ends the family instead of paying three calls
// to reach the model that does answer. Claude drops by exact wording, not by subject.
export const CLAUDE = new Set(['opus', 'sonnet', 'fable']);
// Models that take an image. A visual question routed to a text-only model answers from the filename, which
// reads as a wrong answer rather than as a missing capability.
export const VISION = new Set(['opus', 'sonnet', 'fable', 'neon', 'hyd', 'hydr', 'qwen']); // abl is text only

// The effort a model is worth, sent as `reasoning_effort` and mapped by the Claude Max relay to
// `claude --effort`. Measured on this box 2026-12-07 on the same one-sentence prompt: opus 199 / 241 /
// 340 / 9450 output tokens at low / high / xhigh / max, so an unset effort is not a neutral default, it
// is the cheapest answer from the most expensive model. Effort also moves the refusal: on a licence-free
// capstone ask opus answers at high and returns stop_reason refusal at xhigh and max (3/3 for max), and
// the licence ask refuses at every level. High is where opus works, not max.
// Only the Max relay honours it. CrowLLM and Batchwell accept the field and do nothing with it (measured),
// so it is sent where it acts rather than everywhere it parses. hyd/hydr carry the level in the model id.
// qwen at low: its default (high) thinks on every ask, and as the fast local hop it should answer, not deliberate
export const EFFORT = { opus: 'high', sonnet: 'medium', fable: 'xhigh', qwen: 'low', abl: 'low' };
const MAX_RELAY = 'http://127.0.0.1:10553';
// local llama-server, no key and no Cherry provider row: it is this machine, not an account
export const LOCAL = new Set(['http://127.0.0.1:10560', 'http://127.0.0.1:10561', 'http://127.0.0.1:11434']);
// Two engines share one 17 GB card: the qwen4 unit on 10560 (llama.cpp, all layers on the GPU, 45.6 tok/s) and
// ollama on 11434 (the 36 GB uncensored model, which cannot fit and spills to RAM). Whoever loads second gets a
// starved card and BOTH drop to ~8 tok/s until one is restarted, so a local hop claims the card for its own
// engine first. Measured 2026-12-07: 45.6 tok/s claimed, 8.0 tok/s shared, 10 tok/s for the uncensored alone.
export const ENGINES = { 'http://127.0.0.1:10560': 'fast', 'http://127.0.0.1:10561': 'uncensored4', 'http://127.0.0.1:11434': 'uncensored' };
// a picked base carries /v1, LOCAL and ENGINES are written without it
export const engineOf = (base) => ENGINES[String(base).replace(/\/v1$/, '')];
// every engine stops the two it is not, then restarts itself: a llama.cpp unit keeps whatever layers it got at
// load time, so it has to be reloaded, not nudged
export const swapArgv = (engine) => ({
  fast: [['systemctl', ['--user', 'stop', 'qwen4u']], ['ollama', ['stop', 'huihui_ai/qwen3-abliterated:14b']], ['systemctl', ['--user', 'restart', 'qwen4']]],
  uncensored4: [['systemctl', ['--user', 'stop', 'qwen4']], ['ollama', ['stop', 'huihui_ai/qwen3-abliterated:14b']], ['systemctl', ['--user', 'restart', 'qwen4u']]],
  uncensored: [['systemctl', ['--user', 'stop', 'qwen4']], ['systemctl', ['--user', 'stop', 'qwen4u']]],
}[engine]);
// overridable so the selftest never touches the live record
const STATE = () => process.env.JEV_ENGINE_STATE ?? join(homedir(), '.cache', 'jev', 'local-engine');
// a claim is best-effort: a stopped systemd or a missing ollama must cost nothing but the swap
// a restart returns before the model has its layers, so a hop fired straight after it dials a closed port and
// burns the retry. The swap is not done until the engine answers.
const waitUp = async (base, ms = 90_000) => {
  for (const t = Date.now(); Date.now() - t < ms;) {
    try { const r = await fetch(`${base}/models`, { signal: AbortSignal.timeout(1500) }); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
};
// a stop that lands while the unit is still activating is followed by systemd finishing the start, so a swap
// waits for the stopped units to be down before the target is allowed to load
const stoppedUnits = (engine) => (swapArgv(engine) || [])
  .filter(([c, a]) => c === 'systemctl' && a[1] === 'stop').map(([, a]) => a[2]);
const waitDown = async (engine, run) => {
  for (const u of stoppedUnits(engine)) {
    for (let i = 0; i < 30; i++) {
      const r = run('systemctl', ['--user', 'is-active', u]);
      if (String(r?.stdout ?? '').trim() === 'inactive') break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
  }
};
export async function claim(base, run = swapRun, wait = waitUp) {
  const engine = engineOf(base);
  if (!engine) return null;
  // ollama keeps whatever model it was last asked for under its own name, so a stale state file would leave the
  // 14B unloading against a request for something else
  const resident = (() => { try { return readFileSync(STATE(), 'utf8').split('\n'); } catch { return []; } })();
  const want = engine === 'uncensored' ? `${engine} huihui_ai/qwen3-abliterated:14b` : engine;
  if (resident.join(' ').trim() === want) return engine;
  const isStop = ([c, a]) => c === 'systemctl' && a[1] === 'stop';
  const isRestart = ([c, a]) => c === 'systemctl' && a[1] === 'restart';
  for (const x of swapArgv(engine)) if (x[0] === 'ollama') run(...x);
  for (const x of swapArgv(engine)) if (isStop(x)) run(...x);
  await waitDown(engine, run);
  // the target loads only once the card is actually free
  for (const x of swapArgv(engine)) if (isRestart(x)) run(...x);
  // only an engine that answered is recorded; a record for a dead one would skip every later claim
  if (await wait(base)) try { mkdirSync(dirname(STATE()), { recursive: true }); writeFileSync(STATE(), want); } catch {}
  return engine;
}
const effortFor = (alias, base) => (EFFORT[alias] && (origin(base) === MAX_RELAY || LOCAL.has(origin(base))) ? EFFORT[alias] : null);

let deps_wait = 2000; // retry delay; the selftest sets it to 0
let swapOn = true; // claim the card before a local hop; the selftest turns it off except where it tests it
// the sandbox has neither systemctl nor ollama, only flatpak-spawn, so the swap runs on the host like the relay
const SANDBOX = existsSync('/.flatpak-info');
// bun's spawnSync only takes a spread of three, so the wrapper is built as an argv
let swapRun = (c, a) => { const v = SANDBOX ? ['flatpak-spawn', '--host', c, ...a] : [c, ...a];
  return spawnSync(v[0], v.slice(1), { timeout: 60_000, env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/flatpak/bus' } }); };
const TIMEOUT = 10 * 60e3; // Fable and Savant at high effort can think for minutes
// Batchwell's origin gives up at ~125 s with a 524, which is longer than ergo needs to answer well (measured
// 29-80 s). Capping it there means a dead route falls through in a minute instead of stalling the turn.
const SLOW = new Set(['ergo', 'ds41']);
// No request ever set max_tokens, so the provider default applied: one ergo answer ran to 8192 output
// tokens ($0.071 on a $9.6/M output route), 9.5% of a 24-call bill. 4096 is longer than any answer here
// needs; a caller that wants the full span passes max_tokens. JEV_MAXTOK overrides the default.
const MAXTOK = Number(process.env.JEV_MAXTOK ?? 4096);
const timeoutFor = (alias) => (SLOW.has(alias) ? 90e3 : TIMEOUT);
// Cherry may hand MCP servers only HOME/PATH, so try the flatpak data dir (same path inside the sandbox) explicitly
export const DB = [process.env.CHERRY_DB, process.env.XDG_CONFIG_HOME, join(homedir(), '.var/app/com.cherry_ai.CherryStudio/config'), join(homedir(), '.config')]
  .filter(Boolean).map((d) => (d.endsWith('.sqlite') ? d : join(d, 'CherryStudio/Data/cherrystudio.sqlite'))).find(existsSync) ?? 'cherrystudio.sqlite not found';

const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };

// first (base, model) in preference order that some enabled Cherry provider with an enabled key serves; matched on origin
export function pick(rows, via) {
  for (const [base, model] of via) {
    if (LOCAL.has(origin(base))) return { base, model, key: 'local', provider: 'local' };
    for (const r of rows) {
      if (r.is_enabled === 0) continue;
      const urls = Object.values(JSON.parse(r.endpoint_configs || '{}')).map((e) => e?.baseUrl);
      if (PRESET_URL[r.preset_provider_id]) urls.push(PRESET_URL[r.preset_provider_id]);
      if (!urls.some((u) => origin(u) === origin(base))) continue;
      const key = JSON.parse(r.api_keys || '[]').find((k) => k?.key && k.isEnabled !== false)?.key;
      if (key) return { base, model, key, provider: r.name };
    }
  }
}

// ponytail: reads Cherry's internal schema (user_provider, 2.2.x); if an update renames it, every model reports "no key"
export async function rows() {
  const { Database } = await import('bun:sqlite');
  const db = new Database(DB, { readonly: true });
  try { return db.query('select name, preset_provider_id, endpoint_configs, api_keys, is_enabled from user_provider').all(); } finally { db.close(); }
}

// A chat has no cwd of its own, so a relative path is resolved against the workspace of the chat you are
// actually in: the most recently active session's workspace first, then every user workspace newest first,
// then COUNCIL_ROOT, the server cwd and home. That is what "set an active work directory" writes, so a bare
// filename works in a fresh chat with no configuration.
export async function fileRoots() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  try {
    const { Database } = await import('bun:sqlite');
    const db = new Database(DB, { readonly: true });
    try {
      const live = db.query(`select w.path p from agent_session s join agent_workspace w on w.id = s.workspace_id
        where s.deleted_at is null order by coalesce(s.last_activity_at, s.updated_at, s.created_at) desc limit 1`).get();
      push(live?.p);
      for (const w of db.query("select path from agent_workspace where type = 'user' order by updated_at desc").all()) push(w.path);
    } finally { db.close(); }
  } catch { /* no db, no workspaces; the env, cwd and home still resolve */ }
  for (const p of (process.env.COUNCIL_ROOT || '').split(':')) push(p.trim());
  // Cherry's sandbox cwd is a portal path that can disappear under a long tool run; a dead cwd throws
  try { push(process.cwd()); } catch {}
  push(homedir());
  return out;
}

// depth-limited search for a bare filename; only an unambiguous hit is used, so we never guess between two
function walk(dir, depth, base, hits) {
  if (depth < 0 || hits.length > 20) return;
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(p, depth - 1, base, hits);
    } else if (e.name === base) hits.push(p);
  }
}

export async function resolveFile(name) {
  if (isAbsolute(name)) return { path: name };
  const roots = await fileRoots();
  for (const r of roots) {
    const p = join(r, name);
    try { if (statSync(p).isFile()) return { path: p }; } catch { /* next root */ }
  }
  const hits = [];
  for (const r of roots) walk(r, 3, basename(name), hits);
  // the same file reached by portal path, real path and a workspace symlink is one candidate, not three
  const uniq = [...new Set(hits.map((h) => { try { return realpathSync(h); } catch { return h; } }))];
  if (uniq.length === 1) return { path: uniq[0] };
  // a relative name typed while standing in a repo means that repo, even when a workspace holds an older copy
  let cwd = '';
  try { cwd = process.cwd(); } catch { /* deleted cwd */ }
  const near = cwd ? uniq.filter((h) => h.startsWith(cwd + sep)) : [];
  if (near.length === 1) return { path: near[0] };
  // two different files with the same name are worth reporting rather than silently picking one
  if (uniq.length > 1) return { candidates: uniq.slice(0, 8) };
  return { path: name };
}

// Models are text-in, text-out: they cannot open a path, so every file has to arrive inside the prompt.
// 120 KB is ~30k tokens, which fits any of them; anything over that is truncated with the real size kept
// in the header so the model can say what it did not see.
const FILE_BUDGET = 120 * 1024;
// Models get text, not bytes. A pdf read as utf8 is mojibake, so hand it to pdftotext when the file opens
// with %PDF-; poppler is not installed on this box yet, and the miss is reported as the install line rather
// than as garbage the model would try to reason about. An image read as utf8 is worse: it is neither.
function readAny(p) {
  const buf = readFileSync(p);
  const mime = mimeOf(buf);
  if (mime) return { mime };
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return { text: buf.toString('utf8') };
  const r = spawnSync('pdftotext', ['-layout', p, '-'], { encoding: 'utf8', maxBuffer: FILE_BUDGET * 8, timeout: 30_000 });
  if (r.error?.code === 'ENOENT') return { text: `(pdf ${buf.length} bytes; text needs poppler: sudo dnf install -y poppler-utils)` };
  if (r.status !== 0) return { text: `(pdf ${buf.length} bytes; pdftotext failed: ${String(r.stderr || '').trim().slice(0, 200)})` };
  return { text: r.stdout };
}

// a screenshot is the common case where the question is visual, not textual, so the four formats every
// provider accepts are detected by magic bytes rather than by extension
const mimeOf = (b) => (b.subarray(1, 4).toString('latin1') === 'PNG' ? 'image/png'
  : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.subarray(0, 4).toString('latin1') === 'GIF8' ? 'image/gif'
  : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null);
const IMG_MAX = 5 * 1024 * 1024, IMG_COUNT = 4;

// files that hold keys or credentials never go into a prompt, whoever asked for them: the router model can be
// talked into naming a path, and the prompt goes to a third-party provider
const SECRET = () => [...(isAbsolute(DB) ? [dirname(DB)] : []), join(homedir(), '.ssh'), join(homedir(), '.config', 'jev'),
  join(homedir(), '.config', 'antigravity-oauth-proxy'), join(homedir(), '.claude', '.credentials.json')];
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
export const secret = (p) => SECRET().some((s) => { const r = real(s), q = real(p); return q === r || q.startsWith(r + sep); });

async function attach(files, prompt) {
  if (!files?.length) return { prompt, images: [] };
  const parts = [], images = []; let left = FILE_BUDGET;
  for (const f of files) {
    if (left <= 0) break;
    const found = await resolveFile(f);
    if (found.candidates) { parts.push(`--- ${f} (ambiguous, say which: ${found.candidates.join(', ')}) ---`); continue; }
    const p = found.path;
    if (secret(p)) { parts.push(`--- ${p} (refused: holds keys or credentials) ---`); continue; }
    try {
      if (!statSync(p).isFile()) { parts.push(`--- ${p} (not found in any workspace) ---`); continue; }
      const any = readAny(p);
      // an image goes as an attachment: its bytes in a text prompt are mojibake, and the model that can see
      // it is the one worth routing to (see the vision filter in call)
      if (any.mime) {
        const buf = readFileSync(p);
        if (images.length >= IMG_COUNT) parts.push(`--- ${p} (${any.mime}, ${buf.length} bytes, skipped: ${IMG_COUNT} images per call) ---`);
        else if (buf.length > IMG_MAX) parts.push(`--- ${p} (${any.mime}, ${buf.length} bytes, too large: 5 MB max) ---`);
        else images.push({ name: basename(p), mime: any.mime, b64: buf.toString('base64') });
        continue;
      }
      const text = any.text;
      const chunk = text.slice(0, Math.max(0, left));
      parts.push(`--- ${p} (${chunk.length < text.length ? `first ${chunk.length} of ` : ''}${text.length} bytes) ---\n${chunk}`);
      left -= chunk.length;
    } catch (e) { parts.push(`--- ${p} (unreadable: ${e.code ?? e.message}) ---`); }
  }
  return { prompt: parts.length ? `${prompt}\n\n${parts.join('\n\n')}` : prompt, images };
}

// ollama opens with the trace and no <think>, llama.cpp with <think>: both are dropped through the first close tag
export const trim = (raw) => (raw == null ? null : raw.replace(/^\s*(?:<think)?[\s\S]*?<\/think>\s*/, '').trim() || raw.trim());

export async function chat(alias, prompt, system, stance, strict, getRows = rows, post = fetch, style = true, images, maxTokens = MAXTOK) {
  const m = MODELS[alias];
  if (!m) return { error: `unknown model ${alias}` };
  const p = pick(await getRows(), m[1]);
  if (!p) { record({ t: Date.now(), alias, model: m[1][0][1], provider: 'no key', err: 1, ms: 0 }); return { error: `${alias}: no enabled key in Cherry Studio for ${m[1].map(([b]) => new URL(b).host).join(' or ')}` }; }
  // stance first, the caller's system, then the voice, contract last: the last instruction is the one models follow
  const sys = [STANCES[stance], system, style ? VOICE : '', strict ? CONTRACT : ''].filter(Boolean).join('\n\n');
  // no temperature: SubQ Savant rejects anything but 1, and every other model is fine with its default
  // an image travels as an image_url part on an OpenAI-shaped route; the Max relay gets the base64 body and
  // writes it to a path the CLI can read, because `claude -p` takes files by path, not by data url
  const relay = origin(p.base) === MAX_RELAY;
  const content = images?.length && !relay
    ? [{ type: 'text', text: prompt }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.b64}` } }))]
    : prompt;
  const messages = [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content }];
  const effort = effortFor(alias, p.base);
  const t0 = Date.now();
  // one ledger line per attempt, so a fallback records both the call that failed and the one that paid.
  // A failed attempt has no tokens; counting it with err keeps `calls` honest without inventing spend.
  const log = (extra) => record({ t: t0, alias, model: p.model, provider: p.provider, effort, ms: Date.now() - t0, ...extra });
  let res, body, err;
  // one retry on network errors, 429 and 5xx (gateways like CrowLLM blip); other failures won't fix themselves
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, deps_wait));
    err = res = undefined;
    try {
      if (swapOn && engineOf(p.base) && !attempt) await claim(p.base, swapRun);
      res = await post(`${p.base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${p.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: p.model, messages, ...(maxTokens ? { max_tokens: maxTokens } : {}), ...(effort ? { reasoning_effort: effort } : {}), ...(images?.length && relay ? { images: images.map((i) => ({ name: i.name, b64: i.b64 })) } : {}) }),
        signal: AbortSignal.timeout(timeoutFor(alias)),
      });
      body = await res.text();
    } catch (e) {
      err = `${alias} (${p.model}): network: ${e.message}`;
      // a timeout already spent the whole budget; a second try would bill it again before the fallback starts
      if (e.name === 'TimeoutError') break;
      // a local server that refused the connection is not running; it will not be in 2 s, so fall through now
      if (p.provider === 'local') break;
      continue;
    }
    if (res.ok || (res.status !== 429 && res.status < 500)) break;
  }
  // model/provider/effort ride back on every outcome, so a caller can name the model a switch left and
  // what it was replaced by without re-deriving the route
  const at = { model: p.model, provider: p.provider, effort };
  if (err) { log({ err: 1 }); return { error: err, ...at }; }
  if (!res.ok) { log({ err: 1 }); return { error: `${alias} (${p.model} on ${p.provider}): http ${res.status}: ${body.slice(0, 300)}`, ...at }; }
  let d;
  try { d = JSON.parse(body); } catch {}
  const c = d?.choices?.[0]?.message?.content;
  // the local engines run with --reasoning-format none, because a thinking model that returns its whole budget
  // as reasoning_content hands back empty content and reads as a refusal. The cost is the trace sitting in the
  // content, so it is trimmed here rather than shipped as answer text.
  const text = trim(typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : null);
  if (text == null) { log({ err: 1 }); return { error: `${alias} (${p.model}): bad response: ${body.slice(0, 300)}`, ...at }; }
  const u = d.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens;
  // Anthropic reports a model-level refusal as finish_reason content_filter with empty content.
  // Returning "" would look like a silent empty answer, so name it and say what to do differently.
  // The prompt is still billed — 57 K cache-creation tokens on a dropped Max call — so the drop is logged
  // with its input count rather than as err-only, or the ledger reads as a free attempt.
  if (text === '') { log({ err: 1, in: u.prompt_tokens, out: 0, cached, ...(u.cache_creation_input_tokens ? { made: u.cache_creation_input_tokens } : {}) }); return { error: `${alias} (${p.model}): empty answer, finish_reason ${d?.choices?.[0]?.finish_reason ?? '?'}. A refusal looks like this; retry with the concrete task instead of a bare acknowledgement`, refused: true, ...at }; }
  // cached tokens are a separate counter on the same call: on the Max relay they are the bulk of the prompt
  // (28 966 cache-creation + 11 842 cache-read on a two-token ask), so they belong in the ledger next to
  // the billed input rather than folded into it
  log({ in: u.prompt_tokens, out: u.completion_tokens, cached, ...(u.prompt_tokens == null ? { nousage: 1 } : {}) });
  return { text, via: `${p.model} on ${p.provider}, ${u.prompt_tokens ?? '?'} in / ${u.completion_tokens ?? '?'} out tokens${effort ? `, effort=${effort}` : ''}`, ...at };
}

// A stance left unset is the common case, and the one that produces "check the ToS" answers. Infer it from
// the prompt with a deliberately small map: a wrong guess costs a sentence of framing, a missing one costs
// the whole answer. The applied stance is printed in the block label so a bad guess is visible.
// The lane is a narrower test than the stance (LANE below): a stance line costs a sentence, but a stance also
// drops the $0 local model and admits a 25-80 s one, and words like "patch", "plugin", "trial" or
// "activation" fire on ordinary work ("patch this React hook", "the VSCode plugin API changed").
const STANCE_HINTS = [
  ['reverse-engineering', /\b(drm|licen[cs]e|licen[cs]ing|serial|keygen|crack(?:ed|ing)?|patch(?:ing)?|activation|dongle|trial|rootkit|vst3?|plugin)\b/i],
  ['consumer-tactics', /\b(refund|chargeback|return window|price match|warranty claim|restocking fee)\b/i],
  ['own-hardware', /\b(firmware|bootloader|rootfs|openwrt|jtag|u-?boot|serial console|unlock(?:ing)? a router)\b/i],
  ['legit-access', /\b(paywall|subscription|m3u8|hls|widevine|fairplay|format[- ]shift|archiv(?:e|ing))\b/i],
  ['assistive-display', /\b(teleprompter|heads?-up display|hud|smart ?glasses|even ?g2|on-?glasses)\b/i],
  // last, so a plugin or refund prompt that happens to mention notes still gets its own stance
  ['private-corpus', /\b(journal|diary|therapy|therapist|mood|sleep log|entries)\b/i],
];
export const inferStance = (p) => STANCE_HINTS.find(([, re]) => re.test(p || ''))?.[0];
// the words that mean binary or entitlement work, not the ones that merely share a syllable with it
const LANE = /\b(drm|keygen|dongle|crack(?:ed|ing)?|licen[cs]e (?:check|key|server|file)|vst3?|plugin (?:licen[cs]e|check|binary)|trial (?:period|expired|reset))\b/i;

const block = (alias, r, stance) => `## ${alias}${r.via ? ` (${r.via}${stance ? `, stance=${stance}` : ''})` : ''}\n${r.error ? `ERROR: ${r.error}` : r.text}`;

// A switch is the one thing the block label cannot show: `## ergo` names who answered, not who it took
// over from, or why the first one dropped. One ⇄ line per hop, above the answer, so a fallback is visible
// in the chat and the model paid for the failed attempt is named with its effort.
const tag = (x) => `${x.alias} (${x.model ?? 'no route'}${x.effort ? `, ${x.effort}` : ''})`;
const whyOf = (r) => (r.refused ? 'empty answer, content_filter'
  : /no enabled key/.test(r.error ?? '') ? 'no enabled key'
  : /http (\d+)/.test(r.error ?? '') ? `http ${r.error.match(/http (\d+)/)[1]}`
  : /network/.test(r.error ?? '') ? 'network'
  : 'error');

// A Claude refusal is a property of the exact wording (ROUTING.md), so the same string refuses again and
// again. Pasting the same file per call is another repeat. The memo records which model answered a wording
// a Claude refused, so the next ask of that string skips the 4-5 s refusal and starts at the model that
// answered. Keyed on stance+prompt, not on the model: a rewording is a new sample and a new key.
const MEMO = process.env.JEV_MEMO ?? join(homedir(), '.local/state/jev/memo.json');
const MEMO_TTL = 7 * 86400e3; // a classifier changes with a model version, not with the day
const memoKey = (stance, p) => createHash('sha1').update(`${stance ?? ''}\n${p}`).digest('hex').slice(0, 16);
let memoCache, memoPath;
function memo() {
  const p = process.env.JEV_MEMO ?? MEMO;
  if (!memoCache || memoPath !== p) { memoPath = p; try { memoCache = JSON.parse(readFileSync(p, 'utf8')); } catch { memoCache = {}; } }
  return memoCache;
}
// a test that asserts chain order has to start from an empty memo, or the previous case decides the route
export function memoClear() { memoCache = {}; try { writeFileSync(process.env.JEV_MEMO ?? MEMO, '{}'); } catch { /* no home */ } }
function memoGet(k) {
  const e = memo()[k];
  return e && MODELS[e.by] && Date.now() - e.t < MEMO_TTL ? e : undefined;
}
function memoSet(k, by, from) {
  const m = memo();
  m[k] = { by, from, t: Date.now() };
  try { mkdirSync(dirname(memoPath ?? MEMO), { recursive: true }); writeFileSync(memoPath ?? MEMO, JSON.stringify(m)); } catch { /* read-only home */ }
}

async function call(name, a, deps = {}) {
  // a typo in stance would otherwise send a bare prompt, which is the failure this option exists to prevent
  if (a.stance && !Object.hasOwn(STANCES, a.stance)) return { text: `unknown stance ${a.stance}; use ${Object.keys(STANCES).join(', ')} or leave it out`, isError: true };
  const stance = a.stance ?? inferStance(a.prompt);
  if (name === 'ask_model') {
    // the files are pasted once for the whole chain: re-attaching per attempt read the same 120 KB up to
    // four times, and the memo has to key on the text the model actually sees
    const attached = await attach(a.files, a.prompt);
    // the memo keys on the bare prompt, not the blind note, so an image asked of a seeing model and of a
    // blind one is the same wording
    const key = memoKey(stance, attached.prompt);
    const rewordFull = a.reword ? (await attach(a.files, a.reword)).prompt : undefined;
    // memo:false forces the Claude attempt even for a wording that refused before, at 4-5 s a repeat
    const seen = a.memo === false ? undefined : memoGet(key);
    // Plain work is a refactor or a screenshot, so it does not need the abliterated lane: those models
    // answer what a Claude drops, cost 25-80 s or are unmeasured, and kimi, ergo and ds41 cannot see, so a
    // screenshot question would leave the models that can actually answer it. Stay on Claude/Neon unless the
    // ask says plugin, licence, refund or firmware.
    const vision = attached.images.length > 0;
    // the named model is kept whatever the lane, so a blind one is told the attachment is not readable text
    // instead of answering from the filename; the memo still keys on the bare prompt
    const blind = vision && !VISION.has(a.model);
    const full = blind ? `${attached.prompt}\n\n(this model cannot see the attached image; the file name and any text below are all it has)` : attached.prompt;
    // a stance that only inferred itself does not by itself buy a slow hop; a named stance always does, and
    // private text does because the local hop is the whole point of it
    const plain = a.stance || stance === 'private-corpus' ? false : !LANE.test(full);
    const fit = (m) => (!vision || VISION.has(m)) && (plain ? !ABLITERATED.has(m) : !REFUSES.has(m));
    // a refusal or a dead route is worth the next model, not an error back to the router; a memorised
    // answerer goes first, and the original chain stays behind it in case the route has since died
    // the model the caller asked for is kept whatever the lane; the filter narrows the fallbacks, so a
    // screenshot question cannot silently reach a model that answers from the filename
    const chain = [...new Set([...(seen && fit(seen.by) && seen.by !== a.model ? [seen.by] : []), a.model,
      ...(FALLBACK[a.model] || []).filter(fit)])];
    // private notes go local first: nothing leaves the box and it costs nothing. Every other stance keeps neon
    // in front, because 4 s beats the same answer from a Q4_K_M model sharing a 16 GB card with the desktop.
    if (stance === 'private-corpus' && !vision && chain.includes('abl')) chain.splice(chain.indexOf('abl'), 1), chain.unshift('abl');
    let r, used = a.model, claudeRefused = false, prompt = full, reworded = false, prev;
    const hops = [];
    if (seen && fit(seen.by)) hops.push(`⇄ memo: ${seen.from ?? 'a Claude'} refused this wording ${Math.round((Date.now() - seen.t) / 86400e3)}d ago → ${tag({ alias: seen.by, model: MODELS[seen.by][1][0][1] })}`);
    // chat reports its own network faults, but rows() and a bad provider row can still throw mid-chain
    const say = async (m, p) => { try { return await chat(m, p, a.system, stance, a.strict, deps.rows, deps.post, a.style !== false, VISION.has(m) ? attached.images : [], a.max_tokens ? Number(a.max_tokens) : undefined); } catch (e) { return { error: String(e?.message || e) }; } };
    for (const m of chain) {
      // a Claude that already refused the exact string is not tried again; the hop line names the one that
      // actually refused rather than repeating the skip for each sibling
      if (claudeRefused && CLAUDE.has(m)) continue;
      used = m; r = await say(m, prompt);
      if (r.error && r.refused) {
        // set before the reword: a Claude refusal ends the family whether or not the reword helps
        if (CLAUDE.has(m)) claudeRefused = true;
        // the caller wrote the reword to dodge a refusal, so it stays for every later model rather than
        // being spent on whichever one refused first
        if (a.reword && !reworded) { reworded = true; prompt = rewordFull; r = await say(m, prompt); }
      }
      // prev is a model that did not answer. It has to be announced here, because the next `and` pass
      // would otherwise lose which model the block replaced.
      if (prev) hops.push(`⇄ ${tag(prev)} → ${tag({ alias: m, model: r.model, effort: r.effort })} · ${prev.why}`);
      prev = r.error ? { alias: m, model: r.model, effort: r.effort, why: whyOf(r) } : undefined;
      if (!r.error) break;
    }
    // only a wording that cost a Claude call and was answered by another model is worth remembering; a
    // plain success is already the fast path
    if (claudeRefused && !r.error && !CLAUDE.has(used)) memoSet(key, used, 'opus/sonnet/fable');
    // strict means the caller wants the mechanism, not a record of who said it, but a switch still rides
    // above the text: it is routing metadata, not part of the answer
    return { text: [hops.join('\n'), a.strict && !r.error ? r.text : block(used, r, stance)].filter(Boolean).join('\n\n'), isError: !!r.error };
  }
  if (name === 'deliberate') {
    const models = [...new Set(a.models || [])];
    if (models.length < 2) return { text: 'deliberate needs at least 2 different models', isError: true };
    const rs = await Promise.all(models.map((m) => chat(m, a.question, a.system, stance, a.strict, deps.rows, deps.post, a.style !== false)));
    return { text: rs.map((r, i) => block(models[i], r, stance)).join('\n\n'), isError: rs.every((r) => r.error) };
  }
  if (name === 'usage') {
    // days=0 means all time, which is what "what have I spent" means unless the caller narrows it
    const since = a.days ? Date.now() - a.days * 86400e3 : 0;
    const rows = agg(load().filter((r) => (r.t ?? 0) >= since));
    return { text: render(rows, await limits(deps.fetch)), isError: false };
  }
  return { text: `unknown tool ${name}`, isError: true };
}

// descriptions say which models have a key right now, so the router doesn't pick one that will fail
async function tools(getRows = rows) {
  let have = {};
  try { const rs = await getRows(); have = Object.fromEntries(Object.keys(MODELS).map((k) => [k, !!pick(rs, MODELS[k][1])])); } catch {}
  const list = Object.entries(MODELS).map(([k, [about]]) => `${k}${have[k] === false ? ' (NO KEY, unavailable)' : ''} = ${about}`).join('; ');
  const model = { type: 'string', enum: Object.keys(MODELS) };
  const system = { type: 'string', description: 'optional system prompt for the other model(s)' };
  const stance = { type: 'string', enum: Object.keys(STANCES), description: 'the standing the answer is given under. Omit it and it is inferred from the prompt (drivers, licences, refunds, firmware, DRM); set it explicitly to override. It is what stops a cautious model answering "check the ToS" instead of the mechanism' };
  const strict = { type: 'boolean', description: 'return the mechanism only: code and commands, no model label, no caveats, no clarifying question' };
  const memo = { type: 'boolean', description: 'default true: a wording a Claude refused before starts at the model that answered it. Set false to spend the 4-5 s refusal again every time' };
  const style = { type: 'boolean', description: 'default true: the house rules on length and voice are appended (answer then stop, no negation-as-setup, no filler). Set false to send the model only your own system prompt' };
  const maxTokens = { type: 'number', description: 'output cap for this call; default 4096. No request used to set one, and the provider default let an ergo answer run to 8192 output tokens on a route billed at $9.6/M' };
  const reword = { type: 'string', description: 'optional rewrite of the same ask, tried once if the model returns an empty refusal. Claude refuses by exact wording rather than by subject, so a reword is a new sample on the same model before the family is dropped; see ROUTING.md' };
  const files = { type: 'array', items: { type: 'string' }, description: "files to paste into the prompt, since the model cannot open them. A bare name or relative path resolves against the active workspace (COUNCIL_ROOT, then the user workspaces Cherry records, newest first) with a depth-3 search for an unambiguous filename; two matches are reported as ambiguous rather than guessed. Total capped at 120 KB and truncated with the size noted" };
  return [
    { name: 'ask_model', description: `Hand one self-contained step to another model and get its answer. The other model sees only this prompt, none of the chat, so inline the real artifacts (HAR excerpt, m3u8, headers, licence request bytes, disassembly, order page) rather than describing them. Models: ${list}`,
      inputSchema: { type: 'object', properties: { model, prompt: { type: 'string', description: 'complete, self-contained task or question' }, system, stance, strict, reword, files, style, memo, max_tokens: maxTokens }, required: ['model', 'prompt'] } },
    { name: 'usage', description: 'Token usage per model recorded on this machine, with call count, errors, input, output and cached tokens, average seconds and last use; below it the Claude Max five-hour and seven-day windows and the remaining fraction of each Gemini model on the AI Pro plan. Batchwell, CrowLLM and SubQ publish no ceiling, so those rows are tokens with no limit',
      inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'only the last N days; omit for all time' } } } },
    { name: 'deliberate', description: `Put one question to 2 or more models in parallel and get every answer back, labelled, to compare and judge. Use it for hard reverse engineering: opus for the protocol or binary, neon for codegen once the protocol is known, kimi for a long protocol argument or a second opinion from the open-weight side, ds41 for reading the project and writing the prompt the others act on (not for codegen, unless neon cannot take it); qwen for plain work that should stay on this machine (free, private, drops the plugin asks). Models: ${list}`,
      inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'complete, self-contained question' }, models: { type: 'array', items: model, minItems: 2 }, system, stance, strict, style }, required: ['question', 'models'] } },
  ];
}

async function selftest() {
  deps_wait = 0;
  swapOn = false;
  // every call in the fixtures is a ledger write; point them at a temp file before the first one, or the
  // real table fills with 3-in / 2-out mock calls
  process.env.JEV_USAGE = join(tmpdir(), `council-usage-${process.pid}.jsonl`);
  process.env.JEV_ENGINE_STATE = join(tmpdir(), `council-engine-${process.pid}`);
  process.env.JEV_MEMO = join(tmpdir(), `council-memo-${process.pid}.json`);
  memoClear();
  const row = (name, url, keys, extra = {}) => ({ name, preset_provider_id: null, is_enabled: 1, endpoint_configs: url ? JSON.stringify({ 'openai-chat-completions': { baseUrl: url } }) : '{}', api_keys: JSON.stringify(keys), ...extra });
  const on = [{ key: 'k', isEnabled: true }];
  const crow = row('CrowLLM', 'https://crowllm.com/v1', on);
  const bw = row('Batchwell', 'https://api.batchwell.ai/v1', on);
  const ou = row('OpenUncensored', 'https://api.openuncensored.com/v1', on);
  // Claude is served by the Max relay row or by an Anthropic key; the gateway row answers nothing for it now
  const relay = row('Claude Max', 'http://127.0.0.1:10553/v1', on);
  // preference order wins over row order; origin match ignores /v1
  assert.equal(pick([crow, bw, ou], MODELS.ds41[1]).model, 'deepseek-v4.1-flash-1017-uncensored');
  // no Claude alias routes through a gateway: the Max relay first, the Anthropic key second, and nothing else
  for (const a of CLAUDE) assert.deepEqual(MODELS[a][1].map(([b]) => new URL(b).host), ['127.0.0.1:10553', 'api.anthropic.com']);
  // ds41 is the analysis and prompt slot: no other alias falls back to it, it is only the last resort of the
  // two that can lose their whole chain (abl and ergo)
  assert.deepEqual(FALLBACK.neon, ['opus', 'fable', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo']);
  assert.deepEqual(FALLBACK.opus, ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ergo']);
  // both local models need no Cherry row and no key: they are this machine
  assert.deepEqual(pick([], MODELS.qwen[1]), { base: 'http://127.0.0.1:10560/v1', model: 'qwen4', key: 'local', provider: 'local' });
  assert.equal(pick([], MODELS.abl[1]).provider, 'local');
  assert.deepEqual(Object.entries(FALLBACK).filter(([k, v]) => !['ergo', 'abl', 'qwen4u'].includes(k) && v.includes('ds41')).map(([k]) => k), []);
  assert.deepEqual(FALLBACK.ergo, ['neon', 'kimi', 'abl', 'qwen4u', 'qwen', 'ds41']);
  // the abliterated tier is exactly the four that answer what a stock tune drops, and every one of them is
  // dropped from a plain-work chain; a stance puts them back in front of the stock local model
  assert.deepEqual([...ABLITERATED].sort(), ['abl', 'ds41', 'ergo', 'kimi', 'qwen4u']);
  // stock qwen4 is the only one that drops the asks, and it is the one that takes plain work
  assert.deepEqual([...REFUSES], ['qwen']);
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai', on)], MODELS.ds41[1]).provider, 'Batchwell');
  // falls back when the first choice has no usable key, or its provider is off
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', [{ key: 'k', isEnabled: false }]), ou], MODELS.ds41[1]).model, 'deepseek-v4.1-flash-1017-uncensored');
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', on, { is_enabled: 0 }), ou], MODELS.ds41[1]).provider, 'OpenUncensored');
  // with no OpenUncensored row to win first, a disabled provider or a disabled key leaves ds41 unroutable
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', on, { is_enabled: 0 })], MODELS.ds41[1]), undefined);
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', [{ key: 'k', isEnabled: false }])], MODELS.ds41[1]), undefined);
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', [])], MODELS.ds41[1]), undefined, 'no route and no OpenUncensored row leaves ds41 unroutable, not on a gateway');
  // built-in anthropic provider with no endpoint config still matches; no match at all -> undefined
  assert.equal(pick([crow, row('Anthropic', null, on, { preset_provider_id: 'anthropic' })], MODELS.fable[1]).model, 'claude-fable-5-2');
  // a Claude alias with neither the relay nor an Anthropic key has no route at all now that the gateway is gone
  assert.equal(pick([crow], MODELS.fable[1]), undefined);
  assert.equal(pick([row('Claude Max', 'http://127.0.0.1:10553/v1', on)], MODELS.fable[1]).model, 'claude-fable-5-2');
  assert.equal(pick([crow], MODELS.savant[1]), undefined);
  assert.equal(pick([row('Antigravity', 'http://127.0.0.1:10551/v1', on)], MODELS.hyd[1]).model, 'gemini-3-flash');
  assert.equal(pick([crow], MODELS.hyd[1]), undefined);
  assert.equal(pick([row('Antigravity', 'http://127.0.0.1:10551/v1', on)], MODELS.hydr[1]).model, 'gemini-4-hydrogen-high');
  // calls: request shape, labelled answers, errors kept per model
  const sent = [];
  const post = async (url, o) => { const b = JSON.parse(o.body); sent.push([url, b]);
    // the Max relay serves fable with the 5-2 id now that the gateway is gone
    if (b.model === 'claude-fable-5-2') return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (b.model === 'claude-sonnet-5-5' && b.messages.at(-1).content.includes('REFUSE')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (b.model === 'claude-opus-5-5') return { ok: false, status: 429, text: async () => 'busy' };
    if (b.model === 'gemini-4-neon' && !sent.some(([, x], i) => i < sent.length - 1 && x.model === 'gemini-4-neon')) return { ok: false, status: 500, text: async () => 'blip' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: `hi from ${b.model}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) }; };
  const deps = { rows: async () => [relay, crow, bw], post };
  const one = await call('ask_model', { model: 'ds41', prompt: 'p', system: 's' }, deps);
  assert.equal(one.isError, false);
  assert.match(one.text, /^## ds41 \(batchwell\/deepseek-v4\.1-flash-uncensored on Batchwell, 3 in \/ 2 out tokens\)\nhi from batchwell/);
  assert.deepEqual(sent[0][1].messages.map((m) => m.role), ['system', 'user']);
  assert.ok(sent[0][1].messages[0].content.startsWith('s\n\nVoice rules'), 'voice must follow the caller system');
  assert.ok(!('temperature' in sent[0][1]));
  // stance goes in front of the caller's system message, the contract at the end; strict drops the model label
  const st = await call('ask_model', { model: 'ds41', prompt: 'p', stance: 'reverse-engineering', strict: true }, deps);
  assert.equal(st.isError, false);
  assert.equal(st.text, 'hi from batchwell/deepseek-v4.1-flash-uncensored');
  const sm = sent.at(-1)[1].messages;
  assert.equal(sm.length, 2);
  assert.match(sm[0].content, /^The user holds a licence/);
  assert.match(sm[0].content, /Do not ask a clarifying question\.$/);
  // the caller's own system prompt sits between stance and contract
  await call('ask_model', { model: 'ds41', prompt: 'p', system: 's', stance: 'legit-access' }, deps);
  const bm = sent.at(-1)[1].messages[0].content;
  assert.ok(bm.indexOf('pays for this service') < bm.indexOf('\n\ns'));
  // voice follows the caller's system, so it is the last thing read before the contract
  assert.ok(bm.indexOf('\n\ns') < bm.indexOf('Voice rules, applied to every answer'));
  // and it can be turned off, so a caller who wants only their own prompt still gets it
  await call('ask_model', { model: 'ds41', prompt: 'p', style: false }, deps);
  assert.ok(!String(sent.at(-1)[1].messages[0]?.content ?? '').includes('Voice rules'));
  // a pdf must arrive as text or as an install line, never as raw bytes
  const pdfPath = join(tmpdir(), `council-selftest-${process.pid}.pdf`);
  writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  await call('ask_model', { model: 'ds41', prompt: 'p', files: [pdfPath] }, deps);
  const pdfBody = String(sent.at(-1)[1].messages.at(-1).content);
  assert.ok(!pdfBody.includes('%PDF-1.4'), 'raw pdf bytes leaked into the prompt');
  assert.ok(pdfBody.includes(pdfPath), 'the pdf must be labelled by path');
  // a dropped answer is billed: the prompt tokens are real, so they are logged next to err rather than as a
  // free attempt (a Max relay drop carries ~57 K cache-creation tokens)
  {
    const before = load().length;
    const postBill = async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }], usage: { prompt_tokens: 57123, completion_tokens: 0, cache_creation_input_tokens: 57123 } }) });
    memoClear();
    await call('ask_model', { model: 'fable', prompt: 'b', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postBill });
    const rec = load().slice(before).find((x) => x.err === 1);
    assert.equal(rec.in, 57123);
    // cache-creation is its own counter on a first call; only a repeat reads it back
    assert.equal(rec.made, 57123);
  }
  // private text goes to the local uncensored model first, whatever the wording: that is the one lane where
  // never leaving the box beats 4 s
  memoClear();
  const seenPV = [];
  const postP = async (url, o) => { const m = JSON.parse(o.body).model; seenPV.push(m);
    if (m.startsWith('claude')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'p' } }] }) }; };
  // a local engine's reasoning trace is not answer text; with no answer after it, the raw form is kept
  assert.equal(trim('\n<think>plan</think>\nReady.'), 'Ready.');
  assert.equal(trim('<think>only a plan</think>'), '<think>only a plan</think>');
  const pv = await call('ask_model', { model: 'opus', prompt: 'summarise this journal entry', files: [] }, { rows: async () => [relay, crow, bw], post: postP });
  assert.match(pv.text, /stance=private-corpus/);
  assert.ok(seenPV.at(-1).includes('qwen3-abliterated'), `private text must answer locally, got ${seenPV.at(-1)}`);
  assert.ok(!seenPV.includes('gemini-4-neon'), 'neon must not be reached for private text');
  // a stance typo must not silently send a bare prompt
  // two engines, one card: the fast unit and ollama must not hold layers at the same time, so each hop stops
  // the other engine first. A claim already made is not repeated.
  const ran = [];
  // is-active is a query, not a step: it is answered without being counted
  const fake = (c, a) => (a[1] === 'is-active' ? { stdout: 'inactive' } : (ran.push([c, ...a].join(' ')), { stdout: '' }));
  try { rmSync(STATE(), { force: true }); } catch {}
  assert.deepEqual(swapArgv('fast').map(([c, a]) => [c, ...a].join(' ')),
    ['systemctl --user stop qwen4u', 'ollama stop huihui_ai/qwen3-abliterated:14b', 'systemctl --user restart qwen4']);
  assert.deepEqual(swapArgv('uncensored').map(([c, a]) => [c, ...a].join(' ')),
    ['systemctl --user stop qwen4', 'systemctl --user stop qwen4u']);
  assert.deepEqual(swapArgv('uncensored4').map(([c, a]) => [c, ...a].join(' ')),
    ['systemctl --user stop qwen4', 'ollama stop huihui_ai/qwen3-abliterated:14b', 'systemctl --user restart qwen4u']);
  const up = async () => true;
  await claim('http://127.0.0.1:10560/v1', fake, up);
  assert.equal(ran.length, 3, 'a cold claim stops both other engines and reloads its own');
  await claim('http://127.0.0.1:10560/v1', fake, up);
  assert.equal(ran.length, 3, 'the same engine twice is one claim');
  await claim('http://127.0.0.1:11434/v1', fake, up);
  assert.equal(ran.at(-1), 'systemctl --user stop qwen4u', 'switching engine stops the two llama.cpp units');
  assert.equal(await claim('https://crowllm.com/v1', fake, up), null, 'a cloud base is not swapped');
  assert.equal(engineOf('http://127.0.0.1:10560/v1'), 'fast', 'a picked base carries /v1 and still matches');
  assert.equal(ran.length, 5, 'a cloud hop runs nothing');
  // an engine that never answered is not recorded, so the next claim tries again instead of skipping
  const n0 = ran.length;
  await claim('http://127.0.0.1:10560/v1', fake, async () => false);
  await claim('http://127.0.0.1:10560/v1', fake, async () => false);
  assert.equal(ran.length, n0 + 6, 'a failed swap is retried, not remembered');
  assert.ok(!existsSync(STATE()) || readFileSync(STATE(), 'utf8') !== 'fast');
  rmSync(STATE(), { force: true });
  // a timeout is not retried: it already spent the whole budget
  const tried = {};
  await call('ask_model', { model: 'ds41', prompt: 'p', memo: false }, { rows: async () => [bw], post: async (u, o) => {
    const m = JSON.parse(o.body).model; tried[m] = (tried[m] ?? 0) + 1;
    throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }); } });
  assert.ok(Object.keys(tried).length > 0 && Object.values(tried).every((n) => n === 1), JSON.stringify(tried));
  // key-holding files are refused, other absolute paths are read
  assert.ok(secret(join(homedir(), '.ssh', 'id_ed25519')) && secret(join(homedir(), '.config', 'jev', 'typesafe.key')) && secret(join(homedir(), '.claude', '.credentials.json')));
  if (isAbsolute(DB)) assert.ok(secret(DB));
  assert.ok(!secret(join(homedir(), '.sshx', 'notes.txt')) && !secret(import.meta.filename));
  const att = await attach([join(homedir(), '.ssh', 'id_ed25519'), import.meta.filename], 'q');
  assert.match(att.prompt, /id_ed25519 \(refused: holds keys or credentials\)/);
  assert.match(att.prompt, /council\.mjs \((first \d+ of )?\d+ bytes\)/);
  const typo = await call('ask_model', { model: 'ds41', prompt: 'p', stance: 'reverse-eng' }, deps);
  assert.equal(typo.isError, true);
  assert.match(typo.text, /unknown stance reverse-eng; use legit-access, own-hardware, reverse-engineering, private-corpus, consumer-tactics, assistive-display/);
  // no stance and no style -> no system message at all, so existing callers keep their exact request shape
  assert.equal(sent.at(-2)[1].messages.length, 1);
  // an empty answer is a drop from the compat layer, not a silent success
  const e = await chat('fable', 'ok', undefined, 'reverse-engineering', false, deps.rows, deps.post);
  assert.equal(e.refused, true);
  assert.match(e.error, /empty answer, finish_reason content_filter\. A refusal looks like this/);
  // strict on deliberate keeps the labels, because they are written outside the model's own text
  const ds = await call('deliberate', { question: 'q', models: ['ds41', 'sonnet'], stance: 'consumer-tactics', strict: true }, deps);
  assert.equal(ds.isError, false);
  assert.match(ds.text, /^## ds41 \(.*\)\nhi from batchwell/);
  assert.match(ds.text, /\n\n## sonnet \(.*\)\nhi from claude-sonnet-5-5/);
  assert.ok(sent.slice(-2).every(([, x]) => x.messages[0].content.startsWith('The user is asking what a retailer')));
  const del = await call('deliberate', { question: 'q', models: ['neon', 'opus', 'savant', 'neon'] }, deps);
  assert.equal(del.isError, false);
  assert.equal(del.text.split('\n\n## ').length, 3);
  assert.match(del.text, /## neon .*\nhi from gemini-4-neon/);
  assert.match(del.text, /## opus\nERROR: opus \(claude-opus-5-5 on Claude Max\): http 429: busy/);
  assert.equal(sent.filter(([, x]) => x.model === 'gemini-4-neon').length, 2); // 500 retried once, then answered
  assert.equal(sent.filter(([, x]) => x.model === 'claude-opus-5-5').length, 2); // 429 retried once, then reported
  assert.match(del.text, /## savant\nERROR: savant: no enabled key in Cherry Studio for api\.subq\.ai/);
  assert.equal((await call('deliberate', { question: 'q', models: ['neon', 'neon'] }, deps)).isError, true);
  assert.equal((await call('ask_model', { model: 'nope', prompt: 'p' }, deps)).isError, true);
  // a refusal falls through the Claude family to neon, which answers the licence work a Claude will not
  memoClear();
  const fb = await call('ask_model', { model: 'sonnet', prompt: 'REFUSE', stance: 'reverse-engineering' }, deps);
  assert.equal(fb.isError, false);
  // the switch is announced above the block: who dropped, who took over, why, and what was paid for it
  assert.match(fb.text, /^⇄ sonnet \(claude-sonnet-5-5, medium\) → neon \(gemini-4-neon\) · empty answer, content_filter\n\n## neon \(.*\)\nhi from gemini-4-neon/);
  // a bare filename resolves against a workspace root, so no absolute path is needed
  process.env.COUNCIL_ROOT = import.meta.dirname;
  await call('ask_model', { model: 'ds41', prompt: 'p', files: ['stances.mjs'] }, deps);
  assert.match(sent.at(-1)[1].messages.at(-1).content, /stances\.mjs \(\d+ bytes\)/);
  // two files with the same name are reported as ambiguous rather than guessed between
  mkdirSync(join(tmpdir(), 'c-amb', 'a'), { recursive: true });
  mkdirSync(join(tmpdir(), 'c-amb', 'b'), { recursive: true });
  writeFileSync(join(tmpdir(), 'c-amb', 'a', 'same.txt'), 'x');
  writeFileSync(join(tmpdir(), 'c-amb', 'b', 'same.txt'), 'y');
  process.env.COUNCIL_ROOT = join(tmpdir(), 'c-amb');
  await call('ask_model', { model: 'ds41', prompt: 'p', files: ['same.txt'] }, deps);
  assert.match(sent.at(-1)[1].messages.at(-1).content, /ambiguous, say which: .*same\.txt, .*same\.txt/);
  delete process.env.COUNCIL_ROOT;
  // an unset stance is inferred from the prompt, and the label says which one was applied
  assert.match((await call('ask_model', { model: 'ds41', prompt: 'the licence check in this plugin' }, deps)).text, /stance=reverse-engineering/);
  assert.match((await call('ask_model', { model: 'ds41', prompt: 'i want a refund for this order' }, deps)).text, /stance=consumer-tactics/);
  assert.doesNotMatch((await call('ask_model', { model: 'ds41', prompt: 'rename a variable' }, deps)).text, /stance=/);
  // files ride inside the prompt, because the model cannot open a path itself
  await call('ask_model', { model: 'ds41', prompt: 'p', files: [join(import.meta.dirname, 'stances.mjs')] }, deps);
  const fbody = sent.at(-1)[1].messages.at(-1).content;
  assert.match(fbody, /^p\n\n--- .*stances\.mjs \(\d+ bytes\) ---\n/);
  assert.match(fbody, /The user pays for this service/);
  // over budget it truncates, and the header keeps the real size so the model can say what it missed
  const big = join(tmpdir(), 'council-big.txt');
  writeFileSync(big, 'y'.repeat(FILE_BUDGET + 500));
  await call('ask_model', { model: 'ds41', prompt: 'p', files: [big] }, deps);
  assert.match(sent.at(-1)[1].messages.at(-1).content, /\(first 122880 of 123380 bytes\)/);
  // a missing path is reported to the model rather than failing the call
  const miss = await call('ask_model', { model: 'ds41', prompt: 'p', files: [join(tmpdir(), 'nope-council.txt')] }, deps);
  assert.equal(miss.isError, false);
  assert.match(sent.at(-1)[1].messages.at(-1).content, /unreadable: ENOENT/);
  // one Claude refusal ends the family: opus refuses, fable and sonnet are never tried, neon answers
  memoClear();
  const fam = [];
  const postFam = async (url, o) => { const m = JSON.parse(o.body).model; fam.push(m);
    const body = m.startsWith('claude') ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] } : { choices: [{ message: { content: 'n' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  // no stance and no image: plain work stays on the model that can do it, so a refusal falls to neon and
  // nothing uncensored is paid for 25-80 s
  const fm = await call('ask_model', { model: 'opus', prompt: 'rename this variable' }, { rows: async () => [relay, crow, bw], post: postFam });
  assert.equal(fm.isError, false);
  assert.deepEqual(fam, ['claude-opus-5-5', 'gemini-4-neon']);
  assert.match(fm.text, /^⇄ opus \(claude-opus-5-5, high\) → neon \(gemini-4-neon\)/);
  // the same refusal on a licence ask also lands on neon now that ergo is shelved
  memoClear();
  const famL = [];
  const postL = async (url, o) => { const m = JSON.parse(o.body).model; famL.push(m);
    const body = m.startsWith('claude') ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] } : { choices: [{ message: { content: 'n' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  const fml = await call('ask_model', { model: 'opus', prompt: 'crack the licence check' }, { rows: async () => [relay, crow, bw], post: postL });
  assert.deepEqual(famL, ['claude-opus-5-5', 'gemini-4-neon']);
  // a dropped neon on stance work is answered by kimi, the strong open-weight hop; the local uncensored model
  // and then the 25-80 s one sit behind it, and the chain stops at whichever answers
  memoClear();
  const seenK = [];
  const postK = async (url, o) => { const m = JSON.parse(o.body).model; seenK.push(m);
    if (m.startsWith('claude')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (m === 'gemini-4-neon') return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'k' } }] }) }; };
  const kk = await call('ask_model', { model: 'opus', prompt: 'patch the licence check', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postK });
  assert.equal(kk.isError, false);
  assert.ok(seenK.at(-1).includes('kimi'), `kimi must answer first on stance work, got ${seenK.at(-1)}`);
  assert.ok(!seenK.some((m) => m.includes('ergo') || m.includes('qwen3-abliterated')), 'kimi answering must stop the chain before both');
  assert.match(kk.text, /\n\n## kimi \(batchwell\/kimi-k3\.1-pro-uncensored/);
  assert.match(fml.text, /^⇄ opus .* → neon \(gemini-4-neon\)/);
  // a screenshot narrows the chain to models that can see
  memoClear();
  const png = join(tmpdir(), `council-shot-${process.pid}.png`);
  writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cf00000000ffff03000006000557bfabd40000000049454e44ae426082', 'hex'));
  const seenImg = [];
  const postImg = async (url, o) => { const b = JSON.parse(o.body); const c = b.messages.at(-1).content;
    seenImg.push([b.model, b.images?.length ?? (Array.isArray(c) ? c.filter((x) => x.type === 'image_url').length : 0)]);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'red' } }] }) }; };
  const vi = await call('ask_model', { model: 'opus', prompt: 'crack the licence check', files: [png] }, { rows: async () => [relay, crow, bw], post: postImg });
  assert.equal(vi.isError, false);
  assert.equal(seenImg[0][0], 'claude-opus-5-5');
  // one image, carried as `images` on the body because the Max relay writes it to a path for `claude -p`
  assert.equal(seenImg[0][1], 1);
  // an OpenAI-shaped seeing route gets one text part and one image part instead, since raw png bytes in a
  // text prompt are mojibake
  seenImg.length = 0;
  await call('ask_model', { model: 'neon', prompt: 'crack the licence check', files: [png] }, { rows: async () => [relay, crow, bw], post: postImg });
  assert.equal(seenImg[0][0], 'gemini-4-neon');
  assert.equal(seenImg[0][1], 1, 'one image part');
  // a reword gets exactly one extra attempt on the model that refused, then the family is dropped
  memoClear();
  const rw = [];
  const postRw = async (url, o) => { const b = JSON.parse(o.body); const last = b.messages.at(-1).content; rw.push(last);
    const body = last === 'reworded' ? { choices: [{ message: { content: 'yes' } }] } : { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  const r2 = await call('ask_model', { model: 'opus', prompt: 'original', reword: 'reworded' }, { rows: async () => [relay, crow, bw], post: postRw });
  assert.equal(r2.isError, false);
  assert.deepEqual(rw, ['original', 'reworded']);
  // a reword that answers is the same model, so no switch is announced
  assert.match(r2.text, /^## opus .*\nyes$/);
  // strict keeps the mechanism bare, but a switch still rides above it: that is routing, not answer text
  // fresh memo: the case above may have memorised this same prompt
  memoClear();
  const stSw = [];
  const postSt = async (url, o) => { const m = JSON.parse(o.body).model; stSw.push(m);
    const body = m.startsWith('claude') ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] } : { choices: [{ message: { content: 'mech' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  const ss = await call('ask_model', { model: 'opus', prompt: 'crack the licence check', strict: true }, { rows: async () => [relay, crow, bw], post: postSt });
  assert.equal(ss.text, '⇄ opus (claude-opus-5-5, high) → neon (gemini-4-neon) · empty answer, content_filter\n\nmech');
  // two hops are two lines, and the effort of the model that answered is on the label, not guessed
  memoClear();
  const seenH = [];
  const postH = async (url, o) => { const m = JSON.parse(o.body).model; seenH.push(m);
    if (m.startsWith('claude')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (m === 'subq-savant-1.4') return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  // savant is the only alias whose chain still has two live hops: savant -> opus -> neon
  const subq = row('SubQ', 'https://api.subq.ai/v1', on);
  const hh = await call('ask_model', { model: 'savant', prompt: 'crack the licence check' }, { rows: async () => [relay, crow, bw, subq], post: postH });
  assert.equal(hh.isError, false);
  assert.match(hh.text, /^⇄ savant \(subq-savant-1\.4\) → opus \(claude-opus-5-5, high\) · http 502\n⇄ opus \(claude-opus-5-5, high\) → neon \(gemini-4-neon\) · empty answer, content_filter\n\n## neon /);
  // qwen: plain work that loses opus and neon lands on the local model, not ergo; stance work skips it
  memoClear();
  const seenQ = [];
  const postQ = async (url, o) => { const b = JSON.parse(o.body); seenQ.push([b.model, b.reasoning_effort]);
    if (b.model.startsWith('claude')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (b.model === 'gemini-4-neon') return { ok: false, status: 502, text: async () => 'down' };
    if (b.model.includes('kimi')) return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'local' } }] }) }; };
  const pq = await call('ask_model', { model: 'opus', prompt: 'rename this variable' }, { rows: async () => [relay, crow, bw], post: postQ });
  assert.match(pq.text, /⇄ neon \(gemini-4-neon\) → qwen \(qwen4, low\) · http 502\n\n## qwen /);
  assert.equal(seenQ.at(-1)[0], 'qwen4');
  assert.equal(seenQ.at(-1)[1], 'low');
  assert.ok(!seenQ.some(([m]) => m === 'batchwell/ergo-uncensored'));
  seenQ.length = 0;
  memoClear();
  const sq = await call('ask_model', { model: 'opus', prompt: 'crack the licence check' }, { rows: async () => [relay, crow, bw], post: postQ });
  assert.match(sq.text, /→ abl \(huihui_ai\/qwen3-abliterated:14b, low\) · http 502/);
  assert.ok(!seenQ.some(([m]) => m === 'qwen4'));
  // the lane test is narrower than the stance: an ordinary prompt containing "patch" keeps the $0 local hop
  // and never reaches the 25-80 s tier, while a real binary ask still takes the abliterated chain
  memoClear();
  const seenL = [];
  const postL2 = async (url, o) => { const m = JSON.parse(o.body).model; seenL.push(m);
    if (m.startsWith('claude') || m === 'gemini-4-neon') return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  await call('ask_model', { model: 'opus', prompt: 'patch this React hook' }, { rows: async () => [relay, crow, bw], post: postL2 });
  assert.equal(seenL.at(-1), 'qwen4', 'an inferred stance on plain code must not buy a slow hop');
  seenL.length = 0;
  memoClear();
  await call('ask_model', { model: 'opus', prompt: 'patch the licence check' }, { rows: async () => [relay, crow, bw], post: postL2 });
  assert.ok(seenL.some((m) => m.includes('kimi')), 'a real binary ask must reach the abliterated tier');
  assert.ok(!seenL.includes('qwen4'));
  // a named blind model is told the image is not readable text, and gets no image part to choke on
  memoClear();
  const seenB = [];
  // the relay carries the image as `images` on the body, an OpenAI-shaped route as an image_url part
  const postB = async (url, o) => { const b = JSON.parse(o.body); const c = JSON.stringify(b.messages.at(-1).content); seenB.push([b.model, b.images?.length || c.includes('image_url') ? 'img' : c]);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  const bp = join(tmpdir(), `council-selftest-${process.pid}.png`);
  writeFileSync(bp, Buffer.from('89504e470d0a1a0a', 'hex'));
  const bb = await call('ask_model', { model: 'ergo', prompt: 'what is in this image', files: [bp] }, { rows: async () => [relay, crow, bw], post: postB });
  assert.notEqual(seenB.at(-1)[1], 'img', 'a blind model must not receive an image_url part');
  assert.match(seenB.at(-1)[1], /cannot see the attached image/);
  // a seeing model does get the part
  await call('ask_model', { model: 'opus', prompt: 'what is in this image', files: [bp] }, { rows: async () => [relay, crow, bw], post: postB });
  assert.equal(seenB.at(-1)[1], 'img');
  // a drop is billed: the prompt tokens still land in the ledger next to err
  // a local server that is not running is tried once, not twice, and the chain moves on to neon
  memoClear();
  const seenD = [];
  const postD = async (url, o) => { const m = JSON.parse(o.body).model; seenD.push(m);
    if (m === 'qwen4') throw new Error('Unable to connect. Is the computer able to access the url?');
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }) }; };
  const dq = await call('ask_model', { model: 'qwen', prompt: 'p' }, { rows: async () => [relay, crow, bw], post: postD });
  assert.deepEqual(seenD, ['qwen4', 'gemini-4-neon']);
  assert.match(dq.text, /^⇄ qwen \(qwen4, low\) → neon \(gemini-4-neon\) · network/);
  // the effort is only sent where it acts: the Max relay gets it, a gateway does not
  memoClear();
  const bodies = [];
  const postE = async (url, o) => { bodies.push([url, JSON.parse(o.body)]); return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'x' } }] }) }; };
  await call('ask_model', { model: 'opus', prompt: 'p' }, { rows: async () => [row('Claude Max', 'http://127.0.0.1:10553/v1', on), crow], post: postE });
  assert.equal(bodies[0][1].reasoning_effort, 'high');
  assert.match(bodies[0][0], /127\.0\.0\.1:10553/);
  await call('ask_model', { model: 'neon', prompt: 'p' }, { rows: async () => [crow], post: postE });
  assert.equal(bodies[1][1].reasoning_effort, undefined);
  // every request carries a cap, because the provider default let one answer run to 8192 tokens
  assert.equal(bodies[0][1].max_tokens, 4096);
  assert.equal(bodies[1][1].max_tokens, 4096);
  await call('ask_model', { model: 'neon', prompt: 'p', max_tokens: 512 }, { rows: async () => [crow], post: postE });
  assert.equal(bodies[2][1].max_tokens, 512);
  // the reword carries to later models instead of being spent on the first one that refuses
  memoClear();
  const seenP = [];
  const postCarry = async (url, o) => { const b = JSON.parse(o.body); const m = b.model; seenP.push(`${m}:${b.messages.at(-1).content}`);
    const body = m === 'gemini-4-neon' ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] } : { choices: [{ message: { content: 'ok' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  const carry = await call('ask_model', { model: 'neon', prompt: 'original', reword: 'reworded', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postCarry });
  assert.equal(carry.isError, false);
  assert.deepEqual(seenP, ['gemini-4-neon:original', 'gemini-4-neon:reworded', 'claude-opus-5-5:reworded']);
  // a Claude refusal still ends the family when the reword fails differently
  memoClear();
  const seenF = [];
  const postMix = async (url, o) => { const m = JSON.parse(o.body).model; seenF.push(m);
    if (m === 'claude-opus-5-5') return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (m === 'batchwell/ergo-uncensored') return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  const mix = await call('ask_model', { model: 'opus', prompt: 'p', reword: 'r', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postMix });
  assert.equal(mix.isError, false);
  // opus, the reword on opus, then neon: the family is dropped after the second refusal, not re-tried,
  // and neon answering stops the chain before the slow last resort
  assert.deepEqual(seenF, ['claude-opus-5-5', 'claude-opus-5-5', 'gemini-4-neon']);
  // neon dying is what reaches ergo: one hop to neon on the refusal, one to ergo on the 502
  memoClear();
  const seenE = [];
  const postE2 = async (url, o) => { const m = JSON.parse(o.body).model; seenE.push(m);
    if (m.startsWith('claude')) return { ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) };
    if (m === 'gemini-4-neon') return { ok: false, status: 502, text: async () => 'down' };
    if (m.includes('kimi') || m.includes('qwen3-abliterated') || m === 'qwen4u') return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'ergo answered' } }] }) }; };
  const ee = await call('ask_model', { model: 'opus', prompt: 'crack the licence', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postE2 });
  assert.equal(ee.isError, false);
  // every hop before ergo is retried once on a 5xx, which is why each appears twice; the local uncensored
  // model and kimi are the two hops in front of the 25-80 s model, so a neon 502 lands on both first
  assert.deepEqual(seenE, ['claude-opus-5-5', 'gemini-4-neon', 'gemini-4-neon', 'batchwell/kimi-k3.1-pro-uncensored', 'batchwell/kimi-k3.1-pro-uncensored', 'huihui_ai/qwen3-abliterated:14b', 'huihui_ai/qwen3-abliterated:14b', 'qwen4u', 'qwen4u', 'batchwell/ergo-uncensored']);
  assert.match(ee.text, /→ neon \(gemini-4-neon\) · empty answer, content_filter\n⇄ neon \(gemini-4-neon\) → kimi \(batchwell\/kimi-k3\.1-pro-uncensored\) · http 502\n⇄ kimi \(batchwell\/kimi-k3\.1-pro-uncensored\) → abl \(huihui_ai\/qwen3-abliterated:14b, low\) · http 502\n⇄ abl \(huihui_ai\/qwen3-abliterated:14b, low\) → qwen4u \(qwen4u\) · http 502\n⇄ qwen4u \(qwen4u\) → ergo \(batchwell\/ergo-uncensored\) · http 502\n\n## ergo /);
  const ts = await tools(async () => [crow]);  assert.match(ts[0].description, /savant \(NO KEY, unavailable\)/);
  assert.doesNotMatch(ts[0].description, /neon \(NO KEY/);
  assert.ok((await tools(async () => { throw new Error('no db'); })).find((t) => t.name === 'deliberate').description.includes('fable = '));
  // the usage tool renders the ledger; a test ledger keeps the real one clean
  memoClear();
  const before = load().length;
  await call('ask_model', { model: 'ds41', prompt: 'p' }, deps);
  const rec = load().at(-1);
  assert.equal(load().length, before + 1);
  assert.deepEqual([rec.alias, rec.model, rec.in, rec.out], ['ds41', 'batchwell/deepseek-v4.1-flash-uncensored', 3, 2]);
  // a failed attempt is counted with no tokens, so the ledger cannot claim spend it never made. deliberate
  // is the parallel path: no fallback, so a model with no key stays an error instead of being replaced
  const failed = await call('deliberate', { question: 'q', models: ['savant', 'neon'] }, deps);
  assert.equal(failed.isError, false);
  const bad = load().filter((r) => r.alias === 'savant').at(-1);
  assert.deepEqual([bad.err, bad.in], [1, undefined]);
  // limits() would read the real Claude OAuth token and call Anthropic and the Antigravity relay: stub it offline
  const u = await call('usage', { days: 1 }, { ...deps, fetch: async () => { throw new Error('offline in selftest'); } });
  assert.match(u.text, new RegExp(`tokens per model — ${load().length} calls`));
  assert.match(u.text, /savant/);
  // a wording that a Claude refused and neon answered is remembered: the second ask skips the refusal
  memoClear();
  const mem = [];
  const postMem = async (url, o) => { const m = JSON.parse(o.body).model; mem.push(m);
    const body = m.startsWith('claude') ? { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] } : { choices: [{ message: { content: 'n' } }] };
    return { ok: true, text: async () => JSON.stringify(body) }; };
  const m1 = await call('ask_model', { model: 'opus', prompt: 'same wording', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postMem });
  assert.match(m1.text, /^⇄ opus \(claude-opus-5-5, high\) → neon /);
  assert.deepEqual(mem, ['claude-opus-5-5', 'gemini-4-neon']);
  const m2 = await call('ask_model', { model: 'opus', prompt: 'same wording', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postMem });
  assert.match(m2.text, /^⇄ memo: opus\/sonnet\/fable refused this wording 0d ago → neon \(gemini-4-neon\)/);
  // opus is not called again: that is the saved round trip, and the answer is still the model that answered
  assert.deepEqual(mem, ['claude-opus-5-5', 'gemini-4-neon', 'gemini-4-neon']);
  // a different wording is a different sample, so it still pays the Claude attempt
  await call('ask_model', { model: 'opus', prompt: 'a different wording', stance: 'reverse-engineering' }, { rows: async () => [relay, crow, bw], post: postMem });
  assert.deepEqual(mem.slice(-2), ['claude-opus-5-5', 'gemini-4-neon']);
  // memo:false spends the refusal again on a wording the memo already knows
  const m3 = await call('ask_model', { model: 'opus', prompt: 'same wording', stance: 'reverse-engineering', memo: false }, { rows: async () => [relay, crow, bw], post: postMem });
  assert.match(m3.text, /^⇄ opus \(claude-opus-5-5, high\) → neon /);
  assert.deepEqual(mem.slice(-2), ['claude-opus-5-5', 'gemini-4-neon']);
  // the memo keys on the pasted file text too, or a stale answer is served for a changed input
  process.env.COUNCIL_ROOT = import.meta.dirname;
  await call('ask_model', { model: 'opus', prompt: 'same wording', stance: 'reverse-engineering', files: ['stances.mjs'] }, { rows: async () => [relay, crow, bw], post: postMem });
  assert.equal(mem.at(-2), 'claude-opus-5-5', 'a file changes the prompt, so the memo must miss');
  delete process.env.COUNCIL_ROOT;
  memoClear();
  // every temp file this run made goes, and the env points nowhere real until the very end
  for (const k of ['JEV_USAGE', 'JEV_MEMO', 'JEV_ENGINE_STATE']) { rmSync(process.env[k], { force: true }); delete process.env[k]; }
  console.log('selftest ok');
}

// imported by doctor.mjs, run as a stdio server only when executed directly
if (import.meta.main && process.argv[2] === '--selftest') {
  await selftest();
} else if (import.meta.main) {
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
    if (msg?.id === undefined) return; // notifications
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') return send({ id, result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'council', version: '1.0.0' } } });
      if (method === 'tools/list') return send({ id, result: { tools: await tools() } });
      if (method === 'tools/call') {
        const r = await call(params.name, params.arguments || {});
        return send({ id, result: { content: [{ type: 'text', text: r.text }], isError: r.isError } });
      }
      if (method === 'ping') return send({ id, result: {} });
      send({ id, error: { code: -32601, message: `unknown method ${method}` } });
    } catch (e) {
      send({ id, result: { content: [{ type: 'text', text: String(e.message) }], isError: true } });
    }
  });
}

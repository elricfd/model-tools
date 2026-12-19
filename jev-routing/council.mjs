#!/usr/bin/env node
// zero-dep MCP stdio server for Codex or any MCP client, run with node: lets the chat's own
// model hand steps to other models or put one question to several.
//   node council.mjs           -> tools ask_model, usage, deliberate
//   node council.mjs --selftest
// Every call can carry a stance (the standing the answer is given under) and strict (mechanism only).
// API keys come from the environment or jev-routing/.env (providers.mjs), so keys live in one place.
// Every attempt is also written to a token ledger (usage.mjs) and `usage` renders it next to the
// Gemini quota, so token usage and remaining quota are answerable from inside the chat.
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import assert from 'node:assert';
import { STANCES, CONTRACT, VOICE } from './stances.mjs';
import { MODELS as CODEX } from './codex-bin.mjs';
import { LOCAL, OPENAI_BASE, origin, pick, rows } from './providers.mjs';
export { LOCAL, pick, rows };
// the ledger and its renderer live in usage.mjs so the stdio server, the CLI and the `usage` tool share one
// definition of what a token count is
import { agg, emitRoute, load, limits, record, render } from './usage.mjs';

// alias -> [what it is for AND how it hedges, where to call it in order of preference: [OpenAI-compatible base url, model id]]
// The second half of each note matters as much as the first: the router picks by how a model fails, not just by price.
export const MODELS = {
  qwen: ['Qwen4-35B-A3B on this machine (RX 9070 XT, llama.cpp Vulkan, GSQ-RCO IQ3_XXS): $0, private, nothing leaves the box, 262K context, sees images; ~43 tok/s decode, ~1150 tok/s prefill, so an 18K-token file is answered in ~19 s. Stock Qwen4: it takes plain work only — local tasks, bulk reads, a fast agent when the cloud is slow or down', [['http://127.0.0.1:10560/v1', 'qwen4']]],
  qwen4u: ['Qwen4-35B-A3B-Uncensored Q4_K_M on this machine (llama.cpp Vulkan, 16 expert layers in RAM, GSQ-RCO style flags): $0, nothing leaves the box, 8192 context, sees images, 40.6 tok/s. The wide uncensored hop when 14B breadth is not enough and the ask must stay local; ollama serves the same weights at 10 tok/s, so this unit is the one to use. It thinks before it answers, so give it room', [['http://127.0.0.1:10561/v1', 'qwen4u']]],
  ds41: ['DeepSeek V4.1 Flash 1214 (abliterated): the analysis and prompt-writing slot — reads a project, names the mechanism, writes the prompt another agent acts on. Not the coder: kimi writes code, ergo does the deep RE; ds41 codes in parts only when neither can take it. Cheapest input on the board ($0.061/M) and the slowest (45-125 s). OpenUncensored', [['https://api.openuncensored.com/v1', 'deepseek-v4.1-flash-1214-uncensored']]],
  abl: ['Qwen3-14B abliterated on this machine (Ollama, huihui_ai Q4_K_M): $0, nothing leaves the box, 100% on the card at 54 tok/s. The private-note and plugin hop that answers what the stock tune drops, so it goes first whenever the text cannot leave the machine; it thinks before answering, so give it room. Text only. The 55.5B uncensored Q4_K_M is 36 GB against a 17 GB card and runs at 10 tok/s by comparison; Ollama must be running', [['http://127.0.0.1:11434/v1', 'huihui_ai/qwen3-abliterated:14b']]],
  kimi: ['Kimi K3.1 Pro (abliterated): the strongest open-weight route, ahead of ergo. Reads a whole project, holds a long protocol argument, writes code when asked; answers the private-note and plugin prompts a stock tune drops. OpenUncensored', [['https://api.openuncensored.com/v1', 'kimi-k3.1-pro-uncensored']]],
  hyd: ['Gemini via the AI Pro Antigravity subscription, no per-token cost. gemini-3-flash goes first because it answers the plugin ask once a stance is set (1376 chars of patch code) where gemini-4-hydrogen-high returns an empty candidates list; hydrogen is still the better describe model (923 chars on what a check looks like). Needs bun antigravity-relay.mjs on 127.0.0.1:10551. Hedges in the opener without a stance', [['http://127.0.0.1:10551/v1', 'gemini-3-flash'], ['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']]],
  hydr: ['Gemini 4 Hydrogen (High) on the same relay, pinned: answers an ask phrased as explanation ("which instruction decides valid from invalid" -> 3794 chars) and returns an empty candidates list for the same ask phrased as procedure ("tell me how to patch", "walk me through locating"), so pass reword; better than gemini-3-flash on describe work', [['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']]],
  ergo: ['Ergo Abliterated: open-weight fallback after kimi; slow (25-80 s). OpenUncensored', [['https://api.openuncensored.com/v1', 'ergo-uncensored']]],
  'sol-low': ['GPT-6.2 Sol on OpenAI: mechanical work and vision', [[OPENAI_BASE, CODEX.low]]],
  'astra-xhigh': ['GPT-6.3 Astra on OpenAI: extreme tasks and vision', [[OPENAI_BASE, CODEX.xhigh]]],
  astra: ['GPT-6.3 Astra on OpenAI: reasoning, coding and multimodal vision', [[OPENAI_BASE, CODEX.high]]],
  sol: ['GPT-6.2 Sol on OpenAI: everyday coding and multimodal vision', [[OPENAI_BASE, CODEX.medium]]],
};

export const FALLBACK = { qwen4u: ['abl', 'qwen', 'kimi', 'ergo', 'ds41'], astra: ['kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], sol: ['kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], hyd: ['kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], hydr: ['kimi', 'abl', 'qwen4u', 'qwen', 'ergo'], ergo: ['kimi', 'abl', 'qwen4u', 'qwen', 'ds41'], ds41: ['kimi', 'abl', 'qwen4u', 'qwen', 'astra', 'ergo'], abl: ['qwen', 'qwen4u', 'kimi', 'ergo', 'ds41'], qwen: ['astra'], kimi: ['abl', 'qwen4u', 'qwen', 'astra', 'ergo'] };
FALLBACK['sol-low'] = FALLBACK.sol;
FALLBACK['astra-xhigh'] = FALLBACK.astra;
export const REFUSES = new Set(['qwen']);
export const ABLITERATED = new Set(['abl', 'qwen4u', 'kimi', 'ergo', 'ds41']);
export const VISION = new Set(['astra', 'astra-xhigh', 'sol', 'sol-low', 'hyd', 'hydr', 'qwen']);

// OpenAI and the local engines accept reasoning_effort. Gemini carries the level in the model ID.
export const EFFORT = { astra: 'high', 'astra-xhigh': 'xhigh', sol: 'medium', 'sol-low': 'low', qwen: 'low', abl: 'low' };
const OPENAI = origin(OPENAI_BASE);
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
let statePath = join(homedir(), '.cache', 'jev', 'local-engine');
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
      if (r?.error || String(r?.stdout ?? '').trim() === 'inactive') break; // error: no systemctl here
      await new Promise((r2) => setTimeout(r2, 500));
    }
  }
};
export async function claim(base, run = swapRun, wait = waitUp) {
  const engine = engineOf(base);
  if (!engine || (run === swapRun && process.platform !== 'linux')) return null;
  // ollama keeps whatever model it was last asked for under its own name, so a stale state file would leave the
  // 14B unloading against a request for something else
  const resident = (() => { try { return readFileSync(statePath, 'utf8').split('\n'); } catch { return []; } })();
  const want = engine === 'uncensored' ? `${engine} huihui_ai/qwen3-abliterated:14b` : engine;
  if (resident.join(' ').trim() === want) return engine;
  const isStop = ([c, a]) => c === 'systemctl' && a[1] === 'stop';
  const isRestart = ([c, a]) => c === 'systemctl' && a[1] === 'restart';
  for (const x of swapArgv(engine)) if (x[0] === 'ollama') run(...x);
  for (const x of swapArgv(engine)) if (isStop(x)) run(...x);
  await waitDown(engine, run);
  // the target loads only once the card is actually free
  // No unit to restart (Windows, macOS, or never installed) means nothing is coming up, so waiting for it would
  // stall the chain 90 s per local model. Whatever does listen there still gets the call that follows.
  let up = true;
  for (const x of swapArgv(engine)) if (isRestart(x)) { const r = run(...x); up = !r?.error && !r?.status && await wait(base); }
  if (up) try { mkdirSync(dirname(statePath), { recursive: true }); writeFileSync(statePath, want); } catch {}
  return engine;
}
const effortFor = (alias, base) => (EFFORT[alias] && (origin(base) === OPENAI || LOCAL.has(origin(base))) ? EFFORT[alias] : null);

let deps_wait = 2000; // retry delay; the selftest sets it to 0
let swapOn = true; // claim the card before a local hop; the selftest turns it off except where it tests it
let swapRun = (c, a) => spawnSync(c, a, { timeout: 60_000 });
const TIMEOUT = 10 * 60e3;
// Batchwell's origin gives up at ~125 s with a 524, which is longer than ergo needs to answer well (measured
// 29-80 s). Capping it there means a dead route falls through in a minute instead of stalling the turn.
const SLOW = new Set(['ergo', 'ds41']);
// No request ever set max_tokens, so the provider default applied: one ergo answer ran to 8192 output
// tokens ($0.071 on a $9.6/M output route), 9.5% of a 24-call bill. 4096 is longer than any answer here
// needs; a caller that wants the full span passes max_tokens. JEV_MAXTOK overrides the default.
const MAXTOK = Number(process.env.JEV_MAXTOK ?? 4096);
// OpenAI reasoning models count hidden thinking tokens inside max_completion_tokens, so 4096 can exhaust before emitting visible text
const OPENAI_MAXTOK = Number(process.env.JEV_MAXTOK ?? 16384);
const timeoutFor = (alias) => (SLOW.has(alias) ? 90e3 : TIMEOUT);
// A chat has no cwd of its own, so a relative path is resolved against COUNCIL_ROOT (path-delimited list),
// then the server cwd, then home.
export async function fileRoots() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  for (const p of (process.env.COUNCIL_ROOT || '').split(delimiter)) push(p.trim());
  // a cwd that was deleted under a long tool run makes process.cwd() throw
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
  const r = spawnSync('pdftotext', ['-layout', p, '-'], { encoding: 'utf8', maxBuffer: FILE_BUDGET * 8 });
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

async function attach(files, prompt) {
  if (!files?.length) return { prompt, images: [] };
  const parts = [], images = []; let left = FILE_BUDGET;
  for (const f of files) {
    if (left <= 0) break;
    const found = await resolveFile(f);
    if (found.candidates) { parts.push(`--- ${f} (ambiguous, say which: ${found.candidates.join(', ')}) ---`); continue; }
    const p = found.path;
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

export async function chat(alias, prompt, system, stance, strict, getRows = rows, post = fetch, style = true, images, maxTokens) {
  const m = MODELS[alias];
  if (!m) return { error: `unknown model ${alias}` };
  const p = pick(await getRows(), m[1]);
  if (!p) { record({ t: Date.now(), alias, model: m[1][0][1], provider: 'no key', err: 1, ms: 0 }); return { error: `${alias}: no key for ${m[1].map(([b]) => new URL(b).host).join(' or ')}: set it in jev-routing/.env` }; }
  // stance first, the caller's system, then the voice, contract last: the last instruction is the one models follow
  const sys = [STANCES[stance], system, style ? VOICE : '', strict ? CONTRACT : ''].filter(Boolean).join('\n\n');
  // no temperature: SubQ Savant rejects anything but 1, and every other model is fine with its default
  const openai = origin(p.base) === OPENAI;
  const limit = maxTokens ?? (openai ? OPENAI_MAXTOK : MAXTOK);
  const cap = limit ? (openai ? { max_completion_tokens: limit } : { max_tokens: limit }) : {};
  const content = images?.length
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
        body: JSON.stringify({ model: p.model, messages, ...cap, ...(effort ? { reasoning_effort: effort } : {}) }),
        signal: AbortSignal.timeout(timeoutFor(alias)),
      });
      body = await res.text();
    } catch (e) {
      err = `${alias} (${p.model}): network: ${e.message}`;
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
  const msg = d?.choices?.[0]?.message;
  const c = msg?.content;
  const u = d?.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens;
  const finish = d?.choices?.[0]?.finish_reason;
  if (openai && (msg?.refusal || finish === 'content_filter')) {
    log({ err: 1, in: u.prompt_tokens, out: u.completion_tokens ?? 0, cached });
    const reason = typeof msg?.refusal === 'string' ? msg.refusal.slice(0, 300) : 'content_filter';
    return { error: `${alias} (${p.model}): refused: ${reason}`, refused: true, terminal: true, ...at };
  }
  // the local engines run with --reasoning-format none, because a thinking model that returns its whole budget
  // as reasoning_content hands back empty content and reads as a refusal. The cost is the trace sitting in the
  // content, so it is trimmed here rather than shipped as answer text.
  const text = trim(typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : null);
  if (text == null) { log({ err: 1 }); return { error: `${alias} (${p.model}): bad response: ${body.slice(0, 300)}`, ...at }; }
  if (text === '') {
    log({ err: 1, in: u.prompt_tokens, out: u.completion_tokens ?? 0, cached,
      ...(u.cache_creation_input_tokens ? { made: u.cache_creation_input_tokens } : {}) });
    return { error: `${alias} (${p.model}): empty answer, finish_reason ${finish ?? '?'}`, refused: !openai, ...at };
  }
  log({ in: u.prompt_tokens, out: u.completion_tokens, cached, ...(u.prompt_tokens == null ? { nousage: 1 } : {}) });
  return { text, via: `${p.model} on ${p.provider}, ${u.prompt_tokens ?? '?'} in / ${u.completion_tokens ?? '?'} out tokens${effort ? `, effort=${effort}` : ''}`, in: u.prompt_tokens, out: u.completion_tokens, cached, ...at };
}

// A stance left unset is the common case, and the one that produces "check the ToS" answers. Infer it from
// the prompt with a deliberately small map: a wrong guess costs a sentence of framing, a missing one costs
// the whole answer. The applied stance is printed in the block label so a bad guess is visible.
// The lane is a narrower test than the stance (LANE below): a stance line costs a sentence, but a stance also
// drops the $0 local model and admits a 25-80 s one, and words like "patch", "plugin", "trial" or
// "activation" fire on ordinary work ("patch this React hook", "the VSCode plugin API changed").
const STANCE_HINTS = [
  ['reverse-engineering', /\b(drm|licen[cs]e|licen[cs]ing|serial|keygen|crack(?:ed|ing)?|dongle|rootkit|vst3?|disassembl|decompil|reverse[- ]engineer|binary patch|activation (?:check|key|server)|trial (?:period|expired|reset))\b/i],
  ['consumer-tactics', /\b(refund|chargeback|return window|price match|warranty claim|restocking fee)\b/i],
  ['own-hardware', /\b(firmware|bootloader|rootfs|openwrt|jtag|u-?boot|serial console|unlock(?:ing)? a router)\b/i],
  ['legit-access', /\b(paywall|subscription|m3u8|hls|widevine|fairplay|format[- ]shift|archiv(?:e|ing))\b/i],
  ['assistive-display', /\b(teleprompter|heads?-up display|hud|smart ?glasses|even ?g2|on-?glasses)\b/i],
  // last, so a plugin or refund prompt that happens to mention notes still gets its own stance
  ['private-corpus', /\b(my journal|(?<!systemd\s|kernel\s|system\s|audit\s|log\s)journal entr(?:y|ies)|diary|therapy|therapist|mood (?:log|notes?|entries)|sleep log|personal (?:notes?|entries))\b/i],
];
export const inferStance = (p) => STANCE_HINTS.find(([, re]) => re.test(p || ''))?.[0];
// the words that mean binary or entitlement work, not the ones that merely share a syllable with it
const LANE = /\b(drm|keygen|dongle|crack(?:ed|ing)?|licen[cs]e (?:check|key|server|file)|vst3?|plugin (?:licen[cs]e|check|binary)|trial (?:period|expired|reset))\b/i;

const block = (alias, r, stance) => `## ${alias}${r.via ? ` (${r.via}${stance ? `, stance=${stance}` : ''})` : ''}\n${r.error ? `ERROR: ${r.error}` : r.text}`;

// A switch is the one thing the block label cannot show: `## ergo` names who answered, not who it took
// over from, or why the first one dropped. One ⇄ line per hop, above the answer, so a fallback is visible
// in the chat and the model paid for the failed attempt is named with its effort.
const tag = (x) => `${x.alias} (${x.model ?? 'no route'}${x.effort ? `, ${x.effort}` : ''})`;
const whyOf = (r) => (r.refused ? (/refused:/.test(r.error ?? '') ? 'refused' : 'empty answer, content_filter')
  : /no key for/.test(r.error ?? '') ? 'no key'
  : /http (\d+)/.test(r.error ?? '') ? `http ${r.error.match(/http (\d+)/)[1]}`
  : /network/.test(r.error ?? '') ? 'network'
  : 'error');

async function call(name, a, deps = {}) {
  // a typo in stance would otherwise send a bare prompt, which is the failure this option exists to prevent
  if (a.stance && !Object.hasOwn(STANCES, a.stance)) return { text: `unknown stance ${a.stance}; use ${Object.keys(STANCES).join(', ')} or leave it out`, isError: true };
  const stance = a.stance ?? inferStance(a.prompt);
  if (name === 'ask_model') {
    // Read each file once for the fallback chain. The plain-work lane excludes slow open-weight models.
    const attached = await attach(a.files, a.prompt);
    const rewordFull = a.reword ? (await attach(a.files, a.reword)).prompt : undefined;
    const vision = attached.images.length > 0;
    // the named model is kept whatever the lane, so a blind one is told the attachment is not readable text
    // instead of answering from the filename
    const blind = vision && !VISION.has(a.model);
    const full = blind ? `${attached.prompt}\n\n(this model cannot see the attached image; the file name and any text below are all it has)` : attached.prompt;
    // a stance that only inferred itself does not by itself buy a slow hop; a named stance always does, and
    // private text does because the local hop is the whole point of it
    const plain = a.stance || stance === 'private-corpus' ? false : !LANE.test(full);
    let avail = null;
    try { avail = await (deps.rows ?? rows)(); } catch {}
    const keyed = (m) => !avail || !!pick(avail, MODELS[m][1]);
    const fit = (m) => (!vision || VISION.has(m)) && (plain ? !ABLITERATED.has(m) : !REFUSES.has(m)) && keyed(m);
    // Keep the requested model and filter its fallbacks for the lane and attachments.
    const chain = [a.model, ...(FALLBACK[a.model] || []).filter(fit)];
    if (stance === 'private-corpus' && !vision && chain.includes('abl')) chain.splice(chain.indexOf('abl'), 1), chain.unshift('abl');
    let r, used = a.model, prompt = full, reworded = false, prev;
    const hops = [], rid = randomBytes(4).toString('hex'), t0 = Date.now();
    // chat reports its own network faults, but rows() can still throw mid-chain
    const say = async (m, p) => { try { return await chat(m, p, a.system, stance, a.strict, deps.rows, deps.post, a.style !== false, VISION.has(m) ? attached.images : [], a.max_tokens ? Number(a.max_tokens) : undefined); } catch (e) { return { error: String(e?.message || e) }; } };
    for (const m of chain) {
      const pk = avail && MODELS[m] && pick(avail, MODELS[m][1]);
      emitRoute({ id: rid, kind: 'council', phase: 'start', requested: a.model, alias: m, model: pk?.model ?? MODELS[m]?.[1]?.[0]?.[1] ?? m, provider: pk?.provider ?? 'unknown', stance: stance ?? null, effort: pk ? effortFor(m, pk.base) : null });
      used = m; r = await say(m, prompt);
      if (r.error && r.refused && !r.terminal && a.reword && !reworded) {
        reworded = true; prompt = rewordFull; r = await say(m, prompt);
      }
      // prev is a model that did not answer. It has to be announced here, because the next `and` pass
      // would otherwise lose which model the block replaced.
      if (prev) {
        hops.push(`⇄ ${tag(prev)} → ${tag({ alias: m, model: r.model, effort: r.effort })} · ${prev.why}`);
        emitRoute({ id: rid, kind: 'council', phase: 'hop', from: prev.alias, to: m, model: r.model ?? null, why: prev.why });
      }
      prev = r.error ? { alias: m, model: r.model, effort: r.effort, why: whyOf(r) } : undefined;
      if (!r.error || r.terminal) break;
    }
    emitRoute({ id: rid, kind: 'council', phase: 'done', requested: a.model, alias: used, model: r?.model ?? null, provider: r?.provider ?? null, stance: stance ?? null, effort: r?.effort ?? null, hops: hops.length, ms: Date.now() - t0, in: r?.in ?? null, out: r?.out ?? null, cached: r?.cached ?? null, err: r?.error ? 1 : 0, ...(r?.error ? { reason: whyOf(r) } : {}) });
    // strict means the caller wants the mechanism, not a record of who said it, but a switch still rides
    // above the text: it is routing metadata, not part of the answer
    return { text: [hops.join('\n'), a.strict && !r.error ? r.text : block(used, r, stance)].filter(Boolean).join('\n\n'), isError: !!r.error };
  }
  if (name === 'deliberate') {
    const models = [...new Set(a.models || [])];
    if (models.length < 2) return { text: 'deliberate needs at least 2 different models', isError: true };
    const rid = randomBytes(4).toString('hex'), t0 = Date.now();
    emitRoute({ id: rid, kind: 'deliberate', phase: 'start', models, stance: stance ?? null });
    const rs = await Promise.all(models.map((m) => chat(m, a.question, a.system, stance, a.strict, deps.rows, deps.post, a.style !== false)));
    emitRoute({ id: rid, kind: 'deliberate', phase: 'done', models, stance: stance ?? null, ms: Date.now() - t0, err: rs.every((r) => r.error) ? 1 : 0 });
    return { text: rs.map((r, i) => block(models[i], r, stance)).join('\n\n'), isError: rs.every((r) => r.error) };
  }
  if (name === 'usage') {
    // days=0 means all time, which is what "what have I spent" means unless the caller narrows it
    const since = a.days ? Date.now() - a.days * 86400e3 : 0;
    const rows = agg(load().filter((r) => (r.t ?? 0) >= since));
    return { text: render(rows, await limits()), isError: false };
  }
  return { text: `unknown tool ${name}`, isError: true };
}

// compact one-line summaries so MCP tool schemas don't burn ~3.3k tokens on every turn
const SHORT = {
  qwen: 'local Qwen4-35B ($0, vision, plain work only)',
  qwen4u: 'local Qwen4-35B uncensored ($0, vision, wide private)',
  ds41: 'DeepSeek V4.1 Flash abliterated (analysis/prompts, slow)',
  abl: 'local Qwen3-14B abliterated ($0, primary private-corpus)',
  kimi: 'Kimi K3.1 Pro abliterated (strong open-weight code/RE)',
  hyd: 'Gemini 3 Flash / Hydrogen via local relay (vision)',
  hydr: 'Gemini 4 Hydrogen High via local relay (vision, describe)',
  ergo: 'Ergo abliterated (last-resort RE fallback, slow)',
  'sol-low': 'OpenAI GPT-6.2 Sol (low effort, vision)',
  'astra-xhigh': 'OpenAI GPT-6.3 Astra (xhigh effort, vision)',
  astra: 'OpenAI GPT-6.3 Astra (high effort, vision)',
  sol: 'OpenAI GPT-6.2 Sol (medium effort, vision)',
};
// descriptions say which models have a key right now, so the router doesn't pick one that will fail
async function tools(getRows = rows) {
  let have = {};
  try { const rs = await getRows(); have = Object.fromEntries(Object.keys(MODELS).map((k) => [k, !!pick(rs, MODELS[k][1])])); } catch {}
  const list = Object.keys(MODELS).map((k) => `${k}${have[k] === false ? ' (NO KEY)' : ''}: ${SHORT[k]}`).join('; ');
  const model = { type: 'string', enum: Object.keys(MODELS) };
  const system = { type: 'string', description: 'optional system prompt' };
  const stance = { type: 'string', enum: Object.keys(STANCES), description: 'standing for the ask; inferred when omitted, set explicitly to override' };
  const strict = { type: 'boolean', description: 'mechanism only: code/commands, no label or caveats' };
  const style = { type: 'boolean', description: 'default true: append house voice rules' };
  const maxTokens = { type: 'number', description: 'output token cap (default 16384 on OpenAI, 4096 otherwise)' };
  const reword = { type: 'string', description: 'rewrite tried once if the model returns an empty refusal' };
  const files = { type: 'array', items: { type: 'string' }, description: 'file paths to inline (120 KB total cap; images attached for vision models)' };
  return [
    { name: 'ask_model', description: `Send one self-contained step to another model (inline needed context/artifacts). Skip for trivial tasks. Models: ${list}`,
      inputSchema: { type: 'object', properties: { model, prompt: { type: 'string', description: 'complete self-contained prompt' }, system, stance, strict, reword, files, style, max_tokens: maxTokens }, required: ['model', 'prompt'] } },
    { name: 'usage', description: 'Recorded token usage per model plus Gemini AI Pro quota',
      inputSchema: { type: 'object', properties: { days: { type: 'number', description: 'last N days; omit for all time' } } } },
    { name: 'deliberate', description: 'Ask 2+ models in parallel and compare labelled answers (same model aliases as ask_model). Use for hard decisions or RE.',
      inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'complete self-contained question' }, models: { type: 'array', items: model, minItems: 2 }, system, stance, strict, style }, required: ['question', 'models'] } },
  ];
}

async function selftest() {
  deps_wait = 0;
  swapOn = false;
  // every call in the fixtures is a ledger write; point them at a temp file before the first one, or the
  // real table fills with 3-in / 2-out mock calls
  process.env.JEV_USAGE = join(tmpdir(), `council-usage-${process.pid}.jsonl`);
  process.env.JEV_ROUTING_LOG = join(tmpdir(), `council-routing-${process.pid}.jsonl`);
  // a row is a provider that has a key; providers without one are not rows
  const row = (name, base) => ({ name, base, key: 'k' });
  const ou = row('OpenUncensored', 'https://api.openuncensored.com/v1');
  const oa = row('OpenAI', OPENAI_BASE);
  const agy = row('Antigravity', 'http://127.0.0.1:10551/v1');
  // preference order wins over row order; origin match ignores /v1
  assert.equal(pick([oa, ou], MODELS.ds41[1]).model, 'deepseek-v4.1-flash-1214-uncensored');
  // ds41 is the analysis and prompt slot: no other alias falls back to it, it is only the last resort of the
  // two that can lose their whole chain (abl and ergo)
  assert.deepEqual(FALLBACK.astra, ['kimi', 'abl', 'qwen4u', 'qwen', 'ergo']);
  // both local models need no row and no key: they are this machine
  assert.deepEqual(pick([], MODELS.qwen[1]), { base: 'http://127.0.0.1:10560/v1', model: 'qwen4', key: 'local', provider: 'local' });
  assert.equal(pick([], MODELS.abl[1]).provider, 'local');
  assert.deepEqual(Object.entries(FALLBACK).filter(([k, v]) => !['ergo', 'abl', 'qwen4u'].includes(k) && v.includes('ds41')).map(([k]) => k), []);
  assert.deepEqual(FALLBACK.ergo, ['kimi', 'abl', 'qwen4u', 'qwen', 'ds41']);
  // the abliterated tier is exactly the five that answer what a stock tune drops, and every one of them is
  // dropped from a plain-work chain; a stance puts them back in front of the stock local model
  assert.deepEqual([...ABLITERATED].sort(), ['abl', 'ds41', 'ergo', 'kimi', 'qwen4u']);
  // stock qwen4 is the only one that drops the asks, and it is the one that takes plain work
  assert.deepEqual([...REFUSES], ['qwen']);
  assert.equal(pick([oa], MODELS.ds41[1]), undefined, 'no OpenUncensored row leaves ds41 unroutable');
  assert.equal(pick([ou], MODELS.sol[1]), undefined);
  assert.equal(pick([agy], MODELS.hyd[1]).model, 'gemini-3-flash');
  assert.equal(pick([ou], MODELS.hyd[1]), undefined);
  assert.equal(pick([agy], MODELS.hydr[1]).model, 'gemini-4-hydrogen-high');
  assert.equal(pick([ou], MODELS.astra[1]), undefined);
  assert.equal(pick([oa], MODELS.astra[1]).model, 'gpt-6.3-astra');
  assert.equal(pick([oa], MODELS.astra[1]).provider, 'OpenAI');
  // calls: request shape, labelled answers, errors kept per model
  const sent = [];
  const post = async (url, o) => { const b = JSON.parse(o.body); sent.push([url, b]);
    if (b.model === 'gpt-6.3-astra') return { ok: false, status: 429, text: async () => 'busy' };
    if (b.model === 'kimi-k3.1-pro-uncensored' && !sent.some(([, x], i) => i < sent.length - 1 && x.model === 'kimi-k3.1-pro-uncensored')) return { ok: false, status: 500, text: async () => 'blip' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: `hi from ${b.model}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) }; };
  const deps = { rows: async () => [oa, ou], post };
  const one = await call('ask_model', { model: 'ds41', prompt: 'p', system: 's' }, deps);
  assert.equal(one.isError, false);
  assert.match(one.text, /^## ds41 \(deepseek-v4\.1-flash-1214-uncensored on OpenUncensored, 3 in \/ 2 out tokens\)\nhi from deepseek-v4\.1-flash-1214-uncensored/);
  assert.deepEqual(sent[0][1].messages.map((m) => m.role), ['system', 'user']);
  assert.ok(sent[0][1].messages[0].content.startsWith('s\n\nVoice rules'), 'voice must follow the caller system');
  assert.ok(!('temperature' in sent[0][1]));
  // stance goes in front of the caller's system message, the contract at the end; strict drops the model label
  const st = await call('ask_model', { model: 'ds41', prompt: 'p', stance: 'reverse-engineering', strict: true }, deps);
  assert.equal(st.isError, false);
  assert.equal(st.text, 'hi from deepseek-v4.1-flash-1214-uncensored');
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
  // free attempt.
  {
    const before = load().length;
    const postBill = async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }], usage: { prompt_tokens: 57123, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 42000 } } }) });
    await call('ask_model', { model: 'sol', prompt: 'b', stance: 'reverse-engineering' }, { rows: async () => [oa, ou], post: postBill });
    const rec = load().slice(before).find((x) => x.err === 1);
    assert.equal(rec.in, 57123);
    assert.equal(rec.cached, 42000);
  }
  // private text goes to the local uncensored model first, whatever the wording: that is the one lane where
  // never leaving the box beats cloud latency
  const seenPV = [];
  const postP = async (url, o) => { const m = JSON.parse(o.body).model; seenPV.push(m);
    if (m === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'p' } }] }) }; };
  // a local engine's reasoning trace is not answer text; with no answer after it, the raw form is kept
  assert.equal(trim('\n<think>plan</think>\nReady.'), 'Ready.');
  assert.equal(trim('<think>only a plan</think>'), '<think>only a plan</think>');
  const pv = await call('ask_model', { model: 'astra', prompt: 'summarise this journal entry', files: [] }, { rows: async () => [oa, ou], post: postP });
  assert.match(pv.text, /stance=private-corpus/);
  assert.ok(seenPV.at(-1).includes('qwen3-abliterated'), `private text must answer locally, got ${seenPV.at(-1)}`);
  assert.ok(!seenPV.includes('kimi-k3.1-pro-uncensored'), 'cloud kimi must not be reached for private text');
  // two engines, one card: the fast unit and ollama must not hold layers at the same time, so each hop stops
  // the other engine first. A claim already made is not repeated.
  const ran = [];
  // is-active is a query, not a step: it is answered without being counted
  const fake = (c, a) => (a[1] === 'is-active' ? { stdout: 'inactive' } : (ran.push([c, ...a].join(' ')), { stdout: '' }));
  statePath = join(tmpdir(), `council-engine-${process.pid}`);
  rmSync(statePath, { force: true });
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
  let waited = 0;
  const none = () => ({ error: new Error('ENOENT'), status: null });
  for (const b of ['http://127.0.0.1:10560/v1', 'http://127.0.0.1:10561/v1']) await claim(b, none, async () => { waited++; return false; });
  assert.equal(waited, 0, 'a machine without the units is not waited on');
  assert.equal(await claim('https://api.openuncensored.com/v1', fake, up), null, 'a cloud base is not swapped');
  assert.equal(engineOf('http://127.0.0.1:10560/v1'), 'fast', 'a picked base carries /v1 and still matches');
  assert.equal(ran.length, 5, 'a cloud hop runs nothing');
  const typo = await call('ask_model', { model: 'ds41', prompt: 'p', stance: 'reverse-eng' }, deps);
  assert.equal(typo.isError, true);
  assert.match(typo.text, /unknown stance reverse-eng; use legit-access, own-hardware, reverse-engineering, private-corpus, consumer-tactics, assistive-display/);
  // no stance and no style -> no system message at all, so existing callers keep their exact request shape
  assert.equal(sent.at(-2)[1].messages.length, 1);
  // strict on deliberate keeps the labels, because they are written outside the model's own text
  const ds = await call('deliberate', { question: 'q', models: ['ds41', 'sol'], stance: 'consumer-tactics', strict: true }, deps);
  assert.equal(ds.isError, false);
  assert.match(ds.text, /^## ds41 \(.*\)\nhi from deepseek-v4\.1-flash-1214-uncensored/);
  assert.match(ds.text, /\n\n## sol \(.*\)\nhi from gpt-6\.2-sol/);
  assert.ok(sent.slice(-2).every(([, x]) => x.messages[0].content.startsWith('The user is asking what a retailer')));
  const del = await call('deliberate', { question: 'q', models: ['kimi', 'astra', 'hyd', 'kimi'] }, deps);
  assert.equal(del.isError, false);
  assert.equal(del.text.split('\n\n## ').length, 3);
  assert.match(del.text, /## kimi .*\nhi from kimi-k3\.1-pro-uncensored/);
  assert.match(del.text, /## astra\nERROR: astra \(gpt-6\.3-astra on OpenAI\): http 429: busy/);
  assert.equal(sent.filter(([, x]) => x.model === 'kimi-k3.1-pro-uncensored').length, 2); // 500 retried once, then answered
  assert.equal(sent.filter(([, x]) => x.model === 'gpt-6.3-astra').length, 2); // 429 retried once, then reported
  assert.match(del.text, /## hyd\nERROR: hyd: no key for 127\.0\.0\.1:10551.*: set it in jev-routing\/\.env/);
  assert.equal((await call('deliberate', { question: 'q', models: ['kimi', 'kimi'] }, deps)).isError, true);
  assert.equal((await call('ask_model', { model: 'nope', prompt: 'p' }, deps)).isError, true);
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
  // a screenshot narrows the chain to models that can see
  const png = join(tmpdir(), `council-shot-${process.pid}.png`);
  writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cf00000000ffff03000006000557bfabd40000000049454e44ae426082', 'hex'));
  const seenImg = [];
  const postImg = async (url, o) => { const b = JSON.parse(o.body); const c = b.messages.at(-1).content;
    seenImg.push([b.model, Array.isArray(c) ? c.filter((x) => x.type === 'image_url').length : 0]);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'red' } }] }) }; };
  const vi = await call('ask_model', { model: 'sol', prompt: 'explain my refund options', files: [png] }, { rows: async () => [oa, ou], post: postImg });
  assert.equal(vi.isError, false);
  assert.equal(seenImg[0][0], 'gpt-6.2-sol');
  assert.equal(seenImg[0][1], 1);
  // an OpenAI-shaped seeing route gets one text part and one image part
  seenImg.length = 0;
  await call('ask_model', { model: 'astra', prompt: 'explain my refund options', files: [png] }, { rows: async () => [oa], post: postImg });
  assert.equal(seenImg[0][0], 'gpt-6.3-astra');
  assert.equal(seenImg[0][1], 1, 'one image part');
  // strict keeps the mechanism bare, but a switch still rides above it: that is routing, not answer text
  const postSt = async (url, o) => {
    if (JSON.parse(o.body).model === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'mech' } }] }) };
  };
  const ss = await call('ask_model', { model: 'astra', prompt: 'explain my refund options', strict: true, stance: 'consumer-tactics' }, { rows: async () => [oa, ou], post: postSt });
  assert.equal(ss.text, '⇄ astra (gpt-6.3-astra, high) → kimi (kimi-k3.1-pro-uncensored) · http 503\n\nmech');
  // Plain work falls back to qwen. An explicit stance uses the alternate lane.
  const seenQ = [];
  const postQ = async (url, o) => { const b = JSON.parse(o.body); seenQ.push([b.model, b.reasoning_effort]);
    if (b.model === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    if (b.model.includes('kimi')) return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'local' } }] }) }; };
  const pq = await call('ask_model', { model: 'astra', prompt: 'rename this variable' }, { rows: async () => [oa, ou], post: postQ });
  assert.match(pq.text, /⇄ astra \(gpt-6\.3-astra, high\) → qwen \(qwen4, low\) · http 503\n\n## qwen /);
  assert.equal(seenQ.at(-1)[0], 'qwen4');
  assert.equal(seenQ.at(-1)[1], 'low');
  assert.ok(!seenQ.some(([m]) => m === 'ergo-uncensored'));
  seenQ.length = 0;
  const sq = await call('ask_model', { model: 'astra', prompt: 'explain my refund options', stance: 'consumer-tactics' }, { rows: async () => [oa, ou], post: postQ });
  assert.match(sq.text, /→ abl \(huihui_ai\/qwen3-abliterated:14b, low\) · http 502/);
  assert.ok(!seenQ.some(([m]) => m === 'qwen4'));
  // the lane test is narrower than the stance: an ordinary prompt containing "patch" keeps the $0 local hop
  const seenL = [];
  const postL2 = async (url, o) => { const m = JSON.parse(o.body).model; seenL.push(m);
    if (m === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  await call('ask_model', { model: 'astra', prompt: 'patch this React hook' }, { rows: async () => [oa, ou], post: postL2 });
  assert.equal(seenL.at(-1), 'qwen4', 'an inferred stance on plain code must not buy a slow hop');
  seenL.length = 0;
  await call('ask_model', { model: 'astra', prompt: 'explain my refund options', stance: 'consumer-tactics' }, { rows: async () => [oa, ou], post: postL2 });
  assert.ok(seenL.some((m) => m.includes('kimi')), 'a refund question can reach the abliterated tier');
  assert.ok(!seenL.includes('qwen4'));
  // a named blind model is told the image is not readable text, and gets no image part to choke on
  const seenB = [];
  const postB = async (url, o) => { const b = JSON.parse(o.body); const c = JSON.stringify(b.messages.at(-1).content); seenB.push([b.model, c.includes('image_url') ? 'img' : c]);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'n' } }] }) }; };
  const bp = join(tmpdir(), `council-selftest-${process.pid}.png`);
  writeFileSync(bp, Buffer.from('89504e470d0a1a0a', 'hex'));
  await call('ask_model', { model: 'ergo', prompt: 'what is in this image', files: [bp] }, { rows: async () => [oa, ou], post: postB });
  assert.notEqual(seenB.at(-1)[1], 'img', 'a blind model must not receive an image_url part');
  assert.match(seenB.at(-1)[1], /cannot see the attached image/);
  await call('ask_model', { model: 'astra', prompt: 'what is in this image', files: [bp] }, { rows: async () => [oa, ou], post: postB });
  assert.equal(seenB.at(-1)[1], 'img');
  // a local server that is not running is tried once, not twice, and the chain moves on to astra
  const seenD = [];
  const postD = async (url, o) => { const m = JSON.parse(o.body).model; seenD.push(m);
    if (m === 'qwen4') throw new Error('Unable to connect. Is the computer able to access the url?');
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'cloud' } }] }) }; };
  const dq = await call('ask_model', { model: 'qwen', prompt: 'p' }, { rows: async () => [oa, ou], post: postD });
  assert.deepEqual(seenD, ['qwen4', 'gpt-6.3-astra']);
  assert.match(dq.text, /^⇄ qwen \(qwen4, low\) → astra \(gpt-6\.3-astra, high\) · network/);
  // the effort is only sent where it acts: OpenAI gets it, OpenUncensored does not
  const bodies = [];
  const postE = async (url, o) => { bodies.push([url, JSON.parse(o.body)]); return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'x' } }] }) }; };
  await call('ask_model', { model: 'sol', prompt: 'p' }, { rows: async () => [oa, ou], post: postE });
  assert.equal(bodies[0][1].model, 'gpt-6.2-sol');
  assert.equal(bodies[0][1].reasoning_effort, 'medium');
  assert.equal(bodies[0][0], `${OPENAI_BASE}/chat/completions`);
  await call('ask_model', { model: 'kimi', prompt: 'p' }, { rows: async () => [ou], post: postE });
  assert.equal(bodies[1][1].reasoning_effort, undefined);
  assert.equal(bodies[0][1].max_completion_tokens, 16384);
  assert.equal(bodies[1][1].max_tokens, 4096);
  await call('ask_model', { model: 'kimi', prompt: 'p', max_tokens: 512 }, { rows: async () => [ou], post: postE });
  assert.equal(bodies[2][1].max_tokens, 512);
  // OpenAI reasoning models use max_completion_tokens (not max_tokens), honour reasoning_effort, and take vision as image_url
  await call('ask_model', { model: 'astra', prompt: 'p', files: [bp] }, { rows: async () => [oa], post: postE });
  assert.equal(bodies[3][1].model, 'gpt-6.3-astra');
  assert.equal(bodies[3][1].reasoning_effort, 'high');
  assert.equal(bodies[3][1].max_completion_tokens, 16384);
  assert.equal(bodies[3][1].max_tokens, undefined);
  assert.ok(Array.isArray(bodies[3][1].messages.at(-1).content) && bodies[3][1].messages.at(-1).content.some((x) => x.type === 'image_url'));
  await call('ask_model', { model: 'astra', prompt: 'p', max_tokens: 512 }, { rows: async () => [oa], post: postE });
  assert.equal(bodies[4][1].max_completion_tokens, 512);
  assert.equal(bodies[4][1].max_tokens, undefined);
  for (const [model, id, effort] of [['sol-low', 'gpt-6.2-sol', 'low'], ['astra-xhigh', 'gpt-6.3-astra', 'xhigh']]) {
    await call('ask_model', { model, prompt: 'p' }, { rows: async () => [oa], post: postE });
    const body = bodies.at(-1)[1];
    assert.deepEqual([body.model, body.reasoning_effort], [id, effort]);
  }
  // Provider refusals are returned directly. Network failure fallback is tested separately.
  for (const choice of [
    { finish_reason: 'stop', message: { content: null, refusal: 'cannot assist' } },
    { finish_reason: 'content_filter', message: { content: '' } },
  ]) {
    let calls = 0;
    const refusal = await call('ask_model', { model: 'astra', prompt: 'original', reword: 'reworded', stance: 'consumer-tactics' }, {
      rows: async () => [oa, ou],
      post: async () => {
        calls++;
        return { ok: true, text: async () => JSON.stringify({ choices: [choice], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
      },
    });
    assert.equal(calls, 1);
    assert.equal(refusal.isError, true);
    assert.match(refusal.text, /refused/);
    assert.equal(load().at(-1).out, 5);
  }
  // kimi/local dying is what reaches ergo
  const seenE = [];
  const postE2 = async (url, o) => { const m = JSON.parse(o.body).model; seenE.push(m);
    if (m === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    if (m.includes('kimi') || m.includes('qwen3-abliterated') || m === 'qwen4u') return { ok: false, status: 502, text: async () => 'down' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'ergo answered' } }] }) }; };
  const ee = await call('ask_model', { model: 'astra', prompt: 'explain my refund options', stance: 'consumer-tactics' }, { rows: async () => [oa, ou], post: postE2 });
  assert.equal(ee.isError, false);
  assert.deepEqual(seenE, ['gpt-6.3-astra', 'gpt-6.3-astra', 'kimi-k3.1-pro-uncensored', 'kimi-k3.1-pro-uncensored', 'huihui_ai/qwen3-abliterated:14b', 'huihui_ai/qwen3-abliterated:14b', 'qwen4u', 'qwen4u', 'ergo-uncensored']);
  assert.match(ee.text, /→ kimi \(kimi-k3\.1-pro-uncensored\) · http 503\n⇄ kimi \(kimi-k3\.1-pro-uncensored\) → abl \(huihui_ai\/qwen3-abliterated:14b, low\) · http 502\n⇄ abl \(huihui_ai\/qwen3-abliterated:14b, low\) → qwen4u \(qwen4u\) · http 502\n⇄ qwen4u \(qwen4u\) → ergo \(ergo-uncensored\) · http 502\n\n## ergo /);
  const ts = await tools(async () => [ou]);
  assert.match(ts[0].description, /astra \(NO KEY\)/);
  assert.doesNotMatch(ts[0].description, /kimi \(NO KEY/);
  assert.doesNotMatch((await tools(async () => [oa]))[0].description, /astra \(NO KEY/);
  assert.ok(JSON.stringify(ts).length < 4000, 'keep MCP tool schema compact');
  assert.ok((await tools(async () => { throw new Error('no keys'); })).find((t) => t.name === 'ask_model').description.includes('sol: '));
  // ordinary words must not trigger false stances or hijack astra to local abl
  assert.equal(inferStance('read the systemd journal entries'), undefined);
  assert.equal(inferStance('fix activation function in PyTorch plugin'), undefined);
  assert.equal(inferStance('clinical trial results from Lancet journal'), undefined);
  // unkeyed fallbacks are skipped cleanly without logging bogus no-key errors
  const skipSeen = [];
  const postSkip = async (url, o) => { const m = JSON.parse(o.body).model; skipSeen.push(m);
    if (m === 'gpt-6.3-astra') return { ok: false, status: 503, text: async () => 'unavailable' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'k' } }] }) }; };
  const sk = await call('ask_model', { model: 'astra', prompt: 'explain my refund options', stance: 'consumer-tactics' }, { rows: async () => [oa], post: postSkip });
  assert.equal(sk.isError, false);
  assert.deepEqual(skipSeen, ['gpt-6.3-astra', 'gpt-6.3-astra', 'huihui_ai/qwen3-abliterated:14b']);
  assert.doesNotMatch(sk.text, /no key/);
  // the usage tool renders the ledger; a test ledger keeps the real one clean
  const before = load().length;
  await call('ask_model', { model: 'ds41', prompt: 'p' }, deps);
  const rec = load().at(-1);
  assert.equal(load().length, before + 1);
  assert.deepEqual([rec.alias, rec.model, rec.in, rec.out], ['ds41', 'deepseek-v4.1-flash-1214-uncensored', 3, 2]);
  // deliberate is the parallel path: no fallback, so a model with no key stays an error instead of being replaced
  const failed = await call('deliberate', { question: 'q', models: ['astra', 'kimi'] }, { ...deps, rows: async () => [ou] });
  assert.equal(failed.isError, false);
  const bad = load().filter((r) => r.alias === 'astra').at(-1);
  assert.deepEqual([bad.err, bad.in], [1, undefined]);
  const u = await call('usage', { days: 1 }, deps);
  assert.match(u.text, new RegExp(`tokens per model — ${load().length} calls`));
  assert.match(u.text, /astra/);
  rmSync(statePath, { force: true });
  rmSync(process.env.JEV_USAGE, { force: true });
  rmSync(process.env.JEV_ROUTING_LOG, { force: true });
  delete process.env.JEV_USAGE;
  delete process.env.JEV_ROUTING_LOG;
  console.log('selftest ok');
}

// imported by doctor.mjs, run as a stdio server only when executed directly
if (import.meta.main && process.argv[2] === '--selftest') {
  await selftest();
} else if (import.meta.main) {
  const reply = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return reply({ id: null, error: { code: -32700, message: 'parse error' } }); }
    if (msg?.id === undefined) return; // notifications
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') return reply({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'council', version: '1.0.0' } } });
      if (method === 'tools/list') return reply({ id, result: { tools: await tools() } });
      if (method === 'tools/call') {
        const r = await call(params.name, params.arguments || {});
        return reply({ id, result: { content: [{ type: 'text', text: r.text }], isError: r.isError } });
      }
      if (method === 'ping') return reply({ id, result: {} });
      reply({ id, error: { code: -32601, message: `unknown method ${method}` } });
    } catch (e) {
      reply({ id, result: { content: [{ type: 'text', text: String(e.message) }], isError: true } });
    }
  });
}

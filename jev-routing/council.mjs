#!/usr/bin/env bun
// zero-dep MCP stdio server for Cherry Studio, run by its bundled bun: lets the chat's own model
// (DeepSeek V4.1 uncensored, as router) hand steps to other models or put one question to several.
//   bun council.mjs            -> tools ask_model, deliberate
//   node council.mjs --selftest
// API keys are read from Cherry Studio's own database (read-only), so keys live in one place.
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';

// alias -> [what it is for, where to call it in order of preference: [OpenAI-compatible base url, model id]]
const MODELS = {
  ds41: ['DeepSeek V4.1 Flash uncensored: no refusals, cheap; sensitive, routine or bulk work', [['https://api.batchwell.ai/v1', 'batchwell/deepseek-v4.1-flash-uncensored'], ['https://crowllm.com/v1', 'deepseek-v4.1-flash-abliterated']]],
  savant: ['SubQ Savant 1.4: 4M-token context, very cheap; whole repos, many documents, long histories', [['https://api.subq.ai/v1', 'subq-savant-1.4']]],
  neon: ['Gemini 4 Neon: mid-tier coding, knowledge and science', [['https://crowllm.com/v1', 'gemini-4-neon']]],
  sonnet: ['Claude Sonnet 5.5: everyday coding and clearly specified engineering', [['https://api.anthropic.com/v1', 'claude-sonnet-5-5'], ['https://crowllm.com/v1', 'claude-sonnet-5-5']]],
  opus: ['Claude Opus 5.5: hard reasoning, design, ambiguous debugging, careful review', [['https://api.anthropic.com/v1', 'claude-opus-5-5'], ['https://crowllm.com/v1', 'claude-opus-5-5']]],
  fable: ['Claude Fable 5.2: extreme long-horizon or research-grade problems only, 2x Opus cost', [['https://api.anthropic.com/v1', 'claude-fable-5-2'], ['https://crowllm.com/v1', 'claude-fable-5']]],
};
// Claude goes to Anthropic first: CrowLLM's Claude models bill a ~70K-token hidden prompt on every call (measured 2026-12-03)
// Cherry's built-in providers keep no base url until you edit it
const PRESET_URL = { anthropic: 'https://api.anthropic.com' };
let deps_wait = 2000; // retry delay; the selftest sets it to 0
const TIMEOUT = 10 * 60e3; // Fable and Savant at high effort can think for minutes
// Cherry may hand MCP servers only HOME/PATH, so try the flatpak data dir (same path inside the sandbox) explicitly
const DB = [process.env.CHERRY_DB, process.env.XDG_CONFIG_HOME, join(homedir(), '.var/app/com.cherry_ai.CherryStudio/config'), join(homedir(), '.config')]
  .filter(Boolean).map((d) => (d.endsWith('.sqlite') ? d : join(d, 'CherryStudio/Data/cherrystudio.sqlite'))).find(existsSync) ?? 'cherrystudio.sqlite not found';

const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };

// first (base, model) in preference order that some enabled Cherry provider with an enabled key serves; matched on origin
function pick(rows, via) {
  for (const [base, model] of via) {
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
async function rows() {
  const { Database } = await import('bun:sqlite');
  const db = new Database(DB, { readonly: true });
  try { return db.query('select name, preset_provider_id, endpoint_configs, api_keys, is_enabled from user_provider').all(); } finally { db.close(); }
}

async function chat(alias, prompt, system, getRows = rows, post = fetch) {
  const m = MODELS[alias];
  if (!m) return { error: `unknown model ${alias}` };
  const p = pick(await getRows(), m[1]);
  if (!p) return { error: `${alias}: no enabled key in Cherry Studio for ${m[1].map(([b]) => new URL(b).host).join(' or ')}` };
  // no temperature: SubQ Savant rejects anything but 1, and every other model is fine with its default
  const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
  let res, body, err;
  // one retry on network errors, 429 and 5xx (gateways like CrowLLM blip); other failures won't fix themselves
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, deps_wait));
    err = res = undefined;
    try {
      res = await post(`${p.base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${p.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: p.model, messages }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      body = await res.text();
    } catch (e) {
      err = `${alias} (${p.model}): network: ${e.message}`;
      continue;
    }
    if (res.ok || (res.status !== 429 && res.status < 500)) break;
  }
  if (err) return { error: err };
  if (!res.ok) return { error: `${alias} (${p.model} on ${p.provider}): http ${res.status}: ${body.slice(0, 300)}` };
  let d;
  try { d = JSON.parse(body); } catch {}
  const c = d?.choices?.[0]?.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : null;
  if (text == null) return { error: `${alias} (${p.model}): bad response: ${body.slice(0, 300)}` };
  const u = d.usage || {};
  return { text, via: `${p.model} on ${p.provider}, ${u.prompt_tokens ?? '?'} in / ${u.completion_tokens ?? '?'} out tokens` };
}

const block = (alias, r) => `## ${alias}${r.via ? ` (${r.via})` : ''}\n${r.error ? `ERROR: ${r.error}` : r.text}`;

async function call(name, a, deps = {}) {
  if (name === 'ask_model') {
    const r = await chat(a.model, a.prompt, a.system, deps.rows, deps.post);
    return { text: block(a.model, r), isError: !!r.error };
  }
  if (name === 'deliberate') {
    const models = [...new Set(a.models || [])];
    if (models.length < 2) return { text: 'deliberate needs at least 2 different models', isError: true };
    const rs = await Promise.all(models.map((m) => chat(m, a.question, a.system, deps.rows, deps.post)));
    return { text: rs.map((r, i) => block(models[i], r)).join('\n\n'), isError: rs.every((r) => r.error) };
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
  return [
    { name: 'ask_model', description: `Hand one self-contained step to another model and get its answer. The other model sees only this prompt, none of the chat. Models: ${list}`,
      inputSchema: { type: 'object', properties: { model, prompt: { type: 'string', description: 'complete, self-contained task or question' }, system }, required: ['model', 'prompt'] } },
    { name: 'deliberate', description: `Put one question to 2 or more models in parallel and get every answer back, labelled, to compare and judge. Models: ${list}`,
      inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'complete, self-contained question' }, models: { type: 'array', items: model, minItems: 2 }, system }, required: ['question', 'models'] } },
  ];
}

async function selftest() {
  deps_wait = 0;
  const row = (name, url, keys, extra = {}) => ({ name, preset_provider_id: null, is_enabled: 1, endpoint_configs: url ? JSON.stringify({ 'openai-chat-completions': { baseUrl: url } }) : '{}', api_keys: JSON.stringify(keys), ...extra });
  const on = [{ key: 'k', isEnabled: true }];
  const crow = row('CrowLLM', 'https://crowllm.com/v1', on);
  const bw = row('Batchwell', 'https://api.batchwell.ai/v1', on);
  // preference order wins over row order; origin match ignores /v1
  assert.equal(pick([crow, bw], MODELS.ds41[1]).model, 'batchwell/deepseek-v4.1-flash-uncensored');
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai', on)], MODELS.ds41[1]).provider, 'Batchwell');
  // falls back when the first choice has no usable key, or its provider is off
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', [{ key: 'k', isEnabled: false }])], MODELS.ds41[1]).model, 'deepseek-v4.1-flash-abliterated');
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', on, { is_enabled: 0 })], MODELS.ds41[1]).provider, 'CrowLLM');
  assert.equal(pick([crow, row('Batchwell', 'https://api.batchwell.ai/v1', [])], MODELS.ds41[1]).provider, 'CrowLLM');
  // built-in anthropic provider with no endpoint config still matches; no match at all -> undefined
  assert.equal(pick([crow, row('Anthropic', null, on, { preset_provider_id: 'anthropic' })], MODELS.fable[1]).model, 'claude-fable-5-2');
  assert.equal(pick([crow], MODELS.fable[1]).model, 'claude-fable-5');
  assert.equal(pick([crow], MODELS.savant[1]), undefined);
  // calls: request shape, labelled answers, errors kept per model
  const sent = [];
  const post = async (url, o) => { const b = JSON.parse(o.body); sent.push([url, b]);
    if (b.model === 'claude-opus-5-5') return { ok: false, status: 429, text: async () => 'busy' };
    if (b.model === 'gemini-4-neon' && !sent.some(([, x], i) => i < sent.length - 1 && x.model === 'gemini-4-neon')) return { ok: false, status: 500, text: async () => 'blip' };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: `hi from ${b.model}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) }; };
  const deps = { rows: async () => [crow, bw], post };
  const one = await call('ask_model', { model: 'ds41', prompt: 'p', system: 's' }, deps);
  assert.equal(one.isError, false);
  assert.match(one.text, /^## ds41 \(batchwell\/deepseek-v4\.1-flash-uncensored on Batchwell, 3 in \/ 2 out tokens\)\nhi from batchwell/);
  assert.deepEqual(sent[0], ['https://api.batchwell.ai/v1/chat/completions', { model: 'batchwell/deepseek-v4.1-flash-uncensored', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'p' }] }]);
  assert.ok(!('temperature' in sent[0][1]));
  const del = await call('deliberate', { question: 'q', models: ['neon', 'opus', 'savant', 'neon'] }, deps);
  assert.equal(del.isError, false);
  assert.equal(del.text.split('\n\n## ').length, 3);
  assert.match(del.text, /## neon .*\nhi from gemini-4-neon/);
  assert.match(del.text, /## opus\nERROR: opus \(claude-opus-5-5 on CrowLLM\): http 429: busy/);
  assert.equal(sent.filter(([, x]) => x.model === 'gemini-4-neon').length, 2); // 500 retried once, then answered
  assert.equal(sent.filter(([, x]) => x.model === 'claude-opus-5-5').length, 2); // 429 retried once, then reported
  assert.match(del.text, /## savant\nERROR: savant: no enabled key in Cherry Studio for api\.subq\.ai/);
  assert.equal((await call('deliberate', { question: 'q', models: ['neon', 'neon'] }, deps)).isError, true);
  assert.equal((await call('ask_model', { model: 'nope', prompt: 'p' }, deps)).isError, true);
  const ts = await tools(async () => [crow]);
  assert.match(ts[0].description, /savant \(NO KEY, unavailable\)/);
  assert.doesNotMatch(ts[0].description, /neon \(NO KEY/);
  assert.ok((await tools(async () => { throw new Error('no db'); }))[1].description.includes('fable = '));
  console.log('selftest ok');
}

if (process.argv[2] === '--selftest') {
  await selftest();
} else {
  const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
    if (msg?.id === undefined) return; // notifications
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'council', version: '1.0.0' } } });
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

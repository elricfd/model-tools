#!/usr/bin/env bun
// bun antigravity-relay.mjs -> OpenAI-shaped /v1/chat/completions and /v1/models on top of the
// Antigravity Cloud Code endpoint, billed to the Gemini AI Pro subscription instead of an API key.
// Token comes from antigravity-auth.mjs; the envelope (project, user_prompt_id, requestType) is the one
// the agy client sends, which is what the endpoint checks before it will answer.
//   bun antigravity-relay.mjs [--port 10551] [--key whatever-cherry-sends] [--selftest]
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';

const CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const CLIENT_SECRET = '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';
const CREDS = process.env.AGY_CREDS ?? join(homedir(), '.config/antigravity-oauth-proxy/oauth_creds.json');
const PROJECT_CACHE = join(homedir(), '.gemini/antigravity-cli/cache/default_project_id.txt');
// daily- is the Antigravity host; the plain cloudcode-pa host answers every generateContent with a
// 429 while its own quota endpoint reports 1.0 remaining, so the limit is not quota but which tier
// the host still serves after Code Assist was closed to Pro accounts
const BASE = 'https://daily-cloudcode-pa.googleapis.com/v1internal';
// version is cosmetic; the client checks auth_method=consumer, not the number
const UA = 'antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; cl=1019769835; auth_method=consumer)';

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(`--${name}`); return i < 0 ? dflt : args[i + 1]; };
const PORT = Number(arg('port', 10551));
const KEY = arg('key', 'local'); // anything non-empty: council's pick() only needs a provider row with a key, and this gate is convenience, not security
const SELFTEST = args.includes('--selftest');

// --- token -------------------------------------------------------------------
export async function token() {
  const creds = JSON.parse(readFileSync(CREDS, 'utf8'));
  if (creds.expiry_date && creds.expiry_date > Date.now() + 120e3) return creds.access_token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: creds.refresh_token, grant_type: 'refresh_token' }),
  });
  const tok = await res.json();
  if (!res.ok) throw new Error(`refresh ${res.status}: ${JSON.stringify(tok).slice(0, 200)}`);
  const next = { ...creds, access_token: tok.access_token, expiry_date: Date.now() + (tok.expires_in ?? 3600) * 1000 };
  writeFileSync(CREDS, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next.access_token;
}

// loadCodeAssist first: the agy cache holds the CLI's local placeholder (default-cli-project), and that
// placeholder answers every generateContent with a 429 RESOURCE_EXHAUSTED instead of a model error
let projectMemo;
export async function project(tok) {
  if (projectMemo) return projectMemo;
  try {
    const res = await fetch(`${BASE}:loadCodeAssist`, {
      method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'user-agent': UA },
      body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(`loadCodeAssist ${res.status}: ${JSON.stringify(d).slice(0, 300)}`);
    if (d.cloudaicompanionProject) return (projectMemo = d.cloudaicompanionProject);
    throw new Error(`no companion project: ${JSON.stringify(d).slice(0, 200)}`);
  } catch (e) {
    try { const p = readFileSync(PROJECT_CACHE, 'utf8').trim(); if (p) return (projectMemo = p); } catch {}
    throw e;
  }
}

// --- translation -------------------------------------------------------------
// openai messages -> gemini contents; system goes into systemInstruction, which is where the
// stance and the contract already sit, so nothing is dropped
export function toGemini(messages) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: typeof m.content === 'string' ? m.content : m.content.map((c) => c.text ?? '').join('') }],
  }));
  return { contents, systemInstruction: sys ? { role: 'user', parts: [{ text: sys }] } : undefined };
}

const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', OTHER: 'stop' };

export function toOpenAI(r, model) {
  const c = r?.candidates?.[0];
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? '').filter(Boolean).join('');
  const u = r?.usageMetadata ?? {};
  return {
    id: 'chatcmpl-' + Math.random().toString(36).slice(2),
    object: 'chat.completion', model, created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: FINISH[c?.finishReason] ?? 'stop' }],
    usage: { prompt_tokens: u.promptTokenCount ?? 0, completion_tokens: u.candidatesTokenCount ?? 0, total_tokens: u.totalTokenCount ?? 0 },
    blocked: r?.promptFeedback?.blockReason,
  };
}

// think level is carried by the model id suffix in the agy client, so honour it here too
const LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);
const thinking = (model) => ({ '-high': 'high', '-low': 'low', '-medium': 'medium' })[Object.keys({ '-high': 1, '-low': 1, '-medium': 1 }).find((s) => model.endsWith(s))] ?? null;
// a caller-supplied level wins over the suffix, so the field is not silently dropped; xhigh maps onto
// thinkingConfig, which measured the same as -high (1748/1442 vs 1859/1277 output tokens on a describe
// ask), so the suffix alone is enough and this is only for an explicit override
export const want = (v) => (LEVELS.has(String(v ?? '').toLowerCase()) ? String(v).toLowerCase() : null);

// --- upstream ----------------------------------------------------------------
export async function complete({ model, messages, maxTokens, effort }) {
  const tok = await token();
  const proj = await project(tok);
  const { contents, systemInstruction } = toGemini(messages);
  const level = want(effort) ?? thinking(model);
  const body = {
    model, project: proj, user_prompt_id: crypto.randomUUID(),
    request: {
      contents, systemInstruction,
      generationConfig: {
        ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
        ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      },
    },
    requestType: 'agent', userAgent: 'antigravity', requestId: `agent/${crypto.randomUUID()}/${Date.now()}/${crypto.randomUUID()}/1`,
  };
  const res = await fetch(`${BASE}:generateContent`, {
    method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  if (!res.ok) throw Object.assign(new Error(`upstream ${res.status}: ${raw.slice(0, 400)}`), { status: res.status });
  return toOpenAI(JSON.parse(raw).response ?? JSON.parse(raw), model);
}

// the plan's own ceiling, per Gemini model: remainingFraction with a resetTime. Readable only through
// this relay because the access token lives here; generateContent answers 429 while this says 0.98 left,
// so a 429 on this route is a tier problem rather than a spent quota
export async function quota() {
  const tok = await token();
  const res = await fetch(`${BASE}:retrieveUserQuota`, {
    method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'user-agent': UA },
    body: '{}',
  });
  const d = await res.json();
  if (!res.ok) throw new Error(`retrieveUserQuota ${res.status}: ${JSON.stringify(d).slice(0, 300)}`);
  return d.buckets ?? [];
}

export async function models() {
  const tok = await token();
  const res = await fetch(`${BASE}:fetchAvailableModels`, {
    method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'user-agent': UA },
    body: '{}',
  });
  const d = await res.json();
  if (!res.ok) throw new Error(`fetchAvailableModels ${res.status}: ${JSON.stringify(d).slice(0, 300)}`);
  return Object.entries(d.models ?? {}).map(([id, m]) => ({ id, object: 'model', owned_by: 'antigravity', display: m.displayName, thinking: m.supportsThinking }));
}

// --- server ------------------------------------------------------------------
if (SELFTEST) {
  const g = toGemini([{ role: 'system', content: 'stance' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: 'ans' }, { role: 'user', content: 'again' }]);
  assert.equal(g.systemInstruction.parts[0].text, 'stance');
  assert.deepEqual(g.contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(thinking('gemini-3.1-pro-high'), 'high');
  assert.equal(thinking('gemini-3.1-pro'), null);
  // an explicit level beats the id suffix; an unknown one leaves the suffix in charge
  assert.equal(want('xhigh'), 'xhigh');
  assert.equal(want('HIGH'), 'high');
  assert.equal(want('turbo'), null);
  assert.equal(want(undefined) ?? thinking('gemini-4-hydrogen-high'), 'high');
  assert.equal(toOpenAI({ candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }, 'm').choices[0].message.content, 'ab');
  assert.equal(toOpenAI({ candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'SAFETY' }] }, 'm').choices[0].finish_reason, 'content_filter');
  console.log('selftest ok');
  process.exit(0);
}

Bun.serve({
  port: PORT, hostname: '127.0.0.1', idleTimeout: 255,
  async fetch(req) {
    const u = new URL(req.url);
    const auth = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
    if (u.pathname !== '/healthz' && auth !== KEY) return Response.json({ error: 'bad key' }, { status: 401 });
    if (u.pathname === '/healthz') return Response.json({ ok: true });
    try {
      if (u.pathname === '/v1/models' || u.pathname === '/models') return Response.json({ data: await models() });
      if (u.pathname === '/v1/quota') return Response.json({ buckets: await quota() });
      if (u.pathname === '/v1/chat/completions' && req.method === 'POST') {
        const b = await req.json();
        return Response.json(await complete({ model: b.model, messages: b.messages ?? [], maxTokens: b.max_tokens, effort: b.reasoning_effort }));
      }
      return Response.json({ error: `no route ${u.pathname}` }, { status: 404 });
    } catch (e) {
      return Response.json({ error: e.message }, { status: e.status ?? 502 });
    }
  },
});
console.log(`antigravity relay on http://127.0.0.1:${PORT}/v1`);

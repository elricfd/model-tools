#!/usr/bin/env node
// node claude-max-relay.mjs [--port 10553] [--key local] [--selftest]
// OpenAI-shaped /v1/chat/completions backed by the Claude Code CLI, so the Claude aliases bill to the
// Max subscription instead of an Anthropic API key. One request = one `claude -p` run, which is the
// transport Anthropic supports for Max; the OAuth token in ~/.claude is not accepted by api.anthropic.com
// (429 rate_limit_error on every model, no ratelimit headers, while the CLI answers in 1.1 s).
// council and native.mjs import handle() and call it in-process, so they need no server; run this file only to
// offer the same route to another program. CLAUDE_BIN overrides the binary.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import assert from 'node:assert';
import { CLAUDE } from './claude-bin.mjs';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const PORT = Number(arg('port', 10553));
const KEY = arg('key', 'local');
const TIMEOUT = Number(arg('timeout', 600)) * 1000;
// Claude Code refuses to start from a directory that no longer exists, so every run gets a stable one
const CWD = process.env.CLAUDE_CWD ?? homedir();

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const level = (v) => (EFFORTS.has(String(v ?? '').toLowerCase()) ? String(v).toLowerCase() : undefined);

// council sends one system message then the prompt; claude -p takes the prompt on stdin and the
// standing as --append-system-prompt, which lands after Claude Code's own harness prompt
export function split(messages) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const turns = messages.filter((m) => m.role !== 'system');
  const prompt = turns.map((m) => (m.role === 'assistant' ? `Assistant: ${m.content}\n` : m.role === 'user' ? m.content : '')).join('\n\n');
  return { sys, prompt };
}

// `claude -p` cannot take a data url, but it can read a file whose absolute path is in the prompt: measured
// 2026-12-06, a 64x64 red/blue png at ~/.cache/jev-images/t.png came back as "red on the left half and blue
// on the right". So the image is decoded here, where the CLI's own home is, and the path is prepended.
const IMG_DIR = join(homedir(), '.local/share/jev-images');
export function placeImages(images = []) {
  const paths = [];
  for (const [i, im] of images.slice(0, 4).entries()) {
    const b64 = String(im?.b64 ?? '');
    if (!b64) continue;
    const name = String(im?.name ?? 'image').replace(/[^\w.-]/g, '_').slice(0, 40);
    const p = join(IMG_DIR, `${Date.now()}-${i}-${name}`);
    mkdirSync(IMG_DIR, { recursive: true });
    writeFileSync(p, Buffer.from(b64, 'base64'));
    paths.push(p);
  }
  return paths;
}

// async, so two Claude calls (or a Claude call and any other model) run side by side
const exec = (argv, input, signal) => new Promise((done, fail) => {
  const c = spawn(CLAUDE, argv, { cwd: CWD, timeout: TIMEOUT, signal, windowsHide: true });
  let stdout = '', stderr = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  c.on('error', (e) => fail(Object.assign(new Error(`claude did not run: ${e.message}`), { status: 502 })));
  c.on('close', (status) => done({ status, stdout, stderr }));
  c.stdin.on('error', () => {}); // it can exit before reading everything; the exit code says why
  c.stdin.end(input);
});

export async function run({ model, messages, effort, images, signal }) {
  const { sys, prompt: asked } = split(messages);
  const paths = placeImages(images);
  const prompt = paths.length ? `${paths.map((p) => `Image: ${p}`).join('\n')}\n\n${asked}` : asked;
  // The caller asked a model a question, not an agent to act: no MCP servers (council is one of them, and would
  // call itself), no persisted session files, no hooks, and no tools except Read when there is an image.
  const argv = ['-p', '--model', model, '--output-format', 'json', '--no-session-persistence', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--tools', paths.length ? 'Read' : ''];
  if (paths.length) argv.push('--add-dir', IMG_DIR);
  // council sends the level it is willing to pay for; the CLI rejects an unknown one outright, and an
  // unset effort silently runs at the CLI default (measured: 199-211 output tokens on a one-sentence ask,
  // against 340 at xhigh and 9450 at max), so clamp rather than pass through
  if (effort) argv.push('--effort', effort);
  if (sys) argv.push('--append-system-prompt', sys);
  const r = await exec(argv, prompt, signal);
  // a model-level refusal exits 1 with a valid payload, stop_reason "refusal" and 0 output tokens, which is
  // the empty answer ROUTING.md measures; only a run with no parseable json is a transport failure
  let d;
  try { d = JSON.parse(r.stdout); } catch { d = null; }
  if (!d) throw Object.assign(new Error(`claude exited ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 400)}`), { status: 502 });
  // Claude Code puts its safeguard notice in result and exits 0 output tokens on a refusal. Returning that
  // notice as the answer would read as success, so content goes empty and the notice rides alongside:
  // council's empty-answer path then falls through to ergo, which is what ROUTING.md routes on
  const refused = d.stop_reason === 'refusal';
  // an expired sign-in or a usage limit also comes back as valid json; its message is not an answer
  if (d.is_error && !refused) throw Object.assign(new Error(`claude: ${String(d.result ?? d.subtype).slice(0, 400)}`), { status: d.api_error_status || 502 });
  const text = refused ? '' : (d.result ?? '');
  return {
    id: 'chatcmpl-' + Math.random().toString(36).slice(2),
    object: 'chat.completion', model: d.modelUsage ? Object.keys(d.modelUsage)[0] : model,
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: { role: 'assistant', content: text },
      finish_reason: d.stop_reason === 'refusal' ? 'content_filter' : d.stop_reason === 'max_tokens' ? 'length' : 'stop' }],
    usage: { prompt_tokens: d.usage?.input_tokens ?? 0, completion_tokens: d.usage?.output_tokens ?? 0,
      total_tokens: (d.usage?.input_tokens ?? 0) + (d.usage?.output_tokens ?? 0),
      // a two-token ask still carries 28 966 cache-creation + 11 842 cache-read tokens of harness prompt;
      // without these the ledger says a 0.23 USD call cost two tokens. cached_tokens is the read side
      // alone, because reuse is what that column means; creation is billed like input
      prompt_tokens_details: { cached_tokens: d.usage?.cache_read_input_tokens ?? 0 } },
    cost_usd: d.total_cost_usd ?? null,
    ...(refused ? { refusal: (d.result ?? '').slice(0, 400) } : {}),
  };
}

const selftest = async () => {
  const s = split([{ role: 'system', content: 'stance' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: 'ans' }, { role: 'user', content: 'again' }]);
  assert.equal(s.sys, 'stance');
  assert.match(s.prompt, /^ask\n\nAssistant: ans\n\n\nagain$/);
  assert.equal(split([{ role: 'user', content: 'x' }]).sys, '');
  // an image is written where the CLI can read it, and a nameless one still lands with a safe name
  const tmp = IMG_DIR;
  const ps = placeImages([{ name: 'a b/c.png', b64: Buffer.from('hi').toString('base64') }]);
  assert.equal(ps.length, 1);
  assert.ok(ps[0].startsWith(tmp) && ps[0].endsWith('a_b_c.png'));
  assert.equal(readFileSync(ps[0]).length, 2);
  assert.deepEqual(placeImages([{ b64: '' }]), []);
  // only a level the CLI knows is passed; anything else falls back to the CLI default instead of exiting 4
  assert.equal(level('xhigh'), 'xhigh');
  assert.equal(level('MAX'), 'max');
  assert.equal(level('turbo'), undefined);
  assert.equal(level(undefined), undefined);
  assert.equal((await handle(new Request('http://127.0.0.1/healthz'))).status, 200);
  assert.equal((await handle(new Request('http://127.0.0.1/nope'))).status, 404);
  console.log('selftest ok');
};

// web-standard Request in, Response out
export async function handle(req) {
  const u = new URL(req.url);
  if (u.pathname === '/healthz') return Response.json({ ok: true });
  if (u.pathname === '/v1/models' || u.pathname === '/models')
    return Response.json({ data: ['sonnet', 'opus', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']
      .map((id) => ({ id, object: 'model', owned_by: 'claude-max' })) });
  // native.mjs reads /v1/messages to separate a refusal from a transport error, and the Max route is
  // where refusals are legible, so serve the Anthropic shape too
  if (u.pathname === '/v1/messages' && req.method === 'POST') {
    const b = await req.json();
    const msgs = [...(b.system ? [{ role: 'system', content: b.system }] : []), ...(b.messages ?? [])];
    try {
      const r = await run({ model: b.model, messages: msgs, effort: level(b.reasoning_effort ?? b.effort), images: b.images, signal: req.signal });
      return Response.json({
        id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model: r.model,
        content: r.choices[0].finish_reason === 'content_filter' ? [] : [{ type: 'text', text: r.choices[0].message.content }],
        stop_reason: r.choices[0].finish_reason === 'content_filter' ? 'refusal' : r.choices[0].finish_reason === 'length' ? 'max_tokens' : 'end_turn',
        usage: { input_tokens: r.usage.prompt_tokens, output_tokens: r.usage.completion_tokens },
        ...(r.refusal ? { refusal: r.refusal } : {}),
      });
    } catch (e) { console.error(new Date().toISOString(), u.pathname, e.message.slice(0, 200)); return Response.json({ type: 'error', error: { type: 'api_error', message: e.message } }, { status: e.status ?? 502 }); }
  }
  if (u.pathname === '/v1/chat/completions' && req.method === 'POST') {
    const b = await req.json();
    try { return Response.json(await run({ model: b.model, messages: b.messages ?? [], effort: level(b.reasoning_effort), images: b.images, signal: req.signal })); }
    catch (e) { console.error(new Date().toISOString(), u.pathname, e.message.slice(0, 200)); return Response.json({ error: e.message }, { status: e.status ?? 502 }); }
  }
  return Response.json({ error: `no route ${u.pathname}` }, { status: 404 });
}

if (import.meta.main && args.includes('--selftest')) await selftest();
else if (import.meta.main) {
  createServer(async (q, res) => {
    const send = async (r) => { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text()); };
    try {
      if (q.url !== '/healthz' && (q.headers.authorization ?? '').replace(/^Bearer /i, '') !== KEY) return await send(Response.json({ error: 'bad key' }, { status: 401 }));
      const chunks = [];
      for await (const c of q) chunks.push(c);
      const gone = new AbortController(); // a caller that hangs up stops the claude run it was paying for
      res.on('close', () => { if (!res.writableEnded) gone.abort(); });
      await send(await handle(new Request(`http://127.0.0.1:${PORT}${q.url}`, { method: q.method, signal: gone.signal, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })));
    } catch (e) { await send(Response.json({ error: e.message }, { status: 500 })).catch(() => {}); }
  }).listen(PORT, '127.0.0.1', () => console.log(`claude-max relay on http://127.0.0.1:${PORT}/v1 (bin=${CLAUDE})`));
}

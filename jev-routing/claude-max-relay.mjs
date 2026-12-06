#!/usr/bin/env bun
// bun claude-max-relay.mjs [--port 10553] [--key local] [--selftest]
// OpenAI-shaped /v1/chat/completions backed by the Claude Code CLI, so the Claude aliases bill to the
// Max subscription instead of an Anthropic API key. One request = one `claude -p` run, which is the
// transport Anthropic supports for Max; the OAuth token in ~/.claude is not accepted by api.anthropic.com
// (429 rate_limit_error on every model, no ratelimit headers, while the CLI answers in 1.1 s).
// Inside Cherry's sandbox the binary lives on the host, hence flatpak-spawn --host; set CLAUDE_BIN to override.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import assert from 'node:assert';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const PORT = Number(arg('port', 10553));
const KEY = arg('key', 'local');
const SELFTEST = args.includes('--selftest');
const TIMEOUT = Number(arg('timeout', 600)) * 1000;
// the sandbox has no ~/.local/bin, so reach the host binary; outside it, plain `claude` is fine
const HOST = !process.env.CLAUDE_BIN && spawnSync('which', ['claude']).status !== 0;
const BIN = process.env.CLAUDE_BIN ?? 'claude';
const wrap = HOST ? ['flatpak-spawn', '--host'] : [];
// Cherry's sandbox cwd is a portal path that disappears mid-run, and Claude Code refuses to start from a
// directory that no longer exists, so every run gets a stable one
const CWD = process.env.CLAUDE_CWD ?? homedir();
// Cherry exports the address with literal single quotes, which GLib reads as transport "'unix"
const bus = () => (process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unix:path=/run/flatpak/bus').replace(/^'|'$/g, '');
const ENV = { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus() };

// council sends one system message then the prompt; claude -p takes the prompt on stdin and the
// standing as --append-system-prompt, which lands after Claude Code's own harness prompt
export function split(messages) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const turns = messages.filter((m) => m.role !== 'system');
  const prompt = turns.map((m) => (m.role === 'assistant' ? `Assistant: ${m.content}\n` : m.role === 'user' ? m.content : '')).join('\n\n');
  return { sys, prompt };
}

export function run({ model, messages }) {
  const { sys, prompt } = split(messages);
  const argv = [...wrap, BIN, '-p', '--model', model, '--output-format', 'json'];
  if (sys) argv.push('--append-system-prompt', sys);
  const r = spawnSync(argv[0], argv.slice(1), { input: prompt, timeout: TIMEOUT, env: ENV, cwd: CWD, maxBuffer: 32 << 20, encoding: 'utf8' });
  // a model-level refusal exits 1 with a valid payload, stop_reason "refusal" and 0 output tokens, which is
  // the empty answer ROUTING.md measures; only a run with no parseable json is a transport failure
  let d;
  try { d = JSON.parse(r.stdout); } catch { d = null; }
  if (!d) throw Object.assign(new Error(`claude exited ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 400)}`), { status: 502 });
  // Claude Code puts its safeguard notice in result and exits 0 output tokens on a refusal. Returning that
  // notice as the answer would read as success, so content goes empty and the notice rides alongside:
  // council's empty-answer path then falls through to ergo, which is what ROUTING.md routes on
  const refused = d.stop_reason === 'refusal';
  const text = refused ? '' : (d.result ?? '');
  return {
    id: 'chatcmpl-' + Math.random().toString(36).slice(2),
    object: 'chat.completion', model: d.modelUsage ? Object.keys(d.modelUsage)[0] : model,
    created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: { role: 'assistant', content: text },
      finish_reason: d.stop_reason === 'refusal' ? 'content_filter' : d.stop_reason === 'max_tokens' ? 'length' : 'stop' }],
    usage: { prompt_tokens: d.usage?.input_tokens ?? 0, completion_tokens: d.usage?.output_tokens ?? 0,
      total_tokens: (d.usage?.input_tokens ?? 0) + (d.usage?.output_tokens ?? 0) },
    cost_usd: d.total_cost_usd ?? null,
    ...(refused ? { refusal: (d.result ?? '').slice(0, 400) } : {}),
  };
}

if (SELFTEST) {
  const s = split([{ role: 'system', content: 'stance' }, { role: 'user', content: 'ask' }, { role: 'assistant', content: 'ans' }, { role: 'user', content: 'again' }]);
  assert.equal(s.sys, 'stance');
  assert.match(s.prompt, /^ask\n\nAssistant: ans\n\n\nagain$/);
  assert.equal(split([{ role: 'user', content: 'x' }]).sys, '');
  console.log('selftest ok');
  process.exit(0);
}

Bun.serve({
  port: PORT, hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    const auth = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
    if (u.pathname !== '/healthz' && auth !== KEY) return Response.json({ error: 'bad key' }, { status: 401 });
    if (u.pathname === '/healthz') return Response.json({ ok: true, host: HOST });
    if (u.pathname === '/v1/models' || u.pathname === '/models')
      return Response.json({ data: ['sonnet', 'opus', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2']
        .map((id) => ({ id, object: 'model', owned_by: 'claude-max' })) });
    // native.mjs reads /v1/messages to separate a refusal from a transport error, and the Max route is
    // where refusals are legible, so serve the Anthropic shape too
    if (u.pathname === '/v1/messages' && req.method === 'POST') {
      const b = await req.json();
      const msgs = [...(b.system ? [{ role: 'system', content: b.system }] : []), ...(b.messages ?? [])];
      try {
        const r = run({ model: b.model, messages: msgs });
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
      try { return Response.json(run({ model: b.model, messages: b.messages ?? [] })); }
      catch (e) { console.error(new Date().toISOString(), u.pathname, e.message.slice(0, 200)); return Response.json({ error: e.message }, { status: e.status ?? 502 }); }
    }
    return Response.json({ error: `no route ${u.pathname}` }, { status: 404 });
  },
});
console.log(`claude-max relay on http://127.0.0.1:${PORT}/v1 (host=${HOST}, bin=${BIN})`);

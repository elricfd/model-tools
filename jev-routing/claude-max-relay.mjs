#!/usr/bin/env bun
// bun claude-max-relay.mjs [--port 10553] [--key local] [--selftest]
// OpenAI-shaped /v1/chat/completions backed by the Claude Code CLI, so the Claude aliases bill to the
// Max subscription instead of an Anthropic API key. One request = one `claude -p` run, which is the
// transport Anthropic supports for Max; the OAuth token in ~/.claude is not accepted by api.anthropic.com
// (429 rate_limit_error on every model, no ratelimit headers, while the CLI answers in 1.1 s).
// Inside Cherry's sandbox the binary lives on the host, hence flatpak-spawn --host; set CLAUDE_BIN to override.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import assert from 'node:assert';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const PORT = Number(arg('port', 10553));
const KEY = arg('key', 'local');
const SELFTEST = args.includes('--selftest');
const TIMEOUT = Number(arg('timeout', 600)) * 1000;
// the sandbox has no ~/.local/bin, so reach the host binary; outside it, plain `claude` is fine.
// Both halves are checked: flatpak-spawn is a sandbox-side helper and is NOT on the host PATH, so a relay
// running on the host under systemd would otherwise spawn it, get ENOENT and report `claude exited undefined`
// for every call. HOST is only true where the launcher exists as well as where claude does not.
const has = (b) => spawnSync('which', [b]).status === 0;
export const viaHost = (hasClaude = has('claude'), hasLauncher = has('flatpak-spawn'), bin = process.env.CLAUDE_BIN) => !bin && !hasClaude && hasLauncher;
const HOST = viaHost();
const BIN = process.env.CLAUDE_BIN ?? 'claude';
const wrap = HOST ? ['flatpak-spawn', '--host'] : [];
// Cherry's sandbox cwd is a portal path that disappears mid-run, and Claude Code refuses to start from a
// directory that no longer exists, so every run gets a stable one
const CWD = process.env.CLAUDE_CWD ?? homedir();
// Cherry exports the address with literal single quotes, which GLib reads as transport "'unix"
const bus = () => (process.env.DBUS_SESSION_BUS_ADDRESS ?? 'unix:path=/run/flatpak/bus').replace(/^'|'$/g, '');
const ENV = { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus() };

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
// The relay runs inside Cherry's sandbox, and its $HOME is not the host's: ~/.cache is the app cache, which
// the `claude` process on the host cannot see (it answered "the only file there is t.png"). The app
// directory is a real path on both sides, so an image written there is readable by the CLI by absolute path.
const IMG_DIR = [join(homedir(), '.var/app/com.cherry_ai.CherryStudio/.local/share/jev-images'), join(homedir(), '.local/share/jev-images')]
  .find((d) => existsSync(dirname(d))) ?? join(homedir(), 'jev-images');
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

export function run({ model, messages, effort, images }) {
  const { sys, prompt: asked } = split(messages);
  const paths = placeImages(images);
  const prompt = paths.length ? `${paths.map((p) => `Image: ${p}`).join('\n')}\n\n${asked}` : asked;
  const argv = [...wrap, BIN, '-p', '--model', model, '--output-format', 'json'];
  // council sends the level it is willing to pay for; the CLI rejects an unknown one outright, and an
  // unset effort silently runs at the CLI default (measured: 199-211 output tokens on a one-sentence ask,
  // against 340 at xhigh and 9450 at max), so clamp rather than pass through
  if (effort) argv.push('--effort', effort);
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
      total_tokens: (d.usage?.input_tokens ?? 0) + (d.usage?.output_tokens ?? 0),
      // a two-token ask still carries 28 966 cache-creation + 11 842 cache-read tokens of harness prompt;
      // without these the ledger says a 0.23 USD call cost two tokens. cached_tokens is the read side
      // alone, because reuse is what that column means; creation is billed like input
      prompt_tokens_details: { cached_tokens: d.usage?.cache_read_input_tokens ?? 0 } },
    cost_usd: d.total_cost_usd ?? null,
    ...(refused ? { refusal: (d.result ?? '').slice(0, 400) } : {}),
  };
}

// the port is on 127.0.0.1 and the key is the public word "local", so the Host header is the gate: a page that
// rebinds its own name to 127.0.0.1 is same-origin to the browser but still sends its own name here
export const hostOk = (h) => /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(h ?? '');

if (SELFTEST) {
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
  rmSync(ps[0]); // IMG_DIR is the real one Cherry's claude reads, so the test image does not stay
  assert.deepEqual(placeImages([{ b64: '' }]), []);
  // on the host claude resolves and flatpak-spawn does not: no wrapper. In the sandbox it is the reverse.
  assert.equal(viaHost(true, false), false, 'host: claude on PATH, no launcher -> call claude directly');
  assert.equal(viaHost(false, true), true, 'sandbox: claude absent, launcher present -> wrap');
  assert.equal(viaHost(false, false), false, 'neither: no wrapper to wrap with');
  assert.equal(viaHost(false, true, '/opt/claude'), false, 'CLAUDE_BIN overrides the decision');
  // only a level the CLI knows is passed; anything else falls back to the CLI default instead of exiting 4
  assert.equal(level('xhigh'), 'xhigh');
  assert.equal(level('MAX'), 'max');
  assert.equal(level('turbo'), undefined);
  assert.equal(level(undefined), undefined);
  assert.ok(hostOk('127.0.0.1:10553') && hostOk('localhost:10553') && hostOk('[::1]:10553'));
  for (const h of ['evil.example:10553', 'localhost.evil.example:10553', '127.0.0.1.nip.io:10553', '', undefined]) assert.ok(!hostOk(h), String(h));
  // the handler applies it before anything else, key or not
  const hit = (host) => handle(new Request('http://127.0.0.1:10553/healthz', { headers: { host } }));
  assert.equal((await hit('evil.example:10553')).status, 403);
  assert.equal((await hit('127.0.0.1:10553')).status, 200);
  console.log('selftest ok');
  process.exit(0);
}

// a declaration, so the selftest above can call it before the server exists
async function handle(req) {
    if (!hostOk(req.headers.get('host'))) return new Response(null, { status: 403 });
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
        const r = run({ model: b.model, messages: msgs, effort: level(b.reasoning_effort ?? b.effort), images: b.images });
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
      try { return Response.json(run({ model: b.model, messages: b.messages ?? [], effort: level(b.reasoning_effort), images: b.images })); }
      catch (e) { console.error(new Date().toISOString(), u.pathname, e.message.slice(0, 200)); return Response.json({ error: e.message }, { status: e.status ?? 502 }); }
    }
    return Response.json({ error: `no route ${u.pathname}` }, { status: 404 });
}
Bun.serve({ port: PORT, hostname: '127.0.0.1', fetch: handle });
console.log(`claude-max relay on http://127.0.0.1:${PORT}/v1 (host=${HOST}, bin=${BIN})`);

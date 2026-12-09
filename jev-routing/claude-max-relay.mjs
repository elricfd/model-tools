#!/usr/bin/env bun
// bun claude-max-relay.mjs [--port 10553] [--key local] [--parallel 3] [--timeout 590] [--selftest]
// OpenAI-shaped /v1/chat/completions backed by the Claude Code CLI, so the Claude aliases bill to the
// Max subscription instead of an Anthropic API key. One request = one `claude -p` run (up to --parallel at
// once, the rest wait in order), which is the
// transport Anthropic supports for Max; the OAuth token in ~/.claude is not accepted by api.anthropic.com
// (429 rate_limit_error on every model, no ratelimit headers, while the CLI answers in 1.1 s).
// Inside Cherry's sandbox the binary lives on the host, hence flatpak-spawn --host; set CLAUDE_BIN to override.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import assert from 'node:assert';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const PORT = Number(arg('port', 10553));
const KEY = arg('key', 'local');
const SELFTEST = args.includes('--selftest');
// just under council's 10-minute abort, so the relay answers with its own error instead of being cut off
const TIMEOUT = Number(arg('timeout', 590)) * 1000;
// opus, sonnet and fable from one `deliberate` run together; each claude -p is a whole Node process and draws
// on the same Max windows as interactive Claude Code, so more than that waits its turn
let parallel = Number(arg('parallel', 3));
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
// let: the selftest points it at a temp dir, so neither it nor a mutant ever writes into Cherry's
let IMG_DIR = [join(homedir(), '.var/app/com.cherry_ai.CherryStudio/.local/share/jev-images'), join(homedir(), '.local/share/jev-images')]
  .find((d) => existsSync(dirname(d))) ?? join(homedir(), 'jev-images');
export function placeImages(images = []) {
  const paths = [];
  for (const [i, im] of images.slice(0, 4).entries()) {
    const b64 = String(im?.b64 ?? '');
    if (!b64) continue;
    const name = String(im?.name ?? 'image').replace(/[^\w.-]/g, '_').slice(0, 40);
    // a uuid, not a timestamp: two requests in the same millisecond with the same name would share a file
    const p = join(IMG_DIR, `${randomUUID()}-${i}-${name}`);
    mkdirSync(IMG_DIR, { recursive: true });
    writeFileSync(p, Buffer.from(b64, 'base64'));
    paths.push(p);
  }
  return paths;
}

// ponytail: in-process FIFO counter; per-model limits if the Max windows start refusing parallel runs
let active = 0;
const waiting = [];
const slot = () => (active < parallel ? (active++, Promise.resolve()) : new Promise((r) => waiting.push(r)));
const free = () => { const next = waiting.shift(); if (next) next(); else active--; };

// async, so /healthz and the other runs go on meanwhile. The child gets its own process group, so whatever
// claude started dies with it, on the timeout, when the client hangs up (council gave up: the run would
// otherwise keep billing), or past 32 MB of output
export function exec(argv, input, { signal, timeout = TIMEOUT } = {}) {
  return new Promise((done) => {
    // Buffers, joined at the end: decoding each chunk alone breaks a multibyte character split across two
    const out = [], err = [];
    let size = 0, why = '', fin = false;
    const child = spawn(argv[0], argv.slice(1), { env: ENV, cwd: CWD, detached: true });
    const group = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} } };
    const kill = (w) => { if (why || fin) return; why = w; group('SIGTERM'); setTimeout(() => fin || group('SIGKILL'), 5000).unref?.(); };
    const t = setTimeout(() => kill(`timed out after ${timeout / 1000} s`), timeout);
    const onAbort = () => kill('stopped: the client went away');
    const end = (status) => { if (fin) return; fin = true; clearTimeout(t); signal?.removeEventListener('abort', onAbort); done({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), why }); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', (d) => { size += d.length; if (size > 32 << 20) kill('output over 32 MB'); else out.push(d); });
    child.stderr.on('data', (d) => { err.push(d); });
    child.on('error', (e) => { err.push(Buffer.from(e.message)); if (!child.pid) end(null); });
    child.on('close', end);
    child.stdin.on('error', () => {}); // a child that exits before it read all of stdin
    child.stdin.end(input);
  });
}

// o: {signal, timeout, bin}; bin is the selftest's fake claude, run without the sandbox wrapper
export async function run({ model, messages, effort, images }, o = {}) {
  const { sys, prompt: asked } = split(messages);
  await slot();
  let paths = [];
  try {
    if (o.signal?.aborted) throw Object.assign(new Error('stopped: the client went away while queued'), { status: 499 });
    paths = placeImages(images);
    return await claude(model, sys, paths.length ? `${paths.map((p) => `Image: ${p}`).join('\n')}\n\n${asked}` : asked, effort, o);
  } finally {
    free();
    // the files were only for this run
    for (const p of paths) rmSync(p, { force: true });
  }
}

async function claude(model, sys, prompt, effort, o) {
  const argv = [...(o.bin ? [] : wrap), o.bin ?? BIN, '-p', '--model', model, '--output-format', 'json'];
  // council sends the level it is willing to pay for; the CLI rejects an unknown one outright, and an
  // unset effort silently runs at the CLI default (measured: 199-211 output tokens on a one-sentence ask,
  // against 340 at xhigh and 9450 at max), so clamp rather than pass through
  if (effort) argv.push('--effort', effort);
  if (sys) argv.push('--append-system-prompt', sys);
  const r = await exec(argv, prompt, o);
  if (r.why) throw Object.assign(new Error(`claude ${r.why}`), { status: r.why.startsWith('timed out') ? 504 : 502 });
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
  const realImg = IMG_DIR;
  IMG_DIR = mkdtempSync(join(tmpdir(), 'relay-img-'));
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
  // a fake claude: sleeps for the ms the prompt names, records its pid, reports whether the image it was given
  // exists, and refuses when told to. Offline, and fast enough to run on every check
  const fd = mkdtempSync(join(tmpdir(), 'relay-test-'));
  try {
    const fake = join(fd, 'claude');
    writeFileSync(fake, `#!${process.execPath}
let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => {
  require('fs').writeFileSync(${JSON.stringify(fd)} + '/pid-' + process.pid, '');
  const img = /Image: (\\S+)/.exec(s)?.[1];
  const refuse = s.includes('REFUSE');
  // the answer goes out in two writes that split the em dash's three bytes, as a pipe may deliver it
  const out = Buffer.from(JSON.stringify({ result: refuse ? 'notice' : 'img=' + (img ? require('fs').existsSync(img) : 'none') + ' \u2014',
    stop_reason: refuse ? 'refusal' : 'end_turn', usage: { input_tokens: 1, output_tokens: refuse ? 0 : 2 } }));
  const cut = out.indexOf(0xe2) + 1 || out.length;
  setTimeout(() => { process.stdout.write(out.subarray(0, cut)); setTimeout(() => process.stdout.write(out.subarray(cut), () => process.exit(refuse ? 1 : 0)), 30); }, Number(/sleep:(\\d+)/.exec(s)?.[1] ?? 0));
});
`); // no extension and no package.json: CommonJS under node and bun, so require works
    chmodSync(fake, 0o755);
    const ask = (text, o = {}, images) => run({ model: 'm', messages: [{ role: 'user', content: text }], images }, { bin: fake, ...o });
    const pids = () => readdirSync(fd).filter((f) => f.startsWith('pid-')).map((f) => Number(f.slice(4)));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const gone = async (pid) => { for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };
    const timed = async (f) => { const t = Date.now(); await f(); return Date.now() - t; };
    // answers come back, and an image exists while the run reads it and is gone afterwards
    const a = await ask('hi', {}, [{ name: 'probe.png', b64: Buffer.from('x').toString('base64') }]);
    assert.equal(a.choices[0].message.content, 'img=true \u2014', 'a character split across two reads survives');
    assert.ok(!readdirSync(IMG_DIR).some((f) => f.endsWith('probe.png')), 'placed images are removed after the run');
    // a refusal still reads as one: exit 1 with a valid payload is content_filter and empty content
    const r = await ask('REFUSE');
    assert.deepEqual([r.choices[0].finish_reason, r.choices[0].message.content, r.refusal], ['content_filter', '', 'notice']);
    // runs overlap up to the cap, and wait their turn past it
    assert.ok(await timed(() => Promise.all([ask('sleep:700'), ask('sleep:700')])) < 1200, 'two runs went one after the other');
    parallel = 1;
    assert.ok(await timed(() => Promise.all([ask('sleep:400'), ask('sleep:400')])) >= 750, 'the cap of 1 let two run at once');
    parallel = 3;
    // a client that hangs up stops the run, and the child is gone
    for (const f of readdirSync(fd)) if (f.startsWith('pid-')) rmSync(join(fd, f));
    const ac = new AbortController();
    const stopped = ask('sleep:5000', { signal: ac.signal }).then(() => 'answered', (e) => e.message);
    for (let i = 0; i < 40 && !pids().length; i++) await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    assert.match(await stopped, /client went away/);
    assert.ok(await gone(pids()[0]), 'the aborted run is still running');
    // the timeout stops a run the same way, and reports 504
    for (const f of readdirSync(fd)) if (f.startsWith('pid-')) rmSync(join(fd, f));
    const late = await ask('sleep:5000', { timeout: 300 }).then(() => null, (e) => e);
    assert.match(late.message, /timed out after 0.3 s/); assert.equal(late.status, 504);
    assert.ok(await gone(pids()[0]), 'the timed-out run is still running');
    // a missing binary is a transport error, not a hang
    await assert.rejects(run({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, { bin: join(fd, 'nope') }), /claude exited null/);
  } finally { rmSync(fd, { recursive: true, force: true }); rmSync(IMG_DIR, { recursive: true, force: true }); }
  assert.ok(!existsSync(realImg) || !readdirSync(realImg).some((f) => /probe\.png$|a_b_c\.png$/.test(f)), 'the selftest wrote into the real image dir');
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
        const r = await run({ model: b.model, messages: msgs, effort: level(b.reasoning_effort ?? b.effort), images: b.images }, { signal: req.signal });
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
      try { return Response.json(await run({ model: b.model, messages: b.messages ?? [], effort: level(b.reasoning_effort), images: b.images }, { signal: req.signal })); }
      catch (e) { console.error(new Date().toISOString(), u.pathname, e.message.slice(0, 200)); return Response.json({ error: e.message }, { status: e.status ?? 502 }); }
    }
    return Response.json({ error: `no route ${u.pathname}` }, { status: 404 });
}
// idleTimeout 0: Bun's default cuts an async handler at 10 s (its largest other value is 255 s, under one fable
// run); exec's own timer is what bounds a request
Bun.serve({ port: PORT, hostname: '127.0.0.1', idleTimeout: 0, fetch: handle });
console.log(`claude-max relay on http://127.0.0.1:${PORT}/v1 (host=${HOST}, bin=${BIN})`);

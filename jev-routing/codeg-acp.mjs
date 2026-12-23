#!/usr/bin/env node
import assert from 'node:assert/strict';
import { beforeRouting } from './startup.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { MODELS, QUESTION, TIERS, isFollowup, bypassJev } from './codex-bin.mjs';
import { redact } from './redact.mjs';
import { choiceResult, systemone } from './typesafe.mjs';
import { background, compare, rememberOptions } from './context.mjs';
import { emitRoute } from './usage.mjs';

async function classify(text) {
  if (!text || isFollowup(text) || bypassJev(text)) return { status: 'skipped' };
  const { answers } = await systemone({
    model: 'jev-latest', state: redact(text).slice(0, 6000),
    questions: { tier: { type: 'choice', instructions: QUESTION, criteria: TIERS } },
  }, 5000);
  return choiceResult(answers?.tier, TIERS);
}

// only hold new prompts while routing, keep replies and cancellations flowing
function bridge(toAgent, toClient, pick = classify) {
  const pending = new Map(), starting = new Map(), active = new Map();
  const replies = new Map();
  const prefix = randomUUID() + ':';
  let seq = 0;
  function set(sessionId, configId, value) {
    const id = prefix + seq++;
    return new Promise((accept, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, 5000);
      pending.set(id, (result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (result?.configOptions) accept(result.configOptions);
        else reject(new Error('config rejected'));
      });
      toAgent(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/set_config_option', params: { sessionId, configId, value } }));
    });
  }
  async function prompt({ id, params }, line) {
    const { sessionId } = params;
    starting.set(sessionId, id);
    const current = () => starting.get(sessionId) === id;
    const event = { kind: 'tier', via: 'acp', phase: 'done', sessionId };
    try {
      const text = params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      const started = Date.now();
      const baseline = await pick(text);
      const { status, choice, confidence } = baseline;
      if (status !== 'skipped') event.ms = Date.now() - started;
      if (!current()) return;
      if (status === 'ok') {
        const model = MODELS[choice];
        await set(sessionId, 'model', model);
        if (!current()) return;
        const options = await set(sessionId, 'reasoning_effort', choice);
        if (!current()) return;
        const value = (key) => options.find((o) => o.id === key)?.currentValue;
        if (value('model') !== model || value('reasoning_effort') !== choice) throw new Error('config mismatch');
        Object.assign(event, { model, tier: choice, effort: choice });
      }
      emitRoute({ ...event, status, confidence });
      active.set(id, sessionId);
      toAgent(line);
      // The real prompt has already left. Never await a trial on the adapter path.
      const summary = background('acp', sessionId, text);
      void compare('acp', summary, text, baseline);
    } catch {
      if (!current()) return;
      emitRoute({ ...event, status: 'failed' });
      toClient(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Jev could not confirm the Codex model and effort. Prompt not sent. Check the session settings and retry.' } }));
    } finally {
      if (current()) starting.delete(sessionId);
    }
  }
  return {
    client(line) {
      let m;
      try { m = JSON.parse(line); } catch { return toAgent(line); }
      const sid = m?.params?.sessionId;
      if (sid && m.method === 'session/cancel' && starting.has(sid)) {
        toClient(JSON.stringify({ jsonrpc: '2.0', id: starting.get(sid), result: { stopReason: 'cancelled' } }));
        starting.delete(sid);
        return;
      }
      if (sid && m.method === 'session/prompt' && m.id != null && Array.isArray(m.params.prompt)) {
        if (starting.has(sid)) {
          toClient(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'A prompt is still being routed for this session.' } }));
          return;
        }
        // concurrent prompts steer an existing turn
        if (![...active.values()].includes(sid)) return prompt(m, line);
      }
      toAgent(line);
    },
    agent(line) {
      let m;
      try { m = JSON.parse(line); } catch { return toClient(line); }
      if (m?.method === 'session/update' && process.env.JEV_CONTEXT !== 'off') {
        const { sessionId, update } = m.params ?? {};
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
            typeof update.content.text === 'string' && [...active.values()].includes(sessionId)) {
          replies.set(sessionId, ((replies.get(sessionId) ?? '') + update.content.text).slice(0, 8000));
        }
      }
      if (m && !m.method && m.id != null) {
        if (typeof m.id === 'string' && m.id.startsWith(prefix)) {
          pending.get(m.id)?.(m.result);
          return;
        }
        const sid = active.get(m.id);
        if (sid && m.result?.stopReason === 'end_turn') rememberOptions('acp', sid, replies.get(sid));
        replies.delete(sid);
        active.delete(m.id);
      }
      toClient(line);
    },
  };
}

export async function start(adapter) {
  await beforeRouting();
  const child = spawn(process.execPath, [adapter], {
    env: { ...process.env, JEV_ACP_ROUTING: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: child.stdout });
  const send = (out, source) => (line) => {
    if (!out.destroyed && !out.writableEnded && !out.write(line + '\n')) {
      source.pause();
      out.once('drain', () => source.resume());
    }
  };
  const proxy = bridge(send(child.stdin, input), send(process.stdout, output));
  input.on('line', proxy.client);
  output.on('line', proxy.agent);
  input.on('close', () => child.stdin.end());
  child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('close', (code) => { input.close(); process.stdin.pause(); process.exitCode = code ?? 1; });
}

// keep codeg's npm package discovery and original entry point intact
const original = '../lib/node_modules/@agentclientprotocol/codex-acp/dist/index.js';
const wrapped = original.replace('index.js', 'jev-codeg.mjs');
function install(bin, remove) {
  const old = readlinkSync(bin);
  if (old !== original && old !== wrapped) throw new Error('Unrecognized codex-acp link, left unchanged');
  const adapter = resolve(dirname(bin), original), entry = resolve(dirname(bin), wrapped);
  if (!existsSync(adapter)) throw new Error('Codeg Codex adapter missing');
  const launcher = `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const wrapper = new URL(${JSON.stringify(import.meta.url)});
if (process.argv.length > 2 || !existsSync(wrapper)) await import('./index.js');
else (await import(wrapper)).start(fileURLToPath(new URL('./index.js', import.meta.url)));
`;
  if (existsSync(entry) && readFileSync(entry, 'utf8') !== launcher) throw new Error('Unexpected launcher contents, left unchanged');
  if (!remove && !existsSync(entry)) writeFileSync(entry, launcher, { flag: 'wx', mode: 0o755 });
  const next = remove ? original : wrapped;
  if (old !== next) {
    const temp = bin + '.' + randomUUID();
    symlinkSync(next, temp);
    try { renameSync(temp, bin); } finally { rmSync(temp, { force: true }); }
  }
  if (remove) rmSync(entry, { force: true });
}

if (process.argv[1] === import.meta.filename) {
  const mode = process.argv[2];
  if (mode === '--selftest') await selftest();
  else if (mode === '--pick-stdin') {
    await beforeRouting();
    const { status, choice } = await classify(readFileSync(0, 'utf8').trim());
    console.log(JSON.stringify({ status, model: status === 'ok' ? MODELS[choice] : undefined }));
  }
  else if (mode === '--install' || mode === '--uninstall') {
    const bin = join(homedir(), '.codeg/npm-global/bin/codex-acp');
    install(bin, mode === '--uninstall');
    console.log(bin, '->', readlinkSync(bin));
  } else throw new Error('Use --install, --uninstall, --pick-stdin or --selftest');
}

async function selftest() {
  delete process.env.JEV_CONTEXT;
  const dir = mkdtempSync(join(tmpdir(), 'codeg-acp-'));
  process.env.JEV_ROUTING_LOG = join(dir, 'routing.jsonl');
  try {
    if (process.platform !== 'win32') {
      const bin = join(dir, 'bin/codex-acp');
      mkdirSync(dirname(bin));
      const adapter = resolve(dirname(bin), original);
      mkdirSync(dirname(adapter), { recursive: true });
      writeFileSync(adapter, 'original');
      symlinkSync(original, bin);
      install(bin, false);
      install(bin, false);
      assert.equal(readlinkSync(bin), wrapped);
      install(bin, true);
      assert.equal(readlinkSync(bin), original);
      assert.equal(readFileSync(adapter, 'utf8'), 'original');
      const other = join(dir, 'bin/other');
      symlinkSync('somewhere-else', other);
      assert.throws(() => install(other, false), /Unrecognized/);
      assert.equal(readlinkSync(other), 'somewhere-else');
    }
    const fetch = globalThis.fetch;
    let state;
    try {
      process.env.TYPESAFE_API_KEY = 'test';
      globalThis.fetch = async (_, init) => {
        state = JSON.parse(init.body).state;
        return Response.json({ answers: { tier: { choice: 'medium', confidence: 0.8 } } });
      };
      assert.equal((await classify('test password=canary')).choice, 'medium');
      assert.equal(state, 'test password=[REDACTED]');
      assert.equal((await classify('bypass jev')).status, 'skipped');
      assert.equal((await classify('Keep going!')).status, 'skipped');
      assert.equal(state, 'test password=[REDACTED]');
      assert.equal((await classify('Go ahead and redesign auth')).status, 'ok');
    } finally { globalThis.fetch = fetch; }

    const sent = [], received = [];
    let choice = 'low', seen;
    const proxy = bridge((s) => sent.push(JSON.parse(s)), (s) => received.push(JSON.parse(s)), async (text) => {
      seen = text;
      return choice ? { status: 'ok', choice } : { status: 'low_confidence' };
    });
    const sessionId = 'same-thread';
    const request = (id) => ({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId,
      prompt: [{ type: 'text', text: 'lookup' }, { type: 'image', data: 'opaque' }] } });
    const client = (m) => proxy.client(JSON.stringify(m));
    const reply = (id, result) => proxy.agent(JSON.stringify({ jsonrpc: '2.0', id, result }));
    const tick = () => new Promise((r) => setImmediate(r));
    for (const [id, tier] of [[0, 'low'], [1, 'high']]) {
      choice = tier;
      const ready = client(request(id));
      await tick();
      assert.equal(seen, 'lookup');
      const model = sent.shift();
      assert.equal(model.method, 'session/set_config_option');
      assert.deepEqual(model.params, { sessionId, configId: 'model', value: MODELS[tier] });
      assert.equal(sent.length, 0);
      reply(model.id, { configOptions: [] });
      await tick();
      const effort = sent.shift();
      assert.deepEqual(effort.params, { sessionId, configId: 'reasoning_effort', value: tier });
      reply(effort.id, { configOptions: [model, effort].map(({ params }) => ({ id: params.configId, currentValue: params.value })) });
      await ready;
      assert.deepEqual(sent.shift(), request(id));
      assert.equal(received.length, 0);
      client(request(22));
      assert.deepEqual(sent.shift(), request(22));
      reply(id, { stopReason: 'end_turn' });
      assert.equal(received.shift().id, id);
    }
    const failed = client(request(2));
    await tick();
    reply(sent.shift().id, {});
    await failed;
    assert.equal(received.shift().error.code, -32603);
    const mismatch = client(request(5));
    await tick();
    reply(sent.shift().id, { configOptions: [] });
    await tick();
    reply(sent.shift().id, { configOptions: [{ id: 'model', currentValue: MODELS.low }, { id: 'reasoning_effort', currentValue: 'high' }] });
    await mismatch;
    assert.equal(received.shift().error.code, -32603);
    const cancelled = client(request(3));
    client({ method: 'session/cancel', params: { sessionId } });
    await cancelled;
    assert.equal(received.shift().result.stopReason, 'cancelled');
    assert.equal(sent.length, 0);
    choice = null;
    await client(request(4));
    assert.deepEqual(sent, [request(4)]);
    // A different trial answer must never send a configuration change or delay forwarding.
    reply(4, { stopReason: 'end_turn' });
    sent.length = 0;
    const follow = (id, text) => client({ ...request(id), params: { sessionId, prompt: [{ type: 'text', text }] } });
    await follow(6, 'Review database migration options');
    for (const text of ['1. Rename the user guide heading\n2. Redesign ', 'cancellation across the worker queue']) {
      proxy.agent(JSON.stringify({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
      } } }));
    }
    reply(6, { stopReason: 'end_turn' });
    let finish;
    try {
      globalThis.fetch = (_, init) => {
        state = JSON.parse(init.body).state;
        return new Promise(resolve => { finish = resolve; });
      };
      await follow(7, 'Try the second option.');
      assert.match(state, /cancellation/);
      assert.doesNotMatch(state, /heading/);
      assert.deepEqual(sent.map(m => m.method), ['session/prompt', 'session/prompt']);
      finish(Response.json({ answers: { tier: { choice: 'high', confidence: 0.99 } } }));
      await tick();
      assert.equal(sent.length, 2);
      const trial = JSON.parse(readFileSync(process.env.JEV_ROUTING_LOG, 'utf8').trim().split('\n').at(-1));
      assert.deepEqual([trial.kind, trial.baseline, trial.after], ['context', 'low_confidence', 'high']);
    } finally { globalThis.fetch = fetch; }
    console.log('codeg acp selftest ok');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

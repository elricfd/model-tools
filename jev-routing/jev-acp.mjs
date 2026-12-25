#!/usr/bin/env node
import assert from 'node:assert/strict';
import { beforeRouting } from './startup.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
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
  let seq = 0, v2 = false;
  // In ACP 2 the prompt reply confirms insertion. The turn ends on an idle update.
  const running = new Set();
  function finish(sid, reason) {
    if (reason === 'end_turn') rememberOptions('acp', sid, replies.get(sid));
    replies.delete(sid);
    running.delete(sid);
  }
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
      toAgent(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/set_config_option', params: { sessionId, configId, value, ...(v2 && { type: 'id' }) } }));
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
        const value = (key) => options.find((o) => (o.id ?? o.configId) === key)?.currentValue;
        if (value('model') !== model || value('reasoning_effort') !== choice) throw new Error('config mismatch');
        Object.assign(event, { model, tier: choice, effort: choice });
      }
      emitRoute({ ...event, status, confidence });
      active.set(id, sessionId);
      running.add(sessionId);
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
      const cancelRequest = m?.method === '$/cancel_request';
      const sid = cancelRequest ? [...starting].find(([, id]) => id === m.params?.requestId)?.[0] : m?.params?.sessionId;
      if (starting.has(sid) && (cancelRequest || m.method === 'session/cancel' || m.method === 'session/close')) {
        const response = v2 || cancelRequest ? { error: { code: -32800, message: 'Prompt cancelled' } } : { result: { stopReason: 'cancelled' } };
        toClient(JSON.stringify({ jsonrpc: '2.0', id: starting.get(sid), ...response }));
        starting.delete(sid);
        if (m.method !== 'session/close') return;
      }
      if (sid && m.method === 'session/prompt' && m.id != null && Array.isArray(m.params.prompt)) {
        if (starting.has(sid)) {
          toClient(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'A prompt is still being routed for this session.' } }));
          return;
        }
        // concurrent prompts steer an existing turn
        if (!running.has(sid)) return prompt(m, line);
      }
      toAgent(line);
    },
    agent(line) {
      let m;
      try { m = JSON.parse(line); } catch { return toClient(line); }
      if (m?.method === 'session/update') {
        const { sessionId, update } = m.params ?? {};
        if (v2 && update?.sessionUpdate === 'state_update') {
          if (update.state === 'running') running.add(sessionId);
          if (update.state === 'idle' && running.has(sessionId)) finish(sessionId, update.stopReason);
        }
        if (process.env.JEV_CONTEXT === 'on' && update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
            typeof update.content.text === 'string' && running.has(sessionId)) {
          replies.set(sessionId, ((replies.get(sessionId) ?? '') + update.content.text).slice(0, 8000));
        }
      }
      if (m && !m.method && m.id != null) {
        if (typeof m.id === 'string' && m.id.startsWith(prefix)) {
          pending.get(m.id)?.(m.result);
          return;
        }
        if (m.result?.protocolVersion === 2) v2 = true;
        const sid = active.get(m.id);
        if (sid && (!v2 || m.error)) finish(sid, m.result?.stopReason);
        active.delete(m.id);
      }
      toClient(line);
    },
  };
}

export async function start(adapter) {
  await beforeRouting();
  const env = { ...process.env, JEV_ACP_ROUTING: '1' };
  // GUI launches may lack Node on PATH. Prefer the adapter's bundled Codex unless overridden.
  env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  if (env.CODEX_BIN && !env.CODEX_PATH) env.CODEX_PATH = env.CODEX_BIN;
  const child = spawn(process.execPath, [adapter], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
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
  // A client can close its discovery probe before the last notifications arrive.
  process.stdout.on('error', (err) => {
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') throw err;
    input.close();
    process.stdin.pause();
    output.resume();
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('close', (code) => { input.close(); process.stdin.pause(); process.exitCode = code ?? 1; });
}

const pkg = '@agentclientprotocol/codex-acp';
const version = '2.17.0';
const prefix = (home) => join(home, '.local/share/jev-acp');
const adapter = (home) => join(prefix(home), 'node_modules', pkg, 'dist/index.js');
const bin = (home) => join(home, '.local/bin', process.platform === 'win32' ? 'jev-acp.cmd' : 'jev-acp');

// Herdr 2 discovers a native chat by matching the pane label to its ACP endpoint.
function runChat(dir, pane, run = spawnSync, replace = process.platform !== 'win32' && process.execve) {
  const exe = (name) => join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
  const endpoint = randomUUID().replaceAll('-', '');
  const label = (value) => {
    const result = run(exe('herdr-core'), ['label', pane, 'acp=' + value], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (result.status !== 0) throw result.error ?? new Error('Cannot set the Sheprd pane label');
  };
  label(endpoint);
  try {
    const program = exe('sheprd-acp');
    const args = ['--name', 'Jev (Codex)', '--', process.execPath, import.meta.filename];
    const env = { ...process.env, HERDR_PANE_ID: '', HERDR_ACP_ENDPOINT: endpoint };
    // Sheprd checks the foreground program before opening its native chat view.
    if (replace) replace(program, [program, ...args], env);
    const chat = run(program, args, { stdio: 'inherit', env });
    if (chat.error) throw chat.error;
    return chat.status ?? 1;
  } finally { label(''); }
}

export async function openSheprd() {
  const pane = process.env.HC_TERMINAL_ID;
  if (!pane) throw new Error('Run jev --sheprd in a new Herdr 2 terminal in Sheprd.');
  const { sheprdExecutable } = await import('../setup.mjs');
  const app = sheprdExecutable();
  if (!app || !installed(homedir())) throw new Error('Run node setup.mjs --only sheprd from model-tools first.');
  const dir = process.platform === 'darwin' ? join(app, 'Contents/MacOS') : dirname(realpathSync(app));
  return runChat(dir, pane);
}

function installed(home) {
  try {
    const meta = JSON.parse(readFileSync(join(dirname(adapter(home)), '../package.json'), 'utf8'));
    return meta.name === pkg && meta.version === version && existsSync(adapter(home));
  } catch { return false; }
}

async function install(home, remove, run = execFileSync) {
  const { shq } = await import('../setup.mjs');
  const { NPM, npmAuthFailed, publicNpmEnv } = await import('../installer/npm.mjs');
  const cmd = (path) => '"' + path.replaceAll('%', '%%') + '"';
  const launcher = process.platform === 'win32'
    ? `@setlocal DisableDelayedExpansion\r\n@${cmd(process.execPath)} ${cmd(import.meta.filename)}\r\n`
    : `#!/bin/sh\nexec ${shq(process.execPath)} ${shq(import.meta.filename)}\n`;
  const file = bin(home);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || readFileSync(file, 'utf8') !== launcher)) {
    throw new Error(`Unrecognized launcher at ${file}, left unchanged`);
  }
  if (remove) return rmSync(file, { force: true });
  const prepared = installed(home);
  if (!prepared) {
    const dir = prefix(home);
    mkdirSync(dir, { recursive: true });
    const args = [...NPM.slice(1), 'install', '--prefix', dir, '--global=false', '--save-exact',
      '--include=optional', '--ignore-scripts',
      '--no-fund', '--no-audit', `${pkg}@${version}`];
    const options = { cwd: dir, stdio: ['inherit', 'inherit', 'pipe'], windowsHide: true };
    try { run(NPM[0], args, options); }
    catch (e) {
      if (!npmAuthFailed(e.stderr)) throw e;
      run(NPM[0], args, { ...options, env: { ...process.env, ...publicNpmEnv() } });
    }
    if (!installed(home)) throw new Error(`Missing ${pkg}@${version} after installation`);
  }
  mkdirSync(dirname(file), { recursive: true });
  if (!stat) writeFileSync(file, launcher, { flag: 'wx', mode: 0o755 });
  else if (process.platform !== 'win32' && !(stat.mode & 0o100)) chmodSync(file, 0o755);
  return Boolean(prepared && stat && (process.platform === 'win32' || (stat.mode & 0o100)));
}

if (process.argv[1] === import.meta.filename) {
  const mode = process.argv[2];
  if (mode === '--selftest') await selftest();
  else if (mode === '--install' || mode === '--uninstall') {
    const unchanged = await install(homedir(), mode === '--uninstall');
    console.log(unchanged ? 'Unchanged' : mode === '--install' ? 'Installed' : 'Removed', bin(homedir()));
  } else if (!mode) {
    if (!existsSync(adapter(homedir()))) throw new Error('Missing Codex adapter. Run node jev-routing/jev-acp.mjs --install');
    await start(adapter(homedir()));
  } else throw new Error('Use --install, --uninstall, --selftest or no arguments to serve ACP');
}

async function selftest() {
  process.env.JEV_CONTEXT = 'on';
  const calls = [];
  assert.equal(runChat('test dir', 't2', (exe, args, options) => {
    calls.push({ exe, args, options });
    return { status: calls.length === 2 ? 7 : 0 };
  }, false), 7);
  const endpoint = calls[1].options.env.HERDR_ACP_ENDPOINT;
  assert.match(endpoint, /^[0-9a-f]{32}$/);
  assert.deepEqual(calls[0].args, ['label', 't2', 'acp=' + endpoint]);
  assert.deepEqual(calls[1].args, ['--name', 'Jev (Codex)', '--', process.execPath, import.meta.filename]);
  assert.deepEqual(calls[2].args, ['label', 't2', 'acp=']);
  const labels = [];
  assert.throws(() => runChat('test dir', 't4', (_, args) => {
    labels.push(args[2]);
    return { status: 0 };
  }, (program, argv, env) => {
    assert.equal(argv[0], program);
    assert.equal(env.HERDR_PANE_ID, '');
    assert.equal(labels[0], 'acp=' + env.HERDR_ACP_ENDPOINT);
    throw new Error('failed exec');
  }), /failed exec/);
  assert.equal(labels[1], 'acp=');
  const dir = mkdtempSync(join(tmpdir(), 'jev-acp-'));
  process.env.JEV_ROUTING_LOG = join(dir, 'routing.jsonl');
  try {
    const file = bin(dir), entry = adapter(dir);
    await assert.rejects(install(dir, false, () => {}), /Missing/);
    assert.ok(!existsSync(file));
    await install(dir, false, (_, args) => {
      assert.ok(args.includes('--ignore-scripts'));
      assert.ok(args.includes('--include=optional'));
      assert.equal(args[args.indexOf('--prefix') + 1], prefix(dir));
      assert.equal(args.at(-1), `${pkg}@${version}`);
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(join(dirname(entry), '../package.json'), JSON.stringify({ name: pkg, version }));
      writeFileSync(entry, 'console.log(JSON.stringify({ routed: process.env.JEV_ACP_ROUTING }));');
    });
    await install(dir, false, () => assert.fail('already installed'));
    if (process.platform !== 'win32') {
      const out = execFileSync(file, [], { input: '', env: { HOME: dir, MODEL_TOOLS_CHECKED: '1', PATH: '' }, timeout: 5000 });
      assert.deepEqual(JSON.parse(out), { routed: '1' });
      const probe = spawn(file, [], { env: { HOME: dir, MODEL_TOOLS_CHECKED: '1' }, timeout: 5000 });
      probe.stdout.destroy();
      probe.stdin.end();
      let errors = '';
      probe.stderr.on('data', (s) => { errors += s; });
      assert.equal(await new Promise((done) => probe.on('close', done)), 0, errors);
    }
    await install(dir, true);
    await install(dir, true);
    assert.ok(!existsSync(file) && existsSync(entry));
    writeFileSync(file, 'other launcher');
    await assert.rejects(install(dir, false), /Unrecognized/);
    await assert.rejects(install(dir, true), /Unrecognized/);
    assert.equal(readFileSync(file, 'utf8'), 'other launcher');
    if (process.platform !== 'win32') {
      rmSync(file);
      symlinkSync('somewhere-else', file);
      await assert.rejects(install(dir, false), /Unrecognized/);
      assert.ok(lstatSync(file).isSymbolicLink());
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
    reply(7, { stopReason: 'end_turn' });
    sent.length = received.length = 0;
    reply(8, { protocolVersion: 2 });
    choice = 'medium';
    const routed = client(request(9));
    const configOptions = [];
    for (const [configId, value] of [['model', MODELS.medium], ['reasoning_effort', 'medium']]) {
      await tick();
      const config = sent.shift();
      assert.deepEqual(config.params, { sessionId, configId, type: 'id', value });
      configOptions.push({ configId, currentValue: value });
      reply(config.id, { configOptions });
    }
    await routed;
    assert.deepEqual(sent.shift(), request(9));
    reply(9, { messageId: 'accepted' });
    client(request(10));
    assert.deepEqual(sent.shift(), request(10));
    reply(10, { messageId: 'steering' });
    proxy.agent(JSON.stringify({ method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } } }));
    const stopping = client(request(11));
    client({ method: '$/cancel_request', params: { requestId: 11 } });
    await stopping;
    assert.equal(received.at(-1).error.code, -32800);
    assert.equal(sent.length, 0);
    console.log('jev acp selftest ok');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

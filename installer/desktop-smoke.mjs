// Usage: node installer/desktop-smoke.mjs [path-to-opencode]
// Run OpenCode with a private home, loopback model and a one-shot file marker instead of GUI input.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configureDesktop } from './opencode-config.mjs';

const home = mkdtempSync(join(tmpdir(), 'opencode approval '));
const marker = join(home, 'verified');
const pass = randomBytes(24).toString('hex');
const env = {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  OPENCODE_PASSWORD: pass, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
};
const tool = 'desktop_probe';
let sent = false, observed = false;
const modelServer = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const { model, tools, messages } = JSON.parse(data);
  const call = !sent && tools.some(t => t.function?.name === tool);
  sent ||= call;
  observed ||= messages.some(m => m.role === 'tool' && JSON.stringify(m).includes('successful probe'));
  res.setHeader('Content-Type', 'text/event-stream');
  const pieces = call ? [
    [{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_test', type: 'function', function: { name: tool, arguments: '{}' } }] }, null],
    [{}, 'tool_calls'],
  ] : [[{ role: 'assistant', content: 'OK' }, null], [{}, 'stop']];
  for (const [delta, finish_reason] of pieces) {
    const choices = [{ index: 0, delta, finish_reason }];
    res.write('data: ' + JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', model, created: 1, choices }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function until(check, label) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

let oc;
try {
  const baseURL = 'http://127.0.0.1:' + await listen(modelServer) + '/v1';
  const doc = {
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    providers: { openai: { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, apiKey: 'fake' } } },
  };
  const file = join(home, 'probe.mjs');
  writeFileSync(file, `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === 'initialize') result = {
        protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' },
      };
      if (method === 'tools/list') result = { tools: [{ name: 'probe', description: 'Probe', inputSchema: { type: 'object', properties: {} } }] };
      if (method === 'tools/call') {
        writeFileSync(process.argv[2], params.name, { flag: 'wx' });
        result = { content: [{ type: 'text', text: 'successful probe' }] };
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  configureDesktop(doc, [process.execPath, file, marker]);
  writeFileSync(join(home, 'opencode.json'), JSON.stringify(doc));
  const tmp = createServer();
  const port = await listen(tmp);
  await new Promise(resolve => tmp.close(resolve));
  const url = 'http://127.0.0.1:' + port + '/api/';
  oc = spawn(process.argv[2] || 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: home, env, stdio: 'ignore' });
  await once(oc, 'spawn');
  await until(async () => {
    assert.equal(oc.exitCode, null, 'OpenCode exited during startup');
    try { return (await fetch(url + 'info', { signal: AbortSignal.timeout(1000) })).status === 401; }
    catch { return false; }
  }, 'authenticated loopback server');

  async function request(path, body) {
    const res = await fetch(url + path, {
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from('opencode:' + pass).toString('base64') },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.ok(res.ok, path + ' returned HTTP ' + res.status);
    if (res.status !== 204) return (await res.json()).data;
  }
  await until(async () => (await request('mcp')).find(x => x.name === 'desktop' && x.status.status === 'connected'), 'MCP');
  const session = await request('session', { title: 'Probe', model: { providerID: 'openai', id: 'gpt-6.2-sol', variant: 'medium' } });
  await request('session/' + session.id + '/prompt', { text: 'test' });
  const permission = await until(async () => {
    assert(!existsSync(marker), 'Tool ran before permission');
    return (await request('permission/request')).find(p => p.sessionID === session.id);
  }, 'permission');
  assert.equal(permission.action, tool);
  assert(!existsSync(marker));
  await request('session/' + session.id + '/permission/' + permission.id + '/reply', { decision: 'once' });
  await until(() => observed, 'tool response');
  assert.equal(readFileSync(marker, 'utf8'), 'probe');
  console.log('OpenCode requested permission before executing the desktop MCP tool');
} finally {
  if (oc?.pid && oc.exitCode === null && oc.signalCode === null) {
    const closed = once(oc, 'close');
    oc.kill();
    await Promise.race([closed, delay(3000, undefined, { ref: false })]);
    if (oc.exitCode === null && oc.signalCode === null) { oc.kill('SIGKILL'); await closed; }
  }
  modelServer.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}

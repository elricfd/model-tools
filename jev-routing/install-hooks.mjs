import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { findCodex, MODELS } from './codex-bin.mjs';
import { apiKey } from './typesafe.mjs';

// use codex's own hashes and config writer, preserving other hook state
async function rpc(bin, method, params) {
  const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 });
  const lines = createInterface({ input: child.stdout });
  child.stdin.on('error', () => {});
  try {
    await once(child, 'spawn');
    const send = (id, name, args) => child.stdin.write(JSON.stringify({ id, method: name, params: args }) + '\n');
    send(0, 'initialize', { clientInfo: { name: 'model-tools', version: '1' }, capabilities: { experimentalApi: true } });
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.error) throw new Error('Codex rejected ' + method + ', check the CLI version and config.toml');
      if (msg.id === 0) send(1, method, params);
      if (msg.id === 1) return msg.result;
    }
    throw new Error('Codex did not answer ' + method);
  } finally { lines.close(); child.stdin.end(); child.kill(); }
}

export function selectHooks(want, hooks, source) {
  return Object.entries(want).flatMap(([event, groups]) => groups.map(({ matcher, hooks: [cmd] }) => {
    if (!/^node "[^"\x60$%\r\n]+"$/.test(cmd.command)) throw new Error('Review hook path in Codex Settings > Hooks');
    const matches = hooks.filter((h) => h.source === 'user' && h.sourcePath === source &&
      h.eventName === event[0].toLowerCase() + event.slice(1) && h.handlerType === 'command' &&
      h.command === cmd.command && (h.matcher ?? undefined) === matcher && !h.async &&
      h.timeoutSec === (cmd.timeout ?? 600) && !h.pluginId && !h.isManaged);
    const [h] = matches;
    if (matches.length !== 1 || !h.enabled || !['trusted', 'untrusted'].includes(h.trustStatus) ||
        !/^sha256:[0-9a-f]{64}$/.test(h.currentHash)) {
      throw new Error('Review ' + event + ' ' + cmd.command + ' in Codex Settings > Hooks');
    }
    return h;
  }));
}

export async function installHooks(home, want) {
  const bin = findCodex();
  if (!bin) return ['needs', 'Install Codex and rerun setup'];
  if (!existsSync(join(home, 'hooks.json')) || !existsSync(join(home, 'hooks/no-coauthor.mjs'))) {
    return ['needs', 'Run node setup.mjs --only codex-files,routing,lint-check'];
  }
  const source = realpathSync(join(home, 'hooks.json'));
  const copy = readFileSync(join(home, 'hooks/no-coauthor.mjs'));
  if (!copy.equals(readFileSync(join(import.meta.dirname, '../codex-pressure/hooks/no-coauthor.mjs')))) {
    return ['needs', 'Review local changes to no-coauthor.mjs before approving hooks'];
  }
  const list = async () => selectHooks(want, (await rpc(bin, 'hooks/list', {})).data[0].hooks, source);
  const hooks = await list();
  const pending = hooks.filter((h) => h.trustStatus === 'untrusted');
  if (pending.length) {
    const value = Object.fromEntries(pending.map((h) => [h.key, { trusted_hash: h.currentHash }]));
    await rpc(bin, 'config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }] });
    if ((await list()).some((h) => h.trustStatus !== 'trusted')) throw new Error('Codex did not confirm hook trust');
  }
  const trusted = hooks.length + ' model-tools hooks trusted. ';
  if (!apiKey()) return ['needs', trusted + 'Set TYPESAFE_API_KEY and rerun node setup.mjs --only lint-check'];
  const { route, ms } = await verifyLint(bin);
  return [pending.length ? 'done' : 'ok', trusted + `Jev recommended ${route.model} ${route.effort} and checked the Codex patch in ${ms} ms`];
}

// local responses fixture drives native apply_patch without a model login
async function verifyLint(bin) {
  const dir = mkdtempSync(join(tmpdir(), 'model-tools-lint-'));
  const log = join(dir, 'events.jsonl');
  const patch = ['*** Begin Patch', '*** Add File: example.js', ...Array.from({ length: 17 }, (_, i) => '+const item' + i + ' = ' + i + ';'), '*** End Patch'].join('\n');
  let sent = false;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    const response = { id: sent ? 'r2' : 'r1' };
    emit('response.created', { response });
    emit('response.output_item.done', { item: sent
      ? { type: 'message', role: 'assistant', id: 'msg1', content: [{ type: 'output_text', text: 'done' }] }
      : { type: 'custom_tool_call', id: 'item1', name: 'apply_patch', call_id: 'call1', input: patch } });
    sent = true;
    emit('response.completed', { response });
    res.end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const provider = 'model_providers.linttest={name="linttest",wire_api="responses",base_url="http://127.0.0.1:' + server.address().port + '/v1"}';
    // Codex on Windows downgrades -s workspace-write to read-only unless windows.sandbox is set; exec mode also rejects interactive approvals.
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'workspace-write', '-c', 'approval_policy="never"',
      ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
      '-c', 'model_provider="linttest"', '-c', provider, 'Write 17 simple constants to example.js.'];
    const child = spawn(bin, args,
    { cwd: dir, env: { ...process.env, JEV_ROUTING_LOG: log, JEV_ROUTE_EPHEMERAL: '1' }, windowsHide: true, stdio: 'ignore', timeout: 60000 });
    const [code] = await once(child, 'close');
    if (code !== 0) throw new Error('Codex test session failed or timed out. Check codex exec and rerun node setup.mjs --only lint-check');
    const events = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    const route = events.find((e) => e.kind === 'tier' && e.via === 'prompt');
    if (!route) throw new Error('No Jev tier event for Codex prompt. Check Settings > Hooks');
    if (route.status !== 'ok' || !Object.hasOwn(MODELS, route.effort) || route.model !== MODELS[route.effort]) {
      throw new Error('No verified Jev tier for Codex prompt (' + route.status + ')');
    }
    const event = events.find((e) => e.kind === 'lint' && e.source === 'hook' && e.file === 'example.js' && e.added === 17);
    if (!event || !existsSync(join(dir, 'example.js'))) throw new Error('No lint event for Codex patch. Check Settings > Hooks');
    if (event.status !== 'ok') throw new Error('Jev unavailable. Check TYPESAFE_API_KEY and network access');
    return { route, ms: event.ms };
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}

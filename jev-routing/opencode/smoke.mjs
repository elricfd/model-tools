// node jev-routing/opencode/smoke.mjs [path-to-opencode]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const home = mkdtempSync(join(tmpdir(), 'opencode jev '));
const routing = join(home, 'mock repo', 'jev-routing');
const plugin = join(routing, 'opencode');
const requests = [];
const server = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const { model, reasoning_effort } = JSON.parse(data);
  requests.push([model, reasoning_effort]);
  res.setHeader('Content-Type', 'text/event-stream');
  for (const [content, finish_reason] of [['OK', null], ['', 'stop']]) {
    const choices = [{ index: 0, delta: { role: 'assistant', content }, finish_reason }];
    res.write('data: ' + JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', model, created: 1, choices }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(routing, '.env'), 'TYPESAFE_API_KEY=placeholder\n');
  for (const file of ['index.js', 'route.mjs']) copyFileSync(join(import.meta.dirname, file), join(plugin, file));
  for (const file of ['codex-bin', 'providers', 'redact', 'usage']) {
    copyFileSync(join(import.meta.dirname, '..', file + '.mjs'), join(routing, file + '.mjs'));
  }
  // Stub only the network call inside the isolated plugin copy.
  copyFileSync(join(import.meta.dirname, '..', 'typesafe.mjs'), join(routing, 'api.mjs'));
  writeFileSync(join(routing, 'typesafe.mjs'), `
    import { apiKey } from './api.mjs';
    export { choiceResult } from './api.mjs';
    export async function systemone({ state }) {
      if (apiKey() !== 'placeholder') throw new Error('Wrong key location');
      return { answers: { tier: { choice: state === 'test token=[REDACTED]' ? 'high' : 'low', confidence: 0.9 } } };
    }
  `);
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
  writeFileSync(join(home, 'opencode.json'), JSON.stringify({
    plugins: [pathToFileURL(plugin).href],
    providers: { openai: { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, apiKey: 'fake' } } },
  }));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, JEV_ROUTING_LOG: join(home, 'log'),
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
  };
  const cli = (...args) => promisify(execFile)(process.argv[2] || 'opencode', args, { env, cwd: home, timeout: 20000 });
  const run = (variant, text, ...extra) => cli('run', '--standalone', '--title', 'Test', '--model', 'openai/gpt-6.2-sol#' + variant, ...extra, text);
  const { stdout } = await cli('--version');
  assert.match(stdout, /\bv?2\.6\./);
  await run('jev', 'test token=canary');
  await run('jev', 'continue', '--continue');
  await run('jev', 'bypass Jev', '--continue');
  await run('low', 'test token=canary');
  assert.deepEqual(requests, [['gpt-6.3-astra', 'high'], ['gpt-6.3-astra', 'high'], ['gpt-6.2-sol', 'medium'], ['gpt-6.2-sol', 'low']]);
  const log = readFileSync(env.JEV_ROUTING_LOG, 'utf8');
  assert.doesNotMatch(log, /canary/);
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).status), ['ok', 'bypassed']);
  console.log(stdout.trim(), 'Jev plugin smoke test passed');
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}

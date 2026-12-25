// node jev-routing/opencode/smoke.mjs [path-to-opencode]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const home = mkdtempSync(join(tmpdir(), 'opencode jev '));
const routing = join(home, 'mock repo', 'jev-routing');
const plugin = join(routing, 'opencode');
const requests = [];
const toolResults = [];
const TOOLS = {
  'try commit': ['shell', { command: 'git commit --allow-empty -m "x\n\nCo-authored-by: Claude <noreply@anthropic.com>" && echo ran > ran.txt', description: 'Commit' }],
  'try patch': ['patch', { patchText: '*** Begin Patch\n*** Add File: note.md\n+one \u2014 two\n*** End Patch' }],
};
const server = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const { model, reasoning_effort, messages } = JSON.parse(data);
  res.setHeader('Content-Type', 'text/event-stream');
  const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion.chunk', model, created: 1, choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n');
  const last = messages.at(-1);
  const call = last.role === 'user' && Object.entries(TOOLS).find(([text]) => JSON.stringify(last.content).includes(text))?.[1];
  if (call) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, null);
    send({}, 'tool_calls');
    return res.end('data: [DONE]\n\n');
  }
  if (last.role === 'tool') toolResults.push(JSON.stringify(last.content));
  else requests.push([model, reasoning_effort]);
  send({ role: 'assistant', content: 'OK' }, null);
  send({}, 'stop');
  res.end('data: [DONE]\n\n');
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(routing, '.env'), 'TYPESAFE_API_KEY=placeholder\n');
  for (const file of ['index.js', 'route.mjs', 'rules.mjs']) copyFileSync(join(import.meta.dirname, file), join(plugin, file));
  const hooks = 'codex-pressure/hooks';
  mkdirSync(join(routing, '..', hooks), { recursive: true });
  copyFileSync(join(import.meta.dirname, '../..', hooks, 'no-coauthor.mjs'), join(routing, '..', hooks, 'no-coauthor.mjs'));
  for (const file of ['codex-bin', 'lint', 'providers', 'redact', 'slop-briefs', 'style', 'usage']) {
    copyFileSync(join(import.meta.dirname, '..', file + '.mjs'), join(routing, file + '.mjs'));
  }
  // Stub only the network call inside the isolated plugin copy.
  copyFileSync(join(import.meta.dirname, '..', 'typesafe.mjs'), join(routing, 'api.mjs'));
  writeFileSync(join(routing, 'typesafe.mjs'), `
    import { apiKey } from './api.mjs';
    export { apiKey, choiceResult } from './api.mjs';
    export async function systemone({ state }) {
      if (apiKey() !== 'placeholder') throw new Error('Wrong key location');
      return { answers: { tier: { choice: state === 'test token=[REDACTED]' ? 'high' : 'low', confidence: 0.9 } } };
    }
  `);
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1';
  writeFileSync(join(home, 'opencode.json'), JSON.stringify({
    plugins: [pathToFileURL(plugin).href],
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    providers: { openai: { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, apiKey: 'fake' } } },
  }));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, JEV_ROUTING_LOG: join(home, 'log'),
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
  };
  const cli = (...args) => {
    const run = promisify(execFile)(process.argv[2] || 'opencode', args, { env, cwd: home, timeout: 60000 });
    run.child.stdin.end(); // opencode run reads piped stdin to its end
    return run;
  };
  const run = (variant, text, ...extra) => cli('run', '--standalone', '--title', 'Test', '--model', 'openai/gpt-6.2-sol#' + variant, ...extra, text);
  const { stdout } = await cli('--version');
  assert.match(stdout, /\bv?2\.6\./);
  await run('jev', 'test token=canary');
  await run('jev', 'continue', '--continue');
  await run('jev', 'bypass Jev', '--continue');
  await run('low', 'test token=canary');
  assert.deepEqual(requests, [['gpt-6.3-astra', 'high'], ['gpt-6.3-astra', 'high'], ['gpt-6.2-sol', 'medium'], ['gpt-6.2-sol', 'low']]);
  await run('low', 'try commit');
  await run('low', 'try patch');
  assert.equal(toolResults.length, 2);
  assert.match(toolResults[0], /Refused: remove the AI co-author/);
  assert.ok(!existsSync(join(home, 'ran.txt')));
  assert.match(toolResults[1], /Style rules:.*em dash/);
  const log = readFileSync(env.JEV_ROUTING_LOG, 'utf8');
  assert.doesNotMatch(log, /canary/);
  assert.deepEqual(log.trim().split('\n').map(line => JSON.parse(line).status), ['ok', 'bypassed']);
  console.log(stdout.trim(), 'Jev plugin smoke test passed');
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}

#!/usr/bin/env node
// jev "task" [claude args...] -> pick haiku/sonnet/opus/fable for the task, then run claude code on that model
// jev --pick "task"           -> print the model id and effort only
// jev --selftest
// picker order: jev -> sonnet (when jev can't answer)
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert';

const MODELS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-1' };
// effort rises with the tier; a trailing --effort of your own overrides it
const EFFORT = { haiku: 'low', sonnet: 'medium', opus: 'high', fable: 'xhigh' };
const TIERS = {
  haiku: 'mechanical or read-only: search, lookup, summarise, rename, format, boilerplate, simple question',
  sonnet: 'ordinary engineering: implement a clearly specified change, fix a localised bug, write tests, routine refactor',
  opus: 'hard or high-stakes: architecture and design, ambiguous or cross-cutting debugging, security review, long multi-step planning',
  // fable costs 2.5x opus, so the description is deliberately narrow
  fable: 'extreme only: very large computational or long-horizon work that opus would likely not finish well, such as a whole-codebase migration, a multi-hour autonomous run, or heavy numerical or research analysis',
};
const QUESTION = 'Which model tier should do this task? Choose the cheapest tier that will do it well.';

// claude.cmd needs a shell, and a shell mangles prompts containing quotes or &, so run the exe behind it
const CLAUDE = process.env.CLAUDE_BIN || (process.platform === 'win32' ? join(process.env.APPDATA, 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe') : 'claude');

// one tools/call to the existing mcp server, so the jev client stays in decider.mjs
function ask(args) {
  const out = execFileSync(process.execPath, [join(import.meta.dirname, 'decider.mjs'), 'jev'], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: args } }) + '\n',
    encoding: 'utf8',
    timeout: 60000,
  });
  const { result } = JSON.parse(out);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function route(task, picker = ask) {
  let why;
  try {
    const r = picker({ question: QUESTION, options: TIERS, context: task });
    if (r.status === 'ok' && r.choice in MODELS) return { tier: r.choice, via: 'jev' };
    why = r.reason || `unknown choice ${r.choice}`;
  } catch (e) {
    why = e.message.split('\n')[0];
  }
  console.error(`[jev] jev skipped: ${why}`);
  return { tier: 'sonnet', via: 'default' };
}

function selftest() {
  const ok = (choice) => ({ status: 'ok', choice });
  assert.deepEqual(route('t', () => ok('haiku')), { tier: 'haiku', via: 'jev' });
  assert.deepEqual(route('t', () => ({ status: 'unavailable', reason: 'test' })), { tier: 'sonnet', via: 'default' });
  assert.deepEqual(route('t', () => ok('gpt')), { tier: 'sonnet', via: 'default' });
  assert.deepEqual(route('t', () => { throw new Error('test'); }), { tier: 'sonnet', via: 'default' });
  console.log('ok');
}

const argv = process.argv.slice(2);
if (argv[0] === '--selftest') selftest();
else {
  const pick = argv[0] === '--pick';
  const [task, ...rest] = pick ? argv.slice(1) : argv;
  if (!task) {
    console.error('usage: jev [--pick] "task" [claude args...]');
    process.exit(2);
  }
  const { tier, via } = route(task);
  if (pick) console.log(MODELS[tier], EFFORT[tier]);
  else {
    console.error(`[jev] ${tier} ${EFFORT[tier]} via ${via}`);
    process.exit(spawnSync(CLAUDE, [task, '--model', MODELS[tier], '--effort', EFFORT[tier], ...rest], { stdio: 'inherit' }).status ?? 1);
  }
}

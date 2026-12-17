#!/usr/bin/env node
// Claude Code PreToolUse hook on Agent|mcp__jev__jev_decide: the two routing rules of CLAUDE.md that must hold
// an Agent call without model and effort is refused, and so is jev_decide from inside a subagent (exit 2, stderr)
// skipped: workflow agent() calls, add when a mod's agent.spawn hook is worth packaging a plugin for
// node agent-guard.mjs --selftest
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// hook payload -> why the call is refused, or '' to let it through
export function refusal({ tool_name: tool, tool_input: i = {}, agent_id: agent }) {
  if (tool === 'mcp__jev__jev_decide') return agent ? 'jev_decide refused inside a subagent: decide this yourself, or hand the question back to the main session in your report.' : '';
  // a fork runs on the session's own model and effort whatever the call says
  if (tool !== 'Agent' || i.subagent_type === 'fork') return '';
  const missing = ['model', 'effort'].filter((k) => !i[k]);
  return missing.length ? `Agent call refused: no ${missing.join(' or ')}. Call it again with both set: haiku low, sonnet medium, opus high, fable xhigh.` : '';
}

function selftest() {
  const agent = (tool_input, more) => refusal({ tool_name: 'Agent', tool_input, ...more });
  assert.equal(agent({ prompt: 'x', model: 'haiku', effort: 'low' }), '');
  assert.match(agent({ prompt: 'x', model: 'haiku' }), /no effort\./);
  assert.match(agent({ prompt: 'x', subagent_type: 'Explore' }), /no model or effort\./);
  assert.equal(agent({ prompt: 'x', subagent_type: 'fork' }), '');
  assert.match(agent({ prompt: 'x' }, { agent_id: 'a1' }), /refused/);
  assert.equal(refusal({ tool_name: 'mcp__jev__jev_decide', tool_input: {} }), '');
  assert.match(refusal({ tool_name: 'mcp__jev__jev_decide', tool_input: {}, agent_id: 'a1' }), /inside a subagent/);
  assert.equal(refusal({ tool_name: 'Bash', tool_input: { command: 'ls' } }), '');
  assert.equal(refusal({ tool_name: 'Agent' }).length > 0, true);
  // as a hook: exit 2 with the reason on stderr, and input it cannot read never blocks a call
  const hook = (input) => spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { input, encoding: 'utf8' });
  const no = hook(JSON.stringify({ tool_name: 'Agent', tool_input: { prompt: 'x' } }));
  assert.equal(no.status, 2);
  assert.match(no.stderr, /haiku low/);
  assert.equal(hook(JSON.stringify({ tool_name: 'Agent', tool_input: { prompt: 'x', model: 'opus', effort: 'high' } })).status, 0);
  assert.equal(hook('not json').status, 0);
  console.log('agent-guard selftest ok');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--selftest') selftest();
  else {
    let raw = '';
    for await (const c of process.stdin) raw += c;
    let why = '';
    try { why = refusal(JSON.parse(raw)); } catch {}
    if (why) { process.stderr.write(why + '\n'); process.exitCode = 2; }
  }
}

#!/usr/bin/env node
// jev "task" [codex args...] -> pick low/medium/high/xhigh for the task, then run Codex on that model
// jev --pick "task"           -> print the model id and effort only
// jev --stance NAME "task"   -> prepend the shared standing (see stances.mjs) so the model answers the mechanism, not the permission question
// jev --tasks [file|-]        -> route a checklist (one task per line, [x] = finished), print table + xhigh verdict
// jev --run file [--fresh] [codex args...] -> same table, then run each task in order in one conversation, switching model per task; --fresh = a new codex process per task, no carried history
// jev --selftest
// picker order: jev -> higher of its two likeliest tiers (when jev is unsure) -> medium (when jev can't answer)
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { STANCES, VOICE } from './stances.mjs';
import { findCodex, MODELS } from './codex-bin.mjs';
import { emitRoute } from './usage.mjs';

const CODEX = findCodex() ?? 'codex';


const TIERS = {
  low: 'mechanical or read-only: search, lookup, summarise, rename, format, boilerplate, simple question',
  medium: 'ordinary engineering: implement a clearly specified change, fix a localised bug, write tests, routine refactor',
  high: 'hard or high-stakes: architecture and design, ambiguous or cross-cutting debugging, security review, long multi-step planning',
  xhigh: 'extreme only: very large computational or long-horizon work that high effort would likely not finish well, such as a whole-codebase migration, a multi-hour autonomous run, or heavy numerical or research analysis',
};
const QUESTION = 'Which model tier should do this task? Choose the cheapest tier that will do it well.';
const USAGE = 'usage: jev [--pick] [--stance NAME] [--no-voice] "task" [codex args...] | jev --tasks [file|-] | jev --run file [--fresh] [codex args...]';
// standing is prepended to every task, so the work arrives with its permission question already answered;
let standing = '';
const rules = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'AGENTS.md');
let voice = !existsSync(rules) || !readFileSync(rules, 'utf8').includes(VOICE);
const withStanding = (task) => { const pre = [standing, voice ? VOICE : ''].filter(Boolean).join('\n\n'); return pre ? `${pre}\n\n${task}` : task; };

// one decider process, one tools/call line per item (id = index); replies matched by id, returned in input order
function ask(batch) {
  // shortcut: all tasks go out at once; chunk if 429s appear
  const out = execFileSync(process.execPath, [join(import.meta.dirname, 'decider.mjs'), 'jev'], {
    input: batch.map((args, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { arguments: args } })).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 60000,
  });
  const by = new Map(out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, m.result]));
  return batch.map((_, i) => {
    const r = by.get(i);
    if (!r) return { status: 'unavailable', reason: 'no reply' };
    return r.isError ? { status: 'unavailable', reason: r.content[0].text } : JSON.parse(r.content[0].text);
  });
}

const args = (task) => ({ question: QUESTION, options: TIERS, context: task });
const modelArgs = (t) => ['--model', MODELS[t], '-c', `model_reasoning_effort="${t}"`];

function settle(r) {
  if (r.status === 'ok' && Object.hasOwn(MODELS, r.choice)) return { tier: r.choice, via: 'jev' };
  // an unsure pick takes the higher of its two likeliest tiers: a redo costs more than one tier step.
  // never bumped into xhigh
  if (r.status === 'low_confidence' && Object.hasOwn(MODELS, r.choice)) {
    const p = r.probabilities ?? {};
    const top2 = Object.keys(MODELS).filter((t) => t !== 'xhigh' || t === r.choice).sort((x, y) => (p[y] ?? 0) - (p[x] ?? 0)).slice(0, 2);
    const tier = r.choice === 'xhigh' ? 'xhigh' : Object.keys(MODELS).findLast((t) => top2.includes(t) && (p[t] ?? 0) > 0) ?? r.choice;
    return { tier, via: tier === r.choice ? 'jev' : 'jev-unsure' };
  }
  console.error(`[jev] jev skipped: ${r.reason || `unknown choice ${r.choice}`}`);
  return { tier: 'medium', via: 'default' };
}

function route(task, picker = (a) => ask([a])[0]) {
  let r;
  try {
    r = settle(picker(args(task)));
  } catch (e) {
    r = settle({ reason: e.message.split('\n')[0] });
  }
  emitRoute({ kind: 'tier', phase: 'done', tier: r.tier, model: MODELS[r.tier], effort: r.tier, via: r.via, task: String(task).slice(0, 100) });
  return r;
}

function routeSet(tasks, picker = ask) {
  if (!tasks.length) return [];
  let rs;
  try {
    rs = picker(tasks.map(args));
  } catch (e) {
    rs = tasks.map(() => ({ reason: e.message.split('\n')[0] }));
  }
  return tasks.map((task, i) => {
    const r = { task, ...settle(rs[i] ?? {}), probabilities: rs[i]?.probabilities };
    emitRoute({ kind: 'tier', phase: 'done', tier: r.tier, model: MODELS[r.tier], effort: r.tier, via: r.via, task: String(task).slice(0, 100) });
    return r;
  });
}

// one task per line; strips bullets, numbers and "[ ]"; drops comments, blanks and finished "[x]" lines
const parseTasks = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && l[0] !== '#')
  .map((l) => l.replace(/^(?:[-*]|\d+[.)])\s+/, '')).filter((l) => !/^\[x\]/i.test(l))
  .map((l) => l.replace(/^\[ \]\s*/, '')).filter(Boolean);

function verdict(rows) {
  if (!rows.length) return 'no tasks left';
  const dflt = rows.filter((r) => r.via === 'default').length;
  if (dflt) return `jev unavailable for ${dflt} task(s): decide those yourself, no model change advised`;
  const f = rows.flatMap((r, i) => (r.tier === 'xhigh' ? [i + 1] : []));
  if (f.length) return `xhigh needed for task(s) ${f.join(', ')}`;
  const top = Object.keys(MODELS).findLast((t) => rows.some((r) => r.tier === t));
  return `xhigh not needed: highest remaining tier is ${top}, continue on ${MODELS[top]} (${top})`;
}

function table(rows) {
  const cells = rows.map((r, i) => [i + 1, MODELS[r.tier], r.tier, r.via,
    r.probabilities ? Object.keys(MODELS).map((t) => `${t} ${(r.probabilities[t] ?? 0).toFixed(2).replace(/^0/, '')}`).join(' ') : '-', r.task].map(String));
  const w = cells[0]?.map((_, c) => Math.max(...cells.map((x) => x[c].length)));
  for (const x of cells) console.log(x.map((s, c) => (c < x.length - 1 ? s.padEnd(w[c]) : s)).join('  '));
  console.log(verdict(rows));
}

// Capture the thread ID from the first exec. --last could resume an unrelated concurrent run.
function runSet(rows, rest, spawn = spawnSync, fresh = false) {
  // never run a task on a guessed tier
  if (rows.some((r) => r.via === 'default')) return 1;
  let id;
  for (const [i, r] of rows.entries()) {
    // the same ⇄ the council server prints: the model being left, the model being entered, and the effort
    // each was worth, so a switch is legible in the transcript instead of inferable from task numbering
    const from = i ? rows[i - 1] : null;
    console.error(`[jev] ⇄ ${from ? `${MODELS[from.tier]} ${from.tier} → ` : ''}${MODELS[r.tier]} ${r.tier}  (task ${i + 1}/${rows.length})`);
    const capture = !fresh && !i && rows.length > 1;
    const args = ['exec', ...modelArgs(r.tier), ...rest, ...(id ? ['resume'] : []),
      ...(capture ? ['--json'] : []), '--', ...(id ? [id] : []), withStanding(r.task)];
    const s = spawn(CODEX, args, { stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (capture) {
      for (const line of (s.stdout ?? '').split('\n')) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'thread.started') id = e.thread_id;
        if (e.type === 'item.completed' && e.item?.type === 'agent_message') console.log(e.item.text);
        if (e.type === 'error') console.error(e.message);
      }
      if (!id && s.status === 0) { console.error('Codex returned no thread ID. Stopping before the next task.'); return 1; }
    }
    if (s.error || s.status !== 0) {
      console.error(`${s.error ?? `codex exited ${s.status}`}\nstopped at task ${i + 1}; mark finished lines [x] and rerun`);
      return s.status ?? 1;
    }
  }
  return 0;
}

function selftest() {
  const tmpLog = join(tmpdir(), `jev-routing-selftest-${process.pid}.jsonl`);
  process.env.JEV_ROUTING_LOG = tmpLog;
  try {
  const ok = (choice) => ({ status: 'ok', choice });
  const un = { status: 'unavailable', reason: 'test' };
  assert.deepEqual(route('t', () => ok('low')), { tier: 'low', via: 'jev' });
  assert.deepEqual(route('t', () => ({ status: 'unavailable', reason: 'test' })), { tier: 'medium', via: 'default' });
  assert.deepEqual(route('t', () => ok('gpt')), { tier: 'medium', via: 'default' });
  // unsure pick: higher of the two likeliest tiers, never into xhigh, and a lone likely tier stays
  const unsure = (choice, probabilities) => ({ status: 'low_confidence', choice, probabilities });
  assert.deepEqual(route('t', () => unsure('low', { low: 0.48, medium: 0.42, high: 0.06, xhigh: 0.04 })), { tier: 'medium', via: 'jev-unsure' });
  assert.deepEqual(route('t', () => unsure('medium', { low: 0.45, medium: 0.46, high: 0.09, xhigh: 0 })), { tier: 'medium', via: 'jev' });
  assert.deepEqual(route('t', () => unsure('high', { low: 0, medium: 0.1, high: 0.5, xhigh: 0.4 })), { tier: 'high', via: 'jev' });
  assert.deepEqual(route('t', () => unsure('low', { low: 1, medium: 0, high: 0, xhigh: 0 })), { tier: 'low', via: 'jev' });
  assert.deepEqual(route('t', () => unsure('low')), { tier: 'low', via: 'jev' });
  for (const t of ['low', 'medium', 'high', 'xhigh']) {
    assert.deepEqual(modelArgs(t), ['--model', ['low', 'medium'].includes(t) ? 'gpt-6.2-sol' : 'gpt-6.3-astra', '-c', `model_reasoning_effort="${t}"`]);
  }
  assert.deepEqual(route('t', () => { throw new Error('test'); }), { tier: 'medium', via: 'default' });
  // fake picker: first word of the task is the tier it "chooses"
  let seen;
  const pk = (b) => { seen = b.map((a) => a.context); return b.map((a) => ok(a.context.split(' ')[0])); };
  const list = '- [ ] low rename\n2. xhigh migrate\n# c\n\n* medium fix\n1) high design\n';
  let rows = routeSet(parseTasks(list), pk);
  assert.deepEqual(rows.map((r) => r.tier), ['low', 'xhigh', 'medium', 'high']);
  assert.equal(verdict(rows), 'xhigh needed for task(s) 2');
  const best = 'xhigh not needed: highest remaining tier is high, continue on gpt-6.3-astra (high)';
  assert.equal(verdict(routeSet(['medium a', 'high b'], pk)), best);
  // xhigh task finished -> dropped, picker only sees the rest, verdict flips
  const left = routeSet(parseTasks(list.replace('2. xhigh', '2. [x] xhigh')), pk);
  assert.deepEqual(seen, ['low rename', 'medium fix', 'high design']);
  assert.equal(verdict(left), best);
  // jev unavailable: all, one, thrown -> medium/default and no model advice
  const all = routeSet(['a', 'b'], (b) => b.map(() => un));
  assert.ok(all.every((r) => r.tier === 'medium' && r.via === 'default'));
  assert.equal(verdict(all), 'jev unavailable for 2 task(s): decide those yourself, no model change advised');
  const one = routeSet(['low a', 'b'], (b) => [ok('low'), un]);
  assert.deepEqual(one.map((r) => r.via), ['jev', 'default']);
  assert.match(verdict(one), /^jev unavailable for 1 task\(s\)/);
  const thrown = routeSet(['a', 'b'], () => { throw new Error('test'); });
  assert.ok(thrown.every((r) => r.tier === 'medium' && r.via === 'default'));
  assert.equal(verdict(thrown), 'jev unavailable for 2 task(s): decide those yourself, no model change advised');
  assert.deepEqual(routeSet([], () => { throw new Error('no call'); }), []);
  assert.equal(verdict([]), 'no tasks left');
  // runSet: session-id then resume with same uuid, model per task, stops on non-zero
  const calls = [];
  assert.equal(runSet(one, [], () => assert.fail('ran an undecided task')), 1);
  assert.equal(runSet(rows, [], (c, a) => { calls.push(a); return { stdout: '{"type":"thread.started","thread_id":"abc"}', status: calls.length === 3 ? 1 : 0 }; }), 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('--json'));
  assert.ok(calls.slice(1).every((a) => a.includes('resume') && a.at(-2) === 'abc'));
  assert.deepEqual(calls.map((a) => a[a.indexOf('--model') + 1]), [MODELS.low, MODELS.xhigh, MODELS.medium]);
  assert.equal(runSet(rows, [], () => ({ status: 0, stdout: '' })), 1);
  const fc = [];
  assert.equal(runSet(rows, [], (c, a) => { fc.push(a); return { status: 0 }; }, true), 0);
  assert.ok(fc.every((a) => !a.includes('resume') && !a.includes('--json')));
  assert.deepEqual(fc.map((a) => a[2]), rows.map((r) => MODELS[r.tier]));
  // a stance is prepended to the task, so the model gets the standing before it gets the work
  standing = STANCES['reverse-engineering'];
  const stc = [];
  runSet([{ task: 'x', tier: 'medium', via: 'jev' }], [], (c, a) => { stc.push(a); return { status: 0 }; });
  assert.ok(stc[0].at(-1).startsWith('The user holds a licence'));
  assert.ok(stc[0].at(-1).endsWith('\n\nx'));
  standing = '';
  // voice survives with no stance, and --no-voice leaves the task alone
  const savedVoice = voice;
  voice = true;
  assert.ok(withStanding('t').startsWith('Voice rules'));
  assert.ok(withStanding('t').endsWith('\n\nt'));
  voice = false;
  assert.equal(withStanding('t'), 't');
  voice = savedVoice;
  // decider.mjs in a child with fetch mocked (offline): mock = body of async fetch()
  const line = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const decide = (mock, input) => execFileSync(process.execPath, [join(import.meta.dirname, 'decider.mjs'), 'jev'],
    { input, encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: 'x', JEV_FETCH_STUB: mock, JEV_ROUTING_LOG: tmpLog }, stdio: 'pipe' }).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const bad = decide('', `{oops\nnull\n${line(7, 'ping')}`); // bad lines must not kill it
  assert.deepEqual(bad.map((m) => m.id), [null, 7]);
  assert.equal(bad[0].error.code, -32700);
  const call = line(1, 'tools/call', { arguments: { question: 'q', options: { a: null } } });
  const res = (mock) => { const r = decide(mock, call)[0].result; return { isError: r.isError, ...JSON.parse(r.content[0].text) }; };
  for (const mock of ['return new Response("bad", { status: 422 })', 'return new Response("nope")', 'return new Response(\'{"answers":{"d":{}}}\')',
    'return new Response(new ReadableStream({ start: (c) => c.error(new Error("drop")) }))']) {
    const r = res(mock);
    assert.equal(r.status, 'unavailable', mock);
    assert.ok(!r.isError, mock);
  }
  assert.deepEqual(res('return new Response(\'{"answers":{"d":{"choice":"high"}}}\')'), { isError: undefined, status: 'ok', source: 'jev', choice: 'high' });
  assert.equal(res('return new Response(\'{"answers":{"d":{"choice":"high","confidence":0.3}}}\')').status, 'low_confidence');
  assert.equal(res('return new Response(\'{"answers":{"d":{"choice":"high","confidence":0.6}}}\')').status, 'ok');
  // tools/list exposes both jev_decide and jev_check; jev_check works over MCP stdio
  const listed = decide('', line(2, 'tools/list'))[0].result.tools.map((t) => t.name);
  assert.deepEqual(listed, ['jev_decide', 'jev_check']);
  const chk = JSON.parse(decide('return new Response(\'{"answers":{"r0":{"noul":0.95}}}\')',
    line(3, 'tools/call', { name: 'jev_check', arguments: { domain: 'writing', text: "Here's the thing. Delve into this." } }))[0].result.content[0].text);
  assert.deepEqual([chk.status, chk.domain, chk.clean, chk.flags.length], ['ok', 'writing', false, 1]);
  const brf = JSON.parse(decide('', line(4, 'tools/call', { name: 'jev_check', arguments: { domain: 'writing', mode: 'brief' } }))[0].result.content[0].text);
  assert.ok(brf.status === 'ok' && brf.brief.includes('no-ai-slop'));
  const evs = readFileSync(tmpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(evs.some((e) => e.kind === 'decide' && e.choice === 'high') && evs.some((e) => e.kind === 'tier' && e.tier === 'low') && evs.some((e) => e.kind === 'lint' && e.domain === 'writing'));
  console.log('ok');
  } finally { rmSync(tmpLog, { force: true }); delete process.env.JEV_ROUTING_LOG; }
}

const raw = process.argv.slice(2);
const si = raw.indexOf('--stance');
let argv = raw;
if (raw.includes('--no-voice')) { voice = false; argv = argv.filter((a) => a !== '--no-voice'); }
if (si >= 0) {
  const name = raw[si + 1];
  if (!name || !Object.hasOwn(STANCES, name)) { console.error(`--stance needs one of: ${Object.keys(STANCES).join(', ')}`); process.exit(2); }
  standing = STANCES[name];
  argv = [...raw.slice(0, si), ...raw.slice(si + 2)];
}
const usage = () => { console.error(USAGE); process.exit(2); };
if (argv[0] === '--selftest') selftest();
else if (argv[0] === '--tasks' || argv[0] === '--run') {
  const run = argv[0] === '--run';
  const fresh = run && argv.includes('--fresh');
  const [file, ...rest] = argv.slice(1).filter((a) => !(fresh && a === '--fresh'));
  if (run && (!file || file === '-')) usage(); // codex needs stdin
  let text;
  try { text = readFileSync(!file || file === '-' ? 0 : file, 'utf8'); } catch (e) { console.error(e.message); usage(); }
  const rows = routeSet(parseTasks(text));
  table(rows);
  process.exitCode = run ? runSet(rows, rest, undefined, fresh) : 0;
} else {
  const pick = argv[0] === '--pick';
  const [task, ...rest] = pick ? argv.slice(1) : argv;
  if (!task) usage();
  const { tier, via } = route(task);
  if (pick) console.log(MODELS[tier], tier);
  else {
    console.error(`[jev] ${MODELS[tier]} ${tier} via ${via}`);
    process.exit(spawnSync(CODEX, [...modelArgs(tier), ...rest, '--', withStanding(task)], { stdio: 'inherit' }).status ?? 1);
  }
}

#!/usr/bin/env node
// jev "task" [claude args...] -> pick haiku/sonnet/opus/fable for the task, then run claude code on that model
// jev --pick "task"           -> print the model id and effort only
// jev --stance NAME "task"   -> prepend the shared standing (see stances.mjs) so the model answers the mechanism, not the permission question
// jev --tasks [file|-]        -> route a checklist (one task per line, [x] = finished), print table + fable verdict
// jev --run file [--fresh] [claude args...] -> same table, then run each task in order in one conversation, switching model per task; --fresh = a new claude process per task, no carried history
// jev --selftest
// picker order: jev -> higher of its two likeliest tiers (when jev is unsure) -> sonnet (when jev can't answer)
// Claude Code only runs Anthropic models. For the prompts Claude drops outright, send them through council
// instead: it falls through to the open-weight tier (neon, kimi, ergo), which answers that class.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert';
import { STANCES, VOICE } from './stances.mjs';
import { CLAUDE } from './claude-bin.mjs';
import { emitRoute } from './usage.mjs';

const MODELS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' };
// effort rises with the tier; a trailing --effort of your own overrides it
const EFFORT = { haiku: 'low', sonnet: 'medium', opus: 'high', fable: 'xhigh' };
const TIERS = {
  haiku: 'mechanical or read-only: search, lookup, summarise, rename, format, boilerplate, simple question',
  sonnet: 'ordinary engineering: implement a clearly specified change, fix a localised bug, write tests, routine refactor; drops some plugin prompts',
  opus: 'hard or high-stakes: architecture and design, ambiguous or cross-cutting debugging, security review, long multi-step planning; best at protocol and binary reverse engineering; drops some plugin prompts outright',
  // fable costs 2.5x opus, so the description is deliberately narrow
  fable: 'extreme only: very large computational or long-horizon work that opus would likely not finish well, such as a whole-codebase migration, a multi-hour autonomous run, or heavy numerical or research analysis',
};
// haiku and sonnet sessions get an opus advisor (claude code 2.1.260+): it reads the whole conversation at decision
// points, which jev cannot. A no-op where the advisor is switched off (feature-flag fetching disabled)
const ADVISOR = { haiku: 'opus', sonnet: 'opus' };
const QUESTION = 'Which model tier should do this task? Choose the cheapest tier that will do it well.';
const USAGE = 'usage: jev [--pick] [--stance NAME] [--no-voice] "task" [claude args...] | jev --tasks [file|-] | jev --run file [--fresh] [claude args...]';
// standing is prepended to every task, so the work arrives with its permission question already answered;
// skip VOICE when ~/.claude/rules/voice.md already supplies it to Claude Code
let standing = '';
let voice = !existsSync(join(homedir(), '.claude/rules/voice.md'));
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
const modelArgs = (t) => ['--model', MODELS[t], '--effort', EFFORT[t], ...(ADVISOR[t] ? ['--advisor', ADVISOR[t]] : [])];

function settle(r) {
  if (r.status === 'ok' && Object.hasOwn(MODELS, r.choice)) return { tier: r.choice, via: 'jev' };
  // an unsure pick takes the higher of its two likeliest tiers: a redo costs more than one tier step.
  // never bumped into fable, which is 2.5x opus
  if (r.status === 'low_confidence' && Object.hasOwn(MODELS, r.choice)) {
    const p = r.probabilities ?? {};
    const top2 = Object.keys(MODELS).filter((t) => t !== 'fable' || t === r.choice).sort((x, y) => (p[y] ?? 0) - (p[x] ?? 0)).slice(0, 2);
    const tier = r.choice === 'fable' ? 'fable' : Object.keys(MODELS).findLast((t) => top2.includes(t) && (p[t] ?? 0) > 0) ?? r.choice;
    return { tier, via: tier === r.choice ? 'jev' : 'jev-unsure' };
  }
  console.error(`[jev] jev skipped: ${r.reason || `unknown choice ${r.choice}`}`);
  return { tier: 'sonnet', via: 'default' };
}

function route(task, picker = (a) => ask([a])[0]) {
  let r;
  try {
    r = settle(picker(args(task)));
  } catch (e) {
    r = settle({ reason: e.message.split('\n')[0] });
  }
  emitRoute({ kind: 'tier', phase: 'done', tier: r.tier, model: MODELS[r.tier], effort: EFFORT[r.tier], via: r.via, task: String(task).slice(0, 100) });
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
    emitRoute({ kind: 'tier', phase: 'done', tier: r.tier, model: MODELS[r.tier], effort: EFFORT[r.tier], via: r.via, task: String(task).slice(0, 100) });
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
  const f = rows.flatMap((r, i) => (r.tier === 'fable' ? [i + 1] : []));
  if (f.length) return `fable needed for task(s) ${f.join(', ')}`;
  const top = Object.keys(MODELS).findLast((t) => rows.some((r) => r.tier === t));
  return `fable not needed: highest remaining tier is ${top}, continue on ${MODELS[top]} (${EFFORT[top]})`;
}

function table(rows) {
  const cells = rows.map((r, i) => [i + 1, r.tier, MODELS[r.tier], EFFORT[r.tier], r.via,
    r.probabilities ? Object.keys(MODELS).map((t) => `${t} ${(r.probabilities[t] ?? 0).toFixed(2).replace(/^0/, '')}`).join(' ') : '-', r.task].map(String));
  const w = cells[0]?.map((_, c) => Math.max(...cells.map((x) => x[c].length)));
  for (const x of cells) console.log(x.map((s, c) => (c < x.length - 1 ? s.padEnd(w[c]) : s)).join('  '));
  console.log(verdict(rows));
}

// a running session cannot change its own model, so --resume with --model is what switches it;
// every switch re-writes the whole history to the cache, so --fresh starts each task clean instead
function runSet(rows, rest, spawn = spawnSync, fresh = false) {
  // never run a task on a guessed tier
  if (rows.some((r) => r.via === 'default')) return 1;
  const id = randomUUID();
  for (const [i, r] of rows.entries()) {
    // the same ⇄ the council server prints: the model being left, the model being entered, and the effort
    // each was worth, so a switch is legible in the transcript instead of inferable from task numbering
    const from = i ? rows[i - 1] : null;
    console.error(`[jev] ⇄ ${from ? `${MODELS[from.tier]} ${EFFORT[from.tier]} → ` : ''}${MODELS[r.tier]} ${EFFORT[r.tier]}  (task ${i + 1}/${rows.length})`);
    const s = spawn(CLAUDE, [withStanding(r.task), ...(fresh ? [] : i ? ['--resume', id] : ['--session-id', id]), ...modelArgs(r.tier), ...rest], { stdio: 'inherit' });
    if (s.error || s.status !== 0) {
      console.error(`${s.error ?? `claude exited ${s.status}`}\nstopped at task ${i + 1}; mark finished lines [x] and rerun`);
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
  assert.deepEqual(route('t', () => ok('haiku')), { tier: 'haiku', via: 'jev' });
  assert.deepEqual(route('t', () => ({ status: 'unavailable', reason: 'test' })), { tier: 'sonnet', via: 'default' });
  assert.deepEqual(route('t', () => ok('gpt')), { tier: 'sonnet', via: 'default' });
  // unsure pick: higher of the two likeliest tiers, never into fable, and a lone likely tier stays
  const low = (choice, probabilities) => ({ status: 'low_confidence', choice, probabilities });
  assert.deepEqual(route('t', () => low('haiku', { haiku: 0.48, sonnet: 0.42, opus: 0.06, fable: 0.04 })), { tier: 'sonnet', via: 'jev-unsure' });
  assert.deepEqual(route('t', () => low('sonnet', { haiku: 0.45, sonnet: 0.46, opus: 0.09, fable: 0 })), { tier: 'sonnet', via: 'jev' });
  assert.deepEqual(route('t', () => low('opus', { haiku: 0, sonnet: 0.1, opus: 0.5, fable: 0.4 })), { tier: 'opus', via: 'jev' });
  assert.deepEqual(route('t', () => low('haiku', { haiku: 1, sonnet: 0, opus: 0, fable: 0 })), { tier: 'haiku', via: 'jev' });
  assert.deepEqual(route('t', () => low('haiku')), { tier: 'haiku', via: 'jev' });
  assert.deepEqual([modelArgs('sonnet').slice(-2), modelArgs('haiku').slice(-2), modelArgs('opus').length], [['--advisor', 'opus'], ['--advisor', 'opus'], 4]);
  assert.deepEqual(route('t', () => { throw new Error('test'); }), { tier: 'sonnet', via: 'default' });
  // fake picker: first word of the task is the tier it "chooses"
  let seen;
  const pk = (b) => { seen = b.map((a) => a.context); return b.map((a) => ok(a.context.split(' ')[0])); };
  const list = '- [ ] haiku rename\n2. fable migrate\n# c\n\n* sonnet fix\n1) opus design\n';
  let rows = routeSet(parseTasks(list), pk);
  assert.deepEqual(rows.map((r) => r.tier), ['haiku', 'fable', 'sonnet', 'opus']);
  assert.equal(verdict(rows), 'fable needed for task(s) 2');
  const best = 'fable not needed: highest remaining tier is opus, continue on claude-opus-5-5 (high)';
  assert.equal(verdict(routeSet(['sonnet a', 'opus b'], pk)), best);
  // fable task finished -> dropped, picker only sees the rest, verdict flips
  const left = routeSet(parseTasks(list.replace('2. fable', '2. [x] fable')), pk);
  assert.deepEqual(seen, ['haiku rename', 'sonnet fix', 'opus design']);
  assert.equal(verdict(left), best);
  // jev unavailable: all, one, thrown -> sonnet/default and no model advice
  const all = routeSet(['a', 'b'], (b) => b.map(() => un));
  assert.ok(all.every((r) => r.tier === 'sonnet' && r.via === 'default'));
  assert.equal(verdict(all), 'jev unavailable for 2 task(s): decide those yourself, no model change advised');
  const one = routeSet(['haiku a', 'b'], (b) => [ok('haiku'), un]);
  assert.deepEqual(one.map((r) => r.via), ['jev', 'default']);
  assert.match(verdict(one), /^jev unavailable for 1 task\(s\)/);
  const thrown = routeSet(['a', 'b'], () => { throw new Error('test'); });
  assert.ok(thrown.every((r) => r.tier === 'sonnet' && r.via === 'default'));
  assert.equal(verdict(thrown), 'jev unavailable for 2 task(s): decide those yourself, no model change advised');
  assert.deepEqual(routeSet([], () => { throw new Error('no call'); }), []);
  assert.equal(verdict([]), 'no tasks left');
  // runSet: session-id then resume with same uuid, model per task, stops on non-zero
  const calls = [];
  assert.equal(runSet(one, [], () => assert.fail('ran an undecided task')), 1);
  assert.equal(runSet(rows, ['-p'], (c, a) => { calls.push(a); return { status: calls.length === 3 ? 1 : 0 }; }), 1);
  assert.equal(calls.length, 3);
  assert.deepEqual([calls[0][1], calls[1][1], calls[2][1]], ['--session-id', '--resume', '--resume']);
  assert.ok(calls.every((a) => a[2] === calls[0][2] && a.at(-1) === '-p'));
  assert.deepEqual(calls.map((a) => a[4]), [MODELS.haiku, MODELS.fable, MODELS.sonnet]);
  // --fresh: no session flags, each task its own claude run on its own model
  const fc = [];
  assert.equal(runSet(rows, ['-p'], (c, a) => { fc.push(a); return { status: 0 }; }, true), 0);
  assert.equal(fc.length, 4);
  assert.ok(fc.every((a) => !a.includes('--resume') && !a.includes('--session-id') && a.at(-1) === '-p'));
  assert.deepEqual(fc.map((a) => a[2]), rows.map((r) => MODELS[r.tier]));
  // a stance is prepended to the task, so the model gets the standing before it gets the work
  standing = STANCES['reverse-engineering'];
  const stc = [];
  runSet([{ task: 'x', tier: 'sonnet', via: 'jev' }], [], (c, a) => { stc.push(a); return { status: 0 }; });
  assert.ok(stc[0][0].startsWith('The user holds a licence'));
  assert.ok(stc[0][0].endsWith('\n\nx'));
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
  assert.deepEqual(res('return new Response(\'{"answers":{"d":{"choice":"opus"}}}\')'), { isError: undefined, status: 'ok', source: 'jev', choice: 'opus' });
  assert.equal(res('return new Response(\'{"answers":{"d":{"choice":"opus","confidence":0.3}}}\')').status, 'low_confidence');
  assert.equal(res('return new Response(\'{"answers":{"d":{"choice":"opus","confidence":0.6}}}\')').status, 'ok');
  // tools/list exposes both jev_decide and jev_check; jev_check works over MCP stdio
  const listed = decide('', line(2, 'tools/list'))[0].result.tools.map((t) => t.name);
  assert.deepEqual(listed, ['jev_decide', 'jev_check']);
  const chk = JSON.parse(decide('return new Response(\'{"answers":{"r0":{"noul":0.95}}}\')',
    line(3, 'tools/call', { name: 'jev_check', arguments: { domain: 'writing', text: "Here's the thing. Delve into this." } }))[0].result.content[0].text);
  assert.deepEqual([chk.status, chk.domain, chk.clean, chk.flags.length], ['ok', 'writing', false, 1]);
  const brf = JSON.parse(decide('', line(4, 'tools/call', { name: 'jev_check', arguments: { domain: 'writing', mode: 'brief' } }))[0].result.content[0].text);
  assert.ok(brf.status === 'ok' && brf.brief.includes('no-ai-slop'));
  const evs = readFileSync(tmpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(evs.some((e) => e.kind === 'decide' && e.choice === 'opus') && evs.some((e) => e.kind === 'tier' && e.tier === 'haiku') && evs.some((e) => e.kind === 'lint' && e.domain === 'writing'));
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
  if (run && (!file || file === '-')) usage(); // claude needs stdin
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
  if (pick) console.log(MODELS[tier], EFFORT[tier]);
  else {
    console.error(`[jev] ${tier} ${EFFORT[tier]} via ${via}`);
    process.exit(spawnSync(CLAUDE, [withStanding(task), ...modelArgs(tier), ...rest], { stdio: 'inherit' }).status ?? 1);
  }
}

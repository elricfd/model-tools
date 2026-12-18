#!/usr/bin/env node
// Claude Code hook on two events: PostToolUse (Edit|Write|MultiEdit) notes the edited file for its session,
// and Stop checks every noted file, sending Claude back (exit 2, stderr) while one fails
// checks: `node --check`, then `node <file> --selftest` for a file inside the session folder that takes that flag
// the selftest runs code Claude just wrote without a permission prompt, which is why it stays inside the session folder
// skipped: .js (jsx in a .js file fails node --check), json (jsonc fails JSON.parse), py, rs, sh, add when one of them bites
// node gate.mjs --selftest
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTING_LOG } from './usage.mjs';

const DIR = join(dirname(ROUTING_LOG), 'gate');
// a check Claude cannot get to pass must not hold the session for good
const CAP = 3;
const CHECKED = new Set(['.mjs', '.cjs']);
const TAKES_SELFTEST = /(===\s*|includes\()['"]--selftest['"]/;
const note = (dir, session) => join(dir, `${String(session).replace(/[^\w-]/g, '_')}.txt`);

// one appended line per edit, so parallel subagents never rewrite each other's notes
export function record(dir, session, file) {
  if (!CHECKED.has(extname(file).toLowerCase())) return;
  mkdirSync(dir, { recursive: true });
  appendFileSync(note(dir, session), `${file}\n`);
}

const node = (args, cwd) => {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120000 });
  return r.status === 0 ? '' : (r.error?.message ?? ((r.stderr || r.stdout).trim().split('\n').slice(-8).join('\n') || `exit ${r.status}`));
};

// -> what failed, or '' when the file passes or has no check
export function check(file, cwd) {
  if (!existsSync(file)) return '';
  const syntax = node(['--check', file]);
  if (syntax) return syntax;
  const rel = cwd ? relative(cwd, file) : '..';
  if (rel.startsWith('..') || isAbsolute(rel) || !TAKES_SELFTEST.test(readFileSync(file, 'utf8'))) return '';
  const run = node([file, '--selftest'], cwd);
  return run && `--selftest: ${run}`;
}

// -> { code, text }: 0 lets Claude stop (text, when there is any, is a warning for the person), 2 sends it back with text
export function stop(dir, session, cwd, now = Date.now()) {
  const f = note(dir, session);
  let ls;
  try { ls = readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return { code: 0, text: '' }; }
  // notes of sessions that ended without a passing stop
  for (const n of readdirSync(dir)) { try { if (now - statSync(join(dir, n)).mtimeMs > 2 * 86400000) rmSync(join(dir, n)); } catch {} }
  const rounds = ls.filter((l) => l === '#').length;
  const fails = [...new Set(ls.filter((l) => l !== '#'))].map((p) => [p, check(p, cwd)]).filter(([, why]) => why);
  if (!fails.length || rounds >= CAP) {
    rmSync(f, { force: true });
    return { code: 0, text: fails.length ? `Stop gate let Claude finish after ${CAP} rounds with checks still failing: ${fails.map(([p]) => p).join(', ')}` : '' };
  }
  appendFileSync(f, '#\n');
  return { code: 2, text: [
    `Stop gate: ${fails.length} edited file${fails.length > 1 ? 's fail their' : ' fails its'} check (round ${rounds + 1} of ${CAP}):`,
    ...fails.map(([p, why]) => `- ${p}: ${why}`),
    'Fix the cause, then finish again. Where a failure does not come from your change, leave the file and say why in one line.',
  ].join('\n') };
}

function selftest() {
  const tmp = mkdtempSync(join(tmpdir(), 'gate-'));
  try {
    const dir = join(tmp, 'state'), put = (n, t) => { const f = join(tmp, n); writeFileSync(f, t); return f; };
    const good = put('good.mjs', 'export const a = 1;\n'), bad = put('bad.mjs', 'export const a = ;\n');
    const pass = put('pass.mjs', "if (process.argv[2] === '--selftest') process.exit(0);\n");
    const fail = put('fail.cjs', "if (process.argv.includes('--selftest')) { console.error('boom'); process.exit(1); }\n");
    assert.equal(check(good, tmp), '');
    assert.match(check(bad, tmp), /SyntaxError/);
    assert.equal(check(pass, tmp), '');
    assert.match(check(fail, tmp), /^--selftest: boom$/);
    // outside the session folder only the syntax check runs
    assert.equal(check(fail, join(tmp, 'elsewhere')), '');
    assert.equal(check(fail, undefined), '');
    assert.equal(check(join(tmp, 'gone.mjs'), tmp), '');
    // a mention of the flag is not a selftest: only a comparison against argv counts
    assert.ok(!TAKES_SELFTEST.test("spawnSync(node, [file, '--selftest'])") && TAKES_SELFTEST.test('if (k === "--selftest") t();'));
    assert.deepEqual(stop(dir, 's', tmp), { code: 0, text: '' });
    record(dir, 's', put('notes.py', 'x ='));
    assert.ok(!existsSync(note(dir, 's')));
    record(dir, 's', good); record(dir, 's', bad); record(dir, 's', bad);
    let r = stop(dir, 's', tmp);
    assert.equal(r.code, 2);
    assert.match(r.text, /^Stop gate: 1 edited file fails its check \(round 1 of 3\):\n- .*bad\.mjs: [\s\S]*SyntaxError/);
    assert.equal(r.text.split('bad.mjs: ').length, 2);
    // fixed: the stop passes and the note is gone, so the next stop checks nothing
    writeFileSync(bad, 'export const a = 2;\n');
    record(dir, 's', bad);
    assert.deepEqual(stop(dir, 's', tmp), { code: 0, text: '' });
    assert.ok(!existsSync(note(dir, 's')));
    // never fixed: sent back CAP times, then let through with a warning; another session's notes are untouched
    record(dir, 's2', fail); record(dir, 'other/..\\x', good);
    for (let n = 1; n <= CAP; n++) assert.match(stop(dir, 's2', tmp).text, new RegExp(`round ${n} of ${CAP}`));
    r = stop(dir, 's2', tmp);
    assert.equal(r.code, 0);
    assert.match(r.text, /after 3 rounds .*fail\.cjs$/);
    assert.deepEqual(readdirSync(dir), ['other____x.txt']);
    // a note left by a session that never stopped cleanly is dropped two days on
    record(dir, 's3', good);
    stop(dir, 's3', tmp, Date.now() + 3 * 86400000);
    assert.deepEqual(readdirSync(dir), []);
    // as a hook: a stop that names its files checks them, for a host with no hook per edit
    const hook = (files) => spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'h', cwd: tmp, files }), encoding: 'utf8', env: { ...process.env, JEV_ROUTING_LOG: join(tmp, 'log', 'routing.jsonl') } });
    writeFileSync(bad, 'export const a = ;\n');
    const sent = hook([good, bad]);
    assert.equal(sent.status, 2);
    assert.match(sent.stderr, /1 edited file fails its check \(round 1 of 3\):\n- .*bad\.mjs/);
    writeFileSync(bad, 'export const a = 2;\n');
    assert.deepEqual([hook([bad]).status, existsSync(join(tmp, 'log', 'gate', 'h.txt'))], [0, false]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  console.log('gate selftest ok');
}

async function hook() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let i;
  try { i = JSON.parse(raw); } catch { return; }
  if (!i?.session_id) return;
  if (i.hook_event_name === 'PostToolUse') { if (i.tool_input?.file_path) record(DIR, i.session_id, i.tool_input.file_path); return; }
  if (i.hook_event_name !== 'Stop') return;
  // a host with no hook per edit (codeg, for agents other than Claude) names the turn's edited files with the stop
  for (const f of Array.isArray(i.files) ? i.files : []) record(DIR, i.session_id, String(f));
  const r = stop(DIR, i.session_id, i.cwd);
  if (r.code) { process.stderr.write(r.text + '\n'); process.exitCode = r.code; }
  else if (r.text) process.stdout.write(JSON.stringify({ systemMessage: r.text }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await (process.argv[2] === '--selftest' ? selftest() : hook());

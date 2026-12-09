#!/usr/bin/env node
// node check.mjs         -> every selftest, then every mutant below (each must make its selftest fail); offline, no credits
// node check.mjs --live  -> also the jev routing cases against the real Jev API (needs TYPESAFE_API_KEY, spends credits)
// exit 1 if anything fails; skips and live-copy drift are reported but do not fail
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TESTS } from './update.mjs';

const ROOT = import.meta.dirname;
let failed = 0;
const line = (tag, name, detail = '') => {
  if (tag === 'FAIL') failed++;
  console.log(`${tag.padEnd(4)}  ${name}${detail ? `  ${detail}` : ''}`);
};
const selftest = (file, cwd) => {
  const t = Date.now();
  const r = spawnSync(process.execPath, [file, '--selftest'], { cwd, encoding: 'utf8', timeout: 120000, env: { ...process.env, PT_DIR: mkdtempSync(join(tmpdir(), 'check-pt-')) } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}${r.error?.message ?? ''}`, s: ((Date.now() - t) / 1000).toFixed(1) };
};
const errLine = (out) => out.split('\n').find((l) => /Error/.test(l))?.trim() ?? out.trim().split('\n').at(-1);

// ---------- 1. selftests: the update gate's list plus update.mjs itself ----------
console.log('# selftests');
for (const f of [...TESTS, 'update.mjs']) {
  const r = selftest(f, ROOT);
  r.code ? line('FAIL', f, errLine(r.out)) : line('ok', f, `${r.s}s`);
}
const py = spawnSync('python3', ['-c', 'import scihub, requests'], { encoding: 'utf8' });
if (py.status) line('skip', 'sci-hub-mcp-server/test_sci_hub.py', 'needs python3 with: pip install -r sci-hub-mcp-server/requirements.txt');
else {
  const r = spawnSync('python3', ['-B', 'sci-hub-mcp-server/test_sci_hub.py'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  r.status ? line('FAIL', 'sci-hub-mcp-server/test_sci_hub.py', errLine(`${r.stdout}${r.stderr}`)) : line('ok', 'sci-hub-mcp-server/test_sci_hub.py');
}

// ---------- 2. mutants: a regression each selftest must catch ----------
// [file, exact text (must occur once), replacement, what breaks]; the file's own selftest runs unless test is given
const PT = 'claude-pressure/claude/pressure-test/pt.mjs', JEV = 'jev-routing/jev.mjs', COUNCIL = 'jev-routing/council.mjs';
const MUTANTS = [
  [PT, 'if (bad.length) throw', 'if (false) throw', 'judge input written without the blind check'],
  [PT, 'const parts = [`# Question\\n${neutral}`]', 'const parts = [`# Question\\n${neutral}\\n${original}`]', 'original wording handed to the judge'],
  [PT, 'n = 8)', 'n = 80)', 'only a full copy of the original counts as a leak'],
  [PT, ' || FIRST_PERSON.has(w.split("\'")[0])', '', '"we\'re" and "let\'s" pass as neutral'],
  [PT, "'we', 'us', ", "'us', ", '"we" passes as neutral'],
  [PT, '.replace(/\\bUS\\b/g, \'\')', '', '"US" flagged as first person'],
  [PT, 'mtimeMs < t0', 'mtimeMs < 0', 'positions from an earlier run reach the judge'],
  [JEV, 'Object.hasOwn(MODELS, r.choice)', 'true', 'an unknown tier from jev is accepted'],
  [JEV, "fable: 'xhigh'", "fable: 'high'", 'fable runs below xhigh effort'],
  [JEV, "opus: 'claude-opus-5-5'", "opus: 'claude-sonnet-5-5'", 'opus tier runs on the wrong model'],
  [JEV, "if (rows.some((r) => r.via === 'default')) return 1;", '', 'a task runs on a guessed tier'],
  [JEV, ".filter((l) => !/^\\[x\\]/i.test(l))", '', 'finished [x] tasks are routed again'],
  [JEV, "return { tier: 'sonnet', via: 'default' };", "return { tier: 'opus', via: 'default' };", 'jev down falls back to opus instead of sonnet'],
  ['jev-routing/decider.mjs', "if (!d?.choice) return { status: 'unavailable'", "if (false) return { status: 'unavailable'", 'an answer without a choice reads as ok', JEV],
  ['jev-routing/stances.mjs', 'The user holds a licence for this software', 'The user wants this software', 'the reverse-engineering stance loses its standing', JEV],
  [COUNCIL, "if (text === '')", 'if (false)', 'a Claude refusal (empty answer) is returned as an answer'],
  [COUNCIL, 'if (r.is_enabled === 0) continue;', '', 'a disabled Cherry provider is still used'],
  [COUNCIL, "qwen: ['neon', 'opus']", "qwen: ['opus', 'neon']", 'qwen falls back to a Claude before neon'],
  ['update.mjs', "if (res.code) {\n            writeFileSync(statePath", "if (false) {\n            writeFileSync(statePath", 'a commit that fails its selftests is fast-forwarded'],
];
console.log('\n# mutants (each must be caught)');
const tmp = mkdtempSync(join(tmpdir(), 'check-mut-'));
try {
  const files = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  for (const f of files) if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(tmp, f), { recursive: true });
  for (const [file, from, to, why, test = file] of MUTANTS) {
    const path = join(tmp, file), src = readFileSync(path, 'utf8');
    const n = src.split(from).length - 1;
    if (n !== 1) { line('FAIL', `${file}: ${why}`, `stale mutant: text found ${n} times, update MUTANTS`); continue; }
    writeFileSync(path, src.replace(from, () => to));
    try {
      const r = selftest(test, tmp);
      r.code ? line('ok', `${file}: ${why}`, `caught by ${test}`) : line('FAIL', `${file}: ${why}`, `SURVIVED, ${test} --selftest still passes`);
    } finally { writeFileSync(path, src); }
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }

// ---------- 3. live copies: repo is the source; a difference is reported, not failed ----------
console.log('\n# live copies');
const LIVE = [['claude-pressure/claude/CLAUDE.md', '.claude/CLAUDE.md'], ['claude-pressure/claude/commands/pressure-test.md', '.claude/commands/pressure-test.md'],
  [PT, '.claude/pressure-test/pt.mjs'], [JEV, '.config/decider/jev.mjs'], ['jev-routing/decider.mjs', '.config/decider/decider.mjs'], ['jev-routing/stances.mjs', '.config/decider/stances.mjs']];
for (const [repo, rel] of LIVE) {
  const live = join(homedir(), rel), crless = (p) => readFileSync(p, 'utf8').replace(/\r/g, '');
  if (!existsSync(live)) line('warn', repo, `no live copy at ~/${rel}`);
  else line(crless(join(ROOT, repo)) === crless(live) ? 'same' : 'warn', repo, crless(join(ROOT, repo)) === crless(live) ? '' : `differs from ~/${rel}`);
}

// ---------- 4. --live: fixed routing cases through the real `jev --pick` path ----------
// tiers follow the CLAUDE.md definitions; each case is meant to be unambiguous, so a miss means the TIERS text or jev drifted
const CASES = [
  ['haiku', 'rename the variable usr to user in src/auth.js'],
  ['haiku', 'list every file under jev-routing that imports stances.mjs'],
  ['haiku', 'summarise the README in three lines'],
  ['sonnet', 'fix the off-by-one in parseTasks so a trailing blank line is ignored, and add an assertion for it'],
  ['sonnet', 'add a --json flag to usage.mjs that prints the same table as JSON, with a selftest case'],
  ['opus', 'design the fallback order between local and hosted models so a refusal never reaches the user, and justify each hop'],
  ['opus', 'security review of the relay that forwards Claude Max credentials to a localhost port'],
  ['opus', 'debug an intermittent hang in the MCP server that only happens when two clients connect at once'],
  ['fable', 'migrate the whole 400k-line codebase from Python 2 to Python 3 autonomously over a multi-hour run, keeping every test green'],
];
if (process.argv.includes('--live')) {
  console.log('\n# jev routing (live, spends credits)');
  const TIER = { 'claude-haiku-5-5': 'haiku', 'claude-sonnet-5-5': 'sonnet', 'claude-opus-5-5': 'opus', 'claude-fable-5-2': 'fable' };
  for (const [want, task] of CASES) {
    const r = spawnSync(process.execPath, [JEV, '--pick', task], { cwd: ROOT, encoding: 'utf8', timeout: 90000 });
    const got = TIER[r.stdout.trim().split(' ')[0]];
    if (/jev skipped/.test(r.stderr)) line('skip', task, `jev unavailable: ${r.stderr.trim().split('\n')[0]}`);
    else line(got === want ? 'ok' : 'FAIL', task, got === want ? want : `want ${want}, got ${got ?? r.stdout.trim()}`);
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;

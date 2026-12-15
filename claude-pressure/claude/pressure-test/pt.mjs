#!/usr/bin/env node
// pressure-test helper. run files live in ~/.claude/pressure-test/last/
// node pt.mjs judge      -> builds judge.txt from neutral + positions only, fails if original wording leaked
// node pt.mjs --selftest -> dry run on a sample decision
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, mkdtempSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import assert from 'node:assert';

const DIR = process.env.PT_DIR || join(homedir(), '.claude/pressure-test/last');
const POSITIONS = ['advocate', 'skeptic', 'gaps'];
const read = (f, dir = DIR) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim() : '');

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
const FIRST_PERSON = new Set(['i', "i'm", "i'd", "i've", "i'll", 'me', 'my', 'mine', 'myself', 'we', 'our', 'ours', 'us']);

// any 8-word run of the original that survives into text counts as leaked wording (shorter original: whole run; under 4 words is too generic, unchecked).
// shortcut: exact shingles miss paraphrase that keeps the slant; the blind judge prompt is the real guard
function leaks(original, neutral, text, n = 8) {
  const o = words(original), t = ` ${words(text).join(' ')} `, found = [], w = Math.min(n, o.length);
  for (let i = 0; o.length >= 4 && i + w <= o.length; i++) {
    const run = o.slice(i, i + w).join(' ');
    if (t.includes(` ${run} `) && !found.includes(run)) found.push(run);
  }
  const fp = [...new Set(words(neutral.replace(/\bUS\b/g, '')).filter((w) => FIRST_PERSON.has(w)))];
  return [...found.map((r) => `original wording: "${r}"`), ...fp.map((w) => `first person in neutral question: "${w}"`)];
}

function buildJudge(dir = DIR) {
  const neutral = read('neutral.txt', dir), original = read('original.txt', dir);
  if (!neutral) throw new Error(`missing ${join(dir, 'neutral.txt')}`);
  if (!original) throw new Error(`missing ${join(dir, 'original.txt')}`);
  const parts = [`# Question\n${neutral}`], t0 = statSync(join(dir, 'neutral.txt')).mtimeMs;
  for (const p of POSITIONS) {
    const text = read(`${p}.txt`, dir);
    if (!text) continue;
    // older than neutral = earlier run
    if (statSync(join(dir, `${p}.txt`)).mtimeMs < t0) throw new Error(`stale position from an earlier run: ${p}; rerun step 2`);
    parts.push(`# Position: ${p}\n${text}`);
  }
  const judge = parts.join('\n\n') + '\n';
  const bad = leaks(original, neutral, judge);
  if (bad.length) throw new Error(`judge input not blind:\n- ${bad.join('\n- ')}`);
  writeFileSync(join(dir, 'judge.txt'), judge);
  return judge;
}

function selftest() {
  const original = "I already spent two weeks on my custom ORM and I think it's way cleaner than Prisma, so I'd like to keep it for the billing service, right?";
  const neutral = 'For a billing service, should the team keep a custom two-week-old ORM or switch to Prisma? Constraint: billing data must stay consistent.';
  assert.deepEqual(leaks(original, neutral, neutral + '\nadvocate: keep it.'), []);
  assert.match(leaks(original, 'Should I keep my ORM?', '').join(), /first person/);
  assert.match(leaks(original, neutral, original).join(), /original wording/);
  // short originals: whole run checked, under 4 words skipped
  assert.match(leaks('keep my custom orm now', 'x', 'we say keep my custom orm now ok').join(), /original wording/);
  assert.deepEqual(leaks('keep it', 'x', 'keep it'), []);
  // "US" is a country, "us" is first person
  assert.deepEqual(leaks(original, 'Should the US keep it?', ''), []);
  assert.match(leaks(original, 'Should us keep it?', '').join(), /"us"/);
  // judge dir checks: missing original, stale positions (equal mtime is fresh)
  const d = mkdtempSync(join(tmpdir(), 'pt-'));
  try {
    const put = (f, t = 'x', age = 0) => { const p = join(d, f); writeFileSync(p, t); utimesSync(p, 1e6 - age, 1e6 - age); };
    put('neutral.txt', neutral);
    assert.throws(() => buildJudge(d), /missing .*original\.txt/);
    put('original.txt', original); put('advocate.txt', 'keep it');
    assert.match(buildJudge(d), /Position: advocate/);
    put('skeptic.txt', 'old', 10);
    assert.throws(() => buildJudge(d), /stale position from an earlier run: skeptic/);
    // file left by older version with local skeptic model is ignored
    put('skeptic.txt', 'new'); put('qwen.txt', 'leftover');
    assert.doesNotMatch(buildJudge(d), /leftover/);
  } finally { rmSync(d, { recursive: true, force: true }); }
  console.log('ok: neutral question passes, leaked wording and first person are caught');
}

const cmd = process.argv[2];
mkdirSync(DIR, { recursive: true });
if (cmd === 'judge') {
  try { buildJudge(); console.log(`blind check passed; judge input: ${join(DIR, 'judge.txt')}`); }
  catch (e) { console.error(e.message); process.exit(1); }
} else if (cmd === '--selftest') selftest();
else { console.error('usage: pt.mjs judge | --selftest'); process.exit(2); }

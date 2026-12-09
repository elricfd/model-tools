#!/usr/bin/env node
// pressure-test helper. run files live in ~/.claude/pressure-test/last/
// node pt.mjs qwen       -> qwen (ollama) skeptic on neutral.txt, writes qwen.txt
// node pt.mjs judge      -> builds judge.txt from neutral + positions only, fails if original wording leaked
// node pt.mjs --selftest -> dry run on a sample decision
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, mkdtempSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import assert from 'node:assert';

const DIR = process.env.PT_DIR || join(homedir(), '.claude/pressure-test/last');
const QWEN = { url: 'http://127.0.0.1:11434/api/chat', model: 'hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:RVN-IQ4_XS' };
const POSITIONS = ['advocate', 'skeptic', 'gaps', 'qwen'];
const read = (f, dir = DIR) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim() : '');

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
// matched on the whole word or the part before an apostrophe, so "we're", "i'd" and "let's" count
const FIRST_PERSON = new Set(['i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'ours', 'ourselves', "let's"]);

// any 8-word run of the original that survives into text counts as leaked wording (shorter original: whole run; under 4 words is too generic, unchecked).
// ponytail: exact shingles miss paraphrase that keeps the slant; the blind judge prompt is the real guard
function leaks(original, neutral, text, n = 8) {
  const o = words(original), t = ` ${words(text).join(' ')} `, found = [], w = Math.min(n, o.length);
  for (let i = 0; o.length >= 4 && i + w <= o.length; i++) {
    const run = o.slice(i, i + w).join(' ');
    if (t.includes(` ${run} `) && !found.includes(run)) found.push(run);
  }
  const fp = [...new Set(words(neutral.replace(/\bUS\b/g, '')).filter((w) => FIRST_PERSON.has(w) || FIRST_PERSON.has(w.split("'")[0])))];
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
    if (statSync(join(dir, `${p}.txt`)).mtimeMs < t0) { // older than neutral = earlier run
      if (p !== 'qwen') throw new Error(`stale position from an earlier run: ${p}; rerun step 2`);
      console.log('skipping stale qwen.txt (earlier run)'); // ollama may be down this time
      continue;
    }
    parts.push(`# Position: ${p}${p === 'qwen' ? ' (second skeptic, different model family)' : ''}\n${text}`);
  }
  const judge = parts.join('\n\n') + '\n';
  const bad = leaks(original, neutral, judge);
  if (bad.length) throw new Error(`judge input not blind:\n- ${bad.join('\n- ')}`);
  writeFileSync(join(dir, 'judge.txt'), judge);
  return judge;
}

async function qwen() {
  const neutral = read('neutral.txt');
  try {
    const res = await fetch(QWEN.url, {
      method: 'POST',
      body: JSON.stringify({
        model: QWEN.model, stream: false, think: false,
        messages: [{ role: 'user', content: `Decision: ${neutral}\n\nYou are the skeptic. Under 200 words: the strongest case against, the most likely failure mode, and the simplest alternative that works.` }],
      }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const text = (await res.json()).message.content.trim();
    writeFileSync(join(DIR, 'qwen.txt'), text);
    console.log(text);
  } catch (e) {
    console.log(`qwen unreachable (${e.message}); continue without it`); // start the Ollama app to enable
  }
}

function selftest() {
  const original = "I already spent two weeks on my custom ORM and I think it's way cleaner than Prisma, so I'd like to keep it for the billing service, right?";
  const neutral = 'For a billing service, should the team keep a custom two-week-old ORM or switch to Prisma? Constraint: billing data must stay consistent.';
  assert.deepEqual(leaks(original, neutral, neutral + '\nadvocate: keep it.'), []);
  assert.match(leaks(original, 'Should I keep my ORM?', '').join(), /first person/);
  assert.match(leaks(original, neutral, original).join(), /original wording/);
  // one 8-word excerpt inside other text is enough; 7 words is under the bar
  assert.match(leaks(original, neutral, 'skeptic: they spent two weeks, on my custom ORM, and so').join(), /"spent two weeks on my custom orm and"/);
  assert.deepEqual(leaks(original, neutral, 'spent two weeks on my custom orm'), []);
  // contractions and plural first person, straight or curly apostrophe
  for (const q of ["We're keeping the ORM?", 'We’re keeping it?', "Let's keep it?", 'Should ourselves keep it?', "I'd keep it?"]) assert.match(leaks(original, q, '').join(), /first person/, q);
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
    put('skeptic.txt', 'new'); put('qwen.txt', 'oldqwen', 10);
    assert.doesNotMatch(buildJudge(d), /oldqwen/);
    // the judge file is built from neutral + positions only, and a position quoting the original blocks it
    const judge = buildJudge(d);
    assert.ok(judge.startsWith(`# Question\n${neutral}`) && !judge.includes(original));
    rmSync(join(d, 'judge.txt'));
    put('gaps.txt', `as they said: ${original}`);
    assert.throws(() => buildJudge(d), /not blind[\s\S]*original wording/);
    assert.ok(!existsSync(join(d, 'judge.txt')), 'a leaked judge input must not be written');
  } finally { rmSync(d, { recursive: true, force: true }); }
  console.log('ok: neutral question passes, leaked wording and first person are caught');
}

const cmd = process.argv[2];
mkdirSync(DIR, { recursive: true });
if (cmd === 'qwen') await qwen();
else if (cmd === 'judge') {
  try { buildJudge(); console.log(`blind check passed; judge input: ${join(DIR, 'judge.txt')}`); }
  catch (e) { console.error(e.message); process.exit(1); }
} else if (cmd === '--selftest') selftest();
else { console.error('usage: pt.mjs qwen | judge | --selftest'); process.exit(2); }

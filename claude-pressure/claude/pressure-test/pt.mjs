#!/usr/bin/env node
// pressure-test helper. run files live in ~/.claude/pressure-test/last/
// node pt.mjs qwen       -> qwen (ollama) skeptic on neutral.txt, writes qwen.txt
// node pt.mjs judge      -> builds judge.txt from neutral + positions only, fails if original wording leaked
// node pt.mjs --selftest -> dry run on a sample decision
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import assert from 'node:assert';

const DIR = process.env.PT_DIR || join(homedir(), '.claude/pressure-test/last');
const QWEN = { url: 'http://127.0.0.1:11434/api/chat', model: 'hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:RVN-IQ4_XS' };
const POSITIONS = ['advocate', 'skeptic', 'gaps', 'qwen'];
const read = (f) => (existsSync(join(DIR, f)) ? readFileSync(join(DIR, f), 'utf8').trim() : '');

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
const FIRST_PERSON = new Set(['i', "i'm", "i'd", "i've", "i'll", 'me', 'my', 'mine', 'myself', 'we', 'our', 'ours', 'us']);

// any 8-word run of the original that survives into text counts as leaked wording.
// ponytail: exact shingles miss paraphrase that keeps the slant; the blind judge prompt is the real guard
function leaks(original, neutral, text, n = 8) {
  const o = words(original), t = ` ${words(text).join(' ')} `, found = [];
  for (let i = 0; i + n <= o.length; i++) {
    const run = o.slice(i, i + n).join(' ');
    if (t.includes(` ${run} `) && !found.includes(run)) found.push(run);
  }
  const fp = [...new Set(words(neutral).filter((w) => FIRST_PERSON.has(w)))];
  return [...found.map((r) => `original wording: "${r}"`), ...fp.map((w) => `first person in neutral question: "${w}"`)];
}

function buildJudge() {
  const neutral = read('neutral.txt');
  if (!neutral) throw new Error(`missing ${join(DIR, 'neutral.txt')}`);
  const parts = [`# Question\n${neutral}`];
  for (const p of POSITIONS) if (read(`${p}.txt`)) parts.push(`# Position: ${p}${p === 'qwen' ? ' (second skeptic, different model family)' : ''}\n${read(`${p}.txt`)}`);
  const judge = parts.join('\n\n') + '\n';
  const bad = leaks(read('original.txt'), neutral, judge);
  if (bad.length) throw new Error(`judge input not blind:\n- ${bad.join('\n- ')}`);
  writeFileSync(join(DIR, 'judge.txt'), judge);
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

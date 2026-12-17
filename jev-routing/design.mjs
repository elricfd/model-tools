#!/usr/bin/env node
// Claude Code UserPromptSubmit hook: Jev decides from the prompt alone whether it is design work and which design skills fit
// the skills (anti-slop, taste-skill; setup.mjs step design-skills fetches them) sit outside every skills folder, so no
// session lists them and no model picks them up by itself; a yes above FLAG adds one note naming the SKILL.md files to read
// a Jev failure, a one-word prompt or a machine without the skills adds nothing
// skipped: antislop-code (comment hygiene, lint-rules.txt already asks it), add when comment cleanup should load it
// skipped: taste-skill's Stop gate for 2.5 kit builds (it lives in SKILL.md frontmatter, which only a listed skill registers), add when a kit build is wanted
// node design.mjs --selftest
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiKey, systemone } from './typesafe.mjs';
import { emitRoute } from './usage.mjs';

export const SKILLS_DIR = process.env.JEV_DESIGN_SKILLS ?? join(homedir(), '.local/share/jev/design-skills');
// same starting threshold as lint.mjs; tune against the kind:'design' events in the routing log
const FLAG = 0.7;
const CAP = 6000;
const NOTE = '`request` is one message a person typed to a coding agent. Judge only what it asks the agent to do, not what the message happens to mention.';
const AS = 'anti-slop/skills/', CORE = `${AS}antislop/SKILL.md`, TASTE = 'taste-skill/skills/';
// one yes/no question per skill, each judged on its own; read is relative to SKILLS_DIR
export const SKILLS = [
  { name: 'ui', q: 'Does the request ask the agent to build, restyle or review how a user interface looks, is laid out or is interacted with, such as a web page, an app screen or a visual component? Changing only its wording or only the logic behind it does not count.', read: [CORE, `${AS}antislop-ui/SKILL.md`] },
  { name: 'copy', q: 'Does the request ask the agent to write or edit the words shown inside a product interface or on its marketing pages, such as headlines, landing page or product copy, button labels, error messages or an announcement? Documentation, a README, code comments, commit messages and private letters do not count.', read: [CORE, `${AS}antislop-copywriting/SKILL.md`, `${TASTE}taste-copywriting/SKILL.md`] },
  { name: 'people', q: 'Does the request concern the accessibility of an interface, such as colour contrast, keyboard use, focus, screen readers or interaction states?', read: [CORE, `${AS}antislop-human/SKILL.md`] },
  { name: 'mobile', q: 'Does the request concern how an interface lays out on phones or across screen sizes, such as responsive layout, overflow, breakpoints or tap targets?', read: [CORE, `${AS}antislop-layoutmobile/SKILL.md`] },
  { name: 'clone', q: 'Does the request ask the agent to reproduce an existing website, screenshot or recording as closely as possible, or to extract a design specification from one?', read: [`${AS}antislop-pixel/SKILL.md`] },
  { name: 'site', q: 'Does the request ask the agent to design or redesign a whole website, landing page, product page, portfolio or dashboard, or to rework an interface because it looks generic?', read: [`${TASTE}taste-skill/SKILL.md`] },
];

export const request = (prompt) => ({
  model: 'jev-latest',
  state: { note: NOTE, request: prompt.slice(0, CAP) },
  questions: Object.fromEntries(SKILLS.map((s) => [s.name, { type: 'noul', instructions: s.q }])),
});

// Jev answers -> [{ name, p }] above FLAG
export const picks = (answers) => SKILLS.map((s) => ({ name: s.name, p: answers[s.name]?.noul })).filter((x) => x.p > FLAG);

// picked skills -> their files that are on this machine, each once, as absolute paths with forward slashes
export function files(picked, dir = SKILLS_DIR) {
  const want = SKILLS.filter((s) => picked.some((x) => x.name === s.name)).flatMap((s) => s.read);
  return [...new Set(want)].map((f) => join(dir, f)).filter(existsSync).map((f) => f.replace(/\\/g, '/'));
}

export const note = (picked, fs) => [
  `Jev read this request as design work (${picked.map((x) => `${x.name} ${x.p.toFixed(2)}`).join(', ')}). Unless these files are already in this conversation, read them before planning or editing, and work by them:`,
  ...fs.map((f) => `- ${f}`),
  ...(fs.some((f) => f.includes('/anti-slop/')) ? ['anti-slop: mode `during` when the task builds or edits and `after` when it only reviews, without the mode question unless the user names a mode. Where it and the taste skill disagree, anti-slop holds.'] : []),
  ...(fs.some((f) => f.includes('/taste-skill/')) ? ['taste: `<skill>` in its text is the folder that holds its SKILL.md. Its templates link Google Fonts and load scripts from jsDelivr: ship the fonts and scripts with the page instead, so a visitor contacts no third party.'] : []),
  'Jev saw only this one message. If the task turns out to have no interface or user-facing text, leave the files unread.',
].join('\n');

// hook payload -> what the hook prints (empty for nothing to add)
export async function answer(input, dir = SKILLS_DIR, key = apiKey()) {
  const prompt = String(input?.prompt ?? '').trim();
  // a single word names no design task, and without the skills there is nothing to point at, so neither costs a Jev call
  if (!/\s/.test(prompt) || !existsSync(dir)) return '';
  const t0 = Date.now();
  const { answers, reason } = await systemone(request(prompt), 5000, key);
  const picked = answers ? picks(answers) : [], fs = files(picked, dir);
  emitRoute({ id: randomBytes(4).toString('hex'), kind: 'design', phase: 'done', status: answers ? 'ok' : 'unavailable', picks: picked.map((x) => [x.name, +x.p.toFixed(2)]), files: fs.length, ...(reason ? { reason: reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
  return fs.length ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note(picked, fs) } }) : '';
}

async function selftest() {
  const rq = request('x'.repeat(CAP + 5));
  assert.equal(rq.state.request.length, CAP);
  assert.deepEqual(Object.keys(rq.questions), SKILLS.map((s) => s.name));
  assert.deepEqual(rq.questions.ui, { type: 'noul', instructions: SKILLS[0].q });
  assert.deepEqual(picks({ ui: { noul: 0.9 }, copy: { noul: 0.7 }, site: { noul: 0.71 } }), [{ name: 'ui', p: 0.9 }, { name: 'site', p: 0.71 }]);
  const tmp = mkdtempSync(join(tmpdir(), 'design-'));
  const real = globalThis.fetch, log = process.env.JEV_ROUTING_LOG;
  process.env.JEV_ROUTING_LOG = join(tmp, 'routing.jsonl');
  try {
    const dir = join(tmp, 'skills'), slash = (p) => p.replace(/\\/g, '/');
    for (const f of [CORE, `${AS}antislop-ui/SKILL.md`, `${AS}antislop-human/SKILL.md`]) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), ''); }
    // the core is listed once however many skills name it, and a skill that is not on this machine drops out
    const two = [{ name: 'ui', p: 0.9 }, { name: 'people', p: 0.8 }];
    assert.deepEqual(files(two, dir), [CORE, `${AS}antislop-ui/SKILL.md`, `${AS}antislop-human/SKILL.md`].map((f) => slash(join(dir, f))));
    assert.deepEqual(files([{ name: 'site', p: 0.9 }], dir), []);
    const text = note(two, files(two, dir));
    assert.match(text, /\(ui 0\.90, people 0\.80\)/);
    assert.match(text, /anti-slop: mode `during`/);
    assert.doesNotMatch(text, /taste:/);
    assert.match(note([{ name: 'site', p: 0.9 }], ['/d/taste-skill/skills/taste-skill/SKILL.md']), /taste: .*no third party/);
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ answers: { ui: { noul: 0.93 }, site: { noul: 0.95 }, copy: { noul: 0.1 } } })); };
    const out = JSON.parse(await answer({ prompt: 'build a landing page' }, dir, 'k'));
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(out.hookSpecificOutput.additionalContext, /antislop-ui\/SKILL\.md/);
    assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /taste-skill/);
    // no Jev call for one word or on a machine without the skills
    assert.equal(await answer({ prompt: 'yes' }, dir, 'k'), '');
    assert.equal(await answer({ prompt: 'build a landing page' }, join(tmp, 'none'), 'k'), '');
    assert.equal(calls, 1);
    globalThis.fetch = async () => new Response(JSON.stringify({ answers: { ui: { noul: 0.2 } } }));
    assert.equal(await answer({ prompt: 'fix the sql migration' }, dir, 'k'), '');
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.equal(await answer({ prompt: 'build a landing page' }, dir, 'k'), '');
    assert.equal(await answer({ prompt: 'build a landing page' }, dir, ''), '');
    // as a hook: input it cannot read adds nothing and never blocks the prompt
    const hook = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { input: 'not json', encoding: 'utf8', env: { ...process.env, JEV_DESIGN_SKILLS: dir } });
    assert.deepEqual([hook.status, hook.stdout], [0, '']);
  } finally {
    globalThis.fetch = real;
    if (log === undefined) delete process.env.JEV_ROUTING_LOG; else process.env.JEV_ROUTING_LOG = log;
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log('design selftest ok');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--selftest') await selftest();
  else {
    let raw = '';
    for await (const c of process.stdin) raw += c;
    let out = '';
    try { out = await answer(JSON.parse(raw)); } catch {}
    if (out) process.stdout.write(out);
  }
}

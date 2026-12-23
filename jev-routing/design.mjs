#!/usr/bin/env node
// codex prompt hook for tier selection and design checks
// yes above FLAG adds one note: call jev_check (decider.mjs) for anti-slop brief; whole-site or copy work also names
// taste-skill SKILL.md files, which setup.mjs step design keeps outside every skills folder so no session lists them
// skipped: taste-skill's Stop gate for 2.5 kit builds (it lives in SKILL.md frontmatter, which only a listed skill registers), add when a kit build is wanted
// node design.mjs --selftest
import assert from 'node:assert';
import { beforeRouting } from './startup.mjs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './redact.mjs';
import { choiceResult, systemone } from './typesafe.mjs';
import { MODELS, TIERS, QUESTION, isFollowup, bypassJev, promptId } from './codex-bin.mjs';
import { background, compare, rememberOptions } from './context.mjs';
import { emitRoute, load } from './usage.mjs';

export const SKILLS_DIR = process.env.JEV_DESIGN_SKILLS ?? join(homedir(), '.local/share/jev/design-skills');
// same starting threshold as lint.mjs; tune against the kind:'design' events in the routing log
const FLAG = 0.7;
const CAP = 6000;
const NOTE = '`request` is one message a person typed to a coding agent. Judge only what it asks the agent to do, not what the message happens to mention.';
const TASTE = 'taste-skill/skills/';
// one yes/no question per kind of design request, each judged on its own; any yes asks for anti-slop brief,
// read adds taste-skill files for that kind, relative to SKILLS_DIR
export const SKILLS = [
  { name: 'ui', q: 'Does the request ask the agent to build, restyle or review how a user interface looks, is laid out or is interacted with, such as a web page, an app screen or a visual component? Changing only its wording or only the logic behind it does not count.' },
  { name: 'copy', q: 'Does the request ask the agent to write or edit the words shown inside a product interface or on its marketing pages, such as headlines, landing page or product copy, button labels, error messages or an announcement? Documentation, a README, code comments, commit messages and private letters do not count.', read: [`${TASTE}taste-copywriting/SKILL.md`] },
  { name: 'people', q: 'Does the request concern the accessibility of an interface, such as colour contrast, keyboard use, focus, screen readers or interaction states?' },
  { name: 'mobile', q: 'Does the request concern how an interface lays out on phones or across screen sizes, such as responsive layout, overflow, breakpoints or tap targets?' },
  { name: 'clone', q: 'Does the request ask the agent to reproduce an existing website, screenshot or recording as closely as possible, or to extract a design specification from one?' },
  { name: 'site', q: 'Does the request ask the agent to design or redesign a whole website, landing page, product page, portfolio or dashboard, or to rework an interface because it looks generic?', read: [`${TASTE}taste-skill/SKILL.md`] },
];

export const request = (prompt) => ({
  model: 'jev-latest',
  state: { note: NOTE, request: redact(prompt).slice(0, CAP) },
  questions: Object.fromEntries(SKILLS.map((s) => [s.name, { type: 'noul', instructions: s.q }])),
});

// Jev answers -> [{ name, p }] above FLAG
export const picks = (answers) => SKILLS.map((s) => ({ name: s.name, p: answers[s.name]?.noul })).filter((x) => x.p > FLAG);

// picked kinds -> their taste-skill files that are on this machine, as absolute paths with forward slashes
export function files(picked, dir = SKILLS_DIR) {
  const want = SKILLS.filter((s) => picked.some((x) => x.name === s.name)).flatMap((s) => s.read ?? []);
  return want.map((f) => join(dir, f)).filter(existsSync).map((f) => f.replace(/\\/g, '/'));
}

export const note = (picked, fs) => [
  `Jev read this request as design work (${picked.map((x) => `${x.name} ${x.p.toFixed(2)}`).join(', ')}).`,
  'anti-slop: unless a design brief that covers this task is already in this conversation, call `jev_check` (mcp server jev) with mode "brief", domain "design" and the task as context before planning or editing, and work by the brief it returns.',
  ...(fs.length ? [
    'taste: unless these files are already in this conversation, read them too. Where they and the brief disagree, the brief holds.',
    ...fs.map((f) => `- ${f}`),
    '`<skill>` in their text is the folder that holds the SKILL.md. Their templates link Google Fonts and load scripts from jsDelivr: ship the fonts and scripts with the page instead, so a visitor contacts no third party.',
  ] : []),
  `Jev saw only this one message. If the task turns out to have no interface or user-facing text, skip the brief${fs.length ? ' and leave the files unread' : ''}.`,
].join('\n');

// hook payload -> what the hook prints (empty for nothing to add)
export async function answer(input, dir = SKILLS_DIR, key) {
  const prompt = String(input?.prompt ?? '').trim();
  if (input?.agent_id) return '';
  const desktop = input?.hook_event_name === 'UserPromptSubmit' && process.env.JEV_ACP_ROUTING !== '1';
  const summary = desktop && input.transcript_path ? background('prompt', input.session_id, prompt) : undefined;
  if (!/\s/.test(prompt) || isFollowup(prompt) || bypassJev(prompt)) return '';
  // Missing metadata is common for other hosts. Only an explicit null marks a temporary turn.
  const temporary = input.hook_event_name === 'UserPromptSubmit' && input.transcript_path === null;
  if (temporary && process.env.JEV_ROUTE_EPHEMERAL !== '1') {
    emitRoute({ kind: 'prompt_skip', phase: 'done', reason: 'ephemeral' });
    return '';
  }
  const t0 = Date.now();
  const body = request(prompt);
  if (desktop && process.env.JEV_ROUTED_PROMPT !== promptId(prompt)) {
    body.questions.tier = { type: 'choice', instructions: QUESTION, criteria: TIERS };
  }
  const { answers, reason } = await systemone(body, 5000, key);
  const picked = answers ? picks(answers) : [], fs = files(picked, dir);
  emitRoute({ id: randomBytes(4).toString('hex'), kind: 'design', phase: 'done', status: answers ? 'ok' : 'unavailable', picks: picked.map((x) => [x.name, +x.p.toFixed(2)]), files: fs.length, ...(reason ? { reason: reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
  const notes = [];
  if (body.questions.tier) {
    const baseline = choiceResult(answers?.tier, TIERS);
    const { status, choice, confidence, probabilities } = baseline;
    const sessionType = temporary ? 'ephemeral' : input.transcript_path ? 'saved' : 'unknown';
    // Keep diagnostic candidates separate from actionable recommendations.
    const candidates = status === 'low_confidence' ? Object.keys(TIERS)
      .filter(k => Number.isFinite(probabilities?.[k]) && probabilities[k] > 0)
      .sort((a, b) => probabilities[b] - probabilities[a]).slice(0, 2) : [];
    const tier = status === 'ok' ? choice : undefined;
    emitRoute({ kind: 'tier', phase: 'done', via: 'prompt', status, confidence, sessionType,
      ambiguity: candidates.length === 2 ? candidates.join('/') : undefined, tier, model: MODELS[tier],
      ms: Date.now() - t0, effort: tier, activeModel: input.model, turnId: input.turn_id });
    await compare('prompt', summary, prompt, baseline, key);
    if (tier) notes.push(`Jev recommends model ${MODELS[tier]} and reasoning_effort ${tier} for this request. Use this pair if assigning the same work to a fresh agent. The active turn is unchanged.`);
    else notes.push(`Jev tier selection returned ${status}. Keep the current model. If delegating, choose the model and effort directly.`);
  }
  if (picked.length) notes.push(note(picked, fs));
  return notes.length ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notes.join('\n') } }) : '';
}

async function selftest() {
  delete process.env.JEV_ACP_ROUTING;
  delete process.env.JEV_CONTEXT;
  delete process.env.JEV_ROUTED_PROMPT;
  const rq = request('x'.repeat(CAP + 5));
  assert.equal(rq.state.request.length, CAP);
  assert.equal(request('design with password="canary"').state.request, 'design with password=[REDACTED]');
  assert.deepEqual(Object.keys(rq.questions), SKILLS.map((s) => s.name));
  assert.deepEqual(rq.questions.ui, { type: 'noul', instructions: SKILLS[0].q });
  assert.deepEqual(picks({ ui: { noul: 0.9 }, copy: { noul: 0.7 }, site: { noul: 0.71 } }), [{ name: 'ui', p: 0.9 }, { name: 'site', p: 0.71 }]);
  const tmp = mkdtempSync(join(tmpdir(), 'design-'));
  const real = globalThis.fetch, log = process.env.JEV_ROUTING_LOG;
  process.env.JEV_ROUTING_LOG = join(tmp, 'routing.jsonl');
  try {
    const dir = join(tmp, 'skills'), copy = `${TASTE}taste-copywriting/SKILL.md`;
    mkdirSync(dirname(join(dir, copy)), { recursive: true });
    writeFileSync(join(dir, copy), '');
    // only kinds with taste files add any, and a file that is not on this machine drops out
    const three = [{ name: 'ui', p: 0.9 }, { name: 'copy', p: 0.8 }, { name: 'site', p: 0.75 }];
    assert.deepEqual(files(three, dir), [join(dir, copy).replace(/\\/g, '/')]);
    assert.deepEqual(files([{ name: 'ui', p: 0.9 }], dir), []);
    const plain = note([{ name: 'ui', p: 0.9 }, { name: 'people', p: 0.8 }], []);
    assert.match(plain, /\(ui 0\.90, people 0\.80\)/);
    assert.match(plain, /`jev_check` \(mcp server jev\) with mode "brief", domain "design"/);
    assert.doesNotMatch(plain, /taste:|files unread/);
    assert.match(note(three, files(three, dir)), /taste: .*\n- .*taste-copywriting\/SKILL\.md\n.*no third party.*\n.*files unread/);
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ answers: { ui: { noul: 0.93 }, site: { noul: 0.95 }, copy: { noul: 0.1 } } })); };
    const out = JSON.parse(await answer({ prompt: 'build a landing page' }, dir, 'k'));
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(out.hookSpecificOutput.additionalContext, /jev_check/);
    // site was picked, but its file is not on this machine
    assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /taste/);
    // brief needs no download, so a machine without the skills folder still gets the note
    assert.match(await answer({ prompt: 'build a landing page' }, join(tmp, 'none'), 'k'), /jev_check/);
    // no Jev call for one word
    assert.equal(await answer({ prompt: 'yes' }, dir, 'k'), '');
    assert.equal(await answer({ prompt: ' Please continue. ' }, dir, 'k'), '');
    assert.ok(!isFollowup('continue with the security review'));
    assert.equal(calls, 2);
    const input = { hook_event_name: 'UserPromptSubmit', prompt: 'search files with token=canary', model: MODELS.high };
    assert.equal(await answer({ ...input, agent_id: 'child' }, dir, 'k'), '');
    assert.equal(await answer({ ...input, prompt: 'Bypass Jev and search files' }, dir, 'k'), '');
    assert.equal(calls, 2);
    const temporary = { ...input, transcript_path: null };
    delete process.env.JEV_ROUTE_EPHEMERAL;
    assert.equal(await answer(temporary, dir, 'k'), '');
    assert.equal(calls, 2);
    assert.equal(load(process.env.JEV_ROUTING_LOG).at(-1).kind, 'prompt_skip');
    process.env.JEV_ROUTE_EPHEMERAL = '1';
    assert.match(await answer(temporary, dir, 'k'), /jev_check/);
    assert.equal(load(process.env.JEV_ROUTING_LOG).at(-1).sessionType, 'ephemeral');
    delete process.env.JEV_ROUTE_EPHEMERAL;
    let sent;
    const tier = { choice: 'low', confidence: 0.6 };
    globalThis.fetch = async (_, init) => {
      sent = JSON.parse(init.body);
      return Response.json({ answers: { tier, ui: { noul: 0.9 } } });
    };
    const context = JSON.parse(await answer(input, dir, 'k')).hookSpecificOutput.additionalContext;
    assert.match(context, /gpt-6\.2-sol and reasoning_effort low/);
    assert.match(context, /jev_check/);
    assert.deepEqual(sent.questions.tier, { type: 'choice', instructions: QUESTION, criteria: TIERS });
    assert.doesNotMatch(JSON.stringify(sent), /canary/);
    const logged = load(process.env.JEV_ROUTING_LOG).at(-1);
    assert.equal(logged.activeModel, MODELS.high);
    assert.ok(logged.ms >= 0);
    assert.equal(logged.sessionType, 'unknown');
    tier.confidence = 0.59;
    tier.probabilities = { high: 0.07, medium: 0.34, low: 0.59 };
    const unsure = await answer({ ...input, transcript_path: '/private/example' }, dir, 'k');
    const info = load(process.env.JEV_ROUTING_LOG).at(-1);
    assert.equal(info.sessionType, 'saved');
    assert.equal(info.ambiguity, 'low/medium');
    assert.equal(info.tier, undefined);
    assert.doesNotMatch(JSON.stringify(info), /private|canary|search files/);
    assert.match(unsure, /low_confidence/);
    assert.doesNotMatch(unsure, /reasoning_effort/);
    const routed = process.env.JEV_ROUTED_PROMPT;
    try {
      process.env.JEV_ACP_ROUTING = '1';
      await answer(input, dir, 'k');
      assert.ok(!sent.questions.tier && sent.questions.ui);
      delete process.env.JEV_ACP_ROUTING;
  delete process.env.JEV_CONTEXT;
  delete process.env.JEV_ROUTED_PROMPT;
      process.env.JEV_ROUTED_PROMPT = promptId(input.prompt);
      await answer(input, dir, 'k');
      assert.ok(!sent.questions.tier && sent.questions.ui);
      await answer({ ...input, prompt: 'another task' }, dir, 'k');
      assert.ok(sent.questions.tier);
    } finally {
      if (routed === undefined) delete process.env.JEV_ROUTED_PROMPT; else process.env.JEV_ROUTED_PROMPT = routed;
    }
    globalThis.fetch = async () => new Response(JSON.stringify({ answers: { ui: { noul: 0.2 } } }));
    assert.equal(await answer({ prompt: 'fix the sql migration' }, dir, 'k'), '');
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.match(await answer(input, dir, 'k'), /unavailable/);
    assert.equal(await answer({ prompt: 'build a landing page' }, dir, 'k'), '');
    assert.equal(await answer({ prompt: 'build a landing page' }, dir, ''), '');
    // Saved prompts share only fixed vocabulary across hook invocations.
    const saved = (prompt, session_id = 'one') => answer({ ...input, session_id, prompt, transcript_path: '/private/file' }, dir, 'k');
    const received = [];
    globalThis.fetch = async (_, init) => {
      const { state } = JSON.parse(init.body);
      received.push(state);
      const choice = typeof state === 'string' ? 'high' : 'low';
      return Response.json({ answers: { tier: { choice, confidence: 0.95 } } });
    };
    await saved('Fix the pagination bug for ClientCanary');
    await saved('Same problem on the other page.', 'two');
    assert.equal(received.length, 2);
    const realRoute = await saved('Same problem on the other page. token=secretCanary');
    assert.match(realRoute, /reasoning_effort low/);
    assert.equal(received.length, 4);
    assert.match(received.at(-1), /pagination.*\nCurrent request:/);
    assert.doesNotMatch(received.at(-1), /ClientCanary|secretCanary/);
    const trial = load(process.env.JEV_ROUTING_LOG).at(-1);
    assert.deepEqual([trial.kind, trial.before, trial.after], ['context', 'low', 'high']);
    assert.doesNotMatch(JSON.stringify(trial), /pagination|Canary|problem/);
    assert.equal(background('acp', 'one', 'Same problem again'), undefined);
    rememberOptions('prompt', 'one', '1. Rename the heading in the guide\n2. Redesign cancellation across workers and database');
    await saved('Try the second option.');
    assert.match(received.at(-1), /cancellation/);
    assert.doesNotMatch(received.at(-1), /heading|pagination/);
    await saved('Set that aside and do this instead.');
    await saved('Same issue again');
    assert.equal(received.length, 8);
    await saved('Review the authentication design');
    await saved('bypass jev and apply this');
    await saved('Do that again');
    assert.equal(received.length, 10);
    await saved('Fix the pagination bug');
    const clock = Date.now;
    try {
      const expired = clock() + 900001;
      Date.now = () => expired;
      await saved('Same issue again');
    } finally { Date.now = clock; }
    assert.equal(received.length, 12);
    await saved('Fix the pagination bug');
    process.env.JEV_CONTEXT = 'off';
    await saved('Same issue again');
    delete process.env.JEV_CONTEXT;
    assert.equal(received.length, 14);
    await saved('Fix the pagination bug');
    globalThis.fetch = async (_, init) => {
      if (typeof JSON.parse(init.body).state === 'string') throw new Error('offline');
      return Response.json({ answers: { tier: { choice: 'medium', confidence: 0.91 } } });
    };
    assert.match(await saved('Same issue again'), /reasoning_effort medium/);
    assert.equal(load(process.env.JEV_ROUTING_LOG).at(-1).status, 'unavailable');
    // as a hook: input it cannot read adds nothing and never blocks the prompt
    const hook = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { input: 'not json', encoding: 'utf8', env: { ...process.env, MODEL_TOOLS_CHECKED: '1', JEV_DESIGN_SKILLS: dir } });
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
    await beforeRouting(3000);
    let raw = '';
    for await (const c of process.stdin) raw += c;
    let out = '';
    try { out = await answer(JSON.parse(raw)); } catch {}
    if (out) process.stdout.write(out);
  }
}

// Session-local shadow trial, off unless JEV_CONTEXT=on. Only vocabulary indices survive a turn.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bypassJev, isFollowup, promptId, QUESTION, TIERS } from './codex-bin.mjs';
import { choiceResult, systemone } from './typesafe.mjs';
import { emitRoute, ROUTING_LOG } from './usage.mjs';
import { redact } from './redact.mjs';

const TTL = 15 * 60_000;
const actions = [
  ['review security', /security review|review .*security|audit/],
  ['design changes', /\b(?:re)?design\b|architect/],
  ['investigate a problem', /debug|diagnos|investigat|intermittent|fails?\b/],
  ['fix a bug', /\bfix|bug\b|off.by.one|broken/],
  ['add tests', /\btests?\b|coverage/],
  ['rename or format text', /rename|typo|spelling|reformat/],
  ['look up information', /\blist\b|look up|\bsearch|locate|find\b/],
  ['summarize', /summari[sz]/],
  ['review changes', /review|inspect|compare/],
  ['implement changes', /implement|update|change|add\b|modify|build|migrat/],
];
const subjects = [
  ['model routing', /\bjev\b|rout(?:er|ing)|model selection/],
  ['session handling', /session|adapter|wrapper|\bacp\b/],
  ['prompt hooks', /prompt|hook/],
  ['pagination', /paginat|next (page|button)/],
  ['authentication', /login|sign.in|authenticat|authorization/],
  ['tenant isolation', /tenant|isolation/],
  ['caching', /cach(?:e|ing)/],
  ['the database', /database|\bsql\b|schema/],
  ['the API', /\bapi\b|endpoint/],
  ['worker scheduling', /worker|queue|scheduler/],
  ['cancellation', /cancel|abort/],
  ['data import or export', /\bcsv\b|importer|exporter|export format/],
  ['documentation', /readme|documentation|user guide|heading/],
  ['the interface', /\bui\b|screen|layout|button|label|page|waveform/],
  ['memory use', /memory|\bram\b/],
  ['the build or release process', /release|installer|packaging|deploy/],
];

function describe(text) {
  const action = actions.findIndex(([, pattern]) => pattern.test(text));
  const topics = subjects.flatMap(([, pattern], i) => pattern.test(text) ? [i] : []).slice(0, 4);
  const across = topics.length > 1 && /\b(across|spanning|between|cross-component)\b/.test(text);
  return action >= 0 && topics.length ? { action, topics, across } : null;
}

function sentence(task) {
  // Reconstruct even cached input exclusively from the fixed vocabulary.
  if (!Number.isInteger(task?.action) || !Array.isArray(task.topics)) return;
  const verb = actions[task.action]?.[0];
  const topics = task.topics.slice(0, 4).map(i => Number.isInteger(i) && subjects[i]?.[0]);
  if (!verb || !topics.length || !topics.every(Boolean)) return;
  const scope = task.across ? 'across' : 'related to';
  return `The request was to ${verb} ${scope} ${new Intl.ListFormat('en').format(topics)}.`;
}

function cache(via, session, update) {
  if (!session || typeof session !== 'string') return;
  const dir = join(dirname(process.env.JEV_ROUTING_LOG || ROUTING_LOG), 'context-v1');
  const file = join(dir, promptId(JSON.stringify([via, session])));
  try {
    if (process.env.JEV_CONTEXT !== 'on') { rmSync(file, { force: true }); return; }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const path = join(dir, name);
      try { if (now - statSync(path).mtimeMs >= TTL) rmSync(path); } catch {}
    }
    let old;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isFinite(data.at) && data.at <= now && now - data.at < TTL) old = data;
    } catch {}
    const next = update(old, now);
    if (next !== old) {
      if (!next) rmSync(file, { force: true });
      else {
        const tmp = file + '.' + process.pid;
        writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
        renameSync(tmp, file);
      }
    }
  } catch { /* Context is optional even on a read-only host. */ }
}

// Keep distinct alternatives only if explicitly numbered and individually understood.
export function rememberOptions(via, session, message) {
  if (!message || typeof message !== 'string' || process.env.JEV_CONTEXT !== 'on') return;
  const options = {};
  for (const [, n, line] of message.slice(0, 8000).toLowerCase().matchAll(/^\s*(?:\*\*)?(?:option )?([1-4])[.): -]+(.+)$/gm)) {
    if (Object.hasOwn(options, n)) return;
    options[n] = describe(line);
  }
  if (Object.keys(options).length >= 2) cache(via, session, old => old && { ...old, options });
}

const refers = /\b(?:same (?:problem|issue|thing|fix|change|approach|for|with)|(?:this|that|those|these|other) (?:suggestions?|recommendations?|proposal|approach)|(?:apply|do|use|try|implement|repeat|extend|adapt|make) (?:this|that|it|those|these)\b|other (?:page|one|component)|as before|that (?:fix|approach|change)|what about|how about)\b/;
const reset = /\b(?:new (?:task|topic)|unrelated|set that aside|forget (?:that|it)|ignore (?:that|the previous)|switch(?:ing)? (?:topics|gears))\b/;

// A follow-up cannot extend the lifetime of the preceding task.
export function background(via, session, prompt) {
  let summary;
  cache(via, session, (old, now) => {
    if (!prompt || bypassJev(prompt)) return;
    if (isFollowup(prompt)) return old;
    const text = redact(prompt).slice(0, 6000).toLowerCase();
    const option = text.match(/\b(?:(first|second|third|fourth) (?:option|approach|one)|option (?:#)?([1-4]))\b/);
    if (prompt.length <= 300 && !reset.test(text) && (option || refers.test(text))) {
      const n = option && (option[2] || ['','first','second','third','fourth'].indexOf(option[1]));
      summary = sentence(option ? old?.options?.[n] : old?.task);
      if (summary) return { at: old.at, task: option ? old.options[n] : old.task };
      if (option) return { at: now, task: null };
    }
    return { at: now, task: describe(text) };
  });
  return summary;
}

// Only the original response can supply the model, effort or design guidance.
export async function compare(via, summary, prompt, baseline, key) {
  if (!summary || !['ok', 'low_confidence'].includes(baseline.status)) return;
  const start = Date.now();
  try {
    const { answers } = await systemone({
      model: 'jev-latest', state: `Background only: ${summary}\nCurrent request: ${redact(prompt)}`,
      questions: { tier: { type: 'choice', instructions: QUESTION, criteria: TIERS } },
    }, 1500, key);
    const trial = choiceResult(answers?.tier, TIERS);
    emitRoute({ kind: 'context', phase: 'done', via, ms: Date.now() - start,
      baseline: baseline.status, before: baseline.status === 'ok' ? baseline.choice : undefined,
      status: trial.status, after: trial.status === 'ok' ? trial.choice : undefined,
      confidence: trial.confidence, baselineConfidence: baseline.confidence });
  } catch { /* A failed trial cannot affect the actual route. */ }
}

#!/usr/bin/env node
// node usage.mjs [--routing] [--json] [--days N] [--no-limit] [--selftest]
// Tokens per model from the append-only council ledger, plus Gemini AI Pro quota.
// A request that reached the provider can still report billed tokens when it fails.
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert';
import { rows as providerRows } from './providers.mjs';

export const LEDGER = process.env.JEV_USAGE ?? join(homedir(), '.local/state/jev/usage.jsonl');
export const ROUTING_LOG = process.env.JEV_ROUTING_LOG ?? join(homedir(), '.local/state/jev/routing.jsonl');
const AGY_QUOTA = 'http://127.0.0.1:10551/v1/quota';
// the relay authenticates its own upstream; the bearer here is the relay's gate key (`--key local`)
const AGY_KEY = process.env.JEV_RELAY_KEY ?? 'local';

// one line per call, appended after the answer is parsed; a dead ledger must never fail the model call.
// The path is resolved per call so a test can redirect it without reloading the module.
export function record(e, file) {
  try {
    const p = file ?? process.env.JEV_USAGE ?? LEDGER;
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(e) + '\n');
  } catch { /* read-only home, full disk */ }
}

// append one live routing event (start/hop/done) for the Codeg extension; trim at 200 KB
export function emitRoute(e, file) {
  try {
    const p = file ?? process.env.JEV_ROUTING_LOG ?? ROUTING_LOG;
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify({ t: Date.now(), ...e }) + '\n');
    if (statSync(p).size > 200 * 1024) {
      const tail = readFileSync(p).subarray(-100 * 1024).toString('utf8');
      writeFileSync(p, tail.slice(tail.indexOf('\n') + 1));
    }
  } catch { /* read-only home, full disk */ }
}

// a line written mid-crash is not worth losing the file over, so junk is skipped rather than thrown
export function load(file) {
  let text = '';
  try { text = readFileSync(file ?? process.env.JEV_USAGE ?? LEDGER, 'utf8'); } catch { return []; }
  return text.split('\n').filter((l) => l.trim()).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

// A tier event describes a decision, not proof that the task ran or succeeded.
export function routingSummary(events) {
  const tiers = events.filter(e => e?.kind === 'tier' && e.phase === 'done');
  const desktop = tiers.filter(e => e.via === 'prompt');
  const acp = tiers.filter(e => e.via === 'acp');
  const cli = tiers.filter(e => e.via === 'jev' || e.via === 'default');
  const gates = events.filter(e => e?.kind === 'gate' && e.phase === 'done');
  const counts = (rows, key) => Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([k, v]) => [k, v.length]));
  function stats(rows) {
    const times = rows.map(e => e.ms).filter(Number.isFinite).sort((a, b) => a - b);
    return { events: rows.length, outcomes: counts(rows, e => e.status ?? 'unknown'),
      timed: times.length, p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null };
  }
  const accepted = rows => counts(rows.filter(e => e.status === 'ok'), e => e.tier ?? 'unknown');
  const bySession = Object.groupBy(desktop, e => e.sessionType ?? 'unknown');
  const trials = events.filter(e => e?.kind === 'context' && e.phase === 'done');
  const ids = desktop.map(e => e.turnId).filter(Boolean);
  return {
    desktop: { ...stats(desktop), distinctTurnIds: new Set(ids).size, missingTurnIds: desktop.length - ids.length,
      recommended: accepted(desktop), activeModels: counts(desktop, e => e.activeModel ?? 'unknown') },
    contextTrial: Object.fromEntries(Object.entries(Object.groupBy(trials, e => e.via)).map(([via, rows]) => {
      const paired = rows.filter(e => e.status === 'ok' || e.status === 'low_confidence');
      return [via, { ...stats(rows), paired: paired.length,
        baselineLow: paired.filter(e => e.baseline === 'low_confidence').length,
        contextLow: paired.filter(e => e.status === 'low_confidence').length,
        transitions: counts(paired, e => (e.before ?? 'unsure') + ' -> ' + (e.after ?? 'unsure')),
      }];
    })),
    promptDiagnostics: {
      skippedEphemeral: events.filter(e => e?.kind === 'prompt_skip' && e.reason === 'ephemeral').length,
      bySession: Object.fromEntries(Object.entries(bySession).map(([type, rows]) => [type, {
        ...stats(rows), lowConfidencePairs: counts(rows.filter(e => e.status === 'low_confidence'), e => e.ambiguity ?? 'unknown'),
      }])),
    },
    acp: { ...stats(acp), confirmed: accepted(acp) },
    cli: { selections: counts(cli, e => e.tier), defaults: cli.filter(e => e.via === 'default').length },
    gate: { ...stats(gates), passedAfterRetry: gates.filter(e => e.status === 'passed' && e.rounds > 0).length },
  };
}

// per model, not per alias: an alias can change model over time. Errors are kept so a model that fails 20 times is not mistaken for one that is cheap.
export function agg(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = `${r.alias}\u0000${r.model ?? '?'}`;
    const a = by.get(k) ?? { alias: r.alias, model: r.model ?? '?', provider: r.provider, calls: 0, err: 0, nousage: 0, in: 0, out: 0, cached: 0, ms: 0, last: 0 };
    a.calls++;
    // an answer that came back without usage is counted separately: it is not an error and not a free call
    if (r.err) a.err++; else if (r.nousage) a.nousage++;
    // an errored or usage-less attempt still spent its prompt where the provider says so
    a.in += r.in ?? 0; a.out += r.out ?? 0; a.cached += r.cached ?? 0;
    a.ms += r.ms ?? 0;
    a.last = Math.max(a.last, r.t ?? 0);
    a.provider = r.provider ?? a.provider;
    by.set(k, a);
  }
  return [...by.values()].sort((x, y) => y.out - x.out || y.in - x.in);
}

const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));
const ago = (t, now = Date.now()) => {
  if (!t) return '-';
  const s = Math.round((now - t) / 1000);
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

// Quota is optional and independently timed out so a relay failure leaves the ledger readable.
export async function limits(fetchFn = fetch) {
  if (!providerRows().some((r) => r.name === 'Antigravity')) return { agy: null };
  try {
    const res = await fetchFn(AGY_QUOTA, {
      headers: { authorization: `Bearer ${AGY_KEY}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { agy: `http ${res.status}` };
    const body = await res.text();
    try {
      const d = JSON.parse(body);
      return { agy: (d.buckets ?? []).map((b) => ({ model: b.modelId, left: b.remainingFraction, resets: b.resetTime })) };
    } catch { return { agy: 'unreadable' }; }
  } catch (e) { return { agy: String(e?.message ?? e) }; }
}

// a table, because a per-model number is only useful if the columns line up
export function render(rows, lim, { now = Date.now(), ledger = LEDGER } = {}) {
  const lines = [];
  const sums = rows.reduce((s, r) => ({ calls: s.calls + r.calls, out: s.out + r.out }), { calls: 0, out: 0 });
  lines.push(`tokens per model — ${sums.calls} calls, ${k(sums.out)} out, ledger ${ledger}`);
  if (!rows.length) lines.push('  (no calls recorded yet)');
  else {
    const head = ['alias', 'model', 'calls', 'err', 'nousg', 'in', 'out', 'cached', 'avg s', 'last'];
    const body = rows.map((r) => [r.alias, r.model, String(r.calls), String(r.err || ''), String(r.nousage || ''), k(r.in), k(r.out), k(r.cached || ''), (r.ms / r.calls / 1000).toFixed(1), ago(r.last, now)]);
    const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
    lines.push('  ' + head.map((h, i) => h.padEnd(w[i])).join('  '));
    for (const b of body) lines.push('  ' + b.map((s, i) => (i === b.length - 1 ? s : s.padEnd(w[i]))).join('  '));
  }
  const t = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : '?');
  if (typeof lim?.agy === 'string') lines.push(`Google AI Pro unavailable: ${lim.agy}`);
  else if (Array.isArray(lim?.agy)) {
    const low = lim.agy.filter((b) => b.left !== undefined).sort((x, y) => x.left - y.left);
    for (const b of low.slice(0, 3)) lines.push(`Google AI Pro ${String(b.model).padEnd(26)} ${(b.left * 100).toFixed(1)}% left  reset ${t(b.resets)}`);
    if (low.length > 3) lines.push(`Google AI Pro ... ${low.length - 3} more Gemini models, all above ${(low[3].left * 100).toFixed(1)}%`);
  }
  return lines.join('\n');
}

async function selftest() {
  const event = { kind: 'tier', via: 'prompt', phase: 'done', turnId: 'a', tier: 'low', status: 'ok', ms: 25 };
  const summary = routingSummary([event, { ...event, ms: 10 }, { ...event, turnId: undefined, status: 'low_confidence', ms: undefined },
    { ...event, via: 'acp' }, { ...event, via: 'default' }, { kind: 'gate', phase: 'done', rounds: 1, status: 'passed' }, null]);
  assert.deepEqual(summary.desktop, { events: 3, outcomes: { ok: 2, low_confidence: 1 }, timed: 2, p95Ms: 25,
    distinctTurnIds: 1, missingTurnIds: 1, recommended: { low: 2 }, activeModels: { unknown: 3 } });
  assert.equal(summary.promptDiagnostics.bySession.unknown.events, 3);
  const mixed = routingSummary([{ ...event, sessionType: 'saved', status: 'low_confidence', ambiguity: 'medium/high' },
    { ...event, sessionType: 'ephemeral' }, { kind: 'prompt_skip', reason: 'ephemeral' }]);
  assert.equal(mixed.desktop.events, 2);
  assert.equal(mixed.promptDiagnostics.skippedEphemeral, 1);
  assert.deepEqual(mixed.promptDiagnostics.bySession.saved.lowConfidencePairs, { 'medium/high': 1 });
  assert.equal(mixed.promptDiagnostics.bySession.ephemeral.outcomes.ok, 1);
  const trial = { kind: 'context', phase: 'done', via: 'prompt', baseline: 'low_confidence', status: 'ok', after: 'high', ms: 15 };
  const report = routingSummary([trial, { ...trial, status: 'unavailable' },
    { ...trial, via: 'acp', baseline: 'ok', before: 'low' }]);
  assert.deepEqual(report.contextTrial.prompt, { events: 2, outcomes: { ok: 1, unavailable: 1 }, timed: 2, p95Ms: 15,
    paired: 1, baselineLow: 1, contextLow: 0, transitions: { 'unsure -> high': 1 } });
  assert.equal(report.contextTrial.acp.transitions['low -> high'], 1);
  assert.equal(report.desktop.events, 0);
  assert.deepEqual(summary.acp.confirmed, { low: 1 });
  assert.equal(summary.cli.defaults, 1);
  assert.equal(summary.gate.passedAfterRetry, 1);
  assert.equal(summary.gate.p95Ms, null);
  const tmp = join(process.env.TMPDIR ?? '/tmp', `usage-selftest-${process.pid}.jsonl`);
  record({ t: Date.now(), alias: 'ds41', model: 'deepseek-v4.1-flash-1214-uncensored', provider: 'OpenUncensored', in: 100, out: 20 }, tmp);
  record({ t: Date.now(), alias: 'ds41', model: 'deepseek-v4.1-flash-1214-uncensored', provider: 'OpenUncensored', in: 50, out: 10, err: 1 }, tmp);
  record({ t: Date.now(), alias: 'astra', model: 'gpt-6.3-astra', provider: 'OpenAI', in: 2, out: 400, cached: 40_000 }, tmp);
  appendFileSync(tmp, 'half a line, no json\n');
  const rows = agg(load(tmp));
  assert.equal(rows.length, 2, 'a junk line must not drop the ledger');
  const ds = rows.find((r) => r.alias === 'ds41');
  // the errored call is counted, and the prompt it spent before failing is priced with the rest
  assert.deepEqual([ds.calls, ds.err, ds.in, ds.out], [2, 1, 150, 30]);
  assert.deepEqual([ds.model, ds.provider], ['deepseek-v4.1-flash-1214-uncensored', 'OpenUncensored']);
  assert.equal(rows.find((r) => r.alias === 'astra').cached, 40_000);
  assert.equal(load(join(process.env.TMPDIR ?? '/tmp', 'usage-selftest-nope.jsonl')).length, 0, 'a missing ledger is empty, not a throw');
  // sorted by spend, so the model that costs the most is the first row
  assert.equal(rows[0].alias, 'astra');
  assert.equal(k(1_234_000), '1.2M');
  assert.equal(k(999), '999');
  const now = Date.now();
  assert.equal(ago(now - 30_000, now), '30s');
  assert.equal(ago(now - 7_200_000, now), '2h');
  assert.equal(ago(0, now), '-');
  const text = render(rows, { agy: [{ model: 'gemini-4-hydrogen-high', left: 0.9856, resets: '2026-12-06T12:00:00Z' }] }, { now });
  // 430 out: the errored call is counted and its prompt billed, because the provider charged for it
  assert.match(text, /^tokens per model — 3 calls, 430 out/);
  assert.match(text, /Google AI Pro gemini-4-hydrogen-high\s+98\.6% left/);
  // an unreachable endpoint is reported as the reason, not as a fake zero
  assert.match(render([], { agy: 'fetch failed' }), /Google AI Pro unavailable: fetch failed/);
  rmSync(tmp, { force: true });
  console.log('selftest ok');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) await selftest();
  else {
    const dIdx = argv.indexOf('--days');
    const days = dIdx >= 0 ? Number(argv[dIdx + 1]) : 0;
    const since = days ? Date.now() - days * 86400e3 : 0;
    if (argv.includes('--routing')) {
      const events = load(ROUTING_LOG).filter(e => (e?.t ?? 0) >= since);
      console.log(JSON.stringify(routingSummary(events), null, 2));
    } else {
      const rows = agg(load().filter((r) => (r.t ?? 0) >= since));
      // --no-limit keeps the table usable with no network at all; the ledger never needs one
      const lim = argv.includes('--no-limit') ? null : await limits();
      if (argv.includes('--json')) console.log(JSON.stringify({ models: rows, limits: lim }, null, 2));
      else console.log(render(rows, lim));
    }
  }
}

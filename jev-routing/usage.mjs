#!/usr/bin/env node
// node usage.mjs [--json] [--days N] [--no-limit] [--selftest]
// Tokens per model from the council ledger, plus the two subscription windows that are readable without
// a key. The ledger is append-only JSONL, one line per attempt, written by council.mjs. A failure that
// reached the provider is still billed for its prompt, so err is a count beside the tokens rather than a
// replacement for them: a dropped Max call is ~0 output and ~57 K cache-creation input.
//
// What is readable, measured 2026-12-07 on this box:
//   api.anthropic.com/api/oauth/usage with the CLI's OAuth token -> five_hour and seven_day utilization
//     with resets_at. The same token api.anthropic.com/v1/messages rejects with 429 rate_limit_error.
//   daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota -> 11 buckets, one per Gemini model,
//     remainingFraction 0.985 with a 12:00Z reset.
// Batchwell, CrowLLM and SubQ publish no limit endpoint, so their rows are token counts with no ceiling.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert';
import { rows as providerRows } from './providers.mjs';

export const LEDGER = process.env.JEV_USAGE ?? join(homedir(), '.local/state/jev/usage.jsonl');
export const ROUTING_LOG = process.env.JEV_ROUTING_LOG ?? join(homedir(), '.local/state/jev/routing.jsonl');
const CLAUDE_USAGE = 'https://api.anthropic.com/api/oauth/usage';
const AGY_QUOTA = 'http://127.0.0.1:10551/v1/quota';
// the relay authenticates its own upstream; the bearer here is the relay's gate key (`--key local`)
const AGY_KEY = process.env.JEV_RELAY_KEY ?? 'local';
const CLAUDE_CREDS = join(homedir(), '.claude/.credentials.json');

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

// per model, not per alias: ds41 answers from Batchwell or CrowLLM depending on the day, and the two are
// different ceilings. Errors are kept so a model that fails 20 times is not mistaken for one that is cheap.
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

// both calls are best-effort and independently timed out: one dead endpoint must not hide the other, and
// neither may take the tool call down with it
export async function limits(fetchFn = fetch) {
  const out = { claude: null, agy: null };
  const get = async (url, init) => {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, status: res.status, body: await res.text() };
  };
  // the CLI writes the OAuth token for the subscription; api.anthropic.com/v1/messages rejects it with
  // 429, but /api/oauth/usage accepts it and reports the five-hour and seven-day windows. On macOS the
  // token lives in Keychain when ~/.claude/.credentials.json is absent.
  const claudeToken = process.env.CLAUDE_OAUTH ?? (() => {
    try { return JSON.parse(readFileSync(CLAUDE_CREDS, 'utf8')).claudeAiOauth?.accessToken; } catch {}
    if (process.platform === 'darwin') {
      try {
        const raw = spawnSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 5000 }).stdout;
        return JSON.parse(raw).claudeAiOauth?.accessToken ?? null;
      } catch {}
    }
    return null;
  })();
  const agyOn = providerRows().some((r) => r.name === 'Antigravity');
  const [c, a] = await Promise.allSettled([
    claudeToken ? get(CLAUDE_USAGE, { headers: { authorization: `Bearer ${claudeToken}`, 'anthropic-beta': 'oauth-2025-04-20' } }) : Promise.resolve(null),
    agyOn ? get(AGY_QUOTA, { headers: { authorization: `Bearer ${AGY_KEY}` } }) : Promise.resolve(null),
  ]);
  if (c.status === 'fulfilled' && c.value?.ok) {
    try {
      const d = JSON.parse(c.value.body);
      out.claude = ['five_hour', 'seven_day'].flatMap((w) => (d[w] ? [{ window: w, used: d[w].utilization_precise ?? d[w].utilization, resets: d[w].resets_at }] : []));
    } catch { out.claude = 'unreadable'; }
  } else if (c.status === 'rejected' || c.value) out.claude = c.status === 'rejected' ? String(c.reason?.message ?? c.reason) : `http ${c.value?.status}`;
  if (a.status === 'fulfilled' && a.value?.ok) {
    try {
      const d = JSON.parse(a.value.body);
      out.agy = (d.buckets ?? []).map((b) => ({ model: b.modelId, left: b.remainingFraction, resets: b.resetTime }));
    } catch { out.agy = 'unreadable'; }
  } else if (a.status === 'rejected' || a.value) out.agy = a.status === 'rejected' ? String(a.reason?.message ?? a.reason) : `http ${a.value?.status}`;
  return out;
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
  if (lim?.claude === null) lines.push('Claude Max   no OAuth token at ~/.claude/.credentials.json; set CLAUDE_OAUTH');
  else if (typeof lim?.claude === 'string') lines.push(`Claude Max   unavailable: ${lim.claude}`);
  else if (lim?.claude) for (const w of lim.claude) lines.push(`Claude Max   ${w.window.padEnd(11)} ${String(w.used).padStart(5)}% used  resets ${t(w.resets)}`);
  if (typeof lim?.agy === 'string') lines.push(`Google AI Pro unavailable: ${lim.agy}`);
  else if (Array.isArray(lim?.agy)) {
    const low = lim.agy.filter((b) => b.left !== undefined).sort((x, y) => x.left - y.left);
    for (const b of low.slice(0, 3)) lines.push(`Google AI Pro ${String(b.model).padEnd(26)} ${(b.left * 100).toFixed(1)}% left  reset ${t(b.resets)}`);
    if (low.length > 3) lines.push(`Google AI Pro ... ${low.length - 3} more Gemini models, all above ${(low[3].left * 100).toFixed(1)}%`);
  }
  return lines.join('\n');
}

async function selftest() {
  const tmp = join(process.env.TMPDIR ?? '/tmp', `usage-selftest-${process.pid}.jsonl`);
  record({ t: Date.now(), alias: 'ds41', model: 'batchwell/deepseek-v4.1-flash-uncensored', provider: 'Batchwell', in: 100, out: 20 }, tmp);
  record({ t: Date.now(), alias: 'ds41', model: 'batchwell/deepseek-v4.1-flash-uncensored', provider: 'Batchwell', in: 50, out: 10, err: 1 }, tmp);
  record({ t: Date.now(), alias: 'opus', model: 'claude-opus-5-5', provider: 'Claude Max', in: 2, out: 400, cached: 40_000 }, tmp);
  appendFileSync(tmp, 'half a line, no json\n');
  const rows = agg(load(tmp));
  assert.equal(rows.length, 2, 'a junk line must not drop the ledger');
  const ds = rows.find((r) => r.alias === 'ds41');
  // the errored call is counted, and the prompt it spent before failing is priced with the rest
  assert.deepEqual([ds.calls, ds.err, ds.in, ds.out], [2, 1, 150, 30]);
  assert.deepEqual([ds.model, ds.provider], ['batchwell/deepseek-v4.1-flash-uncensored', 'Batchwell']);
  assert.equal(rows.find((r) => r.alias === 'opus').cached, 40_000);
  assert.equal(load(join(process.env.TMPDIR ?? '/tmp', 'usage-selftest-nope.jsonl')).length, 0, 'a missing ledger is empty, not a throw');
  // sorted by spend, so the model that costs the most is the first row
  assert.equal(rows[0].alias, 'opus');
  assert.equal(k(1_234_000), '1.2M');
  assert.equal(k(999), '999');
  const now = Date.now();
  assert.equal(ago(now - 30_000, now), '30s');
  assert.equal(ago(now - 7_200_000, now), '2h');
  assert.equal(ago(0, now), '-');
  const text = render(rows, { claude: [{ window: 'five_hour', used: 15.2, resets: '2026-12-06T09:30:00Z' }], agy: [{ model: 'gemini-4-hydrogen-high', left: 0.9856, resets: '2026-12-06T12:00:00Z' }] }, { now });
  // 430 out: the errored call is counted and its prompt billed, because the provider charged for it
  assert.match(text, /^tokens per model — 3 calls, 430 out/);
  assert.match(text, /Claude Max\s+five_hour\s+15\.2% used\s+resets 2026-12-06 09:30/);
  assert.match(text, /Google AI Pro gemini-4-hydrogen-high\s+98\.6% left/);
  // an unreachable endpoint is reported as the reason, not as a fake zero
  assert.match(render([], { claude: 'http 401', agy: 'fetch failed' }), /Claude Max {3}unavailable: http 401[\s\S]*Google AI Pro unavailable: fetch failed/);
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
    const rows = agg(load().filter((r) => (r.t ?? 0) >= since));
    // --no-limit keeps the table usable with no network at all; the ledger never needs one
    const lim = argv.includes('--no-limit') ? null : await limits();
    if (argv.includes('--json')) console.log(JSON.stringify({ models: rows, limits: lim }, null, 2));
    else console.log(render(rows, lim));
  }
}

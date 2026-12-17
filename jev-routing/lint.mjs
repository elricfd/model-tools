#!/usr/bin/env node
// Claude Code PostToolUse hook on Edit|Write|MultiEdit: semantic lint through Jev
// a change adding more than MIN_ADDED lines of code is judged against every rule in lint-rules.txt in one request;
// rules Jev answers yes to above FLAG go back to Claude (exit 2, stderr), anything else lets the edit stand silently
// node lint.mjs --selftest   |   node lint.mjs --report (sums up the lint events in the routing log)
import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiKey } from './typesafe.mjs';
import { emitRoute, ROUTING_LOG } from './usage.mjs';

const MIN_ADDED = 15;
// noul starting threshold from docs.typesafe.ai/primitives/noul; tune against the kind:'lint' events in the routing log
const FLAG = 0.7;
// shortcut: each side is cut at 40k chars to stay under Jev's 32k-token per-question context, so a huge rewrite is judged on its start
const CAP = 40000;
const PROSE = new Set(['.md', '.mdx', '.txt', '.rst', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.lock', '.csv', '.tsv', '.log', '.ini', '.env', '.xml', '.svg']);
const NOTE = '`before` is the code the edit replaced (empty for a new file) and `after` is the code written in its place; "the added code" means what `after` adds over `before`. `packages` lists the dependencies the project declares in its nearest package.json, requirements.txt, pyproject.toml or Cargo.toml, so they are installed and available to import.';

export const rules = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

const lines = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
// non-blank lines in after that before does not have, counted as a multiset so moved lines are not new
export function added(before, after) {
  const left = new Map();
  for (const l of lines(before)) left.set(l, (left.get(l) ?? 0) + 1);
  return lines(after).filter((l) => { const n = left.get(l); if (n) { left.set(l, n - 1); return false; } return true; }).length;
}

// hook payload -> { file, before, after } for a code file, else null
export function change({ tool_name: tool, tool_input: i = {}, tool_response: r = {}, cwd }) {
  const path = i.file_path;
  if (!path || PROSE.has(extname(path).toLowerCase())) return null;
  // a file outside cwd (Codeg runs chats from its own session folder) keeps its absolute path
  const rel = cwd ? relative(cwd, path) : '', file = rel && !rel.startsWith('..') ? rel : path;
  if (tool === 'Write') return { file, before: typeof r.originalFile === 'string' ? r.originalFile : '', after: i.content ?? '' };
  if (tool === 'Edit') return { file, before: i.old_string ?? '', after: i.new_string ?? '' };
  if (tool === 'MultiEdit') return { file, before: (i.edits ?? []).map((e) => e.old_string).join('\n\n'), after: (i.edits ?? []).map((e) => e.new_string).join('\n\n') };
  return null;
}

// shortcut: line-based toml reading takes keys of *dependencies sections and the strings of a dependencies = [...] array;
// an inline table or array spread over several lines under a dependency key is missed
export function tomlDeps(t) {
  const out = [], name = (str) => str.match(/^[A-Za-z0-9][\w.-]*/)?.[0];
  let sec = '', arr = false;
  for (const raw of t.split('\n')) {
    const l = raw.replace(/\s#.*$/, '').trim(), bare = l.replace(/"[^"]*"|'[^']*'/g, '');
    const strs = () => [...l.matchAll(/["']([^"']+)["']/g)].map((m) => name(m[1])).filter(Boolean);
    if (arr) { out.push(...strs()); arr = !bare.includes(']'); continue; }
    const h = l.match(/^\[+(.+?)\]+$/);
    if (h) { sec = h[1]; const sub = sec.match(/dependencies\.["']?([\w.-]+)["']?$/); if (sub) out.push(sub[1]); continue; }
    if (/^dependencies\s*=\s*\[/.test(l)) { out.push(...strs()); arr = !bare.slice(bare.indexOf('[') + 1).includes(']'); continue; }
    if (/dependencies$/.test(sec)) { const k = l.match(/^["']?([\w.-]+)["']?\s*=/)?.[1]; if (k) out.push(k); }
  }
  return out;
}

const MANIFESTS = {
  'package.json': (t) => { const j = JSON.parse(t); return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(j[k] ?? {})); },
  'requirements.txt': (t) => t.split('\n').map((l) => l.trim().match(/^[A-Za-z0-9][\w.-]*/)?.[0]).filter(Boolean),
  'pyproject.toml': tomlDeps,
  'Cargo.toml': tomlDeps,
};
// declared dependencies from the manifests in the nearest folder that has one, searching up to the repo root
// skipped: go.mod, Gemfile, composer.json, add when a project in one of those languages is linted
export function packages(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const found = Object.keys(MANIFESTS).filter((m) => existsSync(join(d, m)));
    if (found.length) return [...new Set(found.flatMap((m) => { try { return MANIFESTS[m](readFileSync(join(d, m), 'utf8')); } catch { return []; } }))].slice(0, 400);
    if (existsSync(join(d, '.git')) || dirname(d) === d) return [];
  }
}

export function request(c, rs) {
  return {
    model: 'jev-latest',
    state: { note: NOTE, file: c.file, packages: c.packages ?? [], before: c.before.slice(0, CAP), after: c.after.slice(0, CAP) },
    questions: Object.fromEntries(rs.map((q, n) => [`r${n}`, { type: 'noul', instructions: q }])),
  };
}

// -> { status, flags: [{ rule, p }] }; any failure is status unavailable with no flags, so a Jev outage never blocks an edit
export async function lint(c, rs, key = apiKey()) {
  if (!key) return { status: 'unavailable', reason: 'TYPESAFE_API_KEY not set', flags: [] };
  try {
    const res = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(request(c, rs)),
      signal: AbortSignal.timeout(25000),
    });
    const body = await res.text();
    if (!res.ok) return { status: 'unavailable', reason: `http ${res.status}: ${body.slice(0, 200)}`, flags: [] };
    const a = JSON.parse(body).answers;
    return { status: 'ok', flags: rs.map((rule, n) => ({ rule, p: a[`r${n}`]?.noul })).filter((f) => f.p > FLAG) };
  } catch (e) {
    return { status: 'unavailable', reason: e.message, flags: [] };
  }
}

// a flag Claude has already answered for a file costs a turn each time it repeats, so each (file, rule) shows once per session
const SEEN = join(dirname(ROUTING_LOG), 'lint-seen.json');
// shortcut: parallel subagents can both read before either writes, so a flag may still show twice
export function unseen(session, file, flags, path = SEEN, now = Date.now()) {
  if (!session) return flags;
  let seen = {};
  try { seen = JSON.parse(readFileSync(path, 'utf8')); } catch {}
  const s = (seen[session] ??= { t: now, keys: [] }), key = (f) => `${file}\t${f.rule}`;
  const fresh = flags.filter((f) => !s.keys.includes(key(f)));
  s.keys.push(...fresh.map(key));
  s.t = now;
  for (const [k, v] of Object.entries(seen)) if (now - v.t > 2 * 86400000) delete seen[k];
  // a lost record only means a flag repeats
  try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(seen)); } catch {}
  return fresh;
}

export const message = (file, flags) => [
  `Semantic lint (Jev) flagged the change to ${file}:`,
  ...flags.map((f) => `- ${f.rule} (p=${f.p.toFixed(2)})`),
  'Fix each flag that holds. Jev sees only this change, so where a flag is wrong for the code around it, leave the code and say why in one line.',
].join('\n');

// routing-log text -> what the lint has judged, flagged and cost; whether a flag was right is not in the log
// shortcut: a flag is logged by rule index, so events from before an edit to lint-rules.txt can carry the wrong rule text
export function report(text, rs) {
  const ev = text.split('\n').flatMap((l) => { try { const e = JSON.parse(l); return e.kind === 'lint' ? [e] : []; } catch { return []; } });
  const ok = ev.filter((e) => e.status === 'ok'), ms = ok.map((e) => e.ms).sort((a, b) => a - b), per = new Map();
  for (const e of ok) for (const [n] of e.flags) per.set(n, (per.get(n) ?? 0) + 1);
  return [
    `${ev.length} edits judged, ${ev.length - ok.length} with Jev unavailable, median ${ms[ms.length >> 1] ?? 0} ms`,
    `${ok.filter((e) => e.flags.length).length} flagged, ${ok.filter((e) => e.shown).length} shown to Claude`,
    ...[...per].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${c}x ${rs[n] ?? `rule ${n}`}`),
  ].join('\n');
}

async function selftest() {
  assert.equal(report([{ kind: 'lint', status: 'ok', flags: [[1, 0.8]], shown: 1, ms: 30 }, { kind: 'lint', status: 'ok', flags: [], shown: 0, ms: 10 }, { kind: 'lint', status: 'unavailable', flags: [], shown: 0, ms: 5 }, { kind: 'decide' }].map((e) => JSON.stringify(e)).join('\n') + '\nbroken', ['q0?', 'q1?']),
    '3 edits judged, 1 with Jev unavailable, median 30 ms\n1 flagged, 1 shown to Claude\n1x q1?');
  assert.deepEqual(rules('# c\n\n a? \nb?\n'), ['a?', 'b?']);
  assert.equal(added('a\nb\n', 'b\na\n\nc'), 1);
  assert.equal(added('x\nx', 'x\nx\nx'), 1);
  assert.equal(change({ tool_name: 'Edit', tool_input: { file_path: '/r/README.md', old_string: '', new_string: 'x' } }), null);
  assert.equal(change({ tool_name: 'Read', tool_input: { file_path: '/r/a.js' } }), null);
  assert.deepEqual(change({ tool_name: 'Write', cwd: '/r', tool_input: { file_path: '/r/src/a.js', content: 'n' }, tool_response: { originalFile: null } }), { file: join('src', 'a.js'), before: '', after: 'n' });
  assert.equal(change({ tool_name: 'Write', tool_input: { file_path: '/a.py', content: 'n' }, tool_response: { originalFile: 'o' } }).before, 'o');
  assert.equal(change({ tool_name: 'Edit', cwd: '/s/chat', tool_input: { file_path: '/code/x/a.cs', old_string: '', new_string: 'n' } }).file, '/code/x/a.cs');
  assert.deepEqual(change({ tool_name: 'MultiEdit', tool_input: { file_path: '/a.py', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } }), { file: '/a.py', before: 'a\n\nc', after: 'b\n\nd' });
  const rq = request({ file: 'a.js', before: '', after: 'x'.repeat(CAP + 5) }, ['q0?', 'q1?']);
  assert.equal(rq.state.after.length, CAP);
  assert.deepEqual(rq.state.packages, []);
  assert.deepEqual(tomlDeps('[package]\nname = "x"\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n"tokio" = "1" # rt\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2"\n[dev-dependencies.insta]\nversion = "1"'), ['serde', 'tokio', 'libc', 'insta']);
  assert.deepEqual(tomlDeps('[project]\nname = "y"\ndependencies = [\n  "httpx>=0.27",\n  "uvicorn[standard]",\n  \'rich\',\n]\nversion = "1"\n[tool.poetry.dependencies]\npython = "^3.11"'), ['httpx', 'uvicorn', 'rich', 'python']);
  assert.deepEqual(tomlDeps('[project]\ndependencies = ["a==1", "b"]\nx = "c"'), ['a', 'b']);
  const tmp = mkdtempSync(join(tmpdir(), 'lint-'));
  try {
    mkdirSync(join(tmp, '.git'));
    mkdirSync(join(tmp, 'src/deep'), { recursive: true });
    writeFileSync(join(tmp, 'package.json'), JSON.stringify({ dependencies: { 'csv-parse': '^5' }, devDependencies: { vitest: '^3' } }));
    writeFileSync(join(tmp, 'requirements.txt'), '# c\n-r base.txt\nrequests>=2\n\ncsv-parse\n');
    assert.deepEqual(packages(join(tmp, 'src/deep')), ['csv-parse', 'vitest', 'requests']);
    rmSync(join(tmp, 'package.json'));
    rmSync(join(tmp, 'requirements.txt'));
    assert.deepEqual(packages(join(tmp, 'src')), []);
    const sf = join(tmp, 'seen.json'), f0 = { rule: 'q0?', p: 0.9 }, f1 = { rule: 'q1?', p: 0.8 };
    assert.deepEqual(unseen('s1', '/a.js', [f0], sf, 0), [f0]);
    assert.deepEqual(unseen('s1', '/a.js', [f0, f1], sf, 1), [f1]);
    assert.deepEqual(unseen('s1', '/b.js', [f0], sf, 2), [f0]);
    assert.deepEqual(unseen('s2', '/a.js', [f0], sf, 3), [f0]);
    assert.deepEqual(unseen(undefined, '/a.js', [f0], sf, 4), [f0]);
    unseen('s3', '/c.js', [], sf, 3 * 86400000);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(sf, 'utf8'))), ['s3']);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  assert.deepEqual(rq.questions.r1, { type: 'noul', instructions: 'q1?' });
  // every rule in the shipped file is one question
  assert.ok(rules(readFileSync(join(import.meta.dirname, 'lint-rules.txt'), 'utf8')).length >= 5);
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ answers: { r0: { type: 'noul', noul: 0.9 }, r1: { type: 'noul', noul: 0.4 } } }));
    assert.deepEqual(await lint({ file: 'a', before: '', after: '' }, ['q0?', 'q1?'], 'k'), { status: 'ok', flags: [{ rule: 'q0?', p: 0.9 }] });
    globalThis.fetch = async () => new Response('busy', { status: 429 });
    assert.equal((await lint({ file: 'a', before: '', after: '' }, ['q0?'], 'k')).status, 'unavailable');
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.deepEqual((await lint({ file: 'a', before: '', after: '' }, ['q0?'], 'k')).flags, []);
  } finally { globalThis.fetch = real; }
  assert.match(message('a.js', [{ rule: 'q?', p: 0.912 }]), /- q\? \(p=0\.91\)/);
  console.log('lint selftest ok');
}

async function hook() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let input, c;
  try { input = JSON.parse(raw); c = change(input); } catch { return; }
  const n = c ? added(c.before, c.after) : 0;
  if (n <= MIN_ADDED) return;
  c.packages = packages(dirname(input.tool_input.file_path));
  const rs = rules(readFileSync(join(import.meta.dirname, 'lint-rules.txt'), 'utf8'));
  const t0 = Date.now();
  const out = await lint(c, rs);
  const shown = unseen(input.session_id, input.tool_input.file_path, out.flags);
  emitRoute({ id: randomBytes(4).toString('hex'), kind: 'lint', phase: 'done', file: c.file, added: n, status: out.status, flags: out.flags.map((f) => [rs.indexOf(f.rule), +f.p.toFixed(2)]), shown: shown.length, ...(out.reason ? { reason: out.reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
  if (shown.length) { process.stderr.write(message(c.file, shown) + '\n'); process.exitCode = 2; }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--report') console.log(report(existsSync(ROUTING_LOG) ? readFileSync(ROUTING_LOG, 'utf8') : '', rules(readFileSync(join(import.meta.dirname, 'lint-rules.txt'), 'utf8'))));
  else await (process.argv[2] === '--selftest' ? selftest() : hook());
}

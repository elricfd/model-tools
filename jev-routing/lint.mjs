#!/usr/bin/env node
// Codex PostToolUse hook on Edit|Write|MultiEdit|apply_patch + shared engine for jev_check (decider.mjs)
// routes code, writing (no-ai-slop) and UI design (anti-slop) to Jev noul rules in one request;
// rules Jev answers yes to above FLAG go back to the agent, anything else passes silently
// node lint.mjs --selftest | --report | --check <code|writing|design> <file>
import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './redact.mjs';
import { apiKey, systemone } from './typesafe.mjs';
import { emitRoute, ROUTING_LOG } from './usage.mjs';
import { CODE_BRIEF, DESIGN_MODULES, DESIGN_SELECT, WRITING_BRIEF } from './slop-briefs.mjs';
import { addedLines, styleProblems } from './style.mjs';

const MIN_ADDED = 15;
const MIN_ADDED_WRITING = 8;
const MIN_ADDED_WORDS = 80;
// noul starting threshold from docs.typesafe.ai/primitives/noul; tune against the kind:'lint' events in the routing log
const FLAG = 0.7;
const BRIEF_PICK = 0.5;
// shortcut: each side is cut at 40k chars to stay under Jev's 32k-token per-question context, so a huge rewrite is judged on its start
const CAP = 40000;
const IGNORE_EXT = new Set(['.json', '.jsonl', '.yaml', '.yml', '.toml', '.lock', '.csv', '.tsv', '.log', '.ini', '.env', '.xml', '.svg', '.map', '.snap', '.wasm', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.woff', '.woff2', '.ttf']);
const IGNORE_BASE = new Set(['license', 'changelog.md', 'package-lock.json', 'cargo.lock', 'gemini.md', 'agents.md']);
const WRITING_EXT = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.org', '.tex']);
const DESIGN_EXT = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less']);
const UI_CODE_EXT = new Set(['.jsx', '.tsx', '.vue', '.svelte', '.astro']);
const EMBEDDED_UI = /<!doctype\s+html|<html\b|<style\b|<body\b/i;
const RULE_FILES = { code: 'lint-rules.txt', writing: 'lint-writing-rules.txt', design: 'lint-design-rules.txt' };
const TIER_ORDER = { HARD: 0, PURPOSE: 1, QUALITY: 2 };
const NOTES = {
  code: '`before` is the code the edit replaced (empty for a new file) and `after` is the code written in its place; "the added code" means what `after` adds over `before`. `packages` lists the dependencies the project declares in its nearest package.json, requirements.txt, pyproject.toml or Cargo.toml, so they are installed and available to import.',
  writing: '`before` is the text replaced (empty for a new file or full draft check) and `after` is the text to evaluate; judge only what `after` adds or presents. Ignore phrases inside quotes or code blocks when judging style, and keep deliberate personal voice (bluntness, humor, honest uncertainty, varied cadence).',
  design: '`before` is the UI code replaced (empty for a new file or full check) and `after` is the UI code to evaluate; judge what `after` adds or builds. Where a technique has an explicit comment or design token stating its hierarchy or brand purpose, do not flag Purpose-Gate rules.',
  'code+design': '`before` is the code/UI replaced (empty for a new file) and `after` is what was written in its place; judge both code quality and UI design rules on what `after` adds. `packages` lists declared dependencies available to import. Respect explicit comments or design tokens justifying visual techniques.',
};

// parse `[TIER] question? | fix hint` lines; tier and fix are optional
export function parseRules(text, domain = 'code') {
  const out = [];
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const pipe = l.indexOf(' | ');
    const head = (pipe >= 0 ? l.slice(0, pipe) : l).trim();
    const fix = pipe >= 0 ? l.slice(pipe + 3).trim() : '';
    const m = head.match(/^\[(HARD|PURPOSE|QUALITY)\]\s+(.+)$/);
    out.push({ domain, idx: out.length, tier: m ? m[1] : null, rule: m ? m[2] : head, fix });
  }
  return out;
}

export const rules = (text) => parseRules(text).map((r) => r.rule);

export function loadRules(domains) {
  const list = Array.isArray(domains) ? domains : [domains];
  return list.flatMap((d) => {
    const f = RULE_FILES[d];
    if (!f) throw new Error(`unknown lint domain ${d}`);
    return parseRules(readFileSync(join(import.meta.dirname, f), 'utf8'), d);
  });
}

const sensitive = (base) => /^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|id_(?:rsa|ed25519|ecdsa)$)|\.(?:pem|key|p12|pfx)$/.test(base);

// file path + optional added text -> rule domains to evaluate, or [] when ignored
export function domainsFor(path, after = '') {
  if (!path) return [];
  const base = basename(path).toLowerCase();
  if (sensitive(base) || IGNORE_BASE.has(base) || /^lint-.*rules\.txt$/.test(base)) return [];
  const ext = extname(base);
  if (IGNORE_EXT.has(ext) || base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.d.ts')) return [];
  if (WRITING_EXT.has(ext)) return ['writing'];
  if (DESIGN_EXT.has(ext)) return ['design'];
  if (UI_CODE_EXT.has(ext)) return ['code', 'design'];
  return EMBEDDED_UI.test(String(after ?? '')) ? ['code', 'design'] : ['code'];
}

export const added = (before, after) => addedLines(before, after).length;
// prose paragraphs often sit on one markdown line, so word count catches rewrites under the line floor
export const addedWords = (before, after) => addedLines(before, after).join(' ').split(/\s+/).filter(Boolean).length;

export function shouldLint(c) {
  if (!c?.domains?.length) return false;
  if (c.domains.length === 1 && c.domains[0] === 'writing') {
    return added(c.before, c.after) > MIN_ADDED_WRITING || addedWords(c.before, c.after) > MIN_ADDED_WORDS;
  }
  return added(c.before, c.after) > MIN_ADDED;
}

// hook payload -> { file, before, after, domains } for a lintable file, else null
export function change({ tool_name: tool, tool_input: i = {}, tool_response: r = {}, cwd }) {
  const path = i.file_path;
  if (!path) return null;
  // a file outside cwd keeps its absolute path
  const rel = cwd ? relative(cwd, path) : '', file = rel && !rel.startsWith('..') ? rel : path;
  let before, after;
  if (tool === 'Write') { before = typeof r.originalFile === 'string' ? r.originalFile : ''; after = i.content ?? ''; }
  else if (tool === 'Edit') { before = i.old_string ?? ''; after = i.new_string ?? ''; }
  else if (tool === 'MultiEdit') { before = (i.edits ?? []).map((e) => e.old_string).join('\n\n'); after = (i.edits ?? []).map((e) => e.new_string).join('\n\n'); }
  else return null;
  const domains = domainsFor(path, after);
  return domains.length ? { file, before, after, domains } : null;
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

// pure-js WCAG 2.x contrast ratio (anti-slop R-25); unrounded threshold comparison matches antislop-human/contrast-check.py
const NAMED_RGB = { black: [0, 0, 0], white: [255, 255, 255] };
export function parseHex(v) {
  const s = String(v ?? '').trim();
  if (Object.hasOwn(NAMED_RGB, s.toLowerCase())) return NAMED_RGB[s.toLowerCase()];
  let h = s.replace(/^#/, '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`expected hex color like #FFFFFF, got ${JSON.stringify(v)}`);
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
const lin = (ch) => { const c = ch / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export function contrastRatio(a, b) {
  const la = lum(parseHex(a)), lb = lum(parseHex(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
export function checkContrast(pairs) {
  return (pairs ?? []).map((p) => {
    const [fg, bg] = Array.isArray(p) ? p : [p?.fg, p?.bg];
    try {
      const raw = contrastRatio(fg, bg);
      return { fg, bg, ratio: +raw.toFixed(2), normal: raw >= 4.5 ? 'PASS' : 'FAIL', large: raw >= 3.0 ? 'PASS' : 'FAIL' };
    } catch (e) {
      return { fg, bg, error: e.message };
    }
  });
}

const normRules = (rs) => rs.map((r, idx) => (typeof r === 'string' ? { domain: 'code', idx, tier: null, rule: r, fix: '' } : r));

function noteFor(c) {
  const ds = c.domains ?? ['code'];
  if (ds.includes('code') && ds.includes('design')) return NOTES['code+design'];
  return NOTES[ds[0]] ?? NOTES.code;
}

export function request(c, rs) {
  const list = normRules(rs);
  const state = { note: noteFor(c) };
  if (c.file) state.file = redact(c.file);
  if (c.context) state.context = redact(String(c.context)).slice(0, 4000);
  if (!c.domains || c.domains.includes('code')) state.packages = (c.packages ?? []).map(redact);
  state.before = redact(String(c.before ?? '')).slice(0, CAP);
  state.after = redact(String(c.after ?? '')).slice(0, CAP);
  if (state.after.includes('[REDACTED]')) state.note += ' [REDACTED] replaces a possible credential. Judge hardcoded literals by their use, even though their values are hidden.';
  return {
    model: 'jev-latest',
    state,
    questions: Object.fromEntries(list.map((r, n) => [`r${n}`, { type: 'noul', instructions: r.rule }])),
  };
}

// one fetch for every Jev hook lives in typesafe.mjs; this keeps the { ok } shape the callers below read
async function systemOne(payload, key, timeout = 25000) {
  const { answers, reason } = await systemone(payload, timeout, key);
  return answers ? { ok: true, answers } : { ok: false, reason };
}

// -> { status, flags: [{ rule, fix, tier, domain, idx, p }] }; any failure is status unavailable with no flags, so a Jev outage never blocks an edit
export async function lint(c, rs, key = apiKey()) {
  const list = normRules(rs);
  const r = await systemOne(request(c, list), key);
  if (!r.ok) return { status: 'unavailable', reason: r.reason, flags: [] };
  const flags = list.map((item, n) => ({ ...item, p: r.answers[`r${n}`]?.noul }))
    .filter((f) => typeof f.p === 'number' && f.p > FLAG)
    .sort((a, b) => (TIER_ORDER[a.tier] ?? 9) - (TIER_ORDER[b.tier] ?? 9) || b.p - a.p);
  return { status: 'ok', flags };
}

// infer domain when caller omits it: file extension first, then Jev choice, then light heuristic
export async function inferDomain({ domain, file, text, context, contrast } = {}, key = apiKey()) {
  if (domain && Object.hasOwn(RULE_FILES, domain)) return { domains: [domain], via: 'arg' };
  if (file) {
    const ds = domainsFor(file, text);
    if (ds.length) return { domains: ds, via: 'file' };
  }
  if (contrast?.length && !text && !context) return { domains: ['design'], via: 'contrast' };
  const sample = redact(String(context || text || '')).slice(0, 8000);
  if (sample && key) {
    const r = await systemOne({
      model: 'jev-latest',
      state: sample,
      questions: {
        d: {
          type: 'choice',
          instructions: 'Which review domain best matches this task or artifact?',
          criteria: {
            writing: 'prose, article, blog post, newsletter, email, marketing copy, README, or document writing/editing',
            design: 'web page, UI component, CSS/HTML/JSX styling, layout, dashboard, accessibility, or visual design',
            code: 'backend, CLI, script, library, or general programming logic without UI layout or long-form prose',
          },
        },
      },
    }, key, 15000);
    const ch = r.ok ? r.answers?.d?.choice : null;
    if (ch && Object.hasOwn(RULE_FILES, ch)) return { domains: [ch], via: 'jev' };
  }
  if (EMBEDDED_UI.test(sample) || /className=|@media\s*\(|grid-template|flex-direction|backdrop-filter/i.test(sample)) return { domains: ['design'], via: 'fallback' };
  if (/\b(?:function|const|import|export|def |class |async |return )\b/.test(sample)) return { domains: ['code'], via: 'fallback' };
  return { domains: ['writing'], via: 'fallback' };
}

// on-demand pre-flight brief; for design with context, Jev selects only the relevant anti-slop modules
export async function brief({ domain, context = '' } = {}, key = apiKey()) {
  if (domain === 'writing') return { status: 'ok', mode: 'brief', domain: 'writing', modules: ['writing'], brief: WRITING_BRIEF };
  if (domain === 'code') return { status: 'ok', mode: 'brief', domain: 'code', modules: ['code'], brief: CODE_BRIEF };
  const fallback = ['core', 'ui', 'human', 'mobile'];
  if (!context || !String(context).trim()) {
    return { status: 'ok', mode: 'brief', domain: 'design', modules: fallback, brief: fallback.map((m) => DESIGN_MODULES[m]).join('\n\n') };
  }
  const r = await systemOne({
    model: 'jev-latest',
    state: { task: redact(String(context)).slice(0, 4000) },
    questions: Object.fromEntries(Object.entries(DESIGN_SELECT).map(([k, instructions]) => [k, { type: 'noul', instructions }])),
  }, key, 15000);
  if (!r.ok) {
    return { status: 'unavailable', reason: r.reason, mode: 'brief', domain: 'design', modules: fallback, brief: fallback.map((m) => DESIGN_MODULES[m]).join('\n\n') };
  }
  const picked = Object.keys(DESIGN_SELECT).filter((k) => (r.answers[k]?.noul ?? 0) >= BRIEF_PICK);
  const modules = ['core', ...(picked.length ? picked : ['ui'])];
  return { status: 'ok', source: 'jev', mode: 'brief', domain: 'design', modules, brief: modules.map((m) => DESIGN_MODULES[m]).join('\n\n') };
}

// unified MCP entry point for jev_check (mode: "check" | "brief")
export async function jevCheck(args = {}, key = apiKey()) {
  const mode = args?.mode === 'brief' ? 'brief' : 'check';
  const t0 = Date.now();
  const contrast = Array.isArray(args?.contrast) && args.contrast.length ? checkContrast(args.contrast) : null;
  if (mode === 'brief') {
    const { domains } = await inferDomain(args, key);
    const domain = domains.includes('design') ? 'design' : domains[0];
    const out = await brief({ domain, context: args?.context }, key);
    emitRoute({ id: randomBytes(4).toString('hex'), kind: 'lint', source: 'mcp', mode: 'brief', domain, status: out.status, modules: out.modules, ...(out.reason ? { reason: out.reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
    return out;
  }
  let text = typeof args?.text === 'string' ? args.text : '';
  const file = args?.file ? String(args.file) : '';
  if (file && sensitive(basename(file).toLowerCase())) return { status: 'error', mode: 'check', reason: 'sensitive file excluded' };
  if (!text && file) {
    try { text = readFileSync(file, 'utf8'); }
    catch (e) { return { status: 'error', mode: 'check', reason: `cannot read ${file}: ${e.message}` }; }
  }
  if (!text && contrast) {
    const clean = contrast.every((c) => !c.error && c.normal === 'PASS');
    return { status: 'ok', mode: 'check', domain: 'design', clean, flags: [], contrast };
  }
  if (!text) return { status: 'error', mode: 'check', reason: 'provide text, file, contrast pairs, or mode:"brief"' };
  const { domains } = await inferDomain({ ...args, text }, key);
  const domainLabel = domains.join('+');
  const rs = loadRules(domains);
  const c = { file, before: '', after: text, domains, context: args?.context, ...(domains.includes('code') && file ? { packages: packages(dirname(file)) } : {}) };
  const out = await lint(c, rs, key);
  const flags = out.flags.map((f) => ({ ...(f.tier ? { tier: f.tier } : {}), ...(domains.length > 1 ? { domain: f.domain } : {}), ...(f.fix ? { fix: f.fix } : { rule: f.rule }), p: +f.p.toFixed(2) }));
  const contrastFail = contrast ? contrast.some((x) => x.error || x.normal === 'FAIL') : false;
  emitRoute({ id: randomBytes(4).toString('hex'), kind: 'lint', source: 'mcp', mode: 'check', domain: domainLabel, ...(file ? { file: redact(file) } : {}), status: out.status, flags: out.flags.map((f) => [flagKey(f), +f.p.toFixed(2)]), shown: flags.length, ...(out.reason ? { reason: out.reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
  return {
    status: out.status,
    ...(out.status === 'ok' ? { source: 'jev', clean: flags.length === 0 && !contrastFail } : { reason: out.reason }),
    mode: 'check',
    domain: domainLabel,
    flags,
    ...(contrast ? { contrast } : {}),
  };
}

// a flag Codex has already answered for a file costs a turn each time it repeats, so each (file, rule) shows once per session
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
  `Lint for ${file}:`,
  ...flags.map((f) => `- ${f.tier ? `[${f.tier}] ` : ''}${f.fix || f.rule}`),
  'Fix what holds. The check sees only this change, so if one is wrong in context, leave it and say why in one line.',
].join('\n');

const flagKey = (f) => (f.domain && f.domain !== 'code' ? `${f.domain}:${f.idx}` : f.idx);

// routing-log text -> what the lint has judged, flagged and cost; whether a flag was right is not in the log
// shortcut: a flag is logged by rule index, so events from before an edit to a rules file can carry the wrong rule text
export function report(text, rs) {
  const byDomain = Array.isArray(rs) ? { code: rs } : rs;
  const ev = text.split('\n').flatMap((l) => { try { const e = JSON.parse(l); return e.kind === 'lint' && e.mode !== 'brief' ? [e] : []; } catch { return []; } });
  const ok = ev.filter((e) => e.status === 'ok'), ms = ok.map((e) => e.ms).sort((a, b) => a - b), per = new Map();
  for (const e of ok) {
    for (const [k] of e.flags ?? []) {
      const key = typeof k === 'number' && e.domain && e.domain !== 'code' && !e.domain.includes('+') ? `${e.domain}:${k}` : k;
      per.set(key, (per.get(key) ?? 0) + 1);
    }
  }
  const label = (k) => {
    if (typeof k === 'string' && k.includes(':')) {
      const [d, n] = k.split(':');
      const r = byDomain[d]?.[Number(n)];
      return `[${d}] ${typeof r === 'string' ? r : r?.rule ?? `rule ${n}`}`;
    }
    const r = byDomain.code?.[k];
    return typeof r === 'string' ? r : r?.rule ?? `rule ${k}`;
  };
  return [
    `${ev.length} edits judged, ${ev.length - ok.length} with Jev unavailable, median ${ms[ms.length >> 1] ?? 0} ms`,
    `${ok.filter((e) => e.flags?.length).length} flagged, ${ok.filter((e) => e.shown).length} shown to Codex`,
    ...[...per].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${c}x ${label(k)}`),
  ].join('\n');
}

async function selftest() {
  assert.equal(report([{ kind: 'lint', status: 'ok', flags: [[1, 0.8]], shown: 1, ms: 30 }, { kind: 'lint', status: 'ok', flags: [], shown: 0, ms: 10 }, { kind: 'lint', status: 'unavailable', flags: [], shown: 0, ms: 5 }, { kind: 'lint', mode: 'brief', status: 'ok', ms: 5 }, { kind: 'decide' }].map((e) => JSON.stringify(e)).join('\n') + '\nbroken', ['q0?', 'q1?']),
    '3 edits judged, 1 with Jev unavailable, median 30 ms\n1 flagged, 1 shown to Codex\n1x q1?');
  assert.match(report(JSON.stringify({ kind: 'lint', domain: 'writing', status: 'ok', flags: [['writing:0', 0.9]], shown: 1, ms: 20 }), { code: ['c0?'], writing: ['w0?'], design: ['d0?'] }), /1x \[writing\] w0\?/);
  assert.deepEqual(rules('# c\n\n a? \nb?\n'), ['a?', 'b?']);
  assert.deepEqual(parseRules('[HARD] Bad? | Fix it.\nPlain?\n', 'design'), [
    { domain: 'design', idx: 0, tier: 'HARD', rule: 'Bad?', fix: 'Fix it.' },
    { domain: 'design', idx: 1, tier: null, rule: 'Plain?', fix: '' },
  ]);
  assert.equal(added('a\nb\n', 'b\na\n\nc'), 1);
  assert.equal(added('x\nx', 'x\nx\nx'), 1);
  assert.equal(addedWords('old line', 'new paragraph with several words here'), 6);
  // domain routing by extension and embedded UI
  assert.deepEqual(domainsFor('/r/README.md'), ['writing']);
  assert.deepEqual(domainsFor('/r/notes.txt'), ['writing']);
  assert.deepEqual(domainsFor('/r/jev-routing/lint-writing-rules.txt'), []);
  assert.deepEqual(domainsFor('/r/AGENTS.md'), []);
  assert.deepEqual(domainsFor('/r/data.json'), []);
  assert.deepEqual(domainsFor('/r/page.html'), ['design']);
  assert.deepEqual(domainsFor('/r/styles.css'), ['design']);
  assert.deepEqual(domainsFor('/r/App.tsx'), ['code', 'design']);
  assert.deepEqual(domainsFor('/r/script.mjs', 'const x = 1;'), ['code']);
  assert.deepEqual(domainsFor('/r/gui.mjs', 'const html = `<!DOCTYPE html><html><body>hi</body></html>`;'), ['code', 'design']);
  assert.ok(shouldLint({ domains: ['writing'], before: '', after: 'word '.repeat(85) }));
  assert.ok(!shouldLint({ domains: ['writing'], before: '', after: 'short readme edit' }));
  assert.ok(!shouldLint({ domains: ['code'], before: '', after: 'a\n'.repeat(10) }));
  assert.ok(shouldLint({ domains: ['code'], before: '', after: 'a\n'.repeat(16) }));
  // hook change extraction
  assert.equal(change({ tool_name: 'Edit', tool_input: { file_path: '/r/config.json', old_string: '', new_string: 'x' } }), null);
  assert.equal(change({ tool_name: 'Read', tool_input: { file_path: '/r/a.js' } }), null);
  assert.deepEqual(change({ tool_name: 'Edit', cwd: '/r', tool_input: { file_path: '/r/README.md', old_string: '', new_string: 'x' } }), { file: 'README.md', before: '', after: 'x', domains: ['writing'] });
  assert.deepEqual(change({ tool_name: 'Write', cwd: '/r', tool_input: { file_path: '/r/src/a.js', content: 'n' }, tool_response: { originalFile: null } }), { file: join('src', 'a.js'), before: '', after: 'n', domains: ['code'] });
  assert.equal(change({ tool_name: 'Write', tool_input: { file_path: '/a.py', content: 'n' }, tool_response: { originalFile: 'o' } }).before, 'o');
  assert.equal(change({ tool_name: 'Edit', cwd: '/s/chat', tool_input: { file_path: '/code/x/a.cs', old_string: '', new_string: 'n' } }).file, '/code/x/a.cs');
  assert.deepEqual(change({ tool_name: 'MultiEdit', tool_input: { file_path: '/a.py', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } }), { file: '/a.py', before: 'a\n\nc', after: 'b\n\nd', domains: ['code'] });
  const patch = { tool_name: 'apply_patch', cwd: tmpdir(), tool_input: { command: [
    '*** Begin Patch', '*** Add File: example.js', ...Array(16).fill('+run();'),
    '*** Delete File: old.js', '*** Add File: .env.local', '+KEY=hidden',
    '*** Update File: doc.md', '*** Move to: new doc.md', '@@', ' heading', '-old', '+new',
    '@@', '+more', '*** End Patch',
  ].join('\r\n') } };
  const edits = changes(patch);
  assert.deepEqual(edits.map((e) => [e.file, shouldLint(e)]), [['example.js', true], ['new doc.md', false]]);
  assert.deepEqual([edits[1].before, edits[1].after], ['heading\nold', 'heading\nnew\nmore']);
  assert.deepEqual(changes({ ...patch, tool_response: 'Exit code: 1' }), []);
  assert.deepEqual(changes({ ...patch, tool_input: { command: 'broken' } }), []);
  assert.equal(changes({ tool_name: 'Write', cwd: tmpdir(), tool_input: { file_path: 'x.js', content: 'hello' } })[0].path, join(tmpdir(), 'x.js'));
  // WCAG 2.x contrast checker verified against the full antislop-human reference table (including 4.4983 near-threshold)
  for (const [fg, bg, ratio, normal, large] of [
    ['black', 'white', 21.00, 'PASS', 'PASS'],
    ['white', 'black', 21.00, 'PASS', 'PASS'],
    ['#fff', '#333333', 12.63, 'PASS', 'PASS'],
    ['white', '#666666', 5.74, 'PASS', 'PASS'],
    ['#777777', '#FFFFFF', 4.48, 'FAIL', 'PASS'],
    ['#777777', '#070707', 4.50, 'FAIL', 'PASS'],
    ['white', '#888888', 3.54, 'FAIL', 'PASS'],
    ['white', '#999999', 2.85, 'FAIL', 'FAIL'],
    ['#555555', 'black', 2.82, 'FAIL', 'FAIL'],
  ]) {
    const [got] = checkContrast([[fg, bg]]);
    assert.deepEqual([got.ratio, got.normal, got.large], [ratio, normal, large], `${fg} on ${bg}`);
  }
  assert.ok(checkContrast([['not-a-color', '#fff']])[0].error);
  const rq = request({ file: 'a.js', before: '', after: 'x'.repeat(CAP + 5) }, ['q0?', 'q1?']);
  assert.equal(rq.state.after.length, CAP);
  assert.deepEqual(rq.state.packages, []);
  assert.ok(!('packages' in request({ file: 'a.md', domains: ['writing'], before: '', after: 'hi' }, ['q0?']).state));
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
    // shipped rule files all parse cleanly
    assert.ok(loadRules('code').length >= 12);
    assert.ok(loadRules('writing').length >= 14);
    assert.ok(loadRules('design').length >= 16);
    assert.ok(loadRules('design').some((r) => r.tier === 'HARD') && loadRules('design').some((r) => r.tier === 'PURPOSE') && loadRules('design').some((r) => r.tier === 'QUALITY'));
    assert.deepEqual(rq.questions.r1, { type: 'noul', instructions: 'q1?' });
    const real = globalThis.fetch;
    const savedLog = process.env.JEV_ROUTING_LOG;
    process.env.JEV_ROUTING_LOG = join(tmp, 'routing.jsonl');
    try {
      const sample = [
        'const apiKey = "canary with spaces";', 'TYPESAFE_API_KEY=canary1', "password: 'canary2'",
        'Authorization: Bearer canary3', 'https://me:canary4@example.org/x', 'sk-proj-canary567890123',
        '-----BEGIN PRIVATE KEY-----\ncanary6\n-----END PRIVATE KEY-----', '{"access_token":"canary7"}',
        'ghp_canary8901234567', 'const value = process.env.API_KEY;',
      ].join('\n');
      const sent = [];
      globalThis.fetch = async (_, options) => {
        sent.push(options.body);
        return Response.json({ answers: { d: { choice: 'code' } } });
      };
      await jevCheck({ text: sample, context: sample }, 'k');
      await brief({ domain: 'design', context: sample }, 'k');
      await lint({ file: 'a.js', before: sample, after: sample, packages: ['ghp_canary8901234567'] }, ['q?'], 'k');
      assert.equal((await jevCheck({ file: '.env.local', text: sample }, 'k')).status, 'error');
      assert.equal(sent.length, 4);
      for (const body of sent) {
        assert.doesNotMatch(body, /canary/);
        assert.match(body, /\[REDACTED\]/);
        assert.match(body, /process\.env\.API_KEY/);
      }
      assert.doesNotMatch(request({ after: ' '.repeat(CAP - 8) + 'ghp_canary8901234567' }, []).state.after, /ghp_/);
      // tier sorting: HARD before PURPOSE regardless of p
      globalThis.fetch = async () => new Response(JSON.stringify({ answers: { r0: { type: 'noul', noul: 0.95 }, r1: { type: 'noul', noul: 0.8 }, r2: { type: 'noul', noul: 0.4 } } }));
      const lr = await lint({ file: 'a.html', domains: ['design'], before: '', after: '' }, parseRules('[PURPOSE] p?\n[HARD] h? | fix h\n[QUALITY] q?', 'design'), 'k');
      assert.equal(lr.status, 'ok');
      assert.deepEqual(lr.flags.map((f) => [f.tier, f.rule, f.fix]), [['HARD', 'h?', 'fix h'], ['PURPOSE', 'p?', '']]);
      // jevCheck brief mode: Jev selects only matching design modules
      globalThis.fetch = async () => new Response(JSON.stringify({ answers: { ui: { noul: 0.9 }, human: { noul: 0.8 }, mobile: { noul: 0.2 }, copy: { noul: 0.1 }, pixel: { noul: 0.05 } } }));
      const b = await jevCheck({ domain: 'design', mode: 'brief', context: 'dark mode form' }, 'k');
      assert.deepEqual(b.modules, ['core', 'ui', 'human']);
      assert.ok(b.brief.includes('Design anti-slop core') && b.brief.includes('UI & visual') && b.brief.includes('Accessibility') && !b.brief.includes('Mobile & responsive'));
      // writing brief needs no network call
      globalThis.fetch = async () => { throw new Error('should not call'); };
      const wb = await jevCheck({ domain: 'writing', mode: 'brief' }, 'k');
      assert.equal(wb.status, 'ok');
      assert.ok(wb.brief.includes('no-ai-slop'));
      // contrast-only check needs no network call
      const cc = await jevCheck({ contrast: [['#777777', '#ffffff']] }, 'k');
      assert.deepEqual([cc.status, cc.clean, cc.contrast[0].normal], ['ok', false, 'FAIL']);
      // offline fallback still returns design brief
      const ob = await jevCheck({ domain: 'design', mode: 'brief', context: 'landing page' }, 'k');
      assert.equal(ob.status, 'unavailable');
      assert.deepEqual(ob.modules, ['core', 'ui', 'human', 'mobile']);
      // check mode with mocked flags + contrast
      const draft = join(tmp, 'draft.md');
      writeFileSync(draft, "Here's the thing. It's not just a tool, it's a paradigm shift.");
      globalThis.fetch = async () => new Response(JSON.stringify({ answers: { r0: { noul: 0.95 }, r1: { noul: 0.92 } } }));
      const wc = await jevCheck({ file: draft }, 'k');
      assert.deepEqual([wc.status, wc.domain, wc.clean, wc.flags.length], ['ok', 'writing', false, 2]);
      assert.ok(wc.flags[0].fix.length > 0);
      // unavailable on 429 and network failure
      globalThis.fetch = async () => new Response('busy', { status: 429 });
      assert.equal((await lint({ file: 'a', before: '', after: '' }, ['q0?'], 'k')).status, 'unavailable');
      globalThis.fetch = async () => { throw new Error('offline'); };
      assert.deepEqual((await lint({ file: 'a', before: '', after: '' }, ['q0?'], 'k')).flags, []);
    } finally {
      globalThis.fetch = real;
      if (savedLog === undefined) delete process.env.JEV_ROUTING_LOG; else process.env.JEV_ROUTING_LOG = savedLog;
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  assert.match(message('a.js', [{ tier: 'HARD', rule: 'q?', fix: 'do x', p: 0.912 }, { rule: 'r?', fix: '' }]), /- \[HARD\] do x\n- r\?\n/);
  assert.ok(['code', 'writing', 'design'].every((d) => loadRules(d).every((r) => r.fix)));
  const style = (file, after, before = '') => styleProblems(file, before, after).map((x) => x.rule);
  assert.deepEqual(style('a.mjs', '// set x\nconst x = 1;\n// set y\nconst y = 1;\n// add\nadd(x);\n// log\nlog(y);\n// done\nend();'), ['local:comments']);
  assert.deepEqual(style('a.py', '#!/usr/bin/env python3\n# noqa\nx = 1\n# ===== main ====='), ['local:banner']);
  assert.deepEqual(style('a.mjs', '// Step 2: save\nsave();'), ['local:banner']);
  assert.deepEqual(style('a.mjs', '// ---- old ----\nb();', '// ---- old ----'), []);
  assert.deepEqual(style('a.rs', '#[derive(Debug)]\n/// docs\nstruct A;'), []);
  assert.deepEqual(style('a.md', 'One \u2014 two.\nIt\'s not just fast, it\'s easy.'), ['local:dash', 'local:canned']);
  assert.deepEqual(style('a.md', 'Avoid "a \u2014 b" and `delve`.\nold \u2014 line', 'old \u2014 line'), []);
  console.log('lint selftest ok');
}

// codex sends one command per patch and may include several files
export function changes(input) {
  const { tool_input: i, cwd = process.cwd() } = input;
  if (input.tool_name !== 'apply_patch') {
    const c = change(input);
    return c ? [{ ...c, path: resolve(cwd, i.file_path) }] : [];
  }
  if (input.tool_response?.success === false || /^Exit code: [1-9]/.test(input.tool_response)) return [];
  const patch = typeof i === 'string' ? i : i?.command ?? i?.patch ?? i?.input;
  if (typeof patch !== 'string' || !patch.trim().startsWith('*** Begin Patch') || !patch.trim().endsWith('*** End Patch')) return [];
  const files = [];
  let current;
  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (header) {
      current = null;
      if (header[1] !== 'Delete' && !sensitive(basename(header[2]).toLowerCase())) {
        current = { name: header[2], before: [], after: [] };
        files.push(current);
      }
    } else if (current) {
      if (line.startsWith('*** Move to: ')) current.name = line.slice(13);
      if (line.startsWith('-') || line.startsWith(' ')) current.before.push(line.slice(1));
      if (line.startsWith('+') || line.startsWith(' ')) current.after.push(line.slice(1));
    }
  }
  return files.flatMap(({ name, before, after }) => {
    const path = resolve(cwd, name);
    const c = change({ cwd, tool_name: 'Edit', tool_input: { file_path: path, old_string: before.join('\n'), new_string: after.join('\n') } });
    return c ? [{ ...c, path }] : [];
  });
}

function show(file, flags) {
  if (!flags.length) return;
  process.stderr.write(message(redact(file), flags) + '\n');
  process.exitCode = 2;
}

async function checkEdit(input, c) {
  const local = unseen(input.session_id, redact(c.path), styleProblems(c.path, c.before, c.after));
  if (!shouldLint(c)) return show(c.file, local);
  if (c.domains.includes('code')) c.packages = packages(dirname(c.path));
  const rs = loadRules(c.domains);
  const t0 = Date.now();
  const out = await lint(c, rs);
  const shown = unseen(input.session_id, redact(c.path), out.flags);
  emitRoute({ id: randomBytes(4).toString('hex'), kind: 'lint', source: 'hook', domain: c.domains.join('+'), phase: 'done', file: redact(c.file), added: added(c.before, c.after), status: out.status, flags: out.flags.map((f) => [flagKey(f), +f.p.toFixed(2)]), shown: shown.length, ...(out.reason ? { reason: out.reason.slice(0, 120) } : {}), ms: Date.now() - t0 });
  show(c.file, [...local, ...shown]);
}

async function hook() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input, edits;
  try { input = JSON.parse(raw); edits = changes(input); } catch { return; }
  await Promise.all(edits.map((c) => checkEdit(input, c)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--report') {
    const all = Object.fromEntries(Object.keys(RULE_FILES).map((d) => [d, loadRules(d)]));
    console.log(report(existsSync(ROUTING_LOG) ? readFileSync(ROUTING_LOG, 'utf8') : '', all));
  } else if (process.argv[2] === '--check') {
    const [, , , a, b] = process.argv;
    const hasDom = Object.hasOwn(RULE_FILES, a);
    const out = await jevCheck({ ...(hasDom ? { domain: a, file: b } : { file: a }) });
    console.log(JSON.stringify(out, null, 2));
    if (out.status === 'error') process.exitCode = 2;
  } else {
    await (process.argv[2] === '--selftest' ? selftest() : hook());
  }
}

// The one place provider API keys are loaded. Runs on node and bun, zero dependencies.
// Environment variables take precedence over jev-routing/.env (KEY=value lines). Keys stay out of process.env.
//   node providers.mjs --selftest
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert';

// local llama-server and ollama: this machine, not an account, so no key
export const LOCAL = new Set(['http://127.0.0.1:10560', 'http://127.0.0.1:10561', 'http://127.0.0.1:11434']);

export const OPENAI_BASE = 'https://api.openai.com/v1';

// name, base url, variable. The Antigravity relay is opt-in: council falls through to the next model rather
// than the next route when a hop refuses the connection, so a relay that is not running must not be listed.
// It defaults to `--key local`, so ANTIGRAVITY_RELAY_KEY=local.
const PROVIDERS = [
  ['OpenUncensored', 'https://api.openuncensored.com/v1', 'OPENUNCENSORED_API_KEY'],
  ['OpenAI', OPENAI_BASE, 'OPENAI_API_KEY'],
  ['Antigravity', 'http://127.0.0.1:10551/v1', 'ANTIGRAVITY_RELAY_KEY'],
];

const FILE = join(import.meta.dirname, '.env');

export const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };

// KEY=value per line; # comments, optional quotes, BOM and CRLF tolerated
export function parseEnv(text) {
  const out = {};
  for (const line of String(text).replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

export function rows(env = process.env, file = FILE) {
  let f = {};
  try { f = parseEnv(readFileSync(file, 'utf8')); } catch { /* no file: the environment alone */ }
  return PROVIDERS.map(([name, base, v]) => ({ name, base, key: (env[v] || f[v] || '').trim() })).filter((r) => r.key);
}

// first route in `via` order that a provider with a key serves, matched on origin
export function pick(rows, via) {
  for (const [base, model] of via) {
    if (LOCAL.has(origin(base))) return { base, model, key: 'local', provider: 'local' };
    const r = rows.find((x) => origin(x.base) === origin(base));
    if (r) return { base, model, key: r.key, provider: r.name };
  }
}

if (import.meta.main && process.argv[2] === '--selftest') {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  assert.deepEqual(parseEnv('﻿# c\r\nA=1\r\nB="two words"\r\nC=\'q\'\r\nD=3 # tail\r\n\r\nE=\r\nexport F=6\r\nnot a line'),
    { A: '1', B: 'two words', C: 'q', D: '3', E: '', F: '6' });
  const dir = mkdtempSync(join(tmpdir(), 'providers-'));
  const file = join(dir, '.env');
  writeFileSync(file, 'OPENUNCENSORED_API_KEY=from-file\nOPENAI_API_KEY=file-oa\nANTIGRAVITY_RELAY_KEY=\n');
  try {
    const rs = rows({ OPENAI_API_KEY: 'env-oa' }, file);
    assert.equal(rs.find((r) => r.name === 'OpenAI').key, 'env-oa', 'environment wins over the file');
    assert.equal(rs.find((r) => r.name === 'OpenUncensored').key, 'from-file');
    assert.deepEqual(rs.map((r) => r.name), ['OpenUncensored', 'OpenAI'], 'blank and absent keys are skipped');
    assert.deepEqual(rows({}, join(dir, 'missing')), [], 'no file and no environment is no rows');
    assert.equal(rows({}, file).some((r) => r.name === 'Antigravity'), false, 'the Antigravity relay is opt-in');
    assert.deepEqual(pick(rs, [[OPENAI_BASE, 'gpt-6.3-astra']]), { base: OPENAI_BASE, model: 'gpt-6.3-astra', key: 'env-oa', provider: 'OpenAI' });
    // preference order wins over row order; origin match ignores the path
    const via = [['http://127.0.0.1:10551/v1', 'a'], ['https://api.openai.com', 'b'], ['https://api.openuncensored.com/v1', 'c']];
    const all = [{ name: 'OpenUncensored', base: 'https://api.openuncensored.com/v1', key: 'k1' }, { name: 'OpenAI', base: 'https://api.openai.com/v1', key: 'k2' }];
    assert.deepEqual(pick(all, via), { base: 'https://api.openai.com', model: 'b', key: 'k2', provider: 'OpenAI' });
    assert.equal(pick([], via), undefined);
    // a local origin is keyless, even with no rows
    assert.deepEqual(pick([], [['http://127.0.0.1:10561/v1', 'q']]), { base: 'http://127.0.0.1:10561/v1', model: 'q', key: 'local', provider: 'local' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log('selftest ok');
}

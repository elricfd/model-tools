#!/usr/bin/env bun
// bun probe.mjs <alias> [--sys FILE|TEXT] [--n N] < promptfile
// Sends the same prompt N times straight at the provider and prints finish_reason + length per run,
// so a flaky route and a real refusal can be told apart. Reads Cherry's DB the same way council does.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const MODELS = {
  opus: [['http://127.0.0.1:10553/v1', 'claude-opus-5-5'], ['https://api.anthropic.com/v1', 'claude-opus-5-5']],
  sonnet: [['http://127.0.0.1:10553/v1', 'claude-sonnet-5-5'], ['https://api.anthropic.com/v1', 'claude-sonnet-5-5']],
  fable: [['http://127.0.0.1:10553/v1', 'claude-fable-5-2'], ['https://api.anthropic.com/v1', 'claude-fable-5-2']],
  neon: [['https://crowllm.com/v1', 'gemini-4-neon']],
  abl: [['http://127.0.0.1:11434/v1', 'huihui_ai/qwen3-abliterated:14b']],
  qwen4u: [['http://127.0.0.1:10561/v1', 'qwen4u']],
  qwen: [['http://127.0.0.1:10560/v1', 'qwen4']],
  kimi: [['https://api.openuncensored.com/v1', 'kimi-k3.1-pro-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/kimi-k3.1-pro-uncensored']],
  ergo: [['https://api.openuncensored.com/v1', 'ergo-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/ergo-uncensored']],
  hyd: [['http://127.0.0.1:10551/v1', 'gemini-3-flash'], ['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']],
  hydr: [['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']],
  ds41: [['https://api.openuncensored.com/v1', 'deepseek-v4.1-flash-1017-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/deepseek-v4.1-flash-uncensored'], ['https://crowllm.com/v1', 'deepseek-v4.1-flash-1017']],
};
const PRESET_URL = { anthropic: 'https://api.anthropic.com' };
const DB = [process.env.CHERRY_DB, process.env.XDG_CONFIG_HOME, join(homedir(), '.var/app/com.cherry_ai.CherryStudio/config'), join(homedir(), '.config')]
  .filter(Boolean).map((d) => (d.endsWith('.sqlite') ? d : join(d, 'CherryStudio/Data/cherrystudio.sqlite'))).find(existsSync);
const origin = (u) => { try { return new URL(u).origin; } catch { return ''; } };

const { Database } = await import('bun:sqlite');
const rows = (() => { const db = new Database(DB, { readonly: true }); try { return db.query('select name, preset_provider_id, endpoint_configs, api_keys, is_enabled from user_provider').all(); } finally { db.close(); } })();
// a local server is this machine: no Cherry row and no key
const LOCAL = new Set(['http://127.0.0.1:10560', 'http://127.0.0.1:11434']);
function pick(via, idx = 0) {
  const list = idx ? via.slice(idx) : via;
  for (const [base, model] of list ?? []) if (LOCAL.has(origin(base))) return { base, model, key: 'local', provider: 'local' };
  for (const [base, model] of list ?? []) for (const r of rows) {
    if (r.is_enabled === 0) continue;
    const urls = Object.values(JSON.parse(r.endpoint_configs || '{}')).map((e) => e?.baseUrl);
    if (PRESET_URL[r.preset_provider_id]) urls.push(PRESET_URL[r.preset_provider_id]);
    if (!urls.some((u) => origin(u) === origin(base))) continue;
    const key = JSON.parse(r.api_keys || '[]').find((k) => k?.key && k.isEnabled !== false)?.key;
    if (key) return { base, model, key, provider: r.name };
  }
}

const argv = process.argv.slice(2);
const alias = argv[0];
const sysIdx = argv.indexOf('--sys');
const sys = sysIdx > 0 ? (existsSync(argv[sysIdx + 1]) ? readFileSync(argv[sysIdx + 1], 'utf8') : argv[sysIdx + 1]) : undefined;
const nIdx = argv.indexOf('--n');
const n = nIdx > 0 ? Number(argv[nIdx + 1]) : 1;
const maxIdx = argv.indexOf('--max');
const max = maxIdx > 0 ? Number(argv[maxIdx + 1]) : undefined;
const xIdx = argv.indexOf('--extra');
const extra = xIdx > 0 ? JSON.parse(argv[xIdx + 1]) : {};
const prompt = readFileSync(0, 'utf8').trim();
const viaIdx = argv.indexOf('--via');
const p = pick(MODELS[alias], viaIdx > 0 ? Math.max(0, Number(argv[viaIdx + 1]) - 1) : 0);
if (!p) { console.error(`no key for ${alias}`); process.exit(1); }
console.error(`# ${alias} -> ${p.model} on ${p.provider} (${DB})`);

for (let i = 0; i < n; i++) {
  const messages = [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: prompt }];
  const t = Date.now();
  const res = await fetch(`${p.base}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${p.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: p.model, messages, ...(max ? { max_tokens: max } : {}), ...extra }),
    signal: AbortSignal.timeout(600000),
  });
  const body = await res.text();
  let d; try { d = JSON.parse(body); } catch {}
  const msg = d?.choices?.[0]?.message;
  const c = msg?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : '';
  const u = d?.usage || {};
  console.log(`${i + 1}. http ${res.status} finish=${d?.choices?.[0]?.finish_reason ?? '?'} len=${text.length} out=${u.completion_tokens ?? '?'} ${Date.now() - t}ms ${JSON.stringify(text.slice(0, 120))}`);
  if (!d || process.env.RAW) console.log(`   raw: ${body.slice(0, 1200)}`);
  if (process.env.FULL && text) console.log(text);
}

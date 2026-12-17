#!/usr/bin/env node
// node probe.mjs <alias> [--sys FILE|TEXT] [--n N] < promptfile
// Sends the same prompt N times straight at the provider and prints finish_reason + length per run,
// so a flaky route and a real refusal can be told apart. Reads keys the way council does.
import { existsSync, readFileSync } from 'node:fs';
import { OPENAI_BASE, origin, pick as pickRoute, rows, send } from './providers.mjs';

const MODELS = {
  opus: [['http://127.0.0.1:10553/v1', 'claude-opus-5-5'], ['https://api.anthropic.com/v1', 'claude-opus-5-5']],
  sonnet: [['http://127.0.0.1:10553/v1', 'claude-sonnet-5-5'], ['https://api.anthropic.com/v1', 'claude-sonnet-5-5']],
  fable: [['http://127.0.0.1:10553/v1', 'claude-fable-5-2'], ['https://api.anthropic.com/v1', 'claude-fable-5-2']],
  astra: [[OPENAI_BASE, 'gpt-6.3-astra']],
  neon: [['https://crowllm.com/v1', 'gemini-4-neon']],
  abl: [['http://127.0.0.1:11434/v1', 'huihui_ai/qwen3-abliterated:14b']],
  qwen4u: [['http://127.0.0.1:10561/v1', 'qwen4u']],
  qwen: [['http://127.0.0.1:10560/v1', 'qwen4']],
  kimi: [['https://api.openuncensored.com/v1', 'kimi-k3.1-pro-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/kimi-k3.1-pro-uncensored']],
  ergo: [['https://api.openuncensored.com/v1', 'ergo-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/ergo-uncensored']],
  hyd: [['http://127.0.0.1:10551/v1', 'gemini-3-flash'], ['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']],
  hydr: [['http://127.0.0.1:10551/v1', 'gemini-4-hydrogen-high']],
  ds41: [['https://api.openuncensored.com/v1', 'deepseek-v4.1-flash-1214-uncensored'], ['https://api.batchwell.ai/v1', 'batchwell/deepseek-v4.1-flash-uncensored'], ['https://crowllm.com/v1', 'deepseek-v4.1-flash-1017']],
};
// a local server is this machine: no key. via narrows to the routes from the idx-th on
const pick = (via, idx = 0) => pickRoute(rows(), idx ? via.slice(idx) : via);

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
console.error(`# ${alias} -> ${p.model} on ${p.provider}`);

for (let i = 0; i < n; i++) {
  const messages = [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: prompt }];
  const t = Date.now();
  const res = await send(`${p.base}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${p.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: p.model, messages, ...(max ? (origin(p.base) === origin(OPENAI_BASE) ? { max_completion_tokens: max } : { max_tokens: max }) : {}), ...extra }),
    signal: AbortSignal.timeout(600000),
  });
  const body = await res.text();
  let d; try { d = JSON.parse(body); } catch {}
  const msg = d?.choices?.[0]?.message;
  const c = msg?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('') : '';
  const u = d?.usage || {};
  console.log(`${i + 1}. http ${res.status} finish=${d?.choices?.[0]?.finish_reason ?? '?'} len=${text.length} out=${u.completion_tokens ?? '?'} ${Date.now() - t}ms ${JSON.stringify((text || msg?.refusal || '').slice(0, 120))}${msg?.refusal ? ' [refusal]' : ''}`);
  if (!d || process.env.RAW) console.log(`   raw: ${body.slice(0, 1200)}`);
  if (process.env.FULL && text) console.log(text);
}

#!/usr/bin/env node
// node probe.mjs <alias> [--sys FILE|TEXT] [--n N] < promptfile
// Sends the same prompt N times straight at the provider and prints finish_reason + length per run,
// so a flaky route and a real refusal can be told apart. Reads keys the way council does.
import { beforeRouting } from './startup.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { CODEX_BASE, MODELS, chat, pick as pickRoute, rows } from './council.mjs';

await beforeRouting();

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
const via = Object.hasOwn(MODELS, alias) ? MODELS[alias][1] : undefined;
if (!via) { console.error(`use a model alias: ${Object.keys(MODELS).join(', ')}`); process.exit(1); }
const p = pickRoute(rows(), via.slice(viaIdx > 0 ? Math.max(0, Number(argv[viaIdx + 1]) - 1) : 0));
if (!p) { console.error(via[0][0] === CODEX_BASE ? 'Install Codex CLI and run codex login' : `no key for ${alias}`); process.exit(1); }
console.error(`# ${alias} -> ${p.model} on ${p.provider}`);

for (let i = 0; i < n; i++) {
  const messages = [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: prompt }];
  const t = Date.now();
  if (p.base === CODEX_BASE) {
    if (xIdx > 0) throw new Error('--extra is only available for HTTP providers');
    const result = await chat(alias, prompt, sys, undefined, false, rows, undefined, false, [], max);
    if (result.error) { console.error(result.error); process.exitCode = 1; break; }
    console.log(`${i + 1}. ${result.via} ${Date.now() - t}ms ${JSON.stringify(result.text.slice(0, 120))}`);
    if (process.env.FULL) console.log(result.text);
    continue;
  }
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
  console.log(`${i + 1}. http ${res.status} finish=${d?.choices?.[0]?.finish_reason ?? '?'} len=${text.length} out=${u.completion_tokens ?? '?'} ${Date.now() - t}ms ${JSON.stringify((text || msg?.refusal || '').slice(0, 120))}${msg?.refusal ? ' [refusal]' : ''}`);
  if (!d || process.env.RAW) console.log(`   raw: ${body.slice(0, 1200)}`);
  if (process.env.FULL && text) console.log(text);
}

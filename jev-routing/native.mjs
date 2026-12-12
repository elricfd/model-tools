#!/usr/bin/env node
// node native.mjs <alias> < promptfile  -> the same call against Anthropic's native /v1/messages
// The compat layer flattens everything into finish_reason/content; this shows stop_reason and the raw blocks.
import { readFileSync } from 'node:fs';
import { rows, send } from './providers.mjs';

const MODEL = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', fable: 'claude-fable-5-2' };
const alias = process.argv[2];
// Claude Code on the Max plan first, since that is where a refusal is legible; the Anthropic key answers the same call
// only when Claude Code is not installed, and its 429 on Max tokens is why this instrument moved
const rs = rows();
const mx = rs.find((r) => r.name === 'Claude Max');
const row = mx || rs.find((r) => r.name === 'Anthropic');
if (!row) { console.error('no key: install Claude Code, or set ANTHROPIC_API_KEY in jev-routing/.env'); process.exit(1); }
const base = row.base;
const auth = mx ? { authorization: `Bearer ${mx.key}` } : { 'x-api-key': row.key };
const prompt = readFileSync(0, 'utf8').trim();

const res = await send(`${base}/messages`, {
  method: 'POST',
  headers: { ...auth, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
  body: JSON.stringify({ model: MODEL[alias], max_tokens: 2048, messages: [{ role: 'user', content: prompt }] }),
  signal: AbortSignal.timeout(300000),
});
const body = await res.text();
const d = JSON.parse(body);
console.log(`http ${res.status} stop_reason=${d.stop_reason} blocks=${(d.content || []).map((b) => `${b.type}:${(b.text || '').length}`).join(',') || 'none'}`);
console.log(`usage=${JSON.stringify(d.usage)}`);
if (d.error) console.log(JSON.stringify(d.error));
console.log((d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').slice(0, 600));

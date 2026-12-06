#!/usr/bin/env bun
// bun native.mjs <alias> < promptfile  -> the same call against Anthropic's native /v1/messages
// The compat layer flattens everything into finish_reason/content; this shows stop_reason and the raw blocks.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MODEL = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', fable: 'claude-fable-5-2' };
const alias = process.argv[2];
const DB = [process.env.CHERRY_DB, join(homedir(), '.var/app/com.cherry_ai.CherryStudio/config'), join(homedir(), '.config')]
  .filter(Boolean).map((d) => (d.endsWith('.sqlite') ? d : join(d, 'CherryStudio/Data/cherrystudio.sqlite'))).find(existsSync);
const { Database } = await import('bun:sqlite');
const db = new Database(DB, { readonly: true });
const rows = db.query('select name, preset_provider_id, api_keys, endpoint_configs, is_enabled from user_provider').all();
db.close();
// the Max relay first, since that is where a refusal is legible; the Anthropic key answers the same call
// only when the relay is down, and its 429 on Max tokens is why this instrument moved
const mx = rows.find((r) => (r.endpoint_configs || '').includes('127.0.0.1:10553') && r.is_enabled !== 0);
const row = rows.find((r) => r.preset_provider_id === 'anthropic' && r.is_enabled !== 0);
const key = JSON.parse((mx || row).api_keys || '[]').find((k) => k?.key && k.isEnabled !== false)?.key;
const base = mx ? 'http://127.0.0.1:10553/v1' : 'https://api.anthropic.com/v1';
const auth = mx ? { authorization: `Bearer ${key}` } : { 'x-api-key': key };
const prompt = readFileSync(0, 'utf8').trim();

const res = await fetch(`${base}/messages`, {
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

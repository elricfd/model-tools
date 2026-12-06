#!/usr/bin/env bun
// bun models.mjs [pattern] -> every model id served by an enabled Cherry provider, filtered by pattern
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DB = [process.env.CHERRY_DB, process.env.XDG_CONFIG_HOME, join(homedir(), '.var/app/com.cherry_ai.CherryStudio/config'), join(homedir(), '.config')]
  .filter(Boolean).map((d) => (d.endsWith('.sqlite') ? d : join(d, 'CherryStudio/Data/cherrystudio.sqlite'))).find(existsSync);
const { Database } = await import('bun:sqlite');
const db = new Database(DB, { readonly: true });
const rows = db.query('select name, preset_provider_id, endpoint_configs, api_keys, is_enabled from user_provider').all();
db.close();

const PRESET_URL = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com', gemini: 'https://generativelanguage.googleapis.com' };
const pat = (process.argv[2] || '').toLowerCase();

for (const r of rows) {
  if (r.is_enabled === 0) continue;
  const key = JSON.parse(r.api_keys || '[]').find((k) => k?.key && k.isEnabled !== false)?.key;
  const urls = Object.values(JSON.parse(r.endpoint_configs || '{}')).map((e) => e?.baseUrl).filter(Boolean);
  if (PRESET_URL[r.preset_provider_id]) urls.push(PRESET_URL[r.preset_provider_id]);
  if (!key || !urls.length) continue;
  for (const base of new Set(urls.map((u) => u.replace(/\/+$/, '')))) {
    let ids = [];
    try {
      const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
      const d = await res.json();
      ids = (d.data || d.models || []).map((m) => m.id || m.name).filter(Boolean);
    } catch (e) { console.log(`${r.name} ${base}: ${e.message}`); continue; }
    const hit = ids.filter((i) => i.toLowerCase().includes(pat));
    if (hit.length) console.log(`${r.name}\t${base}\t${hit.join(' ')}`);
    else if (!pat) console.log(`${r.name}\t${base}\t${ids.length} models`);
  }
}

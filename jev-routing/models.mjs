#!/usr/bin/env node
// node models.mjs [pattern] -> every model id served by a provider with a key, filtered by pattern
import { rows, send } from './providers.mjs';

const pat = (process.argv[2] || '').toLowerCase();

for (const { name, base: url, key } of rows()) {
  const base = url.replace(/\/+$/, '');
  let ids = [];
  try {
    const res = await send(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
    const d = await res.json();
    ids = (d.data || d.models || []).map((m) => m.id || m.name).filter(Boolean);
  } catch (e) { console.log(`${name} ${base}: ${e.message}`); continue; }
  const hit = ids.filter((i) => i.toLowerCase().includes(pat));
  if (hit.length) console.log(`${name}\t${base}\t${hit.join(' ')}`);
  else if (!pat) console.log(`${name}\t${base}\t${ids.length} models`);
}

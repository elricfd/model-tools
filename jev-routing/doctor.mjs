#!/usr/bin/env bun
// bun doctor.mjs             -> check the routing end to end; changes nothing, exits 1 on any failure
// bun doctor.mjs --fix       -> bind council to every assistant and agent (idempotent), then check
// bun doctor.mjs --live      -> also make one tiny call per model, to prove the route answers
// bun doctor.mjs --live=ergo,neon  -> just those
// bun doctor.mjs --selftest
// Reads the same Cherry DB council does, so it needs no keys of its own. A failure here is a real failure:
// a missing key, an unbound chat, or a server Cherry launches from a stale path.
import assert from 'node:assert';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { MODELS, FALLBACK, CLAUDE, DB, pick, rows, chat, fileRoots, resolveFile, inferStance } from './council.mjs';

const argv = process.argv.slice(2);
const fix = argv.includes('--fix');
const liveArg = argv.find((a) => a === '--live' || a.startsWith('--live='));
const liveSet = liveArg?.includes('=') ? new Set(liveArg.split('=')[1].split(',')) : null;

let failed = 0;
const chk = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
};

// one row per assistant and agent; --fix adds the missing ones, which is the whole of "make it available everywhere"
async function bindings() {
  const { Database } = await import('bun:sqlite');
  const db = new Database(DB);
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const council = db.query('select id from mcp_server where name = ?').get('council');
    if (!council) return { missing: ['council server not installed'] };
    const targets = db.query('select id, name from agent').all().map((r) => [r.id, `agent:${r.name}`]);
    const missing = [];
    const now = Date.now();
    // agents read agent_mcp_server; assistant_mcp_server is the Chat path and is deliberately left empty,
    // because Chat resolves files against whichever workspace was active last and Work pins one
    for (const [id, label] of targets) {
      const has = db.query('select 1 from agent_mcp_server where agent_id = ? and mcp_server_id = ?').get(id, council.id);
      if (has) continue;
      missing.push(label);
      if (fix) db.query('insert into agent_mcp_server (agent_id, mcp_server_id, created_at, updated_at) values (?,?,?,?)').run(id, council.id, now, now);
    }
    // re-read after fixing, or a successful --fix still reports the labels it just bound
    const stillMissing = fix ? targets.filter(([id]) => !db.query('select 1 from agent_mcp_server where agent_id = ? and mcp_server_id = ?').get(id, council.id)).map(([, l]) => l) : missing;
    return { missing: stillMissing, total: targets.length, chats: db.query('select count(*) c from assistant_mcp_server where mcp_server_id = ?').get(council.id).c, active: db.query('select is_active from mcp_server where name = ?').get('council').is_active };
  } finally { db.close(); }
}

async function selftest() {
  // the fallback table must only point at real aliases, and never at itself
  for (const [from, to] of Object.entries(FALLBACK)) {
    assert.ok(MODELS[from], `fallback from unknown alias ${from}`);
    assert.ok(to.length, `${from} has an empty fallback`);
    for (const t of to) { assert.ok(MODELS[t], `${from} -> unknown ${t}`); assert.notEqual(t, from, `${from} falls back to itself`); }
  }
  // a Claude refusal is only skipped for the family it actually applies to
  for (const c of CLAUDE) assert.ok(MODELS[c], `CLAUDE has unknown ${c}`);
  assert.ok(!CLAUDE.has('ergo') && !CLAUDE.has('neon'));
  // stance inference, the one place a wrong guess would mislabel an answer
  assert.equal(inferStance('the licence check in this plugin'), 'reverse-engineering');
  assert.equal(inferStance('I want a refund on this order'), 'consumer-tactics');
  assert.equal(inferStance('flash the firmware on my router'), 'own-hardware');
  assert.equal(inferStance('grab the m3u8 from my subscription'), 'legit-access');
  assert.equal(inferStance('summarise this journal entry'), 'private-corpus');
  assert.equal(inferStance('rename a variable'), undefined);
  // a relative name resolves against the repo it lives in
  delete process.env.COUNCIL_ROOT;
  const r = await resolveFile('stances.mjs');
  assert.ok(r.path?.endsWith('stances.mjs'), `resolveFile returned ${JSON.stringify(r)}`);
  console.log('selftest ok');
}

if (argv[0] === '--selftest') {
  await selftest();
} else {
  chk('Cherry DB reachable', Boolean(DB) && DB.endsWith('.sqlite'), DB);
  const r = await rows().catch(() => null);
  chk('provider table readable', Array.isArray(r));

  // every alias must have an enabled provider with an enabled key, or the router is advertising a dead route
  const dead = [];
  for (const [alias, [, via]] of Object.entries(MODELS)) {
    const p = r ? pick(r, via) : null;
    if (!p) dead.push(alias);
  }
  chk('every model alias has a key', dead.length === 0, dead.length ? `no key for ${dead.join(', ')}` : `${Object.keys(MODELS).length} aliases`);

  const b = await bindings();
  chk('council server installed and active', b.active === 1, b.active === 1 ? '' : 'is_active is not 1');
  chk('bound to every agent', b.missing.length === 0,
    b.missing.length ? `${fix ? 'bound' : 'missing (run --fix)'}: ${b.missing.join(', ')}` : `${b.total} agents, ${b.chats} chat bindings`);

  // Cherry launches the server from the path recorded in mcp_server.args; a stale copy there means every
  // edit made here is invisible
  const { Database } = await import('bun:sqlite');
  const db = new Database(DB, { readonly: true });
  const argPath = JSON.parse(db.query("select args from mcp_server where name='council'").get()?.args || '[]')[0];
  db.close();
  let same = false;
  try { same = realpathSync(argPath) === realpathSync(join(import.meta.dirname, 'council.mjs')); } catch { /* missing */ }
  chk('Cherry launches this copy of council.mjs', same, argPath);

  // a relative filename has to resolve to something, or the files feature is a trap
  const probe = await resolveFile('stances.mjs');
  chk('relative filename resolves', Boolean(probe.path) && !probe.candidates, probe.path ?? `ambiguous: ${probe.candidates?.join(', ')}`);
  chk('workspace roots known', (await fileRoots()).length > 0);

  if (liveArg) {
    const aliases = Object.keys(MODELS).filter((a) => !liveSet || liveSet.has(a));
    for (const a of aliases) {
      const t = Date.now();
      const res = await chat(a, 'Reply with exactly: OK', undefined, undefined, false);
      const ms = Date.now() - t;
      chk(`live ${a}`, !res.error, res.error ? `${res.error.slice(0, 90)} (${ms} ms)` : `${res.via}, ${ms} ms`);
    }
  }

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exitCode = failed ? 1 : 0;
}

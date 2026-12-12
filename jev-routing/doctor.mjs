#!/usr/bin/env node
// node doctor.mjs             -> check the routing end to end; changes nothing, exits 1 on any failure
// node doctor.mjs --live      -> also make one tiny call per model, to prove the route answers
// node doctor.mjs --live=ergo,neon  -> just those
// node doctor.mjs --selftest
// Reads keys the way council does (environment, then jev-routing/.env), so it needs none of its own.
// A failure here is a real failure: a missing key, or a relative filename that does not resolve.
import assert from 'node:assert';
import { MODELS, FALLBACK, CLAUDE, pick, rows, chat, fileRoots, resolveFile, inferStance } from './council.mjs';

const argv = process.argv.slice(2);
const liveArg = argv.find((a) => a === '--live' || a.startsWith('--live='));
const liveSet = liveArg?.includes('=') ? new Set(liveArg.split('=')[1].split(',')) : null;

let failed = 0;
const chk = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
};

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
  // every alias must have a provider with a key, or the router is advertising a dead route
  const r = rows();
  const dead = Object.entries(MODELS).filter(([, [, via]]) => !pick(r, via)).map(([alias]) => alias);
  chk('every model alias has a key', dead.length === 0, dead.length ? `no key for ${dead.join(', ')}` : `${Object.keys(MODELS).length} aliases`);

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

#!/usr/bin/env node
// node doctor.mjs             -> check the routing end to end; changes nothing, exits 1 on any failure
// node doctor.mjs --live      -> also make one tiny call per model, to prove the route answers
// node doctor.mjs --live=sol,astra  -> just those
// node doctor.mjs --selftest
// Reads keys the way council does (environment, then jev-routing/.env), so it needs none of its own.
// A failure here is a real failure: a missing key, or a relative filename that does not resolve.
import assert from 'node:assert';
import { MODELS, FALLBACK, pick, rows, chat, fileRoots, resolveFile, inferStance } from './council.mjs';

const argv = process.argv.slice(2);
const liveArg = argv.find((a) => a === '--live' || a.startsWith('--live='));
const aliases = liveArg?.startsWith('--live=') ? [...new Set(liveArg.slice(7).split(','))] : Object.keys(MODELS);
const missing = (names, providers) => names.filter((a) => !Object.hasOwn(MODELS, a) || !pick(providers, MODELS[a][1]));

let failed = 0;
const chk = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
};

async function selftest() {
  const codex = [{ base: 'codex:', bin: 'codex' }];
  assert.deepEqual(missing(['sol-low', 'sol', 'astra', 'astra-xhigh'], codex), []);
  assert.deepEqual(missing(['sol', 'hyd', 'unknown'], codex), ['hyd', 'unknown']);
  // the fallback table must only point at real aliases, and never at itself
  for (const [from, to] of Object.entries(FALLBACK)) {
    assert.ok(MODELS[from], `fallback from unknown alias ${from}`);
    assert.ok(to.length, `${from} has an empty fallback`);
    for (const t of to) { assert.ok(MODELS[t], `${from} -> unknown ${t}`); assert.notEqual(t, from, `${from} falls back to itself`); }
  }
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
  const dead = missing(aliases, rows());
  chk('each selected alias has a provider', dead.length === 0, dead.length ? `missing provider for ${dead.join(', ')}` : `${aliases.length} aliases`);

  // a relative filename has to resolve to something, or the files feature is a trap
  const probe = await resolveFile('stances.mjs');
  chk('relative filename resolves', Boolean(probe.path) && !probe.candidates, probe.path ?? `ambiguous: ${probe.candidates?.join(', ')}`);
  chk('workspace roots known', (await fileRoots()).length > 0);

  if (liveArg) {
    for (const a of aliases) {
      if (dead.includes(a)) continue;
      const t = Date.now();
      const res = await chat(a, 'Reply with exactly: OK', undefined, undefined, false);
      const ms = Date.now() - t;
      chk(`live ${a}`, !res.error, res.error ? `${res.error.slice(0, 90)} (${ms} ms)` : `${res.via}, ${ms} ms`);
    }
  }

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exitCode = failed ? 1 : 0;
}

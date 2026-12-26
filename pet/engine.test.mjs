import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { LIMITS, act, claim, due, empty, fail, finish, parse, prompt, running } from './engine.mjs';

const T = new Date('2026-12-25T12:00:00').getTime(), MIN = 60_000;
const add = (s, title, now = T) => { act(s, { action: 'add', title, brief: title }, now); return s.duties.at(-1); };

test('checks rotate, one at a time, within the gap and daily cap', () => {
  const s = empty(), a = add(s, 'A'), b = add(s, 'B', T + 1);
  assert.equal(due(s, T + 1), a);
  assert.equal(claim(s, a.id, T + 1), a);
  assert.equal(claim(s, b.id, T + 2), undefined);
  finish(s, a.id, { findings: [], angle: 'x' }, T + 3);
  assert.equal(due(s, T + 4), undefined);
  assert.equal(due(s, T + 1 + LIMITS.gap), b);
  s.count = LIMITS.perDay;
  assert.equal(due(s, T + 1 + LIMITS.gap), undefined);
  assert.equal(due(s, T + 24 * 60 * MIN), b);
  act(s, { action: 'pause' }, T);
  assert.equal(due(s, T + 24 * 60 * MIN), undefined);
});

test('a check lost to a crash expires', () => {
  const s = empty(), a = add(s, 'A');
  claim(s, a.id, T);
  assert.equal(running(s, T + MIN), a);
  assert.equal(running(s, T + LIMITS.stale), undefined);
});

test('reports are parsed, deduplicated and stripped of unsafe links', () => {
  const s = empty(), a = add(s, 'A');
  const text = 'Notes {not json}\n```json\n' + JSON.stringify({ angle: 'state records', note: 'Fine', nextCheckHours: 900, findings: [
    { title: 'New record', url: 'https://example.com/a', attention: true }, { title: 'New  record!' }, { title: 'Bad link', url: 'javascript:alert(1)', attention: 'yes' }, { title: 7 }] }) + '\n```';
  const found = finish(s, a.id, parse(text), T, 'ses_1');
  assert.deepEqual(found.map(f => [f.title, f.url, f.attention]), [['New record', 'https://example.com/a', true], ['Bad link', '', false]]);
  assert.equal(a.nextAt, T + 6 * 60 * MIN);
  assert.equal(finish(s, a.id, parse(text), T + 1, 'ses_2').length, 0);
  assert.match(prompt(s, a, T), /New record \(https:\/\/example\.com\/a\)[\s\S]*state records/);
  assert.throws(() => parse('nothing here'), /without a report/);
});

test('failures back off and open alerts survive the cap', () => {
  const s = empty(), a = add(s, 'A');
  fail(s, a.id, 'x', T);
  fail(s, a.id, 'x', T);
  assert.equal(a.nextAt, T + 60 * MIN);
  finish(s, a.id, { findings: [{ title: 'Decide', attention: true }] }, T);
  for (let i = 0; i < LIMITS.findings + 5; i++) finish(s, a.id, { findings: [{ title: `n${i}` }] }, T + i + 1);
  assert.equal(s.findings.length, LIMITS.findings);
  assert.equal(s.findings[0].title, 'Decide');
  act(s, { action: 'dismiss', id: s.findings[0].id }, T);
  assert.equal(s.findings[0].done, true);
  act(s, { action: 'remove', id: a.id }, T);
  assert.deepEqual([s.duties, s.findings], [[], []]);
});

test('compiled frames cover every animation and fit the canvas limit', () => {
  const module = {};
  runInNewContext(readFileSync(new URL('gui/frames.js', import.meta.url), 'utf8'), { module });
  const { w, h, colors, frames } = module.exports;
  assert.deepEqual([...frames].map(r => r.length), [6, 8, 8, 4, 5, 8, 6, 6, 6]);
  for (const runs of [...frames].flat()) {
    assert.ok(runs.length > 20 && runs.length < 2048);
    for (const [x, y, n, c] of runs) assert.ok(x + n <= w && y < h && colors[c]);
  }
});

test('the badge, hearts and petting stay on the grid and need real strokes', () => {
  const module = {};
  runInNewContext(readFileSync(new URL('gui/pixels.js', import.meta.url), 'utf8'), { module });
  const { badge, hearts, lying, petting, snore } = module.exports;
  const art = {};
  runInNewContext(readFileSync(new URL('gui/frames.js', import.meta.url), 'utf8'), { module: art });
  const poses = lying(art.exports);
  assert.equal(poses.length, 6);
  for (const [x, y, n] of poses.flat()) assert.ok(x >= 0 && x + n <= 24 && y > 12 && y < 26);
  for (const count of [1, 9, 42]) {
    const { w, h, runs } = badge(count);
    for (const [x, y, n] of runs) assert.ok(x >= 0 && x + n <= w && y >= 0 && y < h);
  }
  for (const runs of [...[0, 1, 2, 3, 4, 5].flatMap(i => [hearts(i), snore(i)])]) {
    for (const [x, y, n] of runs) assert.ok(x >= 0 && x + n <= 24 && y >= 0 && y < 15);
  }
  const pet = (xs, gap) => { const stroke = petting(); return xs.map((x, i) => stroke(x, i * gap)).some(Boolean); };
  assert.equal(pet([20, 60, 100], 50), false);
  assert.equal(pet([20, 80, 20, 80, 20], 100), false);
  assert.equal(pet([50, 54, 50, 54, 50, 54, 50], 50), false);
  assert.equal(pet([20, 80, 20, 80, 20, 80, 20, 80], 1500), false);
  assert.equal(pet(Array.from({ length: 200 }, (_, i) => 47 + 28 * Math.sin(i / 8)), 12), true);
  assert.equal(pet([20, 50, 80, 50, 20, 50, 80, 50, 20, 50, 80, 50, 20], 60), true);
});

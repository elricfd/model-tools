import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buddyStatus, installBuddy } from './oc-buddy.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pet test '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'opencode.json');
}

test('pet setup leaves unreadable settings alone and dry runs write nothing', t => {
  const file = fixture(t);
  assert.equal(installBuddy({ file, dry: true })[0], 'would');
  assert.equal(existsSync(file), false);
  for (const raw of ['{ // comments\n}', '[]', '{"plugins":null}']) {
    writeFileSync(file, raw);
    assert.equal(installBuddy({ file })[0], 'needs');
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
});

test('pet setup replaces Buddy and keeps everything else', t => {
  const file = fixture(t);
  const kept = ['file:///path/to/jev', { package: 'other', options: { a: 1 } }];
  writeFileSync(file, JSON.stringify({ providers: { google: {} }, plugins: [...kept, 'file:///x/model-tools/opencode-buddy-1.1.2-r1', '@mark_future_ai/opencode-buddy'] }));
  assert.equal(installBuddy({ file })[0], 'done');
  assert.equal(installBuddy({ file })[0], 'ok');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(buddyStatus(doc), true);
  const url = doc.plugins.pop();
  assert.deepEqual(doc, { providers: { google: {} }, plugins: kept });
  assert.equal(buddyStatus({ plugins: [{ package: url, options: { model: 'a/b' } }] }), true);
  assert.equal(buddyStatus({ plugins: [url, 'file:///x/opencode-buddy-1.1.2-r1'] }), false);
});

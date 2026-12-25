import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { due } from './startup.mjs';

test('one update check an hour per checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'startup-'));
  try {
    const stamp = join(dir, 'check'), now = Date.now();
    assert.equal(due(stamp, '/a', now), true);
    assert.equal(due(stamp, '/a', now + 60_000), false);
    assert.equal(due(stamp, '/b', now + 60_000), true);
    assert.equal(due(stamp, '/b', now + 2 * 3600_000), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

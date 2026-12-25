import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rules } from './rules.mjs';

test('refuses AI credits and nested repos, and notes style problems once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'));
  try {
    const hooks = {};
    await rules({ location: { directory: dir }, tool: { hook: async (name, cb) => { hooks[name] = cb; } } });
    const before = (tool, input, id = 'c') => hooks['execute.before']({ tool, input, id, sessionID: 's' });
    const after = async (tool, input, extra = {}) => {
      const event = { tool, input, id: 'c', sessionID: 's', status: 'completed', result: { content: 'ok' }, ...extra };
      await hooks['execute.after'](event);
      return event.result?.content;
    };
    await assert.rejects(async () => before('shell', { command: 'git commit -m "x\n\nCo-authored-by: Claude <noreply@anthropic.com>"' }), /co-author/);
    await before('shell', { command: 'git commit -m "x"' });
    mkdirSync(join(dir, 'a/.git'), { recursive: true });
    await assert.rejects(async () => before('shell', { command: 'git init', workdir: 'a' }), /already a git repo/);
    await before('shell', { command: 'git init' });

    const patch = { patchText: '*** Begin Patch\n*** Update File: a.md\n@@\n-one\n+one \u2014 two\n*** End Patch' };
    assert.match((await after('patch', patch))[1].text, /a\.md: Replace the em dash/);
    assert.equal(await after('patch', patch), 'ok');
    assert.equal(await after('edit', { path: 'b.md', oldString: 'x \u2014 y', newString: 'x \u2014 y\nz' }), 'ok');
    assert.equal(await after('edit', { path: 'c.md', oldString: '', newString: '\u2014' }, { status: 'error', result: undefined }), undefined);

    // a full rewrite is judged only on the lines it adds
    writeFileSync(join(dir, 'd.md'), 'old \u2014 line\n');
    const write = { path: 'd.md', content: 'old \u2014 line\nnew line\n' };
    before('write', write);
    assert.equal(await after('write', write), 'ok');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

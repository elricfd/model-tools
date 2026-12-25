// Applies the commit, repo, comment and prose rules to every model OpenCode runs. Nothing here leaves the machine.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { refusal } from '../../codex-pressure/hooks/no-coauthor.mjs';
import { changes } from '../lint.mjs';
import { styleProblems } from '../style.mjs';

function edits(tool, input, cwd, original) {
  if (tool === 'patch') return changes({ tool_name: 'apply_patch', tool_input: { patch: input.patchText }, cwd });
  if (tool === 'edit') return [{ file: input.path, before: input.oldString, after: input.newString }];
  if (tool === 'write') return [{ file: input.path, before: original ?? '', after: input.content }];
  return [];
}

export async function rules(ctx) {
  const root = ctx.location?.directory ?? process.cwd();
  const originals = new Map(), shown = new Set();
  await ctx.tool.hook('execute.before', ({ tool, input, id }) => {
    if (tool === 'shell') {
      const why = refusal(String(input?.command ?? ''), resolve(root, input?.workdir ?? '.'));
      if (why) throw new Error(why);
    }
    // the tool overwrites the file, so its old text is only readable now
    if (tool === 'write' && input?.path) {
      try { originals.set(id, readFileSync(resolve(root, input.path), 'utf8')); } catch {}
    }
  });
  await ctx.tool.hook('execute.after', (event) => {
    const original = originals.get(event.id);
    originals.delete(event.id);
    if (event.status !== 'completed' || !event.input) return;
    const notes = edits(event.tool, event.input, root, original).flatMap(({ file, before, after }) =>
      styleProblems(String(file ?? ''), before, after).flatMap(({ rule, fix }) => {
        const key = [event.sessionID, file, rule].join('\t');
        if (shown.has(key)) return [];
        shown.add(key);
        return [`${file}: ${fix}`];
      }));
    if (!notes.length) return;
    const { content } = event.result;
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
    event.result = { ...event.result, content: [...parts, { type: 'text', text: `Style rules:\n${notes.join('\n')}` }] };
  });
}

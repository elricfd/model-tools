import { fileURLToPath } from 'node:url';

// PreToolUse hook for Bash: refuses a git commit that names Codex or OpenAI as co-author
// shortcut: reads the command text only, so a message passed with git commit -F <file> is not checked
export const blocked = (cmd) => /\bgit\b[\s\S]*\bcommit\b/.test(cmd) && /co-authored-by:[^\n]*(openai|codex|chatgpt)/i.test(cmd);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let cmd = '';
  try { cmd = String(JSON.parse(raw).tool_input?.command ?? ''); } catch {}
  if (blocked(cmd)) {
    process.stderr.write('Commit refused: remove the Co-Authored-By line naming Codex or OpenAI and commit again. Commits in this setup carry no AI co-author lines.\n');
    process.exit(2);
  }
}

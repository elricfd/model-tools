import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// PreToolUse hook for shell commands. The OpenCode plugin imports it too.
// Setup copies this file alone into ~/.codex/hooks, so it cannot import from the repo.
const TRAILER = /co-authored-by:[^\n]*(?:@(?:[\w-]+\.)*(?:openai|anthropic|cursor)\.com\b|\b(?:openai|anthropic|codex|chatgpt|gpt-[\d.]+|copilot|gemini|antigravity|opencode|cursor ?agent)\b|\bclaude(?=\s*(?:<|["'\\]|$|code|opus|sonnet|haiku|fable|\d)))/im;
const GENERATED = /(?:^|["'])[^\w\n"']*generated (?:with|by) \[?(?:claude|codex|chatgpt|copilot|gemini|antigravity|opencode)/im;
const PUBLISHES = /\bgit\b[\s\S]*\bcommit\b|\bgh\s+pr\s+(?:create|edit|merge)\b/;
const MESSAGE_FILE = /(?:^|\s)(?:-F|--file|--body-file)(?:=|\s+)("[^"]+"|'[^']+'|[^\s"']+)/g;
const BARE_INIT = /^\s*git\s+init(?:\s+(?:-b\s+\S+|--?[\w-]+(?:=\S+)?|\.))*\s*$/;

function messageFiles(cmd, cwd) {
  return [...cmd.matchAll(MESSAGE_FILE)].map(([, name]) => {
    try { return readFileSync(resolve(cwd, name.replace(/^["']|["']$/g, '')), 'utf8'); } catch { return ''; }
  });
}

function repoRoot(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return '';
  }
}

// -> why the command is refused, or ''
export function refusal(cmd, cwd = process.cwd()) {
  if (PUBLISHES.test(cmd) && [cmd, ...messageFiles(cmd, cwd)].some((text) => TRAILER.test(text) || GENERATED.test(text))) {
    return 'Refused: remove the AI co-author or generated-by line and run it again. Commits and PRs here carry none.';
  }
  const root = BARE_INIT.test(cmd) && repoRoot(cwd);
  return root ? `Refused: ${root} is already a git repo. Work in it, or give git init a path if a nested repo is intended.` : '';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let why = '';
  try {
    const { tool_input: input, cwd } = JSON.parse(raw);
    why = refusal(String(input?.command ?? ''), cwd);
  } catch {}
  if (why) {
    process.stderr.write(`${why}\n`);
    process.exit(2);
  }
}

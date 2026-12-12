// Where the Claude Code program is. npm's claude.cmd needs a shell, and a shell mangles prompts containing
// quotes or &, so on Windows the exe behind it is used. CLAUDE_BIN overrides.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
const known = [
  ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, exe)),
  ...(process.platform === 'win32' ? [join(process.env.APPDATA ?? '', 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe')] : []),
  // an app started from the desktop gets a bare PATH
  ...[join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'].map((d) => join(d, exe)),
];
export const FOUND = process.env.CLAUDE_BIN || known.find(existsSync);
export const CLAUDE = FOUND ?? exe;

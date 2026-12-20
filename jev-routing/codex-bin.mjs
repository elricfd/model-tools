import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const MODELS = { low: 'gpt-6.2-sol', medium: 'gpt-6.2-sol', high: 'gpt-6.3-astra', xhigh: 'gpt-6.3-astra' };

export const TIERS = {
  low: 'mechanical or read-only: search, lookup, summarise, rename, format, boilerplate, simple question',
  medium: 'ordinary engineering: implement a clearly specified change, fix a localised bug, write tests, routine refactor',
  high: 'hard or high-stakes: architecture and design, ambiguous or cross-cutting debugging, security review, long multi-step planning',
  xhigh: 'extreme only: very large computational or long-horizon work that high effort would likely not finish well, such as a whole-codebase migration, a multi-hour autonomous run, or heavy numerical or research analysis',
};
export const QUESTION = 'Which model tier should do this task? Choose the cheapest tier that will do it well.';
// These replies carry no new task description. Keep the session settings.
export const isFollowup = (text) => /^(?:ok(?:ay)?|yes|thanks|thank you|looks good|sounds good|go ahead|keep going|(?:please )?(?:continue|proceed)(?: please)?)[.!]*$/i.test(text.trim());
export const bypassJev = (text) => /\bbypass\s+jev\b/i.test(text);

// match only initial prompt when codex runs its own submit hook
export const promptId = (text) => createHash('sha256').update(text.trim()).digest('hex');

// Desktop launches have a short PATH. On Windows avoid passing prompts through cmd.exe.
export function findCodex() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const win = process.platform === 'win32';
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin'];
  const triple = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
  return dirs.flatMap((d) => win ? [join(d, 'codex.exe'),
    join(d, 'node_modules/@openai/codex/node_modules/@openai', 'codex-win32-' + process.arch, 'vendor', triple, 'codex/codex.exe'),
    join(d, 'node_modules/@openai/codex/vendor', triple, 'codex/codex.exe')] : [join(d, 'codex')]).find(existsSync);
}

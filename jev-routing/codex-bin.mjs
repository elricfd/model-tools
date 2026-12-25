import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export const MODELS = { low: 'gpt-6.2-sol', medium: 'gpt-6.2-sol', high: 'gpt-6.3-astra', xhigh: 'gpt-6.3-astra' };

export const TIERS = {
  low: 'mechanical or read-only: search, lookup, summarise, rename, format, boilerplate, simple question',
  medium: 'ordinary engineering: implement a clearly specified change, fix a localised bug, write tests, routine refactor',
  high: 'hard or high-stakes: architecture and design, ambiguous or cross-cutting debugging, security review, long multi-step planning',
  xhigh: 'extreme only: very large computational or long-horizon work that high effort would likely not finish well, such as a whole-codebase migration, a multi-hour autonomous run, or heavy numerical or research analysis',
};
export const QUESTION = 'Which model tier should do this task? Choose the cheapest tier that will do it well.';
// These replies carry no new task description. Keep the session settings.
export const isFollowup = (text) => /^(?:ok(?:ay)?|yes(?:,? please)?|yep|yeah|sure|lgtm|got it|perfect|great|thanks|thank you|looks good|sounds good|do it|go for it|go ahead|keep going|(?:please )?(?:continue|proceed)(?: please)?)[.!]*$/i.test(text.trim());
export const bypassJev = (text) => /\bbypass\s+jev\b/i.test(text);

// match only initial prompt when codex runs its own submit hook
export const promptId = (text) => createHash('sha256').update(text.trim()).digest('hex');

// Desktop launches have a short PATH. On Windows avoid passing prompts through cmd.exe.
export function findCodex({ env = process.env, platform = process.platform, arch = process.arch, home = homedir(), exists = existsSync } = {}) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  const path = platform === 'win32' ? win32 : posix;
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), path.join(home, '.local/bin')];
  if (platform !== 'win32') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin');
    return dirs.map((dir) => path.join(dir, 'codex')).find(exists);
  }

  dirs.push(path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), 'npm'));
  const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
  const packageName = `codex-win32-${arch}`;
  return dirs.flatMap((dir) => {
    const scope = path.join(dir, 'node_modules/@openai');
    const wrapper = path.join(scope, 'codex');
    const packages = [path.join(wrapper, 'node_modules/@openai', packageName), path.join(scope, packageName), wrapper];
    return [path.join(dir, 'codex.exe'), ...packages.flatMap((pkg) => [
      path.join(pkg, 'vendor', triple, 'bin/codex.exe'),
      path.join(pkg, 'vendor', triple, 'codex/codex.exe'),
    ])];
  }).find(exists);
}

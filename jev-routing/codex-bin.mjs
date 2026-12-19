import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const MODELS = { low: 'gpt-6.2-sol', medium: 'gpt-6.2-sol', high: 'gpt-6.3-astra', xhigh: 'gpt-6.3-astra' };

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

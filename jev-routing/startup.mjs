import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { update } from '../update.mjs';

const EVERY = 60 * 60_000;
const STAMP = join(homedir(), '.model-tools-startup-check');

// The fetch and sync took about 750 ms on every prompt, so hosts share one check an hour.
export function due(stamp = STAMP, repo = import.meta.dirname, now = Date.now()) {
  try { if (readFileSync(stamp, 'utf8') === repo && now - statSync(stamp).mtimeMs < EVERY) return false; } catch {}
  try { writeFileSync(stamp, repo); } catch {}
  return true;
}

// Consume the marker here so launching Codex cannot suppress its own future checks.
export async function beforeRouting(fetchMs) {
  if (process.env.MODEL_TOOLS_CHECKED === '1') {
    delete process.env.MODEL_TOOLS_CHECKED;
    return;
  }
  if (!due()) return;
  let result;
  try { result = update({ startup: true, fetchMs }); }
  catch { return; } // updater logged the failure, keep the local route available
  if (result !== 'updated' && result !== 'joined') return;

  // Static imports already hold the previous router. Restart before reading stdin.
  const child = spawn(process.execPath, process.argv.slice(1), {
    env: { ...process.env, MODEL_TOOLS_CHECKED: '1' }, stdio: 'inherit', windowsHide: true,
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  const [code] = await once(child, 'exit');
  process.exit(code ?? 1);
}

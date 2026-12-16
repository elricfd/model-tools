// TYPESAFE_API_KEY for decider.mjs and lint.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// key from env, else .env beside this file (apps started from Dock or menu have no shell env), else user env in registry
export function apiKey() {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  try {
    const k = readFileSync(join(import.meta.dirname, '.env'), 'utf8').match(/^TYPESAFE_API_KEY=["']?([^\s"'#]+)/m)?.[1];
    if (k) return k;
  } catch {}
  if (process.platform !== 'win32') return;
  try {
    return execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'TYPESAFE_API_KEY'], { encoding: 'utf8' }).match(/REG_\w+\s+(\S+)/)?.[1];
  } catch {}
}

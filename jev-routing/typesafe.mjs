// TYPESAFE_API_KEY for decider.mjs, and one Jev request for lint.mjs and design.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function choiceResult(answer, options) {
  const { choice, confidence, probabilities } = answer ?? {};
  if (typeof choice !== 'string' || !Object.hasOwn(options, choice) ||
      !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { status: 'unavailable', reason: 'invalid Jev choice or confidence' };
  }
  return { status: confidence < 0.6 ? 'low_confidence' : 'ok', source: 'jev', choice, confidence, probabilities };
}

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

// one systemone request -> { answers }, or { reason } on any failure: a hook that asks Jev must never throw over an outage
export async function systemone(body, ms, key = apiKey()) {
  if (!key) return { reason: 'TYPESAFE_API_KEY not set' };
  try {
    const res = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    if (!res.ok) return { reason: `http ${res.status}: ${text.slice(0, 200)}` };
    const { answers } = JSON.parse(text);
    return answers ? { answers } : { reason: `bad response: ${text.slice(0, 200)}` };
  } catch (e) {
    return { reason: e.message };
  }
}

// zero-dep mcp stdio server
// node decider.mjs jev -> jev_decide (typesafe jev, returns unavailable when jev can't answer; claude then decides itself)
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const schema = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'decision to make' },
    options: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'map of option name -> short description (null ok)' },
    context: { type: 'string', description: 'task, constraints, what was tried or failed' },
  },
  required: ['question', 'options'],
};

// offline tests cannot reach the Jev API, and bun ignores `--import data:` so a preload stub never lands.
// JEV_FETCH_STUB carries the body of a fake fetch instead; absent, the real one is used.
if (process.env.JEV_FETCH_STUB) {
  const body = process.env.JEV_FETCH_STUB;
  globalThis.fetch = async () => new Function(`return (async () => { ${body} })()`)();
}

const TOOL = { name: 'jev_decide', description: 'Typed choice via TypeSafe Jev. Returns {status:"ok", choice, probabilities, confidence} or {status:"unavailable", reason} when Jev cannot answer (credits, key, network); then decide yourself.', inputSchema: schema };

// key from env, else user env in registry (covers apps started before key was set), else the file install.mjs
// writes, which is the only place a GUI app on macOS can see it
function apiKey() {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  if (process.platform === 'win32') {
    try {
      const k = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'TYPESAFE_API_KEY'], { encoding: 'utf8' }).match(/REG_\w+\s+(\S+)/)?.[1];
      if (k) return k;
    } catch {}
  }
  try { return readFileSync(join(homedir(), '.config/jev/typesafe.key'), 'utf8').trim() || undefined; } catch {}
}

async function jev({ question, options, context }) {
  const key = apiKey();
  if (!key) return { status: 'unavailable', reason: 'TYPESAFE_API_KEY not set' };
  let reason;
  // one retry on network errors, 429 and 5xx; other failures won't fix themselves
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000));
    let res, body;
    try {
      res = await fetch('https://api.typesafe.ai/v1/systemone', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'jev-latest', state: context || question, questions: { d: { type: 'choice', instructions: question, criteria: options } } }),
        signal: AbortSignal.timeout(20000),
      });
      body = await res.text(); // a dropped body counts as a network error too
    } catch (e) {
      reason = `network: ${e.message}`;
      continue;
    }
    if (res.ok) {
      let d;
      try { d = JSON.parse(body).answers.d; } catch {}
      if (!d?.choice) return { status: 'unavailable', reason: `bad response: ${body.slice(0, 300)}` };
      return { status: 'ok', source: 'jev', choice: d.choice, probabilities: d.probabilities, confidence: d.confidence };
    }
    reason = `http ${res.status}: ${body.slice(0, 300)}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  return { status: 'unavailable', reason };
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
  if (msg?.id === undefined) return; // notifications, null, id-less
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') return send({ id, result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'jev', version: '1.1.0' } } });
    if (method === 'tools/list') return send({ id, result: { tools: [TOOL] } });
    if (method === 'tools/call') {
      const out = await jev(params.arguments);
      return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
    }
    if (method === 'ping') return send({ id, result: {} });
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  } catch (e) {
    send({ id, result: { content: [{ type: 'text', text: String(e.message) }], isError: true } });
  }
});

// zero-dep mcp stdio server
// node decider.mjs jev -> jev_decide (typesafe jev, returns unavailable when jev can't answer; claude then decides itself)
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';

const schema = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'decision to make' },
    options: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'map of option name -> short description (null ok)' },
    context: { type: 'string', description: 'task, constraints, what was tried or failed' },
  },
  required: ['question', 'options'],
};

const TOOL = { name: 'jev_decide', description: 'Typed choice via TypeSafe Jev. Returns {status:"ok", choice, probabilities, confidence} or {status:"unavailable", reason} when Jev cannot answer (credits, key, network); then decide yourself.', inputSchema: schema };

// key from env, else user env in registry (covers apps started before key was set)
function apiKey() {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  if (process.platform !== 'win32') return;
  try {
    return execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'TYPESAFE_API_KEY'], { encoding: 'utf8' }).match(/REG_\w+\s+(\S+)/)?.[1];
  } catch {}
}

async function jev({ question, options, context }) {
  const key = apiKey();
  if (!key) return { status: 'unavailable', reason: 'TYPESAFE_API_KEY not set' };
  let reason;
  // one retry on network errors, 429 and 5xx; other failures won't fix themselves
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000));
    let res;
    try {
      res = await fetch('https://api.typesafe.ai/v1/systemone', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'jev-latest', state: context || question, questions: { d: { type: 'choice', instructions: question, criteria: options } } }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      reason = `network: ${e.message}`;
      continue;
    }
    const body = await res.text();
    if (res.status === 422) throw new Error(`jev rejected request: ${body}`);
    if (res.ok) {
      const { choice, probabilities, confidence } = JSON.parse(body).answers.d;
      return { status: 'ok', source: 'jev', choice, probabilities, confidence };
    }
    reason = `http ${res.status}: ${body.slice(0, 300)}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  return { status: 'unavailable', reason };
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return; // notifications
  try {
    if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'jev', version: '1.1.0' } } });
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

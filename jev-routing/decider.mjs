// zero-dep mcp stdio server
// node decider.mjs jev -> jev_decide (typed choice) and jev_check (writing no-ai-slop, design anti-slop, code lint + WCAG contrast)
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { apiKey } from './typesafe.mjs';
import { emitRoute } from './usage.mjs';
import { jevCheck } from './lint.mjs';

const decideSchema = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'decision to make' },
    options: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'map of option name -> short description (null ok)' },
    context: { type: 'string', description: 'task, constraints, what was tried or failed' },
  },
  required: ['question', 'options'],
};

const checkSchema = {
  type: 'object',
  properties: {
    domain: { type: 'string', enum: ['writing', 'design', 'code'], description: 'rule set; inferred from file extension or Jev if omitted' },
    mode: { type: 'string', enum: ['check', 'brief'], description: 'check (default): audit text/file/contrast via Jev; brief: return compact pre-flight principles (Jev selects design modules from context)' },
    text: { type: 'string', description: 'draft prose, UI code, or snippet to check' },
    file: { type: 'string', description: 'path to a file to read and check when text is omitted, or for extension/package context' },
    context: { type: 'string', description: 'task description, audience, or design brief (picks modules in brief mode; gives Jev context in check mode)' },
    contrast: {
      type: 'array',
      items: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
      description: 'optional [foreground, background] hex pairs checked for WCAG AA contrast (4.5:1 normal, 3:1 large)',
    },
  },
};

// offline tests cannot reach the Jev API, and bun ignores `--import data:` so a preload stub never lands.
// JEV_FETCH_STUB carries the body of a fake fetch instead; absent, the real one is used.
if (process.env.JEV_FETCH_STUB) {
  const body = process.env.JEV_FETCH_STUB;
  globalThis.fetch = async () => new Function(`return (async () => { ${body} })()`)();
}

// measured 2026-12-15 over 319 logged calls: jev agreed with the caller's first option at median confidence 0.96
// and overrode it at 0.64, 17 of 48 overrides under 0.5, so a pick under MIN_CONF is flagged as no answer
const MIN_CONF = 0.6;
const TOOLS = [
  { name: 'jev_decide', description: 'Typed choice via TypeSafe Jev, from the text you send only (it never sees the session). Returns {status:"ok", choice, probabilities, confidence}; {status:"low_confidence", ...} when confidence is under 0.6; or {status:"unavailable", reason} when Jev cannot answer (credits, key, network). On low_confidence or unavailable, decide yourself.', inputSchema: decideSchema },
  { name: 'jev_check', description: 'Writing (no-ai-slop), UI design (anti-slop), and code review via TypeSafe Jev without keeping rulebooks in agent memory. Call mode:"brief" before starting writing or UI design to get compact task-specific principles (Jev selects relevant design modules from context). Call mode:"check" (default) on draft text, UI code, or a file path to run Jev noul checks and return only triggered flags with fixes; pass contrast:[["#fg","#bg"],...] for exact WCAG AA ratios.', inputSchema: checkSchema },
];

async function jev({ question, options, context }) {
  const id = randomBytes(4).toString('hex');
  const q = String(question ?? '').slice(0, 100);
  const t0 = Date.now();
  const finish = (out) => {
    emitRoute({ id, kind: 'decide', phase: 'done', question: q, choice: out.choice ?? null, confidence: out.confidence ?? null, status: out.status, ...(out.reason ? { reason: String(out.reason).slice(0, 120) } : {}), ms: Date.now() - t0 });
    return out;
  };
  const key = apiKey();
  if (!key) return finish({ status: 'unavailable', reason: 'TYPESAFE_API_KEY not set' });
  emitRoute({ id, kind: 'decide', phase: 'start', question: q, options: Object.keys(options || {}) });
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
      if (!d?.choice) return finish({ status: 'unavailable', reason: `bad response: ${body.slice(0, 300)}` });
      return finish({ status: d.confidence < MIN_CONF ? 'low_confidence' : 'ok', source: 'jev', choice: d.choice, probabilities: d.probabilities, confidence: d.confidence });
    }
    reason = `http ${res.status}: ${body.slice(0, 300)}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  return finish({ status: 'unavailable', reason });
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
  if (msg?.id === undefined) return; // notifications, null, id-less
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'jev', version: '1.2.0' } } });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const name = params?.name;
      if (!name || name === 'jev_decide') {
        const out = await jev(params.arguments);
        return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
      }
      if (name === 'jev_check') {
        const out = await jevCheck(params.arguments);
        return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
      }
      return send({ id, error: { code: -32602, message: `unknown tool ${name}` } });
    }
    if (method === 'ping') return send({ id, result: {} });
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  } catch (e) {
    send({ id, result: { content: [{ type: 'text', text: String(e.message) }], isError: true } });
  }
});

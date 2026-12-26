#!/usr/bin/env node
// Local stdio MCP bridge to alphaXiv's hosted Streamable HTTP MCP endpoint.
// Uses /mcp/v1/anonymous by default so Codex/OpenCode/Antigravity avoid the domain's OAuth probe;
// set ALPHAXIV_API_KEY in the server environment to use /mcp/v1 with Bearer auth and library tools.
// node welib-mcp-server/alphaxiv-mcp.mjs --selftest
import assert from 'node:assert';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const ANON_URL = 'https://api.alphaxiv.org/mcp/v1/anonymous';
const AUTH_URL = 'https://api.alphaxiv.org/mcp/v1';
const FALLBACK_INSTRUCTIONS = 'Search arXiv, bioRxiv, medRxiv and alphaXiv preprints with discover_papers and lookup_paper, read papers with get_paper_content and answer_pdf_queries, and inspect code with get_paper_code.';
const STARTUP_MS = 10000;
const CALL_MS = 120000;

export function endpointFor(env = process.env) {
  const key = (env.ALPHAXIV_API_KEY || '').trim();
  const custom = (env.ALPHAXIV_MCP_URL || '').trim();
  const url = custom || (key ? AUTH_URL : ANON_URL);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (key) headers.Authorization = `Bearer ${key}`;
  return { url, headers };
}

export function parseSse(body, id) {
  let fallback = null;
  let data = [];
  const flush = () => {
    if (!data.length) return null;
    const raw = data.join('\n').trim();
    data = [];
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed.id === id) return parsed;
    fallback ??= parsed;
    return null;
  };
  for (const line of String(body).split('\n')) {
    const clean = line.replace(/\r$/, '');
    if (clean === '') {
      const hit = flush();
      if (hit) return hit;
    } else if (clean.startsWith('data:')) {
      data.push(clean.slice(5).replace(/^ /, ''));
    }
  }
  return flush() ?? fallback;
}

export async function forward(message, { env = process.env, fetchImpl = fetch, timeoutMs } = {}) {
  const { url, headers } = endpointFor(env);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? (message.method === 'tools/call' ? CALL_MS : STARTUP_MS));
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(message), signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const reply = ct.startsWith('text/event-stream') ? parseSse(text, message.id) : JSON.parse(text);
    if (!reply || typeof reply !== 'object') throw new Error('empty reply from alphaXiv');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleMessage(message, opts = {}) {
  const { id, method } = message;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'initialize') {
    try {
      return await forward(message, opts);
    } catch {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: message.params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'alphaxiv', version: '1.0.0' },
          instructions: FALLBACK_INSTRUCTIONS,
        },
      };
    }
  }
  if (method === 'tools/list' || method === 'tools/call') {
    try {
      return await forward(message, opts);
    } catch (e) {
      const text = `alphaXiv request failed: ${e.name === 'AbortError' ? 'timed out' : e.message}`;
      if (method === 'tools/list') return { jsonrpc: '2.0', id, error: { code: -32603, message: text } };
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
}

async function selftest() {
  assert.equal(endpointFor({}).url, ANON_URL);
  assert.equal(endpointFor({}).headers.Authorization, undefined);
  assert.equal(endpointFor({ ALPHAXIV_API_KEY: 'tok' }).url, AUTH_URL);
  assert.equal(endpointFor({ ALPHAXIV_API_KEY: 'tok' }).headers.Authorization, 'Bearer tok');
  assert.deepEqual(
    parseSse('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n', 2),
    { jsonrpc: '2.0', id: 2, result: { ok: true } },
  );
  // Multi-event SSE picks matching id and preserves Unicode line separators inside strings
  assert.deepEqual(
    parseSse('data: {"id":1}\n\ndata: {"id":2,"result":{"t":"a\u2028b"}}\n\n', 2),
    { id: 2, result: { t: 'a\u2028b' } },
  );

  let lastAuth = null;
  let mode = 'sse';
  const srv = createServer((req, res) => {
    lastAuth = req.headers.authorization || null;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      if (mode === 'error') { res.writeHead(503); res.end('down'); return; }
      const payload = msg.method === 'tools/list'
        ? { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'discover_papers' }] } }
        : { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } };
      if (mode === 'sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.deepEqual(await handleMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }), { jsonrpc: '2.0', id: 1, result: {} });
    const tl = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { env: { ALPHAXIV_MCP_URL: url } });
    assert.deepEqual(tl.result.tools, [{ name: 'discover_papers' }]);
    assert.equal(lastAuth, null);
    mode = 'json';
    const tc = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lookup_paper' } }, { env: { ALPHAXIV_MCP_URL: url, ALPHAXIV_API_KEY: 'secret' } });
    assert.equal(tc.result.content[0].text, 'ok');
    assert.equal(lastAuth, 'Bearer secret');
    mode = 'error';
    const init = await handleMessage({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { env: { ALPHAXIV_MCP_URL: url } });
    assert.equal(init.result.serverInfo.name, 'alphaxiv');
    const errCall = await handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call' }, { env: { ALPHAXIV_MCP_URL: url } });
    assert.equal(errCall.result.isError, true);
    const bad = await handleMessage({ jsonrpc: '2.0', id: 6, method: 'unknown/method' });
    assert.equal(bad.error.code, -32601);
  } finally {
    srv.close();
  }
  console.log('alphaxiv-mcp selftest ok');
}

function serve() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === undefined || msg.id === null) return;
    const p = handleMessage(msg).then((reply) => {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }).finally(() => pending.delete(p));
    pending.add(p);
  });
  rl.on('close', () => Promise.allSettled([...pending]).then(() => process.exit(0)));
}

const direct = resolve(process.argv[1] || '').toLowerCase() === import.meta.filename.toLowerCase();
if (direct) {
  if (process.argv.includes('--selftest')) await selftest();
  else serve();
}

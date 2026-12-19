// isolated one-turn Codex calls for Council
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODELS } from './codex-bin.mjs';

function run(bin, args, options, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { ...options, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(error.killed ? 'Codex timed out' : `Codex exited with ${error.code}`));
      resolve({ stdout, stderr });
    });
    child.stdin.on('error', (e) => { if (e.code !== 'EPIPE') reject(e); });
    child.stdin.end(input);
  });
}

export function parseTurn(stdout) {
  let text, usage;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'turn.failed') throw new Error(event.error?.message || 'Codex turn failed');
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
    if (event.type === 'turn.completed') usage = event.usage ?? {};
  }
  if (!usage || !text?.trim()) throw new Error('Codex returned no completed answer');
  return { text, in: usage.input_tokens, out: usage.output_tokens, cached: usage.cached_input_tokens };
}

export async function codexChat({ bin, model, effort, system, prompt, images = [], maxTokens, signal }, execute = run) {
  if (!Object.hasOwn(MODELS, effort) || MODELS[effort] !== model) throw new Error('Unsupported Codex tier');
  if (!bin) throw new Error('Install Codex CLI and run codex login');
  const cwd = mkdtempSync(join(tmpdir(), 'council-codex-'));
  try {
    const env = { ...process.env };
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'CODEX_THREAD_ID']) delete env[key];
    const options = { cwd, env, signal };
    const login = await execute(bin, ['login', 'status'], { ...options, timeout: 15000 }).catch(() => null);
    if (!login || !/logged in using chatgpt/i.test(login.stdout + login.stderr)) {
      throw new Error('Council requires ChatGPT sign-in. Run codex login with ChatGPT.');
    }
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
      '--sandbox', 'read-only', '--no-subagents', '--disable', 'shell_tool', '--disable', 'unified_exec',
      '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks', '-c', 'web_search="disabled"',
      '-c', 'forced_login_method="chatgpt"', '--model', model, '-c', `model_reasoning_effort="${effort}"`];
    for (const [index, image] of images.entries()) {
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[image.mime];
      if (!ext) throw new Error('Unsupported image type');
      const file = join(cwd, `image-${index}.${ext}`);
      writeFileSync(file, Buffer.from(image.b64, 'base64'), { mode: 0o600 });
      args.push('--image', file);
    }
    // shortcut: Codex CLI has no hard output token cap
    const instructions = ['Answer from the supplied material only. Do not use tools.', system,
      maxTokens ? `Keep the answer within ${maxTokens} tokens.` : ''].filter(Boolean).join('\n\n');
    const { stdout } = await execute(bin, [...args, '--', '-'], options, `${instructions}\n\n${prompt}`);
    return parseTurn(stdout);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

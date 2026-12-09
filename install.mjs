#!/usr/bin/env node
// node install.mjs [--dry-run] [--force] [--fastsh] [--local-llm]  -> set up model-tools on this PC (linux, macOS, windows); safe to rerun
// node install.mjs --selftest
// On Windows run setup.ps1 instead: it installs git, node and Claude Code first, then runs this with the same switches.
// Routing runs from this checkout, which update.mjs keeps current. Files Claude Code reads from ~/.claude, the jev
// command and systemd units are written when missing, left alone when identical, and reported when they differ:
// --force replaces those, keeping the old one as <file>.bak (then .bak.1, .bak.2: none is overwritten).
//   --fastsh     Windows: the fastsh MCP shell (pinned release, sha256 checked), rules on, no PreToolUse hooks
// First run: asks (hidden input) for the TypeSafe key when neither TYPESAFE_API_KEY nor the key file has one, and
// on Linux runs cherry-studio/setup.sh --missing, which asks only for the Cherry provider keys not there yet.
// Every OS: jev (Claude Code + Claude Desktop), the pressure-test files, the update job, and sharp-search when
// docker or podman is installed.
//   --local-llm  Linux: the llama.cpp units (qwen4, qwen4u) and the Ollama fit drop-in from ROUTING.md
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { nodeBin } from './update.mjs';

// bump both together; `node check.mjs --live` compares sha with the release's SHA256SUMS.txt
export const FASTSH = { ver: 'v1.4.0', sha: 'fa9edce7f6946e05301cb5daba04a4f16d31af7731a56f40cb0cf60e3a2b52ac', exe: 'fastsh-windows-x86_64.exe' };
export const fastshUrl = (f) => `https://github.com/QwinkleTee/fastsh/releases/download/${FASTSH.ver}/${f}`;
// web search and fetch that passes bot checks, no keys (github.com/Belluxx/sharp-search); pinned tag instead of
// --pull=always, so a start never waits on a pull and a new image goes live only when this file is bumped
export const SHARP = 'ghcr.io/belluxx/sharp-search-mcp:1.2.1';
const sharpRun = (engine) => [engine, 'run', '-i', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', SHARP];
const CLAUDE_FILES = [['claude-pressure/claude/CLAUDE.md', 'CLAUDE.md'], ['claude-pressure/claude/commands/pressure-test.md', 'commands/pressure-test.md'], ['claude-pressure/claude/pressure-test/pt.mjs', 'pressure-test/pt.mjs']];
const PLUGINS = [['typesafe-ai/skills', 'typesafe@typesafe-ai'], ['DietrichGebert/ponytail', 'ponytail@ponytail']];
const CHERRY_BUN = '.var/app/com.cherry_ai.CherryStudio/.cherrystudio/bin/bun';
// ponytail: units name the checkout by this path; a checkout path with spaces would need systemd quoting
const REPO_IN_UNITS = '%h/Documents/model-tools';
const KEEPALIVE = '[Service]\nEnvironment="OLLAMA_KEEP_ALIVE=5m"\n';
const USAGE = 'usage: node install.mjs [--dry-run] [--force] [--fastsh] [--local-llm] | --selftest';

// the jev MCP entry the old Windows setup added under the name qwen; any other server called qwen is someone else's
const oldQwen = (raw) => { try { return (JSON.parse(raw.replace(/^\uFEFF/, '')).mcpServers?.qwen?.args ?? []).some((a) => /decider\.mjs$/.test(a)); } catch { return false; } };

// e: {os, home, repo, node, appdata, localappdata, exists(p), read(p) -> text|undefined, list(dir) -> names, has(cmd), envKey, keyFile, tty}
// steps: {note} | {run, ignore, interactive} | {key} | {put, from|text, sub, keep} | {link, to} | {mcp, servers} | {fastsh}
export function plan(e, o = {}) {
  const P = e.os === 'win32' ? path.win32 : path.posix;
  const r = (f) => P.join(e.repo, ...f.split('/'));
  const h = (...a) => P.join(e.home, ...a);
  const decider = r('jev-routing/decider.mjs');
  const s = [];
  const engine = ['podman', 'docker'].find(e.has);
  const servers = { jev: { command: e.node, args: [decider, 'jev'] } };
  if (engine) { const [command, ...args] = sharpRun(engine); servers['sharp-search'] = { command, args }; }

  const keyPath = h('.config', 'jev', 'typesafe.key');
  if (!e.envKey && !e.keyFile) s.push({ key: keyPath });
  // apps started from the Dock never see shell variables, so on macOS the key also has to be in the file
  else if (e.os === 'darwin' && e.envKey && !e.keyFile) s.push({ key: keyPath, fromEnv: true });
  if (!e.has('claude')) s.push({ note: e.os === 'win32'
    ? 'claude.exe not found (an npm install is claude.cmd, which this cannot run without a shell): install the native one with setup.ps1, then rerun; plugins and the jev MCP server skipped'
    : 'claude not found: install Claude Code (https://claude.ai/install), then rerun; plugins and the jev MCP server skipped' });
  else {
    for (const [m, p] of PLUGINS) s.push({ run: ['claude', 'plugin', 'marketplace', 'add', m], ignore: true }, { run: ['claude', 'plugin', 'install', p], ignore: true });
    s.push({ run: ['claude', 'mcp', 'remove', '--scope', 'user', 'jev'], ignore: true }, { run: ['claude', 'mcp', 'add', '--scope', 'user', 'jev', '--', e.node, decider, 'jev'] });
    if (oldQwen(e.read(h('.claude.json')) ?? '')) s.push({ run: ['claude', 'mcp', 'remove', '--scope', 'user', 'qwen'] });
    if (engine) s.push({ run: ['claude', 'mcp', 'remove', '--scope', 'user', 'sharp-search'], ignore: true }, { run: ['claude', 'mcp', 'add', '--scope', 'user', 'sharp-search', '--', ...sharpRun(engine)] });
  }
  // pulled here, not on first use, so the first start does not time out while the image downloads
  s.push(engine ? { run: [engine, 'pull', SHARP] } : { note: 'no podman or docker: sharp-search skipped; install one, then rerun' });
  for (const [src, dst] of CLAUDE_FILES) s.push({ put: h('.claude', ...dst.split('/')), from: r(src) });
  const jev = r('jev-routing/jev.mjs');
  s.push(e.os === 'win32' ? { put: h('.local', 'bin', 'jev.cmd'), text: `@"${e.node}" "${jev}" %*\r\n` } : { link: h('.local', 'bin', 'jev'), to: jev });

  const desktop = { win32: [P.join(e.appdata ?? '', 'Claude'), ...e.list(P.join(e.localappdata ?? '', 'Packages')).filter((d) => d.startsWith('Claude_')).map((d) => P.join(e.localappdata, 'Packages', d, 'LocalCache', 'Roaming', 'Claude'))],
    darwin: [h('Library', 'Application Support', 'Claude')], linux: [h('.config', 'Claude')] }[e.os] ?? [];
  for (const d of desktop.filter(e.exists)) s.push({ mcp: P.join(d, 'claude_desktop_config.json'), servers });
  s.push({ run: [e.node, r('update.mjs'), '--install'] });

  if (o.fastsh) s.push(e.os === 'win32' ? { fastsh: true } : { note: 'fastsh is Windows-only: skipped' });
  if (e.os === 'linux') {
    const units = h('.config', 'systemd', 'user');
    const unit = (n) => ({ put: P.join(units, n), from: r(`local-llm/${n}`), sub: [REPO_IN_UNITS, e.repo.startsWith(`${e.home}/`) ? `%h${e.repo.slice(e.home.length)}` : e.repo] });
    const reload = { run: ['systemctl', '--user', 'daemon-reload'] };
    const cherry = e.exists(h(...CHERRY_BUN.split('/')));
    if (cherry) s.push(unit('jev-max-relay.service'), reload, { run: ['systemctl', '--user', 'enable', '--now', 'jev-max-relay.service'] },
      e.tty ? { run: ['bash', r('cherry-studio/setup.sh'), '--missing'], interactive: true }
        : { note: 'Cherry provider keys and the council MCP server: run bash cherry-studio/setup.sh --missing in a terminal' });
    else s.push({ note: 'Cherry Studio flatpak not found: Max relay and council skipped; install it, run bash cherry-studio/setup.sh, then rerun this' });
    if (o.localLlm) {
      s.push(unit('qwen4.service'), unit('qwen4u.service'));
      if (e.exists(P.join(units, 'ollama.service'))) {
        s.push({ put: P.join(units, 'ollama.service.d', '10-fit.conf'), from: r('local-llm/ollama-10-fit.conf') },
          { put: P.join(units, 'ollama.service.d', 'override.conf'), text: KEEPALIVE, keep: true });
      } else s.push({ note: 'no user ollama.service: Ollama fit settings skipped (see ROUTING.md, Ollama settings)' });
      s.push(reload);
      if (!e.exists(h('src', 'llama.cpp', 'build', 'bin', 'llama-server'))) s.push({ note: 'llama.cpp not built: bash local-llm/build-llama.sh (Vulkan; tuned for an RX 9070 XT)' });
      if (!e.exists(h('models', 'qwen4-35b-a3b'))) s.push({ note: 'qwen4 weights missing: bash local-llm/fetch-qwen4.sh (about 14 GB)' });
      s.push({ note: 'qwen4 and qwen4u are started by hand or by council: systemctl --user start qwen4' });
    }
  }
  return s;
}

const crless = (s) => s.replace(/\r/g, '');
const show = (argv) => argv.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ');

// io: print, read(p) -> text|undefined, write, backup(p), readlink(p) -> target|undefined, exists, symlink(to, at), run(argv) -> {code, err}, fastsh() -> bool
export async function act(steps, io, { force = false } = {}) {
  let failed = 0;
  const say = (tag, msg) => io.print(`${tag.padEnd(5)} ${msg}`);
  for (const st of steps) {
    if (st.note) say('note', st.note);
    else if (st.run) {
      const res = io.run(st.run, st);
      if (res.dry) say('would', show(st.run));
      else if (!res.code) say('ok', show(st.run));
      else if (st.ignore) say('skip', `${show(st.run)} (exit ${res.code}, usually already done)`);
      else { failed++; say('FAIL', `${show(st.run)} (exit ${res.code}) ${String(res.err).trim().split('\n')[0]}`); }
    } else if (st.put) {
      let text = st.text ?? io.read(st.from);
      if (st.sub) text = text.split(st.sub[0]).join(st.sub[1]);
      const cur = io.read(st.put);
      if (cur === undefined) { io.write(st.put, text); say('new', st.put); }
      else if (crless(cur) === crless(text)) say('same', st.put);
      else if (force && !st.keep) { const b = io.backup(st.put); io.write(st.put, text); say('force', `${st.put} replaced, old one in ${b}`); }
      else say('keep', `${st.put} differs from ${st.from ?? 'the default'}; ${st.keep ? 'yours is kept' : '--force replaces it'}`);
    } else if (st.link) {
      const cur = io.readlink(st.link);
      if (cur === st.to) say('same', `${st.link} -> ${st.to}`);
      else if (cur === undefined && !io.exists(st.link)) { io.symlink(st.to, st.link); say('new', `${st.link} -> ${st.to}`); }
      else if (force) { const b = io.backup(st.link, true); io.symlink(st.to, st.link); say('force', `${st.link} -> ${st.to}, old one in ${b}`); }
      else say('keep', `${st.link} points at ${cur ?? 'a file'}; --force points it at ${st.to}`);
    } else if (st.mcp) {
      const raw = io.read(st.mcp);
      let cfg;
      try { cfg = raw ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {}; } catch (err) { failed++; say('FAIL', `${st.mcp} is not valid JSON (${err.message}); left as is, fix it and rerun`); continue; }
      const servers = { ...cfg.mcpServers, ...st.servers };
      if (oldQwen(JSON.stringify(cfg))) delete servers.qwen;
      const next = JSON.stringify({ ...cfg, mcpServers: servers }, null, 2);
      if (raw && JSON.stringify(JSON.parse(next)) === JSON.stringify(cfg)) say('same', `${st.mcp} (${Object.keys(st.servers).join(', ')})`);
      else { const b = raw && io.backup(st.mcp); io.write(st.mcp, next + '\n'); say('mcp', `${st.mcp}: ${Object.keys(st.servers).join(', ')}${b ? `, old one in ${b}` : ''}`); }
    } else if (st.key && st.fromEnv) {
      if (io.dry) say('would', `copy TYPESAFE_API_KEY to ${st.key} for Claude Desktop`);
      else { io.saveKey(st.key, io.envKey()); say('key', `TYPESAFE_API_KEY copied to ${st.key} (readable only by you): Claude Desktop cannot see shell variables`); }
    } else if (st.key && io.dry) say('would', `ask for the TypeSafe key (hidden) and save it to ${st.key}`);
    else if (st.key) {
      const k = io.tty ? await io.ask('TypeSafe API key for jev (input hidden, Enter skips): ') : '';
      if (k) { io.saveKey(st.key, k); say('key', `saved to ${st.key} (readable only by you)`); }
      else say('note', `no TypeSafe key: jev answers "unavailable" until one is in TYPESAFE_API_KEY or ${st.key}${io.tty ? '' : '; rerun in a terminal to be asked'}`);
    } else if (st.fastsh) { if (!(await io.fastsh())) failed++; }
  }
  return failed;
}

// download, check the pinned sha256, and only then run the installer; download(url) -> Buffer, run(file, argv) -> exit code
export async function installFastsh(download, run, print) {
  const buf = await download(fastshUrl(FASTSH.exe));
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== FASTSH.sha) { print(`FAIL  fastsh ${FASTSH.ver}: sha256 ${got} is not the pinned ${FASTSH.sha}; not run`); return false; }
  const code = run(buf, [FASTSH.exe, 'install', '--with-rules', '--no-hooks']);
  print(`${code ? 'FAIL ' : 'ok   '} fastsh ${FASTSH.ver} install --with-rules --no-hooks${code ? ` (exit ${code})` : '; check it with: fastsh doctor'}`);
  return !code;
}

// a backup never overwrites an older one, so the file from before the first run survives any number of reruns
export const freeBak = (p, exists) => { let b = `${p}.bak`; for (let i = 1; exists(b); i++) b = `${p}.bak.${i}`; return b; };
// hidden prompt: raw mode, nothing echoed; Ctrl-C aborts the install
export const askHidden = (q) => new Promise((done) => {
  const { stdin, stdout } = process;
  stdout.write(q); stdin.setRawMode(true); stdin.setEncoding('utf8'); stdin.resume();
  let s = '';
  const on = (chunk) => {
    for (const c of chunk) {
      if (c === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); }
      if (c === '\r' || c === '\n' || c === '\u0004') { stdin.off('data', on); stdin.setRawMode(false); stdin.pause(); stdout.write('\n'); return done(s.trim()); }
      s = c === '\u007f' || c === '\b' ? s.slice(0, -1) : s + c;
    }
  };
  stdin.on('data', on);
});
// mode is set again after writing: an existing file keeps its old mode through writeFileSync
export const saveKey = (p, k) => { mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 }); writeFileSync(p, `${k}\n`, { mode: 0o600 }); chmodSync(p, 0o600); process.env.TYPESAFE_API_KEY = k; };
const readOr = (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } };
const realIo = {
  print: (t) => console.log(t),
  read: readOr,
  write: (p, t) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, t); },
  backup: (p, move) => { const b = freeBak(p, existsSync); if (move) renameSync(p, b); else copyFileSync(p, b); return b; },
  readlink: (p) => { try { return readlinkSync(p); } catch { return undefined; } },
  exists: existsSync,
  symlink: (to, at) => { mkdirSync(path.dirname(at), { recursive: true }); symlinkSync(to, at); },
  run: (argv, o = {}) => { const x = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', stdio: o.interactive ? 'inherit' : 'pipe' }); return { code: x.status ?? -1, err: x.stderr || x.error?.message || '' }; },
  tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  envKey: () => process.env.TYPESAFE_API_KEY,
  ask: askHidden,
  saveKey,
  fastsh: () => installFastsh(async (u) => { const res = await fetch(u); if (!res.ok) throw new Error(`http ${res.status} for ${u}`); return Buffer.from(await res.arrayBuffer()); },
    (buf, argv) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'fastsh-'));
      try { const exe = path.join(dir, argv[0]); writeFileSync(exe, buf); return realIo.run([exe, ...argv.slice(1)]).code; } finally { rmSync(dir, { recursive: true, force: true }); }
    }, console.log).catch((err) => { console.log(`FAIL  fastsh: ${err.message}`); return false; }),
};
const dryIo = {
  ...realIo,
  write: () => {}, backup: (p) => freeBak(p, existsSync), symlink: () => {},
  run: () => ({ code: 0, dry: true }),
  dry: true,
  fastsh: async () => { console.log(`would  download ${fastshUrl(FASTSH.exe)}, check sha256 ${FASTSH.sha}, run install --with-rules --no-hooks`); return true; },
};

async function selftest() {
  const files = new Map(), links = new Map(), ran = [];
  const env = (os, extra = {}) => {
    const tools = extra.tools ?? ['claude', 'podman', 'docker'];
    const P = os === 'win32' ? path.win32 : path.posix;
    const home = os === 'win32' ? 'C:\\Users\\u' : os === 'darwin' ? '/Users/u' : '/home/u';
    const there = new Set(extra.there ?? []);
    return { os, home, repo: P.join(home, 'Documents', 'model-tools'), node: os === 'win32' ? 'C:\\node\\node.exe' : '/usr/bin/node', appdata: 'C:\\Users\\u\\AppData\\Roaming', localappdata: 'C:\\Users\\u\\AppData\\Local',
      exists: (p) => there.has(p), read: (p) => extra.files?.[p], list: (d) => (d.endsWith('Packages') ? ['Claude_pzs8sxrjxfjjc', 'Other_x'] : []), has: (c) => tools.includes(c) };
  };
  const kinds = (s) => s.map((x) => Object.keys(x)[0]);

  // linux, everything present
  const lin = env('linux', { there: ['/home/u/.config/Claude', '/home/u/.var/app/com.cherry_ai.CherryStudio/.cherrystudio/bin/bun', '/home/u/.config/systemd/user/ollama.service', '/home/u/src/llama.cpp/build/bin/llama-server', '/home/u/models/qwen4-35b-a3b'] });
  let s = plan(lin, { localLlm: true, fastsh: true });
  assert.ok(s.some((x) => x.run?.join(' ') === 'claude mcp add --scope user jev -- /usr/bin/node /home/u/Documents/model-tools/jev-routing/decider.mjs jev'));
  assert.deepEqual(s.filter((x) => x.put?.startsWith('/home/u/.claude/')).map((x) => x.put), ['/home/u/.claude/CLAUDE.md', '/home/u/.claude/commands/pressure-test.md', '/home/u/.claude/pressure-test/pt.mjs']);
  assert.deepEqual(s.find((x) => x.link), { link: '/home/u/.local/bin/jev', to: '/home/u/Documents/model-tools/jev-routing/jev.mjs' });
  assert.equal(s.find((x) => x.mcp).mcp, '/home/u/.config/Claude/claude_desktop_config.json');
  // sharp-search: podman preferred, pinned image, hardened run, same command in Claude Code and Claude Desktop
  const sharp = ['run', '-i', '--rm', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', SHARP];
  assert.ok(SHARP.includes(':') && !sharp.includes('--pull=always'));
  assert.ok(s.some((x) => x.run?.join(' ') === `claude mcp add --scope user sharp-search -- podman ${sharp.join(' ')}`));
  assert.ok(s.some((x) => x.run?.join(' ') === `podman pull ${SHARP}`));
  assert.deepEqual(s.find((x) => x.mcp).servers['sharp-search'], { command: 'podman', args: sharp });
  assert.ok(s.some((x) => x.run?.join(' ') === '/usr/bin/node /home/u/Documents/model-tools/update.mjs --install'));
  assert.deepEqual(s.filter((x) => x.put?.includes('systemd')).map((x) => path.basename(x.put)), ['jev-max-relay.service', 'qwen4.service', 'qwen4u.service', '10-fit.conf', 'override.conf']);
  assert.deepEqual(s.find((x) => x.put?.endsWith('qwen4.service')).sub, [REPO_IN_UNITS, '%h/Documents/model-tools']);
  assert.ok(s.find((x) => x.put?.endsWith('override.conf')).keep);
  assert.ok(!kinds(s).includes('fastsh') && s.some((x) => x.note === 'fastsh is Windows-only: skipped'));
  assert.ok(!s.some((x) => /not built|weights missing/.test(x.note ?? '')));
  // key: asked only when none is found; cherry keys through setup.sh --missing, only in a terminal
  assert.deepEqual(s.find((x) => x.key), { key: '/home/u/.config/jev/typesafe.key' });
  assert.ok(!plan({ ...lin, envKey: true }, {}).some((x) => x.key) && !plan({ ...lin, keyFile: true }, {}).some((x) => x.key));
  // macOS: a key only in the shell is copied to the file for Claude Desktop; one already in the file is left
  const mac = env('darwin');
  assert.deepEqual(plan({ ...mac, envKey: true }, {}).find((x) => x.key), { key: '/Users/u/.config/jev/typesafe.key', fromEnv: true });
  assert.ok(!plan({ ...mac, envKey: true, keyFile: true }, {}).some((x) => x.key));
  assert.ok(/npm install is claude.cmd/.test(plan(env('win32', { tools: [] }), {})[1].note));
  assert.ok(s.some((x) => /setup.sh --missing in a terminal/.test(x.note ?? '')));
  assert.deepEqual(plan({ ...lin, tty: true }, {}).find((x) => x.interactive)?.run, ['bash', '/home/u/Documents/model-tools/cherry-studio/setup.sh', '--missing']);
  // linux without cherry, ollama unit or extras: no relay, no drop-ins, and no local llm at all without the flag
  s = plan(env('linux', { there: [] }), {});
  assert.ok(!s.some((x) => x.put?.includes('systemd') || x.mcp) && s.some((x) => /Cherry Studio flatpak not found/.test(x.note ?? '')));
  s = plan(env('linux', { there: [] }), { localLlm: true });
  assert.ok(s.some((x) => /no user ollama.service/.test(x.note ?? '')) && s.some((x) => /build-llama/.test(x.note ?? '')) && s.some((x) => /fetch-qwen4/.test(x.note ?? '')));
  // a checkout outside home is named by its absolute path in the units
  assert.equal(plan({ ...lin, repo: '/opt/mt' }, { localLlm: true }).find((x) => x.put?.endsWith('qwen4.service')).sub[1], '/opt/mt');

  // windows: jev.cmd, both desktop installs (classic and msix), fastsh only on request, nothing systemd
  const win = env('win32', { there: ['C:\\Users\\u\\AppData\\Roaming\\Claude', 'C:\\Users\\u\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude'] });
  s = plan(win, { fastsh: true, localLlm: true });
  assert.deepEqual(s.find((x) => x.put?.endsWith('jev.cmd')), { put: 'C:\\Users\\u\\.local\\bin\\jev.cmd', text: '@"C:\\node\\node.exe" "C:\\Users\\u\\Documents\\model-tools\\jev-routing\\jev.mjs" %*\r\n' });
  assert.deepEqual(s.filter((x) => x.mcp).map((x) => x.mcp), ['C:\\Users\\u\\AppData\\Roaming\\Claude\\claude_desktop_config.json', 'C:\\Users\\u\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude\\claude_desktop_config.json']);
  assert.ok(kinds(s).includes('fastsh') && !kinds(s).includes('link') && !s.some((x) => x.put?.includes('systemd') || x.run?.[0] === 'systemctl'));
  assert.ok(!kinds(plan(win, {})).includes('fastsh'));
  // macos: desktop under Library, launchd through update.mjs, no systemd
  s = plan(env('darwin', { there: ['/Users/u/Library/Application Support/Claude'] }), { localLlm: true });
  assert.equal(s.find((x) => x.mcp).mcp, '/Users/u/Library/Application Support/Claude/claude_desktop_config.json');
  assert.ok(!s.some((x) => x.put?.includes('systemd')) && s.some((x) => x.run?.at(-1) === '--install'));
  // no claude: no claude runs; the old qwen entry is removed only when it is the decider
  assert.ok(!plan(env('linux', { tools: ['podman'] }), {}).some((x) => x.run?.[0] === 'claude'));
  // docker when there is no podman; neither: a note and no server entry anywhere
  assert.ok(plan(env('win32', { tools: ['claude', 'docker'] }), {}).some((x) => x.run?.join(' ').startsWith('claude mcp add --scope user sharp-search -- docker run')));
  s = plan(env('darwin', { tools: ['claude'], there: ['/Users/u/Library/Application Support/Claude'] }), {});
  assert.ok(!s.some((x) => x.run?.includes('sharp-search')) && !('sharp-search' in s.find((x) => x.mcp).servers) && s.some((x) => /no podman or docker/.test(x.note ?? '')));
  const q = (args) => plan(env('linux', { files: { '/home/u/.claude.json': JSON.stringify({ mcpServers: { qwen: { command: 'node', args } } }) } }), {}).some((x) => x.run?.join(' ') === 'claude mcp remove --scope user qwen');
  assert.equal(q(['/x/decider.mjs', 'qwen']), true);
  assert.equal(q(['/x/my-qwen-server.js']), false);

  // act against a fake filesystem
  const out = [];
  const io = { print: (t) => out.push(t), read: (p) => files.get(p), write: (p, t) => files.set(p, t), backup: (p, move) => { if (move) { links.set(`${p}.bak`, links.get(p)); links.delete(p); } else files.set(`${p}.bak`, files.get(p)); return `${p}.bak`; },
    readlink: (p) => links.get(p), exists: (p) => files.has(p) || links.has(p), symlink: (to, at) => links.set(at, to), run: (argv) => { ran.push(argv.join(' ')); return { code: argv[0] === 'bad' ? 3 : 0, err: 'boom' }; }, fastsh: async () => true };
  files.set('src', 'A %h/Documents/model-tools B\n');
  const put = { put: 'dst', from: 'src', sub: [REPO_IN_UNITS, '/opt/mt'] };
  assert.equal(await act([put], io), 0);
  assert.equal(files.get('dst'), 'A /opt/mt B\n');
  files.set('dst', 'A /opt/mt B\r\n'); // CRs alone are not a difference
  await act([put], io); assert.match(out.at(-1), /^same/);
  files.set('dst', 'mine');
  await act([put], io); assert.equal(files.get('dst'), 'mine'); assert.match(out.at(-1), /--force replaces it/);
  await act([put], io, { force: true }); assert.equal(files.get('dst'), 'A /opt/mt B\n'); assert.equal(files.get('dst.bak'), 'mine');
  files.set('oc', 'yours'); files.delete('oc.bak');
  await act([{ put: 'oc', text: KEEPALIVE, keep: true }], io, { force: true }); assert.equal(files.get('oc'), 'yours'); assert.ok(!files.has('oc.bak'));
  // links: new, same, elsewhere kept, --force moves the old one aside
  await act([{ link: 'jev', to: 'repo/jev.mjs' }], io); assert.equal(links.get('jev'), 'repo/jev.mjs');
  links.set('jev', 'old/jev.mjs');
  await act([{ link: 'jev', to: 'repo/jev.mjs' }], io); assert.equal(links.get('jev'), 'old/jev.mjs');
  await act([{ link: 'jev', to: 'repo/jev.mjs' }], io, { force: true }); assert.equal(links.get('jev'), 'repo/jev.mjs'); assert.equal(links.get('jev.bak'), 'old/jev.mjs');
  // desktop config: other servers and settings kept, old qwen dropped, .bak written; rerun is a no-op
  files.set('cfg', '\uFEFF' + JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' }, qwen: { command: 'node', args: ['C:\\d\\decider.mjs', 'qwen'] } } }));
  const mcp = { mcp: 'cfg', servers: { jev: { command: 'node', args: ['repo/decider.mjs', 'jev'] }, 'sharp-search': { command: 'podman', args: ['run'] } } };
  await act([mcp], io);
  assert.deepEqual(JSON.parse(files.get('cfg')), { theme: 'dark', mcpServers: { other: { command: 'x' }, ...mcp.servers } });
  assert.ok(files.get('cfg.bak').includes('qwen'));
  files.delete('cfg.bak'); await act([mcp], io); assert.ok(!files.has('cfg.bak')); assert.match(out.at(-1), /^same/);
  // key step: no terminal never prompts or writes; an answer is saved; Enter skips
  const saved = [];
  const kio = (tty, answer) => ({ ...io, tty, ask: async () => answer, saveKey: (p, k) => saved.push([p, k]) });
  await act([{ key: 'kf' }], kio(false, 'nope')); assert.deepEqual(saved, []); assert.match(out.at(-1), /rerun in a terminal/);
  await act([{ key: 'kf' }], kio(true, '')); assert.deepEqual(saved, []);
  await act([{ key: 'kf' }], kio(true, 'sk-1')); assert.deepEqual(saved, [['kf', 'sk-1']]);
  await act([{ key: 'kf', fromEnv: true }], { ...kio(false, ''), envKey: () => 'from-env' }); assert.deepEqual(saved.at(-1), ['kf', 'from-env']);
  // the real io: a dry run writes nothing anywhere, and backups never overwrite each other
  const dd = mkdtempSync(path.join(tmpdir(), 'install-dry-'));
  try {
    const snap = () => readdirSync(dd, { recursive: true }).sort().map((f) => { try { return `${f}=${readFileSync(path.join(dd, f), 'utf8')}`; } catch { return f; } }).join('|');
    writeFileSync(path.join(dd, 'cfg.json'), '{"x":1}'); writeFileSync(path.join(dd, 'f'), 'old');
    const before = snap();
    await act([{ put: path.join(dd, 'new'), text: 'x' }, { put: path.join(dd, 'f'), text: 'new' }, { link: path.join(dd, 'l'), to: '/x' },
      { mcp: path.join(dd, 'cfg.json'), servers: { a: {} } }, { key: path.join(dd, 'k') }, { key: path.join(dd, 'k2'), fromEnv: true }, { run: ['false'] }],
      { ...dryIo, print() {} }, { force: true });
    assert.equal(snap(), before);
    const f = path.join(dd, 'f');
    assert.equal(realIo.backup(f), `${f}.bak`); writeFileSync(f, 'newer');
    assert.equal(realIo.backup(f), `${f}.bak.1`);
    assert.deepEqual([readFileSync(`${f}.bak`, 'utf8'), readFileSync(`${f}.bak.1`, 'utf8')], ['old', 'newer']);
  } finally { rmSync(dd, { recursive: true, force: true }); }
  // the saved file is readable only by its owner, even when it existed before with wider rights
  const kd = mkdtempSync(path.join(tmpdir(), 'install-key-')), envKey = process.env.TYPESAFE_API_KEY;
  try {
    const kp = path.join(kd, 'jev', 'typesafe.key');
    mkdirSync(path.dirname(kp)); writeFileSync(kp, 'old', { mode: 0o644 });
    saveKey(kp, 'k2');
    if (process.platform !== 'win32') assert.equal(statSync(kp).mode & 0o777, 0o600);
    assert.equal(readFileSync(kp, 'utf8'), 'k2\n');
  } finally { rmSync(kd, { recursive: true, force: true }); if (envKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = envKey; }
  // a broken config is reported and the rest still runs
  files.set('bad', '{"mcpServers": {},}');
  assert.equal(await act([{ mcp: 'bad', servers: {} }, { note: 'after' }], io), 1);
  assert.equal(files.get('bad'), '{"mcpServers": {},}'); assert.equal(out.at(-1), 'note  after');
  // runs: an ignored failure is a skip, any other failure counts and the rest still run
  ran.length = 0;
  assert.equal(await act([{ run: ['bad'], ignore: true }, { run: ['bad'] }, { run: ['good'] }, { note: 'n' }], io), 1);
  assert.deepEqual(ran, ['bad', 'bad', 'good']);
  // fastsh: a wrong download is never run; the pinned one runs install with rules and without hooks
  let runArgs;
  assert.equal(await installFastsh(async () => Buffer.from('tampered'), () => { runArgs = 'ran'; return 0; }, () => {}), false);
  assert.equal(runArgs, undefined);
  const pinned = { ...FASTSH }; FASTSH.sha = createHash('sha256').update('good').digest('hex');
  try { assert.equal(await installFastsh(async (u) => { assert.equal(u, fastshUrl(FASTSH.exe)); return Buffer.from('good'); }, (b, a) => { runArgs = a; return 0; }, () => {}), true); } finally { Object.assign(FASTSH, pinned); }
  assert.deepEqual(runArgs, [FASTSH.exe, 'install', '--with-rules', '--no-hooks']);
  const taken = new Set(['f.bak', 'f.bak.1']);
  assert.equal(freeBak('g', (b) => taken.has(b)), 'g.bak');
  assert.equal(freeBak('f', (b) => taken.has(b)), 'f.bak.2');
  assert.equal(spawnSync(process.execPath, [import.meta.filename, '--bogus'], { encoding: 'utf8' }).status, 2);
  console.log('ok');
}

if (path.resolve(process.argv[1] || '') === import.meta.filename) {
  const argv = process.argv.slice(2);
  if (argv.some((a) => !['--dry-run', '--force', '--fastsh', '--local-llm', '--selftest'].includes(a))) { console.error(USAGE); process.exit(2); }
  if (argv.includes('--selftest')) await selftest();
  else {
    const dry = argv.includes('--dry-run');
    const e = { os: process.platform, home: homedir(), repo: import.meta.dirname, node: nodeBin(), appdata: process.env.APPDATA, localappdata: process.env.LOCALAPPDATA,
      exists: existsSync, read: readOr, list: (d) => { try { return readdirSync(d); } catch { return []; } }, has: (c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0,
      envKey: Boolean(process.env.TYPESAFE_API_KEY), keyFile: Boolean(readOr(path.join(homedir(), '.config', 'jev', 'typesafe.key'))?.trim()), tty: realIo.tty };
    const failed = await act(plan(e, { fastsh: argv.includes('--fastsh'), localLlm: argv.includes('--local-llm') }), dry ? dryIo : realIo, { force: argv.includes('--force') });
    console.log(failed ? `\n${failed} step(s) failed` : dry ? '\ndry run: nothing changed (new, mcp and force lines are what a real run would write)' : '\ndone: restart Claude Code and Claude Desktop so they load jev from this checkout');
    process.exitCode = failed ? 1 : 0;
  }
}

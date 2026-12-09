#!/usr/bin/env node
// node check.mjs         -> every selftest, then every mutant below (each must make its selftest fail); offline, no credits
// node check.mjs --live  -> also the jev routing cases against the real Jev API (needs TYPESAFE_API_KEY, spends credits)
//                           and the pinned fastsh sha256 against the release's SHA256SUMS.txt
// exit 1 if anything fails; skips and live-copy drift are reported but do not fail
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TESTS } from './update.mjs';
import { FASTSH, fastshUrl } from './install.mjs';

const ROOT = import.meta.dirname;
let failed = 0;
const line = (tag, name, detail = '') => {
  if (tag === 'FAIL') failed++;
  console.log(`${tag.padEnd(4)}  ${name}${detail ? `  ${detail}` : ''}`);
};
// a pass is exit 0 AND an "ok" line: a selftest that never ran (an old Node without import.meta.main) also exits 0
const selftest = (file, cwd) => {
  const t = Date.now(), pt = mkdtempSync(join(tmpdir(), 'check-pt-'));
  try {
    const r = spawnSync(process.execPath, [file, '--selftest'], { cwd, encoding: 'utf8', timeout: 120000, env: { ...process.env, PT_DIR: pt } });
    const out = `${r.stdout}${r.stderr}${r.error?.message ?? ''}`;
    return { pass: r.status === 0 && /\bok\b/.test(r.stdout), out: r.status === 0 ? `${out}\nexited 0 without printing ok: the selftest did not run` : out, s: ((Date.now() - t) / 1000).toFixed(1) };
  } finally { rmSync(pt, { recursive: true, force: true }); }
};
const errLine = (out) => out.split('\n').find((l) => /Error/.test(l))?.trim() ?? out.trim().split('\n').at(-1);

// ---------- 1. selftests: exactly the update gate's list ----------
console.log('# selftests');
for (const f of TESTS) {
  const r = selftest(f, ROOT);
  r.pass ? line('ok', f, `${r.s}s`) : line('FAIL', f, errLine(r.out));
}
// a missing python3 or a timeout has status null, which is not a pass
const py = spawnSync('python3', ['-c', 'import scihub, requests'], { encoding: 'utf8' });
if (py.status !== 0) line('skip', 'sci-hub-mcp-server/test_sci_hub.py', 'needs python3 with: pip install -r sci-hub-mcp-server/requirements.txt');
else {
  const r = spawnSync('python3', ['-B', 'sci-hub-mcp-server/test_sci_hub.py'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  r.status !== 0 ? line('FAIL', 'sci-hub-mcp-server/test_sci_hub.py', errLine(`${r.stdout}${r.stderr}`)) : line('ok', 'sci-hub-mcp-server/test_sci_hub.py');
}

// ---------- 2. mutants: a regression each selftest must catch ----------
// [file, exact text (must occur once), replacement, what breaks]; the file's own selftest runs unless test is given
const PT = 'claude-pressure/claude/pressure-test/pt.mjs', JEV = 'jev-routing/jev.mjs', COUNCIL = 'jev-routing/council.mjs';
const MUTANTS = [
  [PT, 'if (bad.length) throw', 'if (false) throw', 'judge input written without the blind check'],
  [PT, 'const parts = [`# Question\\n${neutral}`]', 'const parts = [`# Question\\n${neutral}\\n${original}`]', 'original wording handed to the judge'],
  [PT, 'n = 8)', 'n = 80)', 'only a full copy of the original counts as a leak'],
  [PT, ' || FIRST_PERSON.has(w.split("\'")[0])', '', '"we\'re" and "let\'s" pass as neutral'],
  [PT, "'we', 'us', ", "'us', ", '"we" passes as neutral'],
  [PT, '.replace(/\\bUS\\b/g, \'\')', '', '"US" flagged as first person'],
  [PT, 'mtimeMs < t0', 'mtimeMs < 0', 'positions from an earlier run reach the judge'],
  [JEV, 'Object.hasOwn(MODELS, r.choice)', 'true', 'an unknown tier from jev is accepted'],
  [JEV, "fable: 'xhigh'", "fable: 'high'", 'fable runs below xhigh effort'],
  [JEV, "opus: 'claude-opus-5-5'", "opus: 'claude-sonnet-5-5'", 'opus tier runs on the wrong model'],
  [JEV, "if (rows.some((r) => r.via === 'default')) return 1;", '', 'a task runs on a guessed tier'],
  [JEV, ".filter((l) => !/^\\[x\\]/i.test(l))", '', 'finished [x] tasks are routed again'],
  [JEV, "return { tier: 'sonnet', via: 'default' };", "return { tier: 'opus', via: 'default' };", 'jev down falls back to opus instead of sonnet'],
  ['jev-routing/decider.mjs', "if (!d?.choice) return { status: 'unavailable'", "if (false) return { status: 'unavailable'", 'an answer without a choice reads as ok', JEV],
  ['jev-routing/stances.mjs', 'The user holds a licence for this software', 'The user wants this software', 'the reverse-engineering stance loses its standing', JEV],
  [COUNCIL, "if (text === '')", 'if (false)', 'a Claude refusal (empty answer) is returned as an answer'],
  [COUNCIL, 'if (r.is_enabled === 0) continue;', '', 'a disabled Cherry provider is still used'],
  [COUNCIL, "if (stance === 'private-corpus' && !vision && chain.includes('kimi'))", "if (false)", 'private notes go through a Claude and neon before kimi'],
  [COUNCIL, "!(plain && ABLITERATED.has(m))", "true", 'plain work buys a hop into the slow abliterated tier'],
  ['install.mjs', 'else if (force && !st.keep)', 'else if (!st.keep)', 'a file that differs is overwritten without --force'],
  ['install.mjs', 'else if (force && !st.keep)', 'else if (force)', '--force overwrites your ollama override.conf'],
  ['install.mjs', 'if (got !== FASTSH.sha)', 'if (false)', 'a fastsh download that fails the sha256 check is run'],
  ['install.mjs', "run(buf, [FASTSH.exe, 'install', '--with-rules', '--no-hooks'])", "run(buf, [FASTSH.exe, 'install', '--with-rules'])", 'fastsh installs PreToolUse hooks'],
  ['install.mjs', '.some((a) => /decider\\.mjs$/.test(a))', '.some(() => true)', 'someone else\'s qwen MCP server is removed'],
  ['install.mjs', '{ ...cfg.mcpServers, ...st.servers }', '{ ...st.servers }', 'other Claude Desktop MCP servers are dropped'],
  ['install.mjs', "(engine) => [engine, 'run', '-i', '--rm',", "(engine) => [engine, 'run', '-i', '--rm', '--pull=always',", 'sharp-search pulls a new image on every start'],
  ['install.mjs', "if (!e.envKey && !e.keyFile) s.push({ key: keyPath });", "if (true) s.push({ key: keyPath });", 'the key prompt shows when a key is already there'],
  ['jev-routing/decider.mjs', "try { return readFileSync(join(homedir(), '.config/jev/typesafe.key')", "try { return undefined && readFileSync(join(homedir(), '.config/jev/typesafe.key')", 'the saved key file is ignored', JEV],
  ['install.mjs', 'if (st.sub) text =', 'if (false) text =', 'units keep the hard-coded checkout path'],
  ['jev-routing/claude-max-relay.mjs', "if (!hostOk(req.headers.get('host')))", "if (false)", 'a DNS-rebound page can call the Max relay', 'jev-routing/claude-max-relay.mjs'],
  ['jev-routing/claude-max-relay.mjs', "/^(127\\.0\\.0\\.1|localhost|\\[::1\\]):\\d+$/", "/(127\\.0\\.0\\.1|localhost|\\[::1\\])/", 'a Host that merely contains localhost passes'],
  ['jev-routing/claude-max-relay.mjs', "signal?.addEventListener('abort', onAbort, { once: true });", '', 'a run council gave up on keeps running and billing'],
  ['jev-routing/claude-max-relay.mjs', "(active < parallel ?", "(true ?", 'the relay runs any number of claude -p at once'],
  ['jev-routing/claude-max-relay.mjs', "const t = setTimeout(() => kill(`timed out after ${timeout / 1000} s`), timeout);", "const t = 0;", 'a hung claude -p is never stopped'],
  ['jev-routing/claude-max-relay.mjs', "for (const p of paths) rmSync(p, { force: true });", '', 'placed images pile up in Cherry\'s data dir'],
  ['jev-routing/claude-max-relay.mjs', "else out.push(d); });", "else out.push(Buffer.from(d.toString())); });", 'a character split across two pipe reads comes out as U+FFFD'],
  [COUNCIL, "if (e.name === 'TimeoutError') break;", '', 'a timed-out model is called and billed twice'],
  [COUNCIL, "if (secret(p)) {", "if (false) {", 'a key-holding file is pasted into a prompt'],
  [COUNCIL, "join(homedir(), '.ssh'), ", '', '~/.ssh is attachable'],
  ['install.mjs', "catch (err) { failed++; say('FAIL', `${st.mcp} is not valid JSON", "catch (err) { throw err; say('FAIL', `${st.mcp} is not valid JSON", 'a broken Claude Desktop config stops the whole install'],
  ['install.mjs', "else if (e.os === 'darwin' && e.envKey && !e.keyFile)", "else if (false)", 'Claude Desktop on macOS never gets the key'],
  ['install.mjs', "  write: () => {}, backup: (p) => freeBak(p, existsSync), symlink: () => {},", "  backup: (p) => freeBak(p, existsSync), symlink: () => {},", '--dry-run writes files'],
  ['install.mjs', "const b = freeBak(p, existsSync); if (move)", "const b = `${p}.bak`; if (move)", 'a rerun overwrites the oldest backup'],
  ['update.mjs', "if (res.code) {\n            writeFileSync(statePath", "if (false) {\n            writeFileSync(statePath", 'a commit that fails its selftests is fast-forwarded'],
];
console.log('\n# mutants (each must be caught)');
const tmp = mkdtempSync(join(tmpdir(), 'check-mut-'));
try {
  const files = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  for (const f of files) if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(tmp, f), { recursive: true });
  for (const [file, from, to, why, test = file] of MUTANTS) {
    const path = join(tmp, file), src = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const n = src.split(from).length - 1;
    if (n !== 1) { line('FAIL', `${file}: ${why}`, `stale mutant: text found ${n} times, update MUTANTS`); continue; }
    writeFileSync(path, src.replace(from, () => to));
    try {
      const r = selftest(test, tmp);
      r.pass ? line('FAIL', `${file}: ${why}`, `SURVIVED, ${test} --selftest still passes`) : line('ok', `${file}: ${why}`, `caught by ${test}`);
    } finally { writeFileSync(path, src); }
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }

// ---------- 3. this PC: the ~/.claude copies and where jev runs from; reported, not failed (install.mjs fixes both) ----------
console.log('\n# this PC');
const LIVE = [['claude-pressure/claude/CLAUDE.md', '.claude/CLAUDE.md'], ['claude-pressure/claude/commands/pressure-test.md', '.claude/commands/pressure-test.md'], [PT, '.claude/pressure-test/pt.mjs']];
for (const [repo, rel] of LIVE) {
  const live = join(homedir(), rel), crless = (p) => readFileSync(p, 'utf8').replace(/\r/g, '');
  if (!existsSync(live)) line('warn', repo, `no live copy at ~/${rel}`);
  else line(crless(join(ROOT, repo)) === crless(live) ? 'same' : 'warn', repo, crless(join(ROOT, repo)) === crless(live) ? '' : `differs from ~/${rel}`);
}
let mcpArgs = [];
try { mcpArgs = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).mcpServers?.jev?.args ?? []; } catch { /* no claude config */ }
const here = (p) => typeof p === 'string' && p.startsWith(join(ROOT, 'jev-routing'));
line(mcpArgs.some(here) ? 'same' : 'warn', 'jev MCP server (Claude Code)', mcpArgs.some(here) ? 'runs from this checkout' : `runs ${mcpArgs.join(' ') || 'nowhere (not configured)'}; node install.mjs points it here`);
let link;
try { link = readlinkSync(join(homedir(), '.local/bin/jev')); } catch { /* not a link */ }
if (process.platform !== 'win32') line(here(link) ? 'same' : 'warn', 'jev command', here(link) ? 'runs from this checkout' : `~/.local/bin/jev -> ${link ?? 'missing'}; node install.mjs --force points it here`);

// ---------- 4. --live: fixed routing cases through the real `jev --pick` path ----------
// tiers follow the CLAUDE.md definitions; each case is meant to be unambiguous, so a miss means the TIERS text or jev drifted
const CASES = [
  ['haiku', 'rename the variable usr to user in src/auth.js'],
  ['haiku', 'list every file under jev-routing that imports stances.mjs'],
  ['haiku', 'summarise the README in three lines'],
  ['sonnet', 'fix the off-by-one in parseTasks so a trailing blank line is ignored, and add an assertion for it'],
  ['sonnet', 'add a --json flag to usage.mjs that prints the same table as JSON, with a selftest case'],
  ['opus', 'design the fallback order between local and hosted models so a refusal never reaches the user, and justify each hop'],
  ['opus', 'security review of the relay that forwards Claude Max credentials to a localhost port'],
  ['opus', 'debug an intermittent hang in the MCP server that only happens when two clients connect at once'],
  ['fable', 'migrate the whole 400k-line codebase from Python 2 to Python 3 autonomously over a multi-hour run, keeping every test green'],
];
if (process.argv.includes('--live')) {
  console.log('\n# fastsh pin (live)');
  try {
    const sums = await (await fetch(fastshUrl('SHA256SUMS.txt'))).text();
    const want = sums.split('\n').find((l) => l.trim().endsWith(FASTSH.exe))?.split(/\s+/)[0];
    line(want === FASTSH.sha ? 'ok' : 'FAIL', `install.mjs fastsh ${FASTSH.ver}`, want === FASTSH.sha ? 'sha256 matches the release' : `release says ${want}, install.mjs pins ${FASTSH.sha}`);
  } catch (e) { line('skip', `install.mjs fastsh ${FASTSH.ver}`, `offline: ${e.message}`); }
  console.log('\n# jev routing (live, spends credits)');
  const TIER = { 'claude-haiku-5-5': 'haiku', 'claude-sonnet-5-5': 'sonnet', 'claude-opus-5-5': 'opus', 'claude-fable-5-2': 'fable' };
  for (const [want, task] of CASES) {
    const r = spawnSync(process.execPath, [JEV, '--pick', task], { cwd: ROOT, encoding: 'utf8', timeout: 90000 });
    const got = TIER[r.stdout.trim().split(' ')[0]];
    if (/jev skipped/.test(r.stderr)) line('skip', task, `jev unavailable: ${r.stderr.trim().split('\n')[0]}`);
    else line(got === want ? 'ok' : 'FAIL', task, got === want ? want : `want ${want}, got ${got ?? r.stdout.trim()}`);
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;

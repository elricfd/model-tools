#!/usr/bin/env node
// node update.mjs                -> one safe update check: fetch, verify the new commit in a temp worktree, fast-forward this checkout, refresh the home copies
// node update.mjs --startup      -> routing waits for one check, without network-dependent setup steps
// node update.mjs --install      -> run the check every 6 hours (schtasks / launchd / systemd user timer / cron); --uninstall, --status likewise
// each of those takes --dry-run: print what would be written/run, change nothing
// node update.mjs --selftest
// exit 0 for every skip (offline, dirty, diverged, known bad ...); non-zero only for unexpected exceptions
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import assert from 'node:assert';

const NAME = 'model-tools-update';
const LABEL = 'com.model-tools.update';
const MARK = `# ${NAME}`;
const USAGE = 'usage: node update.mjs [--install | --uninstall | --status] [--dry-run] | --startup | --selftest';
// verify-before-apply: each runs as `node <file> --selftest` inside the temp worktree
const TESTS = ['jev-routing/jev.mjs', 'jev-routing/lint.mjs', 'jev-routing/design.mjs', 'jev-routing/agent-guard.mjs', 'jev-routing/gate.mjs', 'jev-routing/council.mjs', 'jev-routing/usage.mjs', 'jev-routing/doctor.mjs', 'jev-routing/providers.mjs', 'welib-mcp-server/alphaxiv-mcp.mjs', 'setup.mjs', 'codex-pressure/pressure-test/pt.mjs'];
// setup steps run after each check that leaves the checkout at origin: they write text and JSON under the home folder
// (AGENTS.md, pressure-test files, voice and agent rules, settings keys) and install or download nothing
const LOCAL = ['codex-files', 'rules', 'permissions', 'routing'];
const NETWORK = ['opencode'];
const SYNC = [...LOCAL, ...NETWORK];
const REQ = 'welib-mcp-server/requirements.txt';

// ---------- logging, state, lock ----------

function fileLogger(path, quiet) {
  return (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    if (!quiet) console.log(line);
    try {
      appendFileSync(path, line + '\n');
      if (statSync(path).size > 200 * 1024) {
        const tail = readFileSync(path).subarray(-100 * 1024).toString('utf8');
        writeFileSync(path, tail.slice(tail.indexOf('\n') + 1)); // drop the cut first line
      }
    } catch { /* a log that cannot be written must not stop an update */ }
  };
}

const readState = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } };

// Hosts can kill a router during startup. Recover its lock without waiting 30 minutes.
function abandoned(path) {
  try {
    const pid = Number(readFileSync(path, 'utf8').split(' ')[0]);
    if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0);
  } catch (e) { return e.code === 'ESRCH'; }
  return false;
}

function lock(path) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age;
      try { age = Date.now() - statSync(path).mtimeMs; } catch { continue; } // vanished: retry
      if (age <= 30 * 60e3 && !abandoned(path)) return false;
      rmSync(path, { force: true });
    }
  }
  return false;
}

// ---------- real git / test runner ----------

function realGit(args, { cwd, env, timeout } = {}) {
  const r = spawnSync('git', args, { cwd, env: { ...process.env, ...env }, timeout, encoding: 'utf8' });
  return { code: r.status ?? -1, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}

function realSync(repo, steps) {
  const r = spawnSync(process.execPath, [join(repo, 'setup.mjs'), '--only', steps.join(',')], { cwd: repo, timeout: 300000, encoding: 'utf8', windowsHide: true });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` || r.error?.message || '' };
}

function realTest(file, cwd, env) {
  const r = spawnSync(process.execPath, [file, '--selftest'], { cwd, env: { ...process.env, ...env }, timeout: 120000, encoding: 'utf8' });
  return { code: r.status ?? -1, err: r.stderr || r.stdout || r.error?.message || 'no output (timeout?)' };
}

const firstLine = (s) => String(s).split('\n').map((l) => l.trim()).find(Boolean) ?? '';
// a linked worktree has git-dir != common-dir; only the main checkout may update itself (or install the job)
const linked = (repo, gd, cd) => resolve(repo, gd) !== resolve(repo, cd);

// A desktop session can restart a cached MCP server after its hooks were uninstalled.
function hasRoutingHook(repo, codexHome) {
  const command = `node "${join(repo, 'jev-routing/design.mjs').replaceAll('\\', '/')}"`;
  try {
    const { hooks } = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8').replace(/^\uFEFF/, ''));
    return hooks.UserPromptSubmit.some(group => group.hooks?.some(hook => hook.type === 'command' && hook.command === command));
  } catch { return false; }
}

// ---------- the update ----------

// every piece is injectable: repo, git(args,{cwd,env,timeout}) -> {code,out,err}, tests, runTest, exists, log, home, logPath, statePath, lockPath
// returns a short status string (for tests); logs and returns on every skip, throws only on a real bug
export function update(o = {}) {
  const repo = o.repo ?? import.meta.dirname;
  const git = o.git ?? realGit;
  const home = o.home ?? homedir();
  const steps = o.startup ? LOCAL : SYNC;
  const log = o.log ?? fileLogger(o.logPath ?? join(home, '.model-tools-update.log'), o.startup);
  const statePath = o.statePath ?? join(home, '.model-tools-update.json');
  const tests = o.tests ?? TESTS;
  const runTest = o.runTest ?? realTest;
  const exists = o.exists ?? existsSync;
  const sync = o.sync ?? realSync;
  // steps that changed nothing print "ok" and stay out of the log
  const syncHome = () => {
    if (o.startup && !hasRoutingHook(repo, o.codexHome ?? (process.env.CODEX_HOME || join(home, '.codex')))) return;
    const r = sync(repo, steps);
    for (const l of String(r.out).split('\n').filter((x) => x.trim() && !/^ok\b/.test(x))) log(`setup: ${l.trim().replace(/\s+/g, ' ')}`);
    if (r.code) log(`setup --only ${steps.join(',')} exited ${r.code}; home copies may be stale`);
  };
  const g = (args, x) => git(args, { cwd: repo, ...x });

  // 1. main working tree only
  const gd = g(['rev-parse', '--git-dir']);
  const cd = g(['rev-parse', '--git-common-dir']);
  if (gd.code || cd.code) { log(`skip: not a git checkout (${firstLine(gd.err || cd.err)})`); return 'not-git'; }
  if (linked(repo, gd.out, cd.out)) { log('skip: linked worktree, only the main checkout updates itself'); return 'linked-worktree'; }
  // Desktop apps and shells can have different temporary directories.
  const lockPath = o.lockPath ?? resolve(repo, gd.out, `${NAME}.lock`);
  if (!lock(lockPath)) {
    if (!o.startup) { log('already running, skipping'); return 'locked'; }
    // A second host starting during verification must wait for the same checkout.
    const until = Date.now() + (o.waitMs ?? 30000);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (existsSync(lockPath) && Date.now() < until && !abandoned(lockPath)) Atomics.wait(pause, 0, 0, 100);
    if (!existsSync(lockPath)) return 'joined';
    if (!lock(lockPath)) {
      log('startup wait timed out, using the local checkout');
      return 'locked';
    }
  }
  try {
    // 2. on the default branch, clean tracked files (untracked such as .codex/ are fine)
    const hd = g(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const branch = hd.code === 0 && hd.out.startsWith('origin/') ? hd.out.slice(7) : 'main';
    const cur = g(['symbolic-ref', '--short', 'HEAD']);
    if (cur.code || cur.out !== branch) { log(`skip: on ${cur.out || 'a detached HEAD'}, not the default branch ${branch}`); return 'wrong-branch'; }
    const st = g(['status', '--porcelain', '--untracked-files=no']);
    if (st.code || st.out) { log('skip: tracked changes in the working tree'); return 'dirty'; }

    // 3. fetch; failing (offline, expired credentials) is normal
    const f = g(['fetch', '--quiet', 'origin'], { env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeout: o.startup ? (o.fetchMs ?? 10000) : 60000 });
    if (f.code) { log(`fetch failed, nothing done: ${firstLine(f.err)}`); return 'offline'; }

    // 4. only a pure fast-forward proceeds
    const h = g(['rev-parse', 'HEAD']);
    const n = g(['rev-parse', `origin/${branch}`]);
    if (h.code || n.code) { log(`skip: cannot resolve HEAD or origin/${branch}`); return 'no-ref'; }
    const old = h.out, next = n.out;
    const anc = (a, b) => g(['merge-base', '--is-ancestor', a, b]).code === 0;
    if (old === next) { log(`up to date at ${old.slice(0, 7)}`); syncHome(); return 'up-to-date'; }
    if (anc(next, old)) { log('skip: local checkout is ahead of origin'); return 'ahead'; }
    if (!anc(old, next)) { log('skip: local and origin have diverged'); return 'diverged'; }

    // 5. a commit that already failed verification waits for a newer one
    if (readState(statePath).lastBad === next) { log(`skip: ${next.slice(0, 7)} is known bad, waiting for a newer commit`); return 'known-bad'; }

    // 6. verify in a throwaway worktree before touching this checkout
    if (tests.length) {
      const root = mkdtempSync(join(tmpdir(), `${NAME}-`));
      const wt = join(root, 'wt');
      try {
        const add = g(['worktree', 'add', '--detach', wt, next]);
        if (add.code) { log(`skip: cannot create test worktree: ${firstLine(add.err)}`); return 'verify-error'; }
        for (const t of tests) {
          if (!exists(join(wt, t))) { log(`test ${t} is missing in ${next.slice(0, 7)}, skipped`); continue; }
          const res = runTest(t, wt, { PT_DIR: join(root, 'pt') });
          if (res.code) {
            writeFileSync(statePath, JSON.stringify({ ...readState(statePath), lastBad: next }));
            log(`skip: ${next.slice(0, 7)} failed ${t} --selftest: ${(String(res.err).split('\n').find((l) => /Error/.test(l)) ?? firstLine(res.err)).trim()}; checkout left at ${old.slice(0, 7)}`);
            return 'test-failed';
          }
        }
      } finally {
        g(['worktree', 'remove', '--force', wt]);
        g(['worktree', 'prune']);
        rmSync(root, { recursive: true, force: true });
      }
    }

    // 7. apply, report, then bring the home copies in line with the new checkout
    const m = g(['merge', '--ff-only', next]);
    if (m.code) { log(`merge --ff-only failed: ${firstLine(m.err)}`); return 'merge-failed'; }
    const count = g(['rev-list', '--count', `${old}..${next}`]).out || '?';
    const files = g(['diff', '--name-only', old, next]).out.split('\n').filter(Boolean);
    log(`updated ${old.slice(0, 7)}..${next.slice(0, 7)} (${count} commits)`);
    log(`changed: ${files.slice(0, 15).join(', ')}${files.length > 15 ? `, ... +${files.length - 15} more` : ''}`);
    if (files.includes(REQ)) log(`requirements changed: run pip install -r ${REQ} yourself`);
    syncHome();
    log('running MCP servers keep the old code until restarted');
    return 'updated';
  } catch (e) {
    log(`error: ${e.stack || e}`);
    throw e;
  } finally {
    rmSync(lockPath, { force: true });
  }
}

// ---------- scheduler installers (pure: text and argv; nothing here touches the system) ----------

const xmlEsc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// systemd: backslash and quote escaped, % is a specifier, $ is variable expansion
const unitEsc = (s) => s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$');
// cron: shell double quotes inside, and an unescaped % ends the command
const cronQ = (s) => `"${s.replace(/[\\"$`]/g, '\\$&')}"`.replace(/%/g, '\\%');
// what a person would type: the value schtasks sees once the OS quotes the argv element
const display = (argv) => argv.map((a) => (a === '' || /[\s"&%]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');

// shortcut: node's execPath is version-specific under nvm/fnm, so rerun --install after upgrading Node
const schtasksArgs = (node, script) => ['/Create', '/TN', NAME, '/SC', 'HOURLY', '/MO', '6', '/TR', `"${node}" "${script}"`, '/F'];

// launchd starts with a bare PATH, so give it the usual git locations
const plist = (node, script) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xmlEsc(node)}</string><string>${xmlEsc(script)}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StartInterval</key><integer>21600</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;

const units = (node, script) => ({
  service: `[Unit]\nDescription=model-tools auto-update check\n\n[Service]\nType=oneshot\nExecStart="${unitEsc(node)}" "${unitEsc(script)}"\n`,
  timer: `[Unit]\nDescription=model-tools auto-update every 6 hours\n\n[Timer]\nOnBootSec=5min\nOnUnitActiveSec=6h\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`,
});

const cronLine = (node, script) => `0 */6 * * * ${cronQ(node)} ${cronQ(script)} ${MARK}`;
// swap our marked line (or drop it when line is null), keep every other line as is
function cronMerge(cur, line) {
  const lines = cur.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const out = lines.filter((l) => !l.includes(MARK));
  if (line) out.push(line);
  return out.length ? out.join('\n') + '\n' : '';
}

// steps: {w,text} write | {rm} delete | {run,ignore} command | {cron:'add'|'remove'|'show',line}
// env: {node, script, home, uid}; cron=true is the linux fallback when there is no systemd user session
function plan(os, action, { node, script, home, uid }, cron = false) {
  if (os === 'win32') {
    const a = { install: schtasksArgs(node, script), uninstall: ['/Delete', '/TN', NAME, '/F'], status: ['/Query', '/TN', NAME] }[action];
    return [{ run: ['schtasks', ...a] }];
  }
  if (os === 'darwin') {
    const p = posix.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
    const dom = `gui/${uid}`;
    const out = ['launchctl', 'bootout', `${dom}/${LABEL}`];
    return {
      install: [{ w: p, text: plist(node, script) }, { run: out, ignore: true }, { run: ['launchctl', 'bootstrap', dom, p] }],
      uninstall: [{ run: out, ignore: true }, { rm: p }],
      status: [{ run: ['launchctl', 'print', `${dom}/${LABEL}`] }],
    }[action];
  }
  if (os === 'linux') {
    if (cron) return { install: [{ cron: 'add', line: cronLine(node, script) }], uninstall: [{ cron: 'remove' }], status: [{ cron: 'show' }] }[action];
    const dir = posix.join(home, '.config/systemd/user');
    const t = `${NAME}.timer`;
    const u = units(node, script);
    return {
      install: [{ w: posix.join(dir, `${NAME}.service`), text: u.service }, { w: posix.join(dir, t), text: u.timer },
        { run: ['systemctl', '--user', 'daemon-reload'] }, { run: ['systemctl', '--user', 'enable', '--now', t] }],
      uninstall: [{ run: ['systemctl', '--user', 'disable', '--now', t], ignore: true }, { rm: posix.join(dir, t) }, { rm: posix.join(dir, `${NAME}.service`) },
        { run: ['systemctl', '--user', 'daemon-reload'], ignore: true }],
      status: [{ run: ['systemctl', '--user', 'list-timers', t] }],
    }[action];
  }
  throw new Error(`unsupported platform ${os}`);
}

// executes steps through io; returns the first failing exit code (ignore:true steps never fail the run)
function act(steps, io) {
  for (const s of steps) {
    if (s.w) io.write(s.w, s.text);
    else if (s.rm) io.rm(s.rm);
    else if (s.cron === 'show') {
      const marked = io.run(['crontab', '-l']).out.split('\n').filter((l) => l.includes(MARK));
      io.print(marked.length ? marked.join('\n') : 'not installed (no crontab entry)');
    } else if (s.cron) {
      const cur = io.run(['crontab', '-l']);
      const r = io.run(['crontab', '-'], { input: cronMerge(cur.code ? '' : cur.out, s.cron === 'add' ? s.line : null) });
      if (r.code) return r.code;
    } else {
      const r = io.run(s.run);
      if (r.code && !s.ignore) { io.print(`failed (${r.code}): ${display(s.run)}\n${r.err}`.trim()); return r.code; }
    }
  }
  return 0;
}

const realIo = {
  print: (t) => console.log(t),
  write: (p, t) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); console.log(`wrote ${p}`); },
  rm: (p) => { rmSync(p, { force: true }); console.log(`removed ${p}`); },
  run: (argv, { input } = {}) => {
    const r = spawnSync(argv[0], argv.slice(1), { input, encoding: 'utf8' });
    if (r.stdout) process.stdout.write(argv[0] === 'crontab' ? '' : r.stdout);
    return { code: r.status ?? -1, out: r.stdout || '', err: r.stderr || r.error?.message || '' };
  },
};
const dryIo = {
  print: (t) => console.log(t),
  write: (p, t) => console.log(`[dry-run] write ${p}\n${t.replace(/^/gm, '    ')}`),
  rm: (p) => console.log(`[dry-run] remove ${p}`),
  run: (argv, { input } = {}) => {
    console.log(`[dry-run] run ${display(argv)}${input ? `, stdin:\n${input.replace(/^/gm, '    ')}` : ''}`);
    return { code: 0, out: '', err: '' };
  },
};

const darwinRoot = (os, uid) => os === 'darwin' && uid === 0;

function manage(action, dry) {
  if (action === 'install') {
    const dir = dirname(import.meta.filename), gd = realGit(['rev-parse', '--git-dir'], { cwd: dir }), cd = realGit(['rev-parse', '--git-common-dir'], { cwd: dir });
    if (!gd.code && !cd.code && linked(dir, gd.out, cd.out)) {
      console.error('this is a linked worktree: a job installed from here would skip itself on every run; run --install from the main checkout');
      if (!dry) return 2;
    }
  }
  const os = process.platform;
  const env = { node: process.execPath, script: import.meta.filename, home: homedir(), uid: process.getuid?.() };
  if (darwinRoot(os, env.uid)) {
    console.error('macOS LaunchAgents must be managed as your normal user, not root (uid 0); rerun without sudo');
    if (!dry) return 2;
  }
  let cron = false;
  if (os === 'linux') {
    if (dry) console.log(`[dry-run] if "systemctl --user show-environment" fails (WSL, containers) the crontab fallback is used instead:\n[dry-run]   ${cronLine(env.node, env.script)}`);
    else cron = realIo.run(['systemctl', '--user', 'show-environment']).code !== 0;
  }
  const code = act(plan(os, action, env, cron), dry ? dryIo : realIo);
  if (action === 'status') {
    let tail = [];
    try { tail = readFileSync(join(homedir(), '.model-tools-update.log'), 'utf8').split('\n').filter(Boolean).slice(-5); } catch { /* no log yet */ }
    console.log(tail.length ? `last log lines:\n${tail.join('\n')}` : 'no log yet');
  }
  return code;
}

// ---------- selftest (offline; temp dirs only, never ~/.model-tools-update.*, the real log or scheduler) ----------

function selftest() {
  // (a) installers
  const sp = { node: '/usr/bin/node', script: '/opt/my app & 100%/update.mjs', home: '/home/u', uid: 501 };
  const p = plist(sp.node, sp.script);
  assert.ok(p.includes('<string>/opt/my app &amp; 100%/update.mjs</string>') && !p.includes('app & 100'));
  assert.ok(p.includes('<integer>21600</integer>') && p.includes('<key>RunAtLoad</key><true/>') && p.includes(`<string>${LABEL}</string>`));
  assert.equal(xmlEsc('<a&b>'), '&lt;a&amp;b&gt;');
  assert.equal(linked('/r', '.git', '.git'), false);
  assert.equal(linked('/r', '/r/.git/worktrees/w', '/r/.git'), true);
  assert.equal(darwinRoot('darwin', 0), true);
  assert.equal(darwinRoot('darwin', 501), false);
  assert.equal(darwinRoot('linux', 0), false);
  const u = units(sp.node, sp.script);
  assert.ok(u.service.includes('Type=oneshot') && u.service.includes('ExecStart="/usr/bin/node" "/opt/my app & 100%%/update.mjs"'));
  assert.ok(['OnBootSec=5min', 'OnUnitActiveSec=6h', 'Persistent=true', 'WantedBy=timers.target'].every((x) => u.timer.includes(x)));
  const wn = { node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\my & dir\\100%\\update.mjs' };
  const w = plan('win32', 'install', wn)[0].run;
  assert.deepEqual(w, ['schtasks', '/Create', '/TN', NAME, '/SC', 'HOURLY', '/MO', '6', '/TR', `"${wn.node}" "${wn.script}"`, '/F']);
  assert.ok(display(w).includes(`/TR "\\"${wn.node}\\" \\"${wn.script}\\"" /F`));
  assert.deepEqual(plan('win32', 'uninstall', wn)[0].run, ['schtasks', '/Delete', '/TN', NAME, '/F']);
  assert.deepEqual(plan('win32', 'status', wn)[0].run, ['schtasks', '/Query', '/TN', NAME]);
  const line = cronLine(sp.node, sp.script);
  assert.equal(line, `0 */6 * * * "/usr/bin/node" "/opt/my app & 100\\%/update.mjs" ${MARK}`);
  const stale = `MAILTO=me\n0 1 * * * backup.sh\n0 */6 * * * "/old/node" "/old/update.mjs" ${MARK}\n# keep me\n`;
  const merged = cronMerge(stale, line);
  assert.equal(merged, `MAILTO=me\n0 1 * * * backup.sh\n# keep me\n${line}\n`);
  assert.equal(cronMerge(merged, line), merged);
  assert.equal(cronMerge('', line), `${line}\n`);
  assert.equal(cronMerge(merged, null), 'MAILTO=me\n0 1 * * * backup.sh\n# keep me\n');
  const mac = plan('darwin', 'install', sp);
  assert.deepEqual(mac.map((s) => s.w ?? s.run), [`/home/u/Library/LaunchAgents/${LABEL}.plist`, ['launchctl', 'bootout', `gui/501/${LABEL}`], ['launchctl', 'bootstrap', 'gui/501', `/home/u/Library/LaunchAgents/${LABEL}.plist`]]);
  assert.deepEqual(plan('darwin', 'uninstall', sp).map((s) => s.run ?? s.rm), [['launchctl', 'bootout', `gui/501/${LABEL}`], `/home/u/Library/LaunchAgents/${LABEL}.plist`]);
  assert.deepEqual(plan('darwin', 'status', sp)[0].run, ['launchctl', 'print', `gui/501/${LABEL}`]);
  const lin = plan('linux', 'install', sp);
  assert.deepEqual(lin.map((s) => s.w ?? s.run), ['/home/u/.config/systemd/user/model-tools-update.service', '/home/u/.config/systemd/user/model-tools-update.timer',
    ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'model-tools-update.timer']]);
  assert.deepEqual(plan('linux', 'status', sp)[0].run, ['systemctl', '--user', 'list-timers', 'model-tools-update.timer']);
  assert.deepEqual(plan('linux', 'install', sp, true), [{ cron: 'add', line }]);
  // act() against a fake io: crontab merge goes through `crontab -`, ignore:true steps do not fail the run
  const calls = [];
  const fio = { print() {}, write: (f) => calls.push(['w', f]), rm: (f) => calls.push(['rm', f]),
    run: (argv, { input } = {}) => { calls.push(['run', argv.join(' '), input]); return argv[0] === 'crontab' && argv[1] === '-l' ? { code: 0, out: stale, err: '' } : { code: argv[1] === 'bootout' ? 3 : 0, out: '', err: '' }; } };
  assert.equal(act(plan('linux', 'install', sp, true), fio), 0);
  assert.deepEqual(calls.at(-1), ['run', 'crontab -', merged]);
  calls.length = 0;
  assert.equal(act(mac, fio), 0);
  assert.deepEqual(calls.map((c) => c[0]), ['w', 'run', 'run']);
  const bad = spawnSync(process.execPath, [import.meta.filename, '--bogus'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);

  // (b) update() against a fake git
  const T = mkdtempSync(join(tmpdir(), 'ct-upd-test-'));
  try {
    const repo = join(T, 'repo'), home = join(T, 'home'), statePath = join(T, 'state.json'), lockPath = join(T, 'lock');
    const A = 'a'.repeat(40), B = 'b'.repeat(40);
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(home, '.agents/skills/pressure-test'), { recursive: true });
    writeFileSync(join(home, '.agents/skills', 'pressure-test/pt.mjs'), 'old\n');
    const snap = () => readdirSync(home, { recursive: true }).map((f) => { try { return `${f}:${readFileSync(join(home, f), 'utf8')}`; } catch { return f; } }).sort().join('|');
    const before = snap();
    const fake = (o = {}) => {
      const s = { gd: '.git', cd: '.git', def: 'origin/main', cur: 'main', dirty: '', fetch: 0, head: A, orig: B, anc: [`${A} ${B}`], diff: [REQ, 'x.js'], ...o };
      const seen = [];
      const ok = (out = '') => ({ code: 0, out, err: '' });
      const git = (args) => {
        const k = args.join(' ');
        seen.push(k);
        if (k === 'rev-parse --git-dir') return ok(s.gd);
        if (k === 'rev-parse --git-common-dir') return ok(s.cd);
        if (k === 'symbolic-ref --short refs/remotes/origin/HEAD') return ok(s.def);
        if (k === 'symbolic-ref --short HEAD') return ok(s.cur);
        if (k.startsWith('status ')) return ok(s.dirty);
        if (k === 'fetch --quiet origin') return s.fetch ? { code: 128, out: '', err: 'fatal: unable to access' } : ok();
        if (k === 'rev-parse HEAD') return ok(s.head);
        if (k === 'rev-parse origin/main') return ok(s.orig);
        if (args[0] === 'merge-base') return { code: s.anc.includes(`${args[2]} ${args[3]}`) ? 0 : 1, out: '', err: '' };
        if (k.startsWith('rev-list --count')) return ok('3');
        if (k.startsWith('diff --name-only')) return ok(s.diff.join('\n'));
        return ok();
      };
      return { git, seen };
    };
    const go = (over = {}, extra = {}) => {
      rmSync(statePath, { force: true });
      const f = fake(over);
      const logs = [];
      let synced = 0;
      const r = update({ repo, git: f.git, tests: ['t1', 't2'], log: (m) => logs.push(m), statePath, lockPath, home, exists: () => true, runTest: () => ({ code: 0, err: '' }), sync: () => { synced++; return { code: 0, out: 'ok      rules        \n' }; }, ...extra });
      return { r, seen: f.seen, logs, text: logs.join('\n'), synced };
    };
    const has = (x, re) => x.seen.some((c) => re.test(c));

    let x = go({ gd: '/x/.git/worktrees/w', cd: '/x/.git' });
    assert.equal(x.r, 'linked-worktree'); assert.ok(!has(x, /^fetch/));
    x = go({ cur: 'feature' });
    assert.equal(x.r, 'wrong-branch'); assert.ok(!has(x, /^fetch/));
    x = go({ def: '' }); // no origin/HEAD -> falls back to main
    assert.equal(x.r, 'updated');
    x = go({ dirty: ' M jev-routing/jev.mjs' });
    assert.equal(x.r, 'dirty'); assert.ok(!has(x, /^fetch/) && !has(x, /^merge /)); assert.equal(x.synced, 0);
    x = go({ fetch: 1 });
    assert.equal(x.r, 'offline'); assert.ok(!has(x, /^worktree add/) && !has(x, /^merge /));
    x = go({ orig: A });
    assert.equal(x.r, 'up-to-date'); assert.ok(!has(x, /^merge /)); assert.equal(x.synced, 1);
    const codexHome = join(T, 'codex-profile');
    mkdirSync(codexHome);
    const startup = { startup: true, codexHome };
    assert.equal(go({ orig: A }, startup).synced, 0);
    const register = command => writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] },
    }));
    register('node "/another-project/jev-routing/design.mjs"');
    assert.equal(go({}, startup).synced, 0);
    register(`node "${repo.replaceAll('\\', '/')}/jev-routing/design.mjs"`);
    assert.equal(go({ orig: A }, startup).synced, 1);
    assert.equal(go({}, startup).synced, 1);
    x = go({ anc: [`${B} ${A}`] });
    assert.equal(x.r, 'ahead'); assert.ok(!has(x, /^merge /) && !has(x, /^worktree add/)); assert.equal(x.synced, 0);
    x = go({ anc: [] });
    assert.equal(x.r, 'diverged'); assert.ok(!has(x, /^merge /) && !has(x, /^worktree add/));
    // known bad: state says this exact sha failed before
    rmSync(statePath, { force: true });
    writeFileSync(statePath, JSON.stringify({ lastBad: B }));
    { const f = fake(); const logs = [];
      assert.equal(update({ repo, git: f.git, tests: ['t1'], log: (m) => logs.push(m), statePath, lockPath, home, exists: () => true, runTest: () => assert.fail('ran tests') }), 'known-bad');
      assert.ok(!f.seen.some((c) => /^(worktree add|merge )/.test(c))); }
    // test failure: no merge, lastBad written, worktree cleaned up, env + cwd passed
    let seenRun;
    x = go({}, { runTest: (t, cwd, env) => { seenRun = { cwd, env }; return t === 't2' ? { code: 1, err: '\nAssertionError: boom\n  at x' } : { code: 0, err: '' }; } });
    assert.equal(x.r, 'test-failed'); assert.ok(!has(x, /^merge /)); assert.equal(x.synced, 0);
    assert.equal(readState(statePath).lastBad, B);
    assert.match(x.text, /t2 --selftest: AssertionError: boom/);
    assert.ok(has(x, /^worktree remove --force/) && has(x, /^worktree prune/) && has(x, new RegExp(`^worktree add --detach .* ${B}$`)));
    assert.ok(seenRun.env.PT_DIR.startsWith(dirname(seenRun.cwd)));
    // a test missing in the new commit is skipped, not failed
    x = go({}, { exists: (q) => !q.endsWith('t1') });
    assert.equal(x.r, 'updated'); assert.match(x.text, /t1 is missing/);
    // success, with notices and no writes under the fake home
    x = go();
    assert.equal(x.r, 'updated');
    assert.ok(x.seen.includes(`merge --ff-only ${B}`));
    assert.ok(x.seen.indexOf(`merge --ff-only ${B}`) > x.seen.findIndex((c) => c.startsWith('worktree add')));
    assert.match(x.text, /updated aaaaaaa\.\.bbbbbbb \(3 commits\)/);
    assert.match(x.text, /requirements changed: run pip install -r welib-mcp-server\/requirements.txt yourself/);
    assert.equal(x.synced, 1); assert.ok(!x.text.includes('setup:'));
    assert.match(x.text, /running MCP servers keep the old code until restarted/);
    assert.equal(snap(), before);
    // home sync: changed steps and a failing exit reach the log, unchanged steps do not; no requirements change gives no pip notice
    x = go({ diff: ['x.js'] }, { sync: () => ({ code: 1, out: 'ok      rules        \ndone    codex-files update ~/.codex/AGENTS.md\n                     update ~/.agents/skills/pressure-test/pt.mjs\nfailed  routing      boom\n' }) });
    assert.equal(x.r, 'updated'); assert.ok(!/requirements changed|setup: ok/.test(x.text));
    assert.match(x.text, /setup: done codex-files update ~\/\.codex\/AGENTS\.md\nsetup: update ~\/\.agents\/skills\/pressure-test\/pt\.mjs\nsetup: failed routing boom\nsetup --only codex-files,rules,permissions,routing,opencode exited 1/);
    // file list is capped at 15
    x = go({ diff: Array.from({ length: 20 }, (_, i) => `f${i}.js`) });
    assert.match(x.text, /f14\.js, \.\.\. \+5 more/); assert.ok(!x.text.includes('f15.js'));
    // lock: a fresh lock blocks, a stale one is taken over, and the lock is released afterwards
    writeFileSync(lockPath, 'x');
    x = go();
    assert.equal(x.r, 'locked'); assert.ok(!has(x, /^fetch/));
    x = go({}, { startup: true, waitMs: 1 });
    assert.equal(x.r, 'locked'); assert.ok(existsSync(lockPath)); assert.match(x.text, /timed out/);
    utimesSync(lockPath, 1, 1);
    x = go();
    assert.equal(x.r, 'updated'); assert.ok(!existsSync(lockPath));

    const exited = spawnSync(process.execPath, ['-e', '']);
    writeFileSync(lockPath, `${exited.pid} exited`);
    assert.equal(go({}, { startup: true, waitMs: 10 }).r, 'updated');
    assert.ok(!existsSync(lockPath));

    // (c) real git: bare remote, B pushes, A updates
    const gi = (cwd, ...a) => {
      const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const bare = join(T, 'remote.git'), Bd = join(T, 'B'), Ad = join(T, 'A');
    gi(T, 'init', '--bare', '-b', 'main', bare);
    gi(T, 'init', '-b', 'main', Bd);
    const commit = (dir, text) => { writeFileSync(join(dir, 'f.txt'), text); gi(dir, 'add', 'f.txt'); gi(dir, 'commit', '-m', text); };
    commit(Bd, 'one\n');
    gi(Bd, 'remote', 'add', 'origin', bare);
    gi(Bd, 'push', 'origin', 'main');
    gi(T, 'clone', bare, Ad);
    const real = (r) => update({ repo: Ad, tests: [], log: (m) => logs2.push(m), statePath: join(T, 'rs.json'), lockPath: join(T, 'rl'), home, sync: () => ({ code: 0, out: '' }) });
    const logs2 = [];
    commit(Bd, 'two\n'); gi(Bd, 'push', 'origin', 'main');
    assert.equal(real(), 'updated');
    assert.equal(gi(Ad, 'rev-parse', 'HEAD'), gi(Bd, 'rev-parse', 'HEAD'));
    assert.equal(gi(Ad, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
    assert.equal(real(), 'up-to-date');
    // First request uses the new module and passes stdin, argv and the exit code through.
    mkdirSync(join(Bd, 'jev-routing'));
    for (const file of ['update.mjs', 'jev-routing/startup.mjs']) {
      writeFileSync(join(Bd, file), readFileSync(join(import.meta.dirname, file)));
    }
    writeFileSync(join(Bd, 'setup.mjs'), `if (process.argv[2] === '--only') console.log('sync');`);
    writeFileSync(join(Bd, 'route.mjs'), `
      import { beforeRouting } from './jev-routing/startup.mjs';
      import { readFileSync } from 'node:fs';
      import model from './model.mjs';
      await beforeRouting();
      console.log(model, process.argv[2], readFileSync(0, 'utf8'));
      process.exitCode = 7;
    `);
    writeFileSync(join(Bd, 'model.mjs'), "export default 'old';");
    gi(Bd, 'add', '.'); gi(Bd, 'commit', '-m', 'old router'); gi(Bd, 'push', 'origin', 'main');
    assert.equal(real(), 'updated');
    writeFileSync(join(Bd, 'model.mjs'), "export default 'new';");
    gi(Bd, 'commit', '-am', 'new router'); gi(Bd, 'push', 'origin', 'main');
    const env = { ...process.env, TMPDIR: T, TEMP: T, TMP: T, HOME: home, USERPROFILE: home, MODEL_TOOLS_CHECKED: '' };
    const route = () => spawnSync(process.execPath, [join(Ad, 'route.mjs'), 'two words'], {
      cwd: T, env, encoding: 'utf8', input: 'request', timeout: 30000,
    });
    // Same checkout, different temporary directory: join the owner's check.
    const stuckRouter = gi(Ad, 'rev-parse', 'HEAD');
    const shared = join(Ad, '.git', NAME + '.lock');
    writeFileSync(shared, `${process.pid} active`);
    assert.equal(update({ repo: Ad, home, startup: true, waitMs: 1, log: () => {} }), 'locked');
    assert.equal(gi(Ad, 'rev-parse', 'HEAD'), stuckRouter);
    rmSync(shared);
    const first = route();
    assert.equal(first.status, 7, first.stderr);
    assert.equal(first.stdout.trim(), 'new two words request');
    assert.equal(readFileSync(join(home, '.model-tools-update.log'), 'utf8').match(/updated |up to date/g)?.length, 1);
    writeFileSync(join(Ad, 'f.txt'), 'dirty edit\n'); // tracked edit blocks, even with a new commit upstream
    const stuck = gi(Ad, 'rev-parse', 'HEAD');
    commit(Bd, 'three\n'); gi(Bd, 'push', 'origin', 'main');
    assert.equal(real(), 'dirty');
    assert.equal(route().stdout.trim(), 'new two words request');
    assert.equal(gi(Ad, 'rev-parse', 'HEAD'), stuck);
    assert.equal(readFileSync(join(Ad, 'f.txt'), 'utf8'), 'dirty edit\n');
  } finally {
    rmSync(T, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('ok');
}

// ---------- cli ----------

const usage = () => { console.error(USAGE); process.exit(2); };
const direct = resolve(process.argv[1] || '').toLowerCase() === import.meta.filename.toLowerCase();
if (direct) {
  const argv = process.argv.slice(2);
  const actions = ['--install', '--uninstall', '--status'].filter((a) => argv.includes(a));
  const dry = argv.includes('--dry-run');
  if (argv.length === 1 && argv[0] === '--startup') {
    try {
      const result = update({ startup: true });
      // Keep provider sync off the first prompt path.
      if (['updated', 'up-to-date', 'joined'].includes(result)) {
        const child = spawn(process.execPath, [join(import.meta.dirname, 'setup.mjs'), '--only', NETWORK.join(',')], {
          cwd: import.meta.dirname, detached: true, stdio: 'ignore', windowsHide: true,
        });
        child.on('error', () => {});
        child.unref();
      }
    } catch { process.exitCode = 1; }
  } else if (argv.some((a) => !['--install', '--uninstall', '--status', '--dry-run', '--selftest'].includes(a))) usage();
  else if (argv.includes('--selftest')) { if (argv.length > 1) usage(); selftest(); }
  else if (actions.length > 1 || (dry && !actions.length)) usage();
  else if (actions.length) process.exitCode = manage(actions[0].slice(2), dry);
  else {
    try { update(); } catch { process.exitCode = 1; } // already logged
  }
}

#!/usr/bin/env node
// node installer/keys.mjs enter | export | import [--replace] [-]   |   node installer/keys.mjs --selftest
// Moves the API keys between your computers through one Bitwarden note you unlock with your passkey.
// export: keys -> clipboard -> paste into the note. import: note -> clipboard -> each key into its .env.
// "-" makes import read stdin (ssh, no clipboard). enter: type or paste each key, echoed as *. Prints key names, never values.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { EventEmitter } from 'node:events';
import assert from 'node:assert';
import { parseEnv } from '../jev-routing/providers.mjs';

const REPO = resolve(import.meta.dirname, '..'), WIN = process.platform === 'win32', MAC = process.platform === 'darwin';
export const DIRS = ['jev-routing', 'screenlive'];
export const OPENCODE_API_PROVIDERS = {
  anthropic: { key: 'ANTHROPIC_API_KEY', name: 'Claude API' },
  openai: { key: 'OPENAI_API_KEY', name: 'OpenAI API' },
  google: { key: 'GEMINI_API_KEY', name: 'Gemini API' },
  openuncensored: { key: 'OPENUNCENSORED_API_KEY', name: 'OpenUncensored' },
  openrouter: { key: 'OPENROUTER_API_KEY', name: 'OpenRouter API' },
};
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');

// key name -> folder whose .env.example lists it; per-computer settings do not end in _API_KEY
export const homes = (repo = REPO) => Object.fromEntries(DIRS.flatMap((d) => Object.keys(parseEnv(read(join(repo, d, '.env.example')))).filter((k) => k.endsWith('_API_KEY')).map((k) => [k, d])));

// environment first, as the tools read it; registry covers a setx newer than this terminal
export const fromEnv = (n) => process.env[n] || (WIN && spawnSync('reg', ['query', 'HKCU\\Environment', '/v', n], { encoding: 'utf8', windowsHide: true }).stdout?.match(/REG_\w+\s+(\S+)/)?.[1]) || '';

export function readKeys(names, { repo = REPO, envLookup = fromEnv } = {}) {
  const locations = homes(repo);
  const stored = Object.fromEntries(DIRS.map((dir) => [dir, parseEnv(read(join(repo, dir, '.env')))]));
  return Object.fromEntries(names.map((name) => [name, envLookup(name) || stored[locations[name]]?.[name] || '']));
}

export function putKey(text, name, value) {
  const line = `${name}=${value}`, re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, 'm');
  return re.test(text) ? text.replace(re, () => line) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
}

// write known keys into their .env files; a different key already there stays unless replace
export function importKeys(text, { replace = false, repo = REPO } = {}) {
  const got = parseEnv(text), out = { added: [], same: [], kept: [], bad: [] };
  for (const [k, d] of Object.entries(homes(repo))) {
    const v = got[k];
    if (!v) continue;
    if (!/^[\x21-\x7e]+$/.test(v)) { out.bad.push(k); continue; }
    const f = join(repo, d, '.env');
    if (!existsSync(f)) copyFileSync(join(repo, d, '.env.example'), f);
    const t = read(f), have = parseEnv(t)[k];
    if (have === v) { out.same.push(k); continue; }
    if (have && !replace) { out.kept.push(k); continue; }
    writeFileSync(f, putKey(t, k, v), { mode: 0o600 });
    // mode only applies to a new file, and the copy above takes the example's 644
    if (!WIN) chmodSync(f, 0o600);
    out.added.push(k);
  }
  return out;
}

// key name -> the comment line above it in its .env.example, which says what uses it
export const hints = (repo = REPO) => Object.fromEntries(DIRS.flatMap((d) => read(join(repo, d, '.env.example')).split(/\r?\n/)
  .map((l, i, ls) => [l.match(/^([A-Z0-9_]+_API_KEY)=/)?.[1], ls[i - 1]?.startsWith('#') ? ls[i - 1].replace(/^#\s*/, '') : '']).filter(([k]) => k)));

// one line from the terminal, a * per character; Enter ends it, Backspace and Ctrl-U delete, Ctrl-C quits
export function masked(label, input = process.stdin, output = process.stdout) {
  return new Promise((done) => {
    let v = '';
    const on = (s) => {
      // arrow keys and paste brackets arrive as escape sequences
      for (const ch of String(s).replace(/\x1b\[[0-9;]*[~A-Za-z]/g, '')) {
        if (ch === '\r' || ch === '\n') return end();
        if (ch === '\x03') { input.setRawMode(false); output.write('\n'); process.exit(130); }
        if (ch === '\x7f' || ch === '\b') { if (v) { v = v.slice(0, -1); output.write('\b \b'); } }
        else if (ch === '\x15') { output.write('\b \b'.repeat(v.length)); v = ''; }
        else if (ch >= ' ') { v += ch; output.write('*'); }
      }
    };
    const end = () => {
      input.off('data', on); input.setRawMode(false); input.pause();
      output.write(v ? `  ${v.length} characters\n` : '\n');
      done(v.trim());
    };
    output.write(label);
    input.setRawMode(true); input.setEncoding?.('utf8'); input.on('data', on); input.resume();
  });
}

async function doEnter() {
  if (!process.stdin.isTTY) throw new Error('enter needs a terminal; to pipe keys in, use node installer/keys.mjs import -');
  const h = hints(), typed = [];
  console.log('Paste or type each key and press Enter (shown as *). Enter on its own skips a key or keeps the one already set.');
  for (const [k, d] of Object.entries(homes())) {
    const have = fromEnv(k) || parseEnv(read(join(REPO, d, '.env')))[k];
    const v = await masked(`${k}${h[k] ? ` (${h[k]})` : ''}${have ? ' [set]' : ''}: `);
    if (v) typed.push(`${k}=${v}`);
  }
  if (!typed.length) return console.log('no keys entered');
  const r = importKeys(typed.join('\n'), { replace: true });
  if (r.added.length) console.log(`saved: ${r.added.join(', ')}`);
  if (r.same.length) console.log(`unchanged: ${r.same.join(', ')}`);
  if (r.bad.length) console.log(`not a valid key (spaces or non-ASCII), skipped: ${r.bad.join(', ')}`);
}

// ---------- clipboard ----------

const ps = (script, input) => spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { input, encoding: 'utf8', windowsHide: true });
// the three formats keep the keys out of Win+V history and cloud clipboard
const PS_COPY = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; $t=[Console]::In.ReadToEnd(); $d=New-Object System.Windows.Forms.DataObject; $d.SetText($t)
foreach($f in 'ExcludeClipboardContentFromMonitorProcessing','CanIncludeInClipboardHistory','CanUploadToCloudClipboard'){ $d.SetData($f,(New-Object IO.MemoryStream(,[BitConverter]::GetBytes([int]0)))) }
[System.Windows.Forms.Clipboard]::SetDataObject($d,$true)`;
const tool = (cmd, args, input) => spawnSync(cmd, args, { input, encoding: 'utf8', stdio: ['pipe', input === undefined ? 'pipe' : 'ignore', 'ignore'] });
const LINUX = process.env.WAYLAND_DISPLAY ? [['wl-copy', []], ['wl-paste', ['--no-newline']]] : [['xclip', ['-selection', 'clipboard']], ['xclip', ['-selection', 'clipboard', '-o']]];
function clip(text) { // no argument reads, a string writes
  const r = WIN ? (text === undefined ? ps('[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw') : text ? ps(PS_COPY, text) : ps('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()'))
    : MAC ? tool(text === undefined ? 'pbpaste' : 'pbcopy', [], text)
    : tool(...LINUX[text === undefined ? 1 : 0], text);
  if (r.error || (r.status !== 0 && text !== undefined)) throw new Error(`no clipboard here${WIN || MAC ? '' : ' (Fedora: sudo dnf install wl-clipboard, or xclip on X11)'}; import can read the note from stdin: node installer/keys.mjs import -`);
  return r.stdout ?? '';
}
const norm = (s) => s.replace(/\r/g, '').trim();
const clearIf = (text) => { if (norm(clip()) === norm(text)) { clip(''); console.log('clipboard cleared'); } };

// ---------- commands ----------

async function doExport() {
  const vals = Object.entries(readKeys(Object.keys(homes())));
  const set = vals.filter(([, v]) => v), none = vals.filter(([, v]) => !v).map(([k]) => k);
  if (!set.length) throw new Error('no keys are set on this computer');
  const block = `# model-tools keys\n${set.map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
  clip(block);
  console.log(`copied: ${set.map(([k]) => k).join(', ')}${none.length ? `\nnot set here, left out: ${none.join(', ')}` : ''}\nIn Bitwarden, paste it over the text of a secure note named "model-tools keys" and save.`);
  if (!process.stdin.isTTY) return console.log('the keys stay on the clipboard until you copy something else');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question('Press Enter once it is saved, to clear the clipboard. ');
  rl.close();
  clearIf(block);
}

function doImport(args) {
  const stdin = args.includes('-'), text = stdin ? readFileSync(0, 'utf8') : clip();
  const r = importKeys(text, { replace: args.includes('--replace') });
  const all = Object.values(r).flat();
  if (!all.length) throw new Error(`no keys found ${stdin ? 'on stdin' : 'on the clipboard: open the note in Bitwarden, copy its whole text, then run this again'}`);
  if (r.added.length) console.log(`saved: ${r.added.join(', ')}`);
  if (r.same.length) console.log(`already set: ${r.same.join(', ')}`);
  if (r.kept.length) console.log(`different key already here, kept: ${r.kept.join(', ')} (add --replace to use the note's)`);
  if (r.bad.length) console.log(`not a valid key, skipped: ${r.bad.join(', ')}`);
  const got = parseEnv(text), wins = all.filter((k) => fromEnv(k) && fromEnv(k) !== got[k]);
  if (wins.length) console.log(`a different value in this computer's environment wins: ${wins.join(', ')}`);
  if (!stdin) {
    clearIf(text);
    if (WIN && /0x1\b/.test(spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Clipboard', '/v', 'EnableClipboardHistory'], { encoding: 'utf8', windowsHide: true }).stdout ?? '')) console.log('clipboard history is on: press Win+V and delete the note from it');
  }
  // Attach supported API keys to OpenCode after an import.
  process.exitCode = spawnSync(process.execPath, [join(REPO, 'setup.mjs'), '--only', 'opencode'], { stdio: 'inherit' }).status ?? 1;
}

async function selftest() {
  assert.equal(putKey('A=1\nB=\nC=3\n', 'B', 'x$&y'), 'A=1\nB=x$&y\nC=3\n');
  assert.equal(putKey('A_KEY=1\r\nB=2', 'KEY', 'z'), 'A_KEY=1\r\nB=2\nKEY=z\n');
  const h = homes();
  assert.ok(h.TYPESAFE_API_KEY === 'jev-routing' && h.OPENUNCENSORED_API_KEY === 'jev-routing' && h.OPENAI_API_KEY === 'jev-routing' && h.GEMINI_API_KEY === 'screenlive' && !h.PROJECT_DIR);
  const repo = mkdtempSync(join(tmpdir(), 'keys-'));
  try {
    for (const d of DIRS) { mkdirSync(join(repo, d)); copyFileSync(join(REPO, d, '.env.example'), join(repo, d, '.env.example')); }
    const env = (d) => parseEnv(read(join(repo, d, '.env')));
    const note = '# model-tools keys\r\nTYPESAFE_API_KEY=t1\r\nOPENAI_API_KEY=o1\r\nGEMINI_API_KEY=g1\r\nANTHROPIC_API_KEY=a1\r\nOPENROUTER_API_KEY=r1\r\nUNKNOWN_API_KEY=old\r\nPATH=/evil\r\n';
    const imported = ['TYPESAFE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'];
    assert.deepEqual(importKeys(note, { repo }), { added: imported, same: [], kept: [], bad: [] });
    assert.deepEqual(importKeys('OPENAI_API_KEY=two words', { repo }).bad, ['OPENAI_API_KEY']);
    if (!WIN) assert.equal(statSync(join(repo, 'jev-routing/.env')).mode & 0o777, 0o600);
    assert.ok(env('jev-routing').TYPESAFE_API_KEY === 't1' && env('jev-routing').OPENAI_API_KEY === 'o1' && env('screenlive').GEMINI_API_KEY === 'g1' && !('PATH' in env('jev-routing')) && !('UNKNOWN_API_KEY' in env('jev-routing')) && 'PROJECT_DIR' in env('screenlive'));
    assert.deepEqual(importKeys(note, { repo }).same, imported);
    assert.deepEqual(readKeys(imported, { repo, envLookup: (key) => key === 'GEMINI_API_KEY' ? 'g-env' : '' }), {
      TYPESAFE_API_KEY: 't1', OPENAI_API_KEY: 'o1', ANTHROPIC_API_KEY: 'a1', OPENROUTER_API_KEY: 'r1', GEMINI_API_KEY: 'g-env',
    });
    assert.deepEqual(importKeys('GEMINI_API_KEY=g2', { repo }).kept, ['GEMINI_API_KEY']);
    assert.equal(env('screenlive').GEMINI_API_KEY, 'g1');
    assert.deepEqual(importKeys('GEMINI_API_KEY=g2', { repo, replace: true }).added, ['GEMINI_API_KEY']);
    assert.equal(env('screenlive').GEMINI_API_KEY, 'g2');
    assert.deepEqual(Object.values(importKeys('hello', { repo })).flat(), []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
  assert.equal(hints().TYPESAFE_API_KEY, 'TypeSafe: jev');
  assert.equal(hints().OPENAI_API_KEY, 'OpenAI API: OpenCode models and API model listing');
  // a fake terminal: typing, a paste with arrow keys in it, backspace, then Enter
  const tty = Object.assign(new EventEmitter(), { setRawMode: (m) => { tty.raw = m; }, resume() {}, pause() {} }), shown = [];
  const p = masked('K: ', tty, { write: (s) => shown.push(s) });
  tty.emit('data', 'ab\x1b[Dc'); tty.emit('data', '\x7fd\r ignored');
  assert.equal(await p, 'abd');
  assert.equal(shown.join(''), 'K: ***\b \b*  3 characters\n');
  assert.equal(tty.raw, false);
  console.log('keys selftest ok');
}

const direct = resolve(process.argv[1] || '').toLowerCase() === import.meta.filename.toLowerCase();
if (direct) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === '--selftest') await selftest();
    else if (cmd === 'enter') await doEnter();
    else if (cmd === 'export') await doExport();
    else if (cmd === 'import') doImport(args);
    else { console.log('usage: node installer/keys.mjs enter | export | import [--replace] [-] | --selftest'); process.exitCode = cmd ? 1 : 0; }
  } catch (e) { if (cmd === '--selftest') throw e; console.error(e.message); process.exitCode = 1; }
}

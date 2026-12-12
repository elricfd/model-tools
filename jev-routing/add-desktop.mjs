// merge the jev and council mcp servers into the Claude Desktop config (Windows classic + msix, macOS, Linux); the old file is kept as .bak
// node add-desktop.mjs [--dry-run]
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dry = process.argv.includes('--dry-run');
const here = import.meta.dirname;
const { APPDATA = '', LOCALAPPDATA = '' } = process.env;
const dirs = [];
if (process.platform === 'win32') {
  dirs.push(join(APPDATA, 'Claude'));
  const pkgs = join(LOCALAPPDATA, 'Packages');
  for (const p of existsSync(pkgs) ? readdirSync(pkgs) : []) if (p.startsWith('Claude_')) dirs.push(join(pkgs, p, 'LocalCache', 'Roaming', 'Claude'));
} else dirs.push(process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/Claude') : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Claude'));

const servers = {
  jev: { command: process.execPath, args: [join(here, 'decider.mjs'), 'jev'] },
  council: { command: process.execPath, args: [join(here, 'council.mjs')] },
};
const found = dirs.filter(existsSync);
if (!found.length) console.log('no claude desktop config dir found');
for (const dir of found) {
  const file = join(dir, 'claude_desktop_config.json');
  if (dry) { console.log('would update', file); continue; }
  let cfg = {};
  if (existsSync(file)) {
    copyFileSync(file, file + '.bak');
    cfg = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '') || '{}');
  }
  cfg.mcpServers ??= {};
  for (const [k, v] of Object.entries(servers)) cfg.mcpServers[k] = { ...cfg.mcpServers[k], ...v }; // keeps an env block
  delete cfg.mcpServers.qwen;
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  console.log('updated', file);
}

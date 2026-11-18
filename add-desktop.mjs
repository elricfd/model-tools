// merge jev + qwen mcp servers into claude desktop config (classic and msix install paths)
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const script = join(import.meta.dirname, 'decider.mjs');
const { APPDATA, LOCALAPPDATA } = process.env;
const pkgs = join(LOCALAPPDATA, 'Packages');
const dirs = [join(APPDATA, 'Claude')];
for (const p of existsSync(pkgs) ? readdirSync(pkgs) : []) if (p.startsWith('Claude_')) dirs.push(join(pkgs, p, 'LocalCache', 'Roaming', 'Claude'));

const found = dirs.filter(existsSync);
if (!found.length) console.log('no claude desktop config dir found');
for (const dir of found) {
  const file = join(dir, 'claude_desktop_config.json');
  let cfg = {};
  if (existsSync(file)) {
    copyFileSync(file, file + '.bak');
    cfg = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '') || '{}');
  }
  cfg.mcpServers = { ...cfg.mcpServers, jev: { command: process.execPath, args: [script, 'jev'] }, qwen: { command: process.execPath, args: [script, 'qwen'] } };
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  console.log('updated', file);
}

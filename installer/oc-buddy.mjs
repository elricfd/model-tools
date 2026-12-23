import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchChecked } from './desktop.mjs';

const asset = {
  name: 'opencode-buddy-1.1.2.tgz',
  url: 'https://registry.npmjs.org/@mark_future_ai/opencode-buddy/-/opencode-buddy-1.1.2.tgz',
  sha256: 'f2c69454a7e3fc37ab60c71a2185b0c5345c833ed931ded69727b6142bcd6fad',
};
const folder = 'opencode-buddy-1.1.2-r1';
const manifest = `id = "opencode-buddy"
name = "OpenCode Buddy"
version = "1.1.2"
contract = "1.22"
entry = "init.ts"

[[stores]]
name = "pet"
[[stores]]
name = "visible"
[[stores]]
name = "left"
`;

// Desktop 2.6 replaced Electron plugins. Use Buddy's own pixels in a native overlay.
const overlay = `
const ui = require("@opencode/ui")
module.exports = require("@opencode/plugin").defineWindow(ctx => {
  const store = ctx.GetService("Store")
  const sessions = ctx.GetService("Sessions")
  const pet = store.Value("pet", 0)
  const visible = store.Value("visible", true)
  const left = store.Value("left", false)
  const pets = Object.keys(PIXEL_PALETTES)
  const next = () => pet.Set((pet.Get() + 1) % pets.length)
  ctx.AddCommand({ id: "toggle", title: "Toggle Buddy", slash: { name: "buddy-pet" }, run: () => visible.Set(!visible.Get()) })
  ctx.AddCommand({ id: "move", title: "Move Buddy to the other side", slash: { name: "buddy-move" }, run: () => left.Set(!left.Get()) })
  ctx.AddSlot({
    id: "buddy", at: "window.overlay",
    render(view) {
      if (!visible.Get()) return null
      const species = pets[pet.Get()] || "duck"
      const status = sessions.Routed()?.status || "idle"
      const side = left.Get() ? "left" : "right"
      return view.Memo("pet", species + status + side, () => {
        const face = status === "busy" ? "celebrating" : status === "error" ? "scared" : status === "idle" ? "sleeping" : "idle"
        const shapes = []
        for (const { x, y, c } of buildPet(species, face)) {
          const last = shapes[shapes.length - 1]
          const fill = ui.hex(c)
          if (last && last.fill === fill && last.rect[1] === y && last.rect[0] + last.rect[2] === x) last.rect[2]++
          else shapes.push({ kind: "rect", rect: [x, y, 1, 1], fill })
        }
        return ui.canvas({
          key: "pet", w: 56, h: 56, pin: { [side]: 16, bottom: 72 }, viewBox: [48, 48], shapes,
          role: "button", focusable: true, cursor: "pointer", label: species + ", " + status + ". Change pet",
          help: "Change pet", onPress: view.Handler(next)
        })
      })
    }
  })
})
`;

function adapt(pkg) {
  const gui = join(pkg, 'gui');
  const src = readFileSync(join(pkg, 'src/gui.tsx'), 'utf8');
  const start = src.indexOf('type Pixel ='), end = src.indexOf('function PetArt(');
  if (start < 0 || end <= start) throw new Error('Buddy artwork missing');
  mkdirSync(gui);
  writeFileSync(join(gui, 'plugin.toml'), manifest);
  writeFileSync(join(gui, 'init.ts'), src.slice(start, end) + overlay);
  // Keep the upstream license, server and terminal entry points. Never run postinstall.
  const config = join(pkg, 'package.json');
  const doc = JSON.parse(readFileSync(config, 'utf8'));
  doc.exports['./gui-experimental'] = './gui/plugin.toml';
  delete doc.scripts;
  writeFileSync(config, JSON.stringify(doc, null, 2) + '\n');
}

function complete(path) {
  return ['package.json', 'src/server-plugin.js', 'gui/plugin.toml', 'gui/init.ts'].every(f => existsSync(join(path, f)));
}

export function buddyStatus(doc) {
  return Array.isArray(doc?.plugins) && doc.plugins.some(entry => {
    const spec = Array.isArray(entry) ? entry[0] : entry;
    if (typeof spec !== 'string' || !spec.startsWith('file:///') || !spec.endsWith('/' + folder)) return false;
    try { return complete(fileURLToPath(spec)); } catch { return false; }
  });
}

export async function installBuddy({ file, dry, download = fetchChecked }) {
  const root = join(dirname(file), 'model-tools'), target = join(root, folder);
  const url = pathToFileURL(target).href;
  const read = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return ['needs', 'Use the original OpenCode settings file to install Buddy.'];
  const raw = read();
  let doc;
  try { doc = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {}; } catch {}
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || (doc.plugins !== undefined && !Array.isArray(doc.plugins))) {
    return ['needs', 'Review the OpenCode plugins list. Setup requires plain JSON.'];
  }
  if (buddyStatus(doc)) return ['ok', 'OpenCode Buddy'];
  doc.plugins ??= [];
  const specs = doc.plugins.map(p => Array.isArray(p) ? p[0] : p);
  if (specs.some(p => p !== url && typeof p === 'string' && /(^|\/)opencode-buddy($|[@/-])/.test(p))) {
    return ['needs', 'Existing Buddy plugin kept. Remove it before installing the Desktop version.'];
  }
  if (existsSync(target)) return ['needs', 'Existing Buddy folder kept. Check ' + target];
  if (dry) return ['would', 'Install OpenCode Buddy 1.1.2 with a native desktop overlay'];
  mkdirSync(root, { recursive: true });
  const temp = mkdtempSync(join(root, '.buddy-'));
  try {
    const archive = join(temp, asset.name);
    const error = await download(asset, archive);
    if (error) return ['failed', error];
    execFileSync('tar', ['-xzf', asset.name, 'package/LICENSE', 'package/package.json', 'package/src'], { cwd: temp, windowsHide: true });
    const pkg = join(temp, 'package');
    adapt(pkg);
    if (read() !== raw) return ['needs', 'OpenCode settings changed. Run Buddy setup again.'];
    if (!specs.includes(url)) doc.plugins.push(url);
    const config = join(temp, 'config.json');
    writeFileSync(config, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    renameSync(pkg, target);
    try { renameSync(config, file); }
    catch (e) { renameSync(target, pkg); throw e; }
    return ['done', 'OpenCode Buddy installed. Allow it in Desktop if prompted.'];
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

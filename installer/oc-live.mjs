import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function desktopPlugin(repo, file) {
  const dir = join(repo, 'screenlive');
  const program = join(dir, process.platform === 'win32' ? 'ScreenLive.exe' : 'ScreenLive');
  const read = name => readFileSync(join(dir, 'opencode', name), 'utf8');
  const files = {
    'package.json': JSON.stringify({
      name: 'model-tools-screenlive', version: '1.0.0', type: 'module',
      exports: { './gui-experimental': './gui/plugin.toml' },
    }, null, 2) + '\n',
    'gui/plugin.toml': read('plugin.toml'),
    'gui/init.ts': read('init.ts').replace('"__SCREENLIVE_PROGRAM__"', () => JSON.stringify(program)),
  };
  const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
  const root = join(dirname(file), 'model-tools');
  const target = join(root, 'screenlive-' + hash);
  const url = pathToFileURL(target).href;
  const complete = () => Object.entries(files).every(([name, text]) => readFileSync(join(target, name), 'utf8') === text);
  return { files, program, root, target, url, complete };
}

export function liveStatus(doc, file, repo) {
  if (!Array.isArray(doc?.plugins)) return false;
  try {
    const pkg = desktopPlugin(repo, file);
    return doc.plugins.includes(pkg.url) && existsSync(pkg.program) && pkg.complete();
  } catch { return false; }
}

export async function installLive({ file, repo, dry, build }) {
  const read = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return ['needs', 'Use the original OpenCode settings file.'];
  const raw = read();
  let doc;
  try { doc = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {}; } catch {}
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || (doc.plugins !== undefined && !Array.isArray(doc.plugins))) {
    return ['needs', 'Check the OpenCode plugins list. Setup requires plain JSON.'];
  }
  const pkg = desktopPlugin(repo, file);
  doc.plugins ??= [];
  const prefix = pathToFileURL(join(pkg.root, 'screenlive-')).href;
  const managed = p => typeof p === 'string' && p.startsWith(prefix) && /^[0-9a-f]{16}$/.test(p.slice(prefix.length));
  if (existsSync(pkg.target)) {
    let matches = false;
    try { matches = pkg.complete(); } catch {}
    if (!matches) return ['needs', 'Local ScreenLive plugin edits kept. Check ' + pkg.target];
  }
  const built = await build();
  if (!['ok', 'done', 'would'].includes(built[0])) return built;
  if (dry) return ['would', 'Install ScreenLive in OpenCode Desktop'];
  if (!existsSync(pkg.program)) return ['failed', 'ScreenLive executable missing'];
  if (liveStatus(doc, file, repo)) return [built[0], 'ScreenLive in OpenCode'];
  doc.plugins = doc.plugins.filter(p => !managed(p));
  doc.plugins.push(pkg.url);
  mkdirSync(pkg.root, { recursive: true });
  const tmp = mkdtempSync(join(pkg.root, '.screenlive-'));
  try {
    if (!existsSync(pkg.target)) {
      mkdirSync(join(tmp, 'plugin/gui'), { recursive: true });
      for (const [name, text] of Object.entries(pkg.files)) writeFileSync(join(tmp, 'plugin', name), text);
      renameSync(join(tmp, 'plugin'), pkg.target);
    }
    const config = join(tmp, 'config.json');
    writeFileSync(config, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    if (read() !== raw) return ['needs', 'OpenCode settings changed. Run ScreenLive setup again.'];
    renameSync(config, file);
    return ['done', 'ScreenLive installed. Reload OpenCode and allow the plugin if prompted.'];
  } finally { rmSync(tmp, { force: true, recursive: true }); }
}

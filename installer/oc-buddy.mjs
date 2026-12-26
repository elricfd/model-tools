import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const spec = entry => typeof entry === 'string' ? entry : Array.isArray(entry) ? entry[0] : entry?.package;
const isPet = entry => {
  try {
    const dir = fileURLToPath(spec(entry));
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'model-tools-pet';
  } catch { return false; }
};
// The six-species pet this one replaces. Its folder stays on disk.
const isOld = entry => /(^|\/)opencode-buddy($|[@/-])/.test(spec(entry) ?? '');

export const buddyStatus = doc => Array.isArray(doc?.plugins) && doc.plugins.some(isPet) && !doc.plugins.some(isOld);

export function installBuddy({ file, dry, repo = REPO }) {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return ['needs', 'Use the original OpenCode settings file to install the pet.'];
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let doc;
  try { doc = raw.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {}; } catch {}
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || (doc.plugins !== undefined && !Array.isArray(doc.plugins))) {
    return ['needs', 'Review the OpenCode plugins list. Setup requires plain JSON.'];
  }
  if (buddyStatus(doc)) return ['ok', 'OpenCode pet'];
  if (dry) return ['would', 'Add the searching pig to OpenCode and remove the older Buddy pet'];
  doc.plugins = (doc.plugins ?? []).filter(entry => !isOld(entry));
  if (!doc.plugins.some(isPet)) doc.plugins.push(pathToFileURL(join(repo, 'pet')).href);
  const temp = `${file}.pet-${process.pid}`;
  writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
  return ['done', 'OpenCode pet installed. Allow it in Desktop if prompted.'];
}

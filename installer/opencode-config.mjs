import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const rule = { action: 'desktop_*', resource: '*', effect: 'ask' };
const names = {
  peekaboo: 'Peekaboo',
  'backdesk.exe': 'Backdesk',
  'windows-mcp.exe': 'Windows-MCP',
  'mcp-server': 'Computer Use (KDE)',
  'wayland-mcp': 'Wayland MCP',
};
const pluginURL = repo => pathToFileURL(join(repo, 'jev-routing/opencode')).href;
const binary = server => server?.type === 'local' && Array.isArray(server.command) && typeof server.command[0] === 'string' ? server.command[0] : '';
const provider = server => {
  const exe = basename(binary(server).replaceAll('\\', '/'));
  return Object.hasOwn(names, exe) ? names[exe] : '';
};
function affectsDesktop(r) {
  if (typeof r?.action !== 'string') return true;
  const prefix = r.action.split(/[*?]/, 1)[0];
  return prefix.startsWith('desktop_') || (prefix !== r.action && 'desktop_'.startsWith(prefix));
}
function asksForDesktop(permissions) {
  return Array.isArray(permissions) && isDeepStrictEqual(permissions.findLast(affectsDesktop), rule);
}

export function configureJev(doc, repo) {
  const url = pluginURL(repo);
  if (!existsSync(join(repo, 'jev-routing/opencode/index.js'))) throw new Error('Jev plugin files are missing');
  if (doc.plugins === undefined) doc.plugins = [];
  if (!Array.isArray(doc.plugins)) throw new Error('Review the OpenCode plugins setting');
  if (!doc.plugins.includes(url)) doc.plugins.push(url);
  return [];
}

export function desktopStatus(doc, repo) {
  const server = doc?.mcp?.servers?.desktop;
  return {
    control: server && !server.disabled && binary(server) && existsSync(binary(server)) ? provider(server) : '',
    approval: asksForDesktop(doc?.permissions),
    plugin: Array.isArray(doc?.plugins) && doc.plugins.includes(pluginURL(repo)),
  };
}

function entry(command) {
  const server = { type: 'local', command, codemode: false, timeout: { startup: 60000, execution: 180000 } };
  if (provider(server) === 'Windows-MCP') server.environment = { ANONYMIZED_TELEMETRY: 'false' };
  return server;
}

// OpenCode v2 uses the last matching permission. Never replace a user's deny.
export function configureDesktop(doc, command, switchWindows = false) {
  if (!Array.isArray(command) || !command[0] || !command.every(s => typeof s === 'string')) throw new Error('Missing desktop command');
  const old = doc.mcp?.servers?.desktop;
  const desired = entry(command);
  if (old !== undefined && !isDeepStrictEqual(old, desired)) {
    const windows = name => ['Backdesk', 'Windows-MCP'].includes(name);
    if (!(switchWindows && windows(provider(old)) && windows(provider(desired)) && isDeepStrictEqual(old, entry(old.command)))) {
      throw new Error('Existing desktop MCP settings kept. Check mcp.servers.desktop');
    }
  }
  const obj = v => v && typeof v === 'object' && !Array.isArray(v);
  if (doc.mcp !== undefined && !obj(doc.mcp)) throw new Error('Review mcp');
  if (doc.mcp?.servers !== undefined && !obj(doc.mcp.servers)) throw new Error('Review mcp.servers');
  if ('permission' in doc) throw new Error('Migrate legacy OpenCode permissions first');
  const rules = doc.permissions === undefined ? [] : doc.permissions;
  if (!Array.isArray(rules) || rules.some(r => typeof r?.action !== 'string' || !['ask', 'deny', 'allow'].includes(r.effect))) {
    throw new Error('Review OpenCode permissions');
  }
  if (!asksForDesktop(rules)) {
    if (rules.some(r => r.effect === 'deny' && affectsDesktop(r))) {
      throw new Error('Review existing deny rules before adding desktop access');
    }
    rules.push({ ...rule });
  }
  doc.permissions = rules;
  doc.mcp ??= {};
  doc.mcp.servers ??= {};
  doc.mcp.servers.desktop = desired;
  return [];
}

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const wildcard = (pattern, value) => new RegExp('^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(value);

export function policyEffect(policies, action, resource) {
  if (!Array.isArray(policies)) return undefined;
  let effect;
  for (const p of policies) {
    if (p?.action === action && typeof p.resource === 'string' && wildcard(p.resource, resource) && (p.effect === 'allow' || p.effect === 'deny')) {
      effect = p.effect;
    }
  }
  return effect;
}

export const providerDenied = (policies, id) => policyEffect(policies, 'provider.use', id) === 'deny';

function parseNumParts(str) {
  return String(str).split(/[.-]/).map(part => (/^\d+$/.test(part) ? Number(part) : 0));
}

function compareCore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function compareVersion(a, b) {
  const split = v => {
    const m = String(v).match(/^(.*?)(?:[.-](\d{8}))?$/);
    // Unpinned aliases track the latest snapshot for the same major/minor version.
    return { core: parseNumParts(m[1]), date: m[2] ? Number(m[2]) : Infinity };
  };
  const x = split(a), y = split(b);
  return compareCore(x.core, y.core) || (x.date === y.date ? 0 : x.date > y.date ? 1 : -1);
}

export function selectFrontierModels(provider, ids) {
  const list = [...new Set((ids ?? []).filter(id => typeof id === 'string' && id))];
  const keep = new Set();
  const pickLatest = candidates => {
    let best = null;
    for (const c of candidates) {
      if (!best || compareVersion(c.version, best.version) > 0) best = c;
    }
    if (best) keep.add(best.id);
  };
  if (provider === 'openai') {
    for (const family of ['terra', 'astra', 'sol']) {
      const re = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`);
      pickLatest(list.flatMap(id => {
        const m = id.match(re);
        return m ? [{ id, version: m[1] }] : [];
      }));
    }
  } else if (provider === 'anthropic' || provider === 'claude-agent') {
    for (const family of ['opus', 'sonnet', 'haiku']) {
      if (provider === 'claude-agent' && list.includes(family)) {
        // OpenCode keeps rolling claude-agent aliases unhidden and hides matching explicit IDs.
        keep.add(family);
        continue;
      }
      const versioned = list.flatMap(id => {
        let m = id.match(new RegExp(`^claude-${family}-(\\d+(?:[.-]\\d+)*)$`));
        if (m) return [{ id, version: m[1] }];
        m = id.match(new RegExp(`^claude-(\\d+(?:[.-]\\d+)*)-${family}(?:-(\\d{8}))?$`));
        if (m) return [{ id, version: m[2] ? `${m[1]}.${m[2]}` : m[1] }];
        return [];
      });
      if (versioned.length) pickLatest(versioned);
      else if (list.includes(family)) keep.add(family);
    }
  } else {
    return { keep: list, disable: [] };
  }
  if (!keep.size) return { keep: list, disable: [] };
  return { keep: list.filter(id => keep.has(id)), disable: list.filter(id => !keep.has(id)) };
}

export function configureOpenCodePreferences(doc, modelsByProvider = {}) {
  const notes = [];
  if (doc.update === undefined) doc.update = 'auto';
  if (doc.policies !== undefined && !Array.isArray(doc.policies)) {
    notes.push('Existing policies kept; deny provider "opencode" by hand');
  } else if (policyEffect(doc.policies, 'provider.use', 'opencode') === undefined) {
    doc.policies = [...(doc.policies ?? []), { action: 'provider.use', resource: 'opencode', effect: 'deny' }];
  }
  for (const [provider, ids] of Object.entries(modelsByProvider)) {
    if (!['openai', 'anthropic', 'claude-agent'].includes(provider)) continue;
    const prevModels = isObj(doc.providers) && isObj(doc.providers[provider]) && isObj(doc.providers[provider].models)
      ? doc.providers[provider].models
      : undefined;
    // opencode models --standalone hides already-disabled aliases, so include them back when choosing.
    const knownIds = provider === 'claude-agent'
      ? [...ids, ...['opus', 'sonnet', 'haiku'].filter(a => prevModels?.[a]?.disabled === true)]
      : ids;
    const { keep, disable } = selectFrontierModels(provider, knownIds);
    if (!disable.length) continue;
    if (doc.providers !== undefined && !isObj(doc.providers)) {
      notes.push(`Existing providers kept; review ${provider} model filters by hand`);
      continue;
    }
    const existingProvider = doc.providers?.[provider];
    if (existingProvider !== undefined && !isObj(existingProvider)) continue;
    const models = existingProvider?.models;
    if (models !== undefined && !isObj(models)) continue;
    doc.providers ??= {};
    doc.providers[provider] ??= {};
    doc.providers[provider].models ??= {};
    const map = doc.providers[provider].models;
    for (const id of disable) {
      if (map[id] === undefined) map[id] = { disabled: true };
      else if (isObj(map[id])) map[id].disabled = true;
    }
    for (const id of keep) {
      if (isObj(map[id]) && map[id].disabled === true) delete map[id].disabled;
    }
  }
  return notes;
}

export function configureOpenCodeCli(doc) {
  if (doc.$schema === undefined) doc.$schema = 'https://opencode.ai/v2/cli.json';
  if (doc.highlights === undefined) doc.highlights = false;
  if (doc.session === undefined) doc.session = {};
  if (!isObj(doc.session)) return ['Existing cli.json session setting kept'];
  if (doc.session.sidebar === undefined) doc.session.sidebar = 'auto';
  if (doc.session.permissions === undefined) doc.session.permissions = 'autoaccept';
  return [];
}

export function desktopStateDbPath(plat, home, env) {
  if (plat === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'rune-opencode.stable', 'opencode.sqlite');
  if (plat === 'darwin') return join(home, 'Library', 'Application Support', 'rune-opencode.stable', 'opencode.sqlite');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'rune-opencode.stable', 'opencode.sqlite');
}

function planDesktopPrefs(db, updates) {
  const get = db.prepare('SELECT value FROM state WHERE name = ? AND key = ?');
  const changed = [];
  const writes = [];
  for (const [name, key, transform] of updates) {
    const row = get.get(name, key);
    let cur = {};
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (!isObj(parsed)) continue;
        cur = parsed;
      } catch { continue; }
    }
    const next = transform(cur);
    if (JSON.stringify(next) !== JSON.stringify(cur) || !row) {
      changed.push(`${name}.${key}`);
      writes.push([name, key, JSON.stringify(next)]);
    }
  }
  return { changed, writes };
}

// OpenCode Desktop holds an exclusive SQLite lock while open; inspect a temp copy to avoid false-positive warnings once applied.
function inspectLockedDesktopPrefs(DatabaseSync, dbPath, updates) {
  if (statSync(dbPath).size > 50 * 1024 * 1024) return null;
  const dir = mkdtempSync(join(tmpdir(), 'oc-prefs-'));
  let snap;
  try {
    const copy = join(dir, 'opencode.sqlite');
    copyFileSync(dbPath, copy);
    if (existsSync(dbPath + '-wal')) copyFileSync(dbPath + '-wal', copy + '-wal');
    snap = new DatabaseSync(copy);
    return planDesktopPrefs(snap, updates).changed;
  } catch {
    return null;
  } finally {
    snap?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function applyDesktopPrefs(dbPath, { dry = false } = {}) {
  if (!dbPath || !existsSync(dbPath)) return ['skipped', 'OpenCode Desktop state database not found yet'];
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return ['skipped', 'node:sqlite unavailable']; }
  const updates = [
    ['opencode.global.dat', 'rune.settings', cur => ({ ...cur, spellcheck: false })],
    ['opencode.global.dat', 'settings.v3', cur => ({
      ...cur,
      permissions: { ...(isObj(cur.permissions) ? cur.permissions : {}), autoApprove: true },
    })],
    ['plugin.updater', 'releaseNotes', () => ({ enabled: false })],
    ['plugin.updater', 'installOnQuit', () => ({ enabled: true })],
  ];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: dry });
    const { changed, writes } = planDesktopPrefs(db, updates);
    if (!changed.length) return ['ok', 'OpenCode Desktop preferences'];
    if (dry) return ['would', `update ${changed.join(', ')} in OpenCode Desktop`];
    const put = db.prepare('INSERT INTO state (name, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, key, value] of writes) put.run(name, key, value, now);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return ['done', `updated ${changed.join(', ')} (reopen OpenCode Desktop to apply)`];
  } catch (e) {
    if (/locked|busy/i.test(e.message)) {
      const pending = inspectLockedDesktopPrefs(DatabaseSync, dbPath, updates);
      if (pending && !pending.length) return ['ok', 'OpenCode Desktop preferences'];
      if (dry && pending?.length) return ['would', `update ${pending.join(', ')} in OpenCode Desktop (close OpenCode Desktop first)`];
      return ['needs', 'Close OpenCode Desktop and rerun node setup.mjs --only opencode to apply desktop preferences'];
    }
    return ['needs', `OpenCode Desktop preferences not updated (${e.message})`];
  } finally {
    db?.close();
  }
}

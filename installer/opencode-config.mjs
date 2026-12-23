import { existsSync } from 'node:fs';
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

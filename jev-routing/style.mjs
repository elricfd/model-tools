// Local checks for the comment and prose rules. They need no request, so every edit can run them.
import { basename, extname } from 'node:path';

const SLASH = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.tsx', '.jsx', '.rs', '.go', '.c', '.h', '.cpp', '.cs', '.java', '.kt', '.swift', '.css', '.scss', '.php']);
const HASH = new Set(['.py', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.rb']);
const PROSE = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc']);
const MIN_COMMENTS = 5;
const MAX_SHARE = 0.3;

const DIRECTIVE = /^(?:!|region\b|endregion\b|requires\b|eslint|prettier-|biome-|@ts-|ts-|noqa|type:|pylint|mypy|ruff|shellcheck|istanbul|c8 |v8 |swiftlint|nolint|go:|\+build|SPDX|copyright)/i;
const DECORATION = /^[-=*#_~\u2500-\u257f]{3,}|[-=~\u2500-\u257f]{4,}$|^step \d+\s*[:.)-]/i;
const CANNED = /\b(?:delv(?:e|es|ing)|tapestry|game[- ]changer|paradigm shift|in conclusion|at the end of the day|here['\u2019]s the thing|let['\u2019]s dive in|it['\u2019]s worth noting)\b|\b(?:it['\u2019]s|this is) not (?:just |only )?[^.\n]{2,60}[,;] it['\u2019]s\b/i;

const lines = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

// non-blank lines in after that before does not have, as a multiset so moved lines are not new
export function addedLines(before, after) {
  const left = new Map();
  for (const l of lines(before)) left.set(l, (left.get(l) ?? 0) + 1);
  return lines(after).filter((l) => { const n = left.get(l); if (n) { left.set(l, n - 1); return false; } return true; });
}

function comment(line, ext) {
  const m = HASH.has(ext) ? line.match(/^#(.*)$/) : line.match(/^(?:\/\/(?![/!])|\/\*+|\*(?=[\s/]|$))(.*)$/);
  const text = m?.[1].replace(/\*\/$/, '').trim();
  return text === undefined || DIRECTIVE.test(text) ? null : text;
}

// -> [{ rule, fix }] with a stable rule name, so a repeat can be suppressed
export function styleProblems(file, before, after) {
  const ext = extname(file).toLowerCase(), out = [];
  if (SLASH.has(ext) || HASH.has(ext)) {
    const added = addedLines(before, after);
    const comments = added.map((l) => comment(l, ext)).filter((c) => c !== null);
    const banner = comments.find((c) => DECORATION.test(c));
    if (banner) out.push({ rule: 'local:banner', fix: `Remove banner and step comments, such as "${banner.slice(0, 50)}".` });
    if (comments.length >= MIN_COMMENTS && comments.length / added.length > MAX_SHARE) {
      out.push({ rule: 'local:comments', fix: `${comments.length} of ${added.length} added lines are comments. Keep only what the code cannot show.` });
    }
  }
  if (PROSE.has(ext) && !/^(?:license|changelog|lint-.*rules)/i.test(basename(file))) {
    // quoted and code text may show a pattern on purpose
    const prose = addedLines(before, after).map((l) => l.replace(/`[^`]*`|"[^"]*"|\u201c[^\u201d]*\u201d/g, ''));
    const dashes = prose.filter((l) => l.includes('\u2014')).length;
    if (dashes) out.push({ rule: 'local:dash', fix: `Replace the em dash in ${dashes} added line${dashes > 1 ? 's' : ''}.` });
    const canned = prose.map((l) => l.match(CANNED)?.[0]).find(Boolean);
    if (canned) out.push({ rule: 'local:canned', fix: `Rewrite the canned phrase "${canned}".` });
  }
  return out;
}

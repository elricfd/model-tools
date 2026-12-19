// mask before truncating so partial credentials never survive a size limit
const PEM = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const TOKEN = /\b(?:(?:sk-|ts_live_|ts_test_)[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{10,}|AIza[\w-]{20,}|xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;
const AUTH = /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9_+.\/~=-]{5,}/gi;
const URL_AUTH = /(\b[\w+.-]+:\/\/)[^\s\/@]+@/g;
const FIELD = /(\b(?:[\w-]*?(?:api[ _-]?key|password|passwd|secret|token|access[_-]?key(?:[_-]?id)?|private[ _-]?key)|pwd|authorization)["']?\s*(?::=|=>|[:=](?![=>]))\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`|[^\s,;)}\]]+)/gi;

export function redact(text) {
  return text.replace(PEM, '[REDACTED]').replace(URL_AUTH, '$1[REDACTED]@')
    .replace(AUTH, '$1[REDACTED]').replace(FIELD, (all, prefix) => {
      const value = all.slice(prefix.length);
      if (/^(?:process\.env\b|os\.environ\b|os\.getenv\b|\$[A-Za-z_{]|null$|undefined$|["']{2}$)/.test(value)) return all;
      return prefix + '[REDACTED]';
    }).replace(TOKEN, '[REDACTED]');
}

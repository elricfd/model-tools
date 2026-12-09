#!/bin/bash
# Cherry Studio (flatpak) setup: API providers through Cherry's own cherrystudio:// import link, jev as an MCP server.
#   bash cherry-studio/setup.sh                 -> every provider, then jev and council
#   bash cherry-studio/setup.sh openuncensored jev -> only the ones named (openuncensored crowllm batchwell gemini anthropic subq jev council)
#   bash cherry-studio/setup.sh --missing [names] -> keep everything Cherry already has without asking; only prompt for the rest
# Keys are read hidden and never written to disk or history; each one opens Cherry's import dialog: click Add.
# (A key is briefly visible in this machine's process list while xdg-open runs.)
set -euo pipefail
APP=com.cherry_ai.CherryStudio
JEV_DIR=$(cd "$(dirname "$0")/../jev-routing" && pwd)

# id|name|cherry type|base url|where the key comes from
PROVIDERS='openuncensored|OpenUncensored|openai|https://api.openuncensored.com/v1|openuncensored.com -> API keys (abliterated weights: ergo, 1017, kimi)
crowllm|CrowLLM|openai|https://crowllm.com/v1|crowllm.com dashboard
batchwell|Batchwell|openai|https://api.batchwell.ai/v1|batchwell.ai -> API keys
gemini|Gemini|gemini|https://generativelanguage.googleapis.com|aistudio.google.com/apikey
anthropic|Anthropic|anthropic|https://api.anthropic.com|platform.claude.com -> API keys (pay per token, not your Pro/Max plan)
subq|SubQ|openai|https://api.subq.ai/v1|console.subq.ai/api-keys'

DB=~/.var/app/$APP/config/CherryStudio/Data/cherrystudio.sqlite

# installed provider|jev <id> <url>: what Cherry already has, read-only; prints a label and exits 0 if found.
# Providers you added by hand get random ids, so match on base url too. Never prints the key itself.
installed() {
  [[ -f $DB ]] || return 1
  DB=$DB python3 -I - "$@" <<'PY'
import json, os, sqlite3, sys
kind, id_, url = sys.argv[1:4]
try:
    c = sqlite3.connect(f"file:{os.environ['DB']}?mode=ro", uri=True)
    if kind == 'mcp':  # id_ = server name, url = the script it runs
        hit = c.execute('select name from mcp_server where name = ? or args like ?', (id_, f'%{url}%')).fetchone()
        if hit:
            print(f'-\tMCP server {hit[0]}')
            sys.exit(0)
        sys.exit(1)
    for pid, preset, name, ep, keys, on in c.execute('select provider_id, preset_provider_id, name, endpoint_configs, api_keys, is_enabled from user_provider'):
        urls = [v.get('baseUrl', '').rstrip('/') for v in json.loads(ep or '{}').values()]
        if id_ in (pid, preset) or url.rstrip('/') in urls:
            n = sum(1 for k in json.loads(keys or '[]') if k.get('key') and k.get('isEnabled', True))
            if n:
                off = '' if on else ', but the provider is switched OFF: turn it on in Settings -> Model Provider'
                print(f'{pid}\t{name} ({n} key{"s" * (n > 1)}{off})')
                sys.exit(0)
except sqlite3.Error as e:
    print(f'  (could not read Cherry Studio data: {e}; assuming not installed)', file=sys.stderr)
sys.exit(1)
PY
}

# ask before replacing what is already there; default is to keep it.
# HAVE_ID = the existing provider's id, so a replacement merges into it instead of adding a duplicate
keep() {
  local have ans
  HAVE_ID=
  have=$(installed "$@") || return 1
  HAVE_ID=${have%%$'\t'*}
  [[ $MISSING ]] && { echo "  kept ${have#*$'\t'}"; return 0; }
  read -rp "  Cherry Studio already has ${have#*$'\t'}. Replace? [y/N] " ans
  [[ $ans == [yY]* ]] && return 1
  echo "  kept ${have#*$'\t'}"
}

provider() {
  local line id name type url where KEY DATA
  line=$(grep "^$1|" <<<"$PROVIDERS") || { echo "unknown provider $1" >&2; exit 1; }
  IFS='|' read -r id name type url where <<<"$line"
  keep provider "$id" "$url" && return 0
  read -rsp "$name key ($where; input hidden, Enter skips): " KEY; echo
  KEY=${KEY//[$'\r\n\t ']/}
  [[ -n $KEY ]] || { echo "  skipped $name"; return 0; }
  # same id as Cherry's built-in gemini/anthropic providers, so the key lands in those
  DATA=$(ID=${HAVE_ID:-$id} NAME=$name TYPE=$type URL=$url KEY=$KEY python3 -Ic 'import base64,json,os
e = os.environ
print(base64.b64encode(json.dumps({"id": e["ID"], "name": e["NAME"], "type": e["TYPE"], "baseUrl": e["URL"], "apiKey": e["KEY"]}).encode()).decode())')
  unset KEY
  # a second Cherry instance starts, hands the link to the running one and exits; its Chromium noise is not ours
  xdg-open "cherrystudio://providers/api-keys?v=1&data=$DATA" >/dev/null 2>&1
  read -rp "  Cherry Studio is showing an import dialog for '$name' (check behind this window): click Add, then press Enter here. "
  [[ -n $HAVE_ID ]] && return 0  # a replaced key can't be told apart from the old one here
  if installed provider "$id" "$url" >/dev/null; then echo "  saved $name"
  else echo "  $name has no key yet: Add wasn't clicked or the import failed. Rerun: bash $0 $id"; fi
}

# the sandbox sees only its own data; give it read-only access to jev-routing, where jev and council live
# (rerun after moving the checkout). Flatpak applies grants at sandbox start, so a running Cherry needs a restart.
grant() {
  flatpak override --user --show "$APP" 2>/dev/null | grep -qF "$JEV_DIR" && return 0
  flatpak override --user --filesystem="$JEV_DIR:ro" "$APP"
  echo "  $APP can now read $JEV_DIR (read-only). Undo: flatpak override --user --nofilesystem=\"$JEV_DIR\" $APP"
  if flatpak ps --columns=application 2>/dev/null | grep -qx "$APP"; then
    read -rp "  Quit Cherry Studio completely (tray icon too) and start it again, then press Enter. "
  fi
}

# paste_mcp <name> <json>: hand the user an MCP config for Cherry's Import from JSON
paste_mcp() {
  if command -v wl-copy >/dev/null; then
    wl-copy <<<"$2"; echo "  $1 MCP JSON is on the clipboard."
  else
    echo "$2"
  fi
  echo "  Cherry Studio -> Settings -> MCP: install Bun if it offers, then Add -> Import from JSON -> paste -> enable '$1'."
  read -rp "  Press Enter when done. "
  command -v wl-copy >/dev/null && wl-copy --clear || true
}

jev() {
  keep mcp jev decider.mjs && return 0
  grant
  local KEY=${TYPESAFE_API_KEY:-}
  [[ -n $KEY ]] || { read -rsp "TypeSafe (jev) key (input hidden): " KEY; echo; }
  [[ -n $KEY ]] || { echo "  no key; jev skipped"; return 0; }
  paste_mcp jev "$(DIR=$JEV_DIR KEY=$KEY python3 -Ic 'import json,os
print(json.dumps({"mcpServers": {"jev": {"name": "jev", "type": "stdio", "command": "bun",
  "args": [os.environ["DIR"] + "/decider.mjs", "jev"], "env": {"TYPESAFE_API_KEY": os.environ["KEY"]}}}}, indent=2))')"
}

# council needs no keys of its own: it reads the provider keys Cherry already has
council() {
  keep mcp council council.mjs && return 0
  grant
  paste_mcp council "$(DIR=$JEV_DIR python3 -Ic 'import json,os
print(json.dumps({"mcpServers": {"council": {"name": "council", "type": "stdio", "command": "bun",
  "args": [os.environ["DIR"] + "/council.mjs"], "timeout": 600, "longRunning": True}}}, indent=2))')"
  echo "  Then give an assistant or agent DeepSeek V4.1 as its model and the router prompt from cherry-studio/README.md."
}

MISSING=
[[ ${1:-} == --missing ]] && { MISSING=1; shift; }
[[ $# -gt 0 ]] || set -- openuncensored crowllm batchwell gemini anthropic subq jev council
for x in "$@"; do
  case $x in jev) jev ;; council) council ;; *) provider "$x" ;; esac
done
echo "Done. In each provider: Manage -> add the models listed in cherry-studio/README.md."

#!/bin/bash
# Cherry Studio (flatpak) setup: API providers through Cherry's own cherrystudio:// import link, jev as an MCP server.
#   bash cherry-studio/setup.sh                 -> every provider, then jev
#   bash cherry-studio/setup.sh crowllm jev     -> only the ones named (crowllm batchwell gemini anthropic jev)
# Keys are read hidden and never written to disk or history; each one opens Cherry's import dialog: click Add.
# (A key is briefly visible in this machine's process list while xdg-open runs.)
set -euo pipefail
APP=com.cherry_ai.CherryStudio
JEV_DIR=$(cd "$(dirname "$0")/../jev-routing" && pwd)

# id|name|cherry type|base url|where the key comes from
PROVIDERS='crowllm|CrowLLM|openai|https://crowllm.com/v1|crowllm.com dashboard
batchwell|Batchwell|openai|https://api.batchwell.ai/v1|batchwell.ai -> API keys
gemini|Gemini|gemini|https://generativelanguage.googleapis.com|aistudio.google.com/apikey
anthropic|Anthropic|anthropic|https://api.anthropic.com|platform.claude.com -> API keys (pay per token, not your Pro/Max plan)'

provider() {
  local line id name type url where KEY DATA
  line=$(grep "^$1|" <<<"$PROVIDERS") || { echo "unknown provider $1" >&2; exit 1; }
  IFS='|' read -r id name type url where <<<"$line"
  read -rsp "$name key ($where; input hidden, Enter skips): " KEY; echo
  KEY=${KEY//[$'\r\n\t ']/}
  [[ -n $KEY ]] || { echo "  skipped $name"; return 0; }
  # same id as Cherry's built-in gemini/anthropic providers, so the key lands in those
  DATA=$(ID=$id NAME=$name TYPE=$type URL=$url KEY=$KEY python3 -Ic 'import base64,json,os
e = os.environ
print(base64.b64encode(json.dumps({"id": e["ID"], "name": e["NAME"], "type": e["TYPE"], "baseUrl": e["URL"], "apiKey": e["KEY"]}).encode()).decode())')
  unset KEY
  xdg-open "cherrystudio://providers/api-keys?v=1&data=$DATA"
  read -rp "  Cherry Studio is showing '$name' ($url): click Add, then press Enter here. "
}

jev() {
  # the sandbox sees only ~/.cherrystudio; give it read-only access to jev-routing (rerun after moving the checkout)
  flatpak override --user --filesystem="$JEV_DIR:ro" "$APP"
  echo "  $APP can now read $JEV_DIR (read-only). Undo: flatpak override --user --nofilesystem=\"$JEV_DIR\" $APP"
  local KEY=${TYPESAFE_API_KEY:-}
  [[ -n $KEY ]] || { read -rsp "TypeSafe (jev) key (input hidden): " KEY; echo; }
  [[ -n $KEY ]] || { echo "  no key; jev skipped"; return 0; }
  local JSON
  JSON=$(DIR=$JEV_DIR KEY=$KEY python3 -Ic 'import json,os
print(json.dumps({"mcpServers": {"jev": {"name": "jev", "type": "stdio", "command": "bun",
  "args": [os.environ["DIR"] + "/decider.mjs", "jev"], "env": {"TYPESAFE_API_KEY": os.environ["KEY"]}}}}, indent=2))')
  if command -v wl-copy >/dev/null; then
    wl-copy <<<"$JSON"; echo "  jev MCP JSON (with your key) is on the clipboard."
  else
    echo "$JSON"
  fi
  echo "  Cherry Studio -> Settings -> MCP: install Bun if it offers, then Add -> Import from JSON -> paste -> enable 'jev'."
  read -rp "  Press Enter when done. "
  command -v wl-copy >/dev/null && wl-copy --clear || true
}

[[ $# -gt 0 ]] || set -- crowllm batchwell gemini anthropic jev
for x in "$@"; do
  if [[ $x == jev ]]; then jev; else provider "$x"; fi
done
echo "Done. In each provider: Manage -> add the models listed in cherry-studio/README.md."

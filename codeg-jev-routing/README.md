# model-tools.jev-routing

Codeg extension (`codeg >= 0.54.0`) that shows active Jev model routing in the status bar and a declarative panel (`workspace` and `page` placements, sidebar nav badge).

Watches `~/.local/state/jev/routing.jsonl` (written by `jev-routing/decider.mjs`, `council.mjs` and `jev.mjs`) and falls back to `~/.local/state/jev/usage.jsonl`. Requires no Codeg capabilities.

## Build, test and install

```sh
cd codeg-jev-routing
npm install
npm run build
npm test
"${CODEG_CLI:-codeg-cli}" extension validate dist
"${CODEG_CLI:-codeg-cli}" extension install "$(pwd)/dist"
```

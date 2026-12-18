# model-tools.jev-routing

Codeg extension (`codeg >= 0.54.0`) that shows active Jev model routing in the status bar and a declarative panel (`workspace` and `page` placements, sidebar nav badge).

Watches `~/.local/state/jev/routing.jsonl` (written by `jev-routing/decider.mjs`, `council.mjs` and `jev.mjs`) and falls back to `~/.local/state/jev/usage.jsonl`. Requires no Codeg capabilities. On activation, which happens each time Codeg opens, it also starts one `node update.mjs` check in the model-tools checkout it was built in (the path is baked into `dist/` by `build.mjs`); results go to `~/.model-tools-update.log`.

It also contributes one MCP server, `freefall`, to Claude Code sessions only: `mcp/freefall.js` starts the MCP server of the Freefall installed by `node setup.mjs --only freefall` (`python -I -B -m freefall.cli mcp` from the install's own Python) and hands it stdin and stdout. Keys Freefall needs (`TYPESAFE_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`) are read from the checkout's `.env` files into that process's environment when not already set; an OpenAI key is never added. Without Freefall, or on Linux, the server answers with no tools.

`node setup.mjs --only update` builds and installs it into a running Codeg and removes the old six-hourly update job.

## Build, test and install

```sh
cd codeg-jev-routing
npm install
npm run build
npm test
"${CODEG_CLI:-codeg-cli}" extension validate dist
"${CODEG_CLI:-codeg-cli}" extension install "$(pwd)/dist"
```

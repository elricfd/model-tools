# model-tools.jev-routing

Codeg extension (`codeg >= 0.54.0`) that shows active Jev model routing in the status bar and a declarative panel (`workspace` and `page` placements, sidebar nav badge).

Watches `~/.local/state/jev/routing.jsonl` (written by `jev-routing/decider.mjs`, `council.mjs` and `jev.mjs`) and falls back to `~/.local/state/jev/usage.jsonl`. On activation, which happens each time Codeg starts the extension, it also starts one `node update.mjs` check in the model-tools checkout it was built in (the path is baked into `dist/` by `build.mjs`); results go to `~/.model-tools-update.log`.

It also contributes one MCP server, `freefall`, to Claude Code sessions only: `mcp/freefall.js` starts the MCP server of the Freefall installed by `node setup.mjs --only freefall` (`python -I -B -m freefall.cli mcp` from the install's own Python) and hands it stdin and stdout. Keys Freefall needs (`TYPESAFE_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`) are read from the checkout's `.env` files into that process's environment when not already set; an OpenAI key is never added. Without Freefall, or on Linux, the server answers with no tools.

For every agent except Claude Code, which has these hooks in `~/.claude/settings.json`, it runs three of the checkout's hook scripts with the payload Claude Code would send them:

- `jev-routing/design.mjs` before each prompt (`prompt.before`); the note it prints reaches the agent as hidden context.
- `jev-routing/lint.mjs` when a turn ends, once for each file the turn edited, comparing the file with its last commit. A file outside a git repository is skipped, and so is an edit the agent committed during the turn.
- `jev-routing/gate.mjs` when a turn ends, on the same files.

What lint and the gate flag goes back to the agent as the next prompt, which you see in the conversation. The gate stops after three rounds, and lint shows each flag once per conversation. Codeg learns which files a turn edited from the agent's own tool reports, so an agent that reports no file paths gets the design note only. Delegated sessions are not checked.

Capabilities: `hooks:prompt`, `events:tool`, `events:turn`, `conversations:read`, `conversations:write` (to send the flags back) and `folders:read` (the folder the gate may run a `--selftest` in).

`node setup.mjs --only update` builds and installs it into a running Codeg, agreeing to those capabilities with `-y`, and removes the old six-hourly update job.

## Build, test and install

```sh
cd codeg-jev-routing
npm install
npm run build
npm test
"${CODEG_CLI:-codeg-cli}" extension validate dist
"${CODEG_CLI:-codeg-cli}" extension install "$(pwd)/dist"
```

# model-tools.jev-routing

Codeg extension (`codeg >= 0.54.0`) that shows active Jev model routing in the status bar and a declarative panel (`workspace` and `page` placements, sidebar nav badge).

Watches `~/.local/state/jev/routing.jsonl` (written by `jev-routing/decider.mjs`, `council.mjs` and `jev.mjs`) and falls back to `~/.local/state/jev/usage.jsonl`. On activation the extension runs `node update.mjs --startup` in the checkout recorded by `build.mjs`. Account discovery and hook scripts wait for that check. Codeg can display its window while the update runs. Results go to `~/.model-tools-update.log`.

Open the Jev Routing panel in a workspace and enter a task under **New routed chat**. **Automatic** uses the first available subscription agent in your Codeg order. Refresh connected accounts to pick a specific agent or API model. The subscription action asks Jev for the model when the agent is Codex and uses the agent's default when Jev is unavailable. For a metered API route, open a chat with the model preselected and confirm the actual model in the composer before you send.

It also contributes one MCP server, `freefall`, to Codex sessions only: `mcp/freefall.js` starts the MCP server of the Freefall installed by `node setup.mjs --only freefall` (`python -I -B -m freefall.cli mcp` from the install's own Python) and hands it stdin and stdout. Keys Freefall needs (`TYPESAFE_API_KEY`, `GEMINI_API_KEY`) are read from the checkout's `.env` files into that process's environment when not already set; an OpenAI key is never added. Without Freefall, or on Linux, the server answers with no tools.

For every agent except Codex, which has these hooks in `~/.codex/hooks.json`, it runs three of the checkout's hook scripts with the payload Codex would send them:

- `jev-routing/design.mjs` before each prompt (`prompt.before`); the note it prints reaches the agent as hidden context.
- `jev-routing/lint.mjs` when a turn ends, once for each file the turn edited, comparing the file with its last commit. A file outside a git repository is skipped, and so is an edit the agent committed during the turn.
- `jev-routing/gate.mjs` when a turn ends, on the same files.

What lint and the gate flag goes back to the agent as the next prompt, which you see in the conversation. The gate stops after three rounds, and lint shows each flag once per conversation. Codeg learns which files a turn edited from the agent's own tool reports, so an agent that reports no file paths gets the design note only. Delegated sessions are not checked.

Capabilities include `agents:read` to check Codeg's enabled agents and `conversations:write` to start routed chats and send check flags. The hooks also use `hooks:prompt`, `events:tool`, `events:turn`, `conversations:read` and `folders:read`.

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

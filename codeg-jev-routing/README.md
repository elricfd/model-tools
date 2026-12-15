# model-tools.jev-routing

Codeg extension (`codeg >= 0.54.0`) that shows active Jev model routing in the status bar and a declarative panel (`workspace` and `page` placements, sidebar nav badge).

Watches `~/.local/state/jev/routing.jsonl` (written by `jev-routing/decider.mjs`, `council.mjs` and `jev.mjs`) and falls back to `~/.local/state/jev/usage.jsonl`. Requires no Codeg capabilities. On activation, which happens each time Codeg opens, it also starts one `node update.mjs` check in the model-tools checkout it was built in (the path is baked into `dist/` by `build.mjs`); results go to `~/.model-tools-update.log`.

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

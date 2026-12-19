# Codex routing

| Task | Model | Effort |
|---|---|---|
| Search, summarize, rename or format | `gpt-6.2-sol` | low |
| Implement a specified change, fix a local bug or write tests | `gpt-6.2-sol` | medium |
| Design a system, debug across components or review security | `gpt-6.3-astra` | high |
| Run an unusually large migration or extended analysis | `gpt-6.3-astra` | xhigh |

## Existing installations

From the repository root, run `node setup.mjs --only codex,jev,mcp,codex-files,rules,routing`. Sign in with `codex login` if prompted. Set `CODEX_BIN` if the executable lives outside the usual locations. Restart existing sessions to load the updated MCP servers and instructions.

Close Codeg before running `node setup.mjs --only codeg-config`. Rebuild ScreenLive with `node setup.mjs --only screenlive`. Setup leaves existing credentials and personal instructions in place.

## Jev

Set `TYPESAFE_API_KEY` in `jev-routing/.env` for task classification. Preview one task with `jev --pick "task"` or a checklist with `jev --tasks tasks.txt`. Mark finished lines with `[x]`.

Use `jev "task"` to start an interactive Codex session. Run a checklist with `jev --run tasks.txt`. Each step resumes the first Codex thread by ID and sets its own model and effort. Add `--fresh` for independent sessions. If the classifier is unavailable, single tasks default to Sol medium and checklist execution stops before the first task.

## Council

Council calls the OpenAI API directly. Set `OPENAI_API_KEY` in the environment or in `jev-routing/.env` to enable `sol` at medium effort and `astra` at high effort. Use `sol-low` or `astra-xhigh` for the other two effort levels. All four aliases accept images. Codex CLI sign-in and API billing are separate.

Run `node jev-routing/doctor.mjs` to check provider configuration. Adding `--live=sol,astra` makes billable requests. The [December measurements](measurements-2026-12.md) describe the previous setup and its retired models.

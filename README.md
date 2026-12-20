# model-tools

Routing, local inference, and cross-platform workstation setup for one operator. Nothing is redistributed and no key material is published. See [routing](jev-routing/ROUTING.md) for model choices and historical measurements.

| Path | What it is |
|---|---|
| `install-gui.mjs` | GUI installer (app window or browser tab) for API keys, setup, logins and Codeg. |
| `setup.mjs` | Idempotent Windows/macOS/Linux setup for agents, MCPs, rules, hooks and Codeg. |
| `keys.mjs` | Masked key entry and Bitwarden secure-note `export` / `import`. |
| `update.mjs` | Verified self-update on Codeg launch (`--install` for 6-hourly checks). |
| `jev-routing/` | `jev`, `council` MCP router, `decider.mjs` (`jev_decide`, `jev_check`), lint/design/guard/gate hooks, probes. |
| `codeg-jev-routing/` | Codeg extension: live Jev routing, launch updates, Freefall MCP, hooks for other agents. |
| `codex-pressure/` | `$pressure-test` for Codex (independent agents, blind judge). |
| `sci-hub-mcp-server/` | Paper full-text MCP server (OpenAlex first, Jev-gated Sci-Hub fallback). |
| `screenlive/` | Rust app: Gemini watches the screen, Codex runs approved tasks. |
| `local-llm/` | Vulkan llama.cpp build, Qwen4-35B-A3B unit. |

## Install

New machine (installs prerequisites, clones to `~/Documents/Github/model-tools`, opens the GUI):

macOS or Fedora:

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh
```

Terminal mode (`setup.mjs` flags also work after `--`):

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh -s -- --cli
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1 | iex
```

Existing checkout (Node 22.5+):

- `node install-gui.mjs`: GUI installer.
- `node setup.mjs [--dry-run] [--only a,b] [--skip a,b]`: CLI setup (`freefall` is opt-in).
- `node keys.mjs enter | export | import [--replace] [-]`

Notes:

- Manual: Gmail/Calendar sign-in, `screenpipe record`, macOS grants (Accessibility, Screen Recording, Microphone), Codeg Appearance background; close Codeg for DB updates.
- Design (`--only design`): fetches pinned [taste-skill](https://github.com/Leonxlnx/taste-skill) for `design.mjs` (triggers `jev_check` [anti-slop](https://github.com/miqdadbadjuber/anti-slop) on UI/copy prompts).
- [Freefall](https://github.com/walidboulanouar/freefall) (`--only freefall`): unsigned v0.3.0 + Codeg Codex MCP (macOS arm64, Windows x64; Linux has no MCP); sends screen frames to planner and TypeSafe.
- Gmail in Antigravity (`--only agent-mcp`): in Google Cloud enable Gmail + Gmail MCP APIs (`gmail.readonly`, `gmail.compose`, `gmail.modify`), create an AI-agent Web OAuth client (redirect `https://antigravity.google/oauth-callback`), put its ID/secret in `jev-routing/.env` (not synced by `keys.mjs`), rerun.

## Routing

Run `codex login` once. Use `jev --pick "task"` to preview the model and effort, or `jev "task"` to start Codex. Jev uses Sol low for mechanical work, Sol medium for everyday engineering, Astra high for difficult work and Astra xhigh for extreme cases.

Council uses your ChatGPT subscription through `codex login` for all four Sol and Astra aliases. See [routing and migration](jev-routing/ROUTING.md).

| lane | models | role |
|---|---|---|
| plain work | `qwen` (local, $0) | routine edits, renames, screenshots |
| Gemini tier | `hyd`, `hydr` (`gemini-3-flash`, `gemini-4-hydrogen-high`, Antigravity AI Pro relay, optional `ANTIGRAVITY_RELAY_KEY`) | vision, explanation, stance work |
| ChatGPT via Codex | `sol-low`, `sol` (medium), `astra` (high), `astra-xhigh` | coding, reasoning and vision |
| abliterated tier | `abl`, `qwen4u`, `kimi`, `ergo`, `ds41` | private corpus and refusal fallback |

## Checks

```sh
for f in jev-routing/jev.mjs jev-routing/lint.mjs jev-routing/design.mjs jev-routing/agent-guard.mjs jev-routing/gate.mjs jev-routing/council.mjs jev-routing/usage.mjs jev-routing/doctor.mjs jev-routing/providers.mjs codex-pressure/pressure-test/pt.mjs setup.mjs keys.mjs install-gui.mjs update.mjs; do
  node "$f" --selftest
done
```

`update.mjs` runs all selftests in a temp worktree before fast-forwarding, then refreshes `codex-files`, `rules`, `permissions`, `routing`, `opencode`, and `codeg-hub`.

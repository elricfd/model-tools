# model-tools

Routing, local inference, and cross-platform workstation setup for one operator. Nothing is redistributed and no key material is published. Measurements live in `jev-routing/ROUTING.md`.

| Path | What it is |
|---|---|
| `install-gui.mjs` | Installer in a frameless window (`installer-window/`, Electron fetched on first run; else a Chrome, Edge or Brave app window, else a browser tab): paste API keys, run setup, sign in to GitHub / Claude Code / Antigravity / OpenCode, and connect logins to Codeg. |
| `setup.mjs` | Idempotent Windows/macOS/Linux setup (Claude Code, Codeg + agents/MCPs/rules/hooks/permissions/hub, screenpipe, sci-hub, ScreenLive). |
| `keys.mjs` | Masked key entry and Bitwarden secure-note `export` / `import`. |
| `update.mjs` | Verified self-update on Codeg launch (`--install` for headless 6-hourly checks). |
| `jev-routing/` | `jev`, `council` MCP router, `decider.mjs` (`jev_decide`, `jev_check`), code/writing/design lint + guard/stop-gate hooks, `design.mjs` (design-skill hook), probes. |
| `codeg-jev-routing/` | Codeg extension showing live Jev routing, triggering `update.mjs` on launch, giving Claude Code the installed Freefall's MCP server and running the design, lint and stop-gate hooks for Antigravity, OpenCode and Codeg's other agents. |
| `claude-pressure/` | `/pressure-test` for Claude Code: neutralised decision, independent agents, blind judge. |
| `sci-hub-mcp-server/` | Paper full-text MCP server gated by `jev_decide` (OpenAlex first, Sci-Hub fallback). |
| `screenlive/` | Small Rust app: Gemini watches the screen live, Claude Code runs approved tasks. |
| `local-llm/` | Vulkan llama.cpp build, local Qwen4-35B-A3B unit, and Claude Max relay unit. |

## Install

On a new machine, one command installs missing prerequisites, clones into `~/Documents/Github/model-tools` and opens the GUI installer. Each block holds the command alone, so it pastes cleanly into zsh, which by default does not treat `#` as a comment.

macOS or Fedora:

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh
```

Terminal mode instead of the GUI (any `setup.mjs` arguments also select it):

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh -s -- --cli
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1 | iex
```

In an existing checkout (requires Node 22.5+):

- `node install-gui.mjs`: GUI, paste keys, run setup, sign in and connect Codeg.
- `node setup.mjs [--dry-run] [--only a,b] [--skip a,b]`: CLI setup (`--only desktop` adds Claude Desktop MCPs, `--only freefall` installs Freefall).
- `node keys.mjs enter | export | import [--replace] [-]`

Still manual: Gmail/Calendar sign-in, starting `screenpipe record`, and macOS Accessibility / Screen Recording / Microphone grants. Close Codeg once when `codeg-config` needs DB updates; it runs the `codeg-server` of the release that last opened Codeg's database, so after Codeg updates itself past the releases pinned in `CODEG` and `CODEG_OLD` in `setup.mjs`, pin the new one there. `codeg-config` copies the workspace background image, and Codeg shows it once you switch it on under Settings > Appearance (Codeg keeps appearance in its own window, out of setup's reach).

`jev-routing/design.mjs` runs on each prompt and asks Jev six yes/no questions about the prompt text. On a yes above 0.7 it tells the session to call `jev_check` for the [anti-slop](https://github.com/miqdadbadjuber/anti-slop) brief, and for whole-site or copy work it also names the [taste-skill](https://github.com/Leonxlnx/taste-skill) `SKILL.md` files to read; a Jev failure adds nothing. The `design` step fetches taste-skill at a pinned commit, `skills/` only, into `~/.local/share/jev/design-skills`, a folder no agent scans. `update.mjs` does not download, so a machine gets it, or a moved pin, from `node setup.mjs --only design`. To move the pin, audit the new commit's `skills/`, change the hash in `DESIGN` in `setup.mjs` and rerun the step.

The `freefall` step runs only with `--only freefall`. It downloads [Freefall](https://github.com/walidboulanouar/freefall) v0.3.0 (voice and screen agent; unsigned preview build), checks the file against the SHA-256 pinned in `setup.mjs`, installs it (Windows asks to allow changes: the MSI installs for all users; macOS needs Apple silicon; Linux gets `~/.local/bin/freefall`) and, when `~/.config/freefall/config.toml` is absent, writes one with a Gemini or Anthropic planner and `decider = "jev"`. Each risk check then sends the current screen frame to api.typesafe.ai, and the planner receives screen frames even in dry-run. In Codeg, Claude Code sessions get the installed brain's MCP server (`freefall_observe`, `freefall_act`, ...) through `codeg-jev-routing`; Codeg asks for consent again after that extension update. Linux has no MCP entry point in the AppImage.

Gmail in Antigravity: `agent-mcp` adds Google's Gmail MCP server (`https://gmailmcp.googleapis.com/mcp/v1self`, the variant without send, reply and forward) to `~/.gemini/config/mcp_config.json` once `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET` are set in `jev-routing/.env`. Make them once in Google Cloud: enable the Gmail API and the Gmail MCP API, set the consent screen scopes `gmail.readonly`, `gmail.compose` and `gmail.modify`, then create an OAuth client of type Web application with "Use this client for an AI-powered agent" ticked and the redirect URI `https://antigravity.google/oauth-callback`. Then `node setup.mjs --only agent-mcp`, restart Antigravity and sign in when it asks. An existing `gmail` entry is never rewritten, and `keys.mjs` does not carry these two values between computers. Claude Code uses the claude.ai Gmail connector.

## Routing

Claude 5.x drops some binary/mutation wording with `stop_reason: refusal`; `council` prepends a standing line from `stances.mjs` and falls back down the chain.

| lane | models | role |
|---|---|---|
| plain work | `qwen` (local, $0) | routine edits, renames, screenshots |
| Claude tier | `opus`, `sonnet`, `fable` (Max relay, then Anthropic API) | protocol and binary reasoning |
| OpenAI tier | `astra` (`gpt-6.3-astra`, optional `OPENAI_API_KEY`) | frontier reasoning, coding, vision |
| abliterated tier | `abl`, `qwen4u`, `kimi`, `ergo`, `ds41` | private corpus and refusal fallback |

## Checks

```sh
for f in jev-routing/jev.mjs jev-routing/lint.mjs jev-routing/design.mjs jev-routing/agent-guard.mjs jev-routing/gate.mjs jev-routing/council.mjs jev-routing/usage.mjs jev-routing/doctor.mjs jev-routing/providers.mjs jev-routing/claude-max-relay.mjs claude-pressure/claude/pressure-test/pt.mjs setup.mjs keys.mjs install-gui.mjs update.mjs; do
  node "$f" --selftest
done
```

`update.mjs` runs all selftests in a temp worktree before fast-forwarding, then refreshes `claude-files`, `rules`, `permissions`, `routing`, `opencode` (live OpenUncensored models), and `codeg-hub`.

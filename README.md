# model-tools

Routing, local inference and workstation setup for one operator on one machine. Nothing is redistributed and no key material is published. Measured dates live in `jev-routing/ROUTING.md`.

| Path | What it is |
|---|---|
| `jev-routing/` | `jev` (CLI tier picker), `council` (MCP router), `stances.mjs`, `decider.mjs` (`jev_decide`), `lint.mjs` (semantic lint hook), `agent-guard.mjs` and `gate.mjs` (routing and stop-gate hooks), relays and probes. See `ROUTING.md`. |
| `codeg-jev-routing/` | Codeg extension (`model-tools.jev-routing`): status bar and panel showing live Jev routing, fallback hops, and decisions. |
| `claude-pressure/` | `/pressure-test` for Claude Code: neutralised decision, three independent agents plus local skeptic, blind judge. |
| `local-llm/` | Vulkan llama.cpp build, stock Qwen4-35B-A3B unit on 10560 and Max relay unit (swapped on one GPU, never co-resident). |
| `sci-hub-mcp-server/` | Paper full-text MCP server gated by `jev_decide`: free legal copy via OpenAlex first, Sci-Hub only as fallback. |
| `screenlive/` | Small Rust app: Gemini watches the screen live, Claude Code executes approved tasks. |
| `setup.mjs` | Idempotent Windows/macOS/Linux setup. |
| `keys.mjs` | Transfers API keys between machines via a Bitwarden secure note. |
| `update.mjs` | Verified self-update each time Codeg opens (fetch, selftest in temp worktree, fast-forward), then `setup.mjs --only claude-files,rules,routing,codeg-hub` to refresh the home copies and the hub connection. |

## Setup

One line, run in a terminal on the new machine. `install.sh` (macOS, Fedora) and `install.ps1` (Windows) install whatever is missing (Homebrew on macOS, git, Node 22.5+, GitHub CLI, Python 3.10+, tmux, Rust, the ScreenLive build packages on Fedora, the C++ build tools on Windows), clone this repo into `~/Documents/Github/model-tools` (`MODEL_TOOLS_DIR` overrides; the repo is private, so the GitHub CLI signs in through the browser), ask for each API key, run `node setup.mjs`, then sign in Claude Code. sudo (macOS: only for a Homebrew install) and Windows' allow-changes prompts appear along the way.

```sh
curl -fsSL <install.sh URL> | sh                     # macOS, Fedora
curl -fsSL <install.sh URL> | sh -s -- --dry-run     # arguments go to setup.mjs
```

```powershell
irm <install.ps1 URL> | iex                          # Windows PowerShell
```

Keys are pasted one at a time and show as `*`, with the character count after Enter; Enter alone skips a key or keeps the one already set. `node keys.mjs enter` asks again later.

By hand, with git and Node 22.5+ already there:

```sh
git clone <this repo> && cd model-tools
node keys.mjs enter
node setup.mjs --dry-run
node setup.mjs
```

Safe to rerun. Flags: `--only a,b`, `--skip a,b`, `--only desktop` (adds `jev` and `council` to Claude Desktop).

Core steps install Claude Code, `jev`, `.env` templates (if absent), `screenpipe` 0.4.60 + MCP (telemetry off), sci-hub venv, Codeg 0.54.0, tmux (Homebrew on macOS, `sudo -n dnf` on Fedora, skipped on Windows), ScreenLive, `/pressure-test` files in `~/.claude`, and Claude Code user MCPs (`jev`, `council`, `scihub`, `screenpipe`).

Agent steps:
- `codeg-config`: runs checksum-verified `codeg-server` on Codeg's data dir (close Codeg first) to install/enable Claude Code, Antigravity (Turbo / `--dangerously-skip-permissions`) and OpenCode, order Claude Code/Antigravity/Gemini/OpenCode at the top, enable computer-use/screen sharing, built-in browser (read/drive + JS eval), automations, to-do tasks, multi-agent collaboration and workspace background (`codeg-background.jpg`), and switch off other agents on a fresh DB.
- `rules`: removes the `ponytail` plugin once `~/.claude/CLAUDE.md` has the Code section that replaced it, writes `~/.claude/rules/voice.md`, and syncs the shared rules block (`<!-- model-tools:start/end -->`, including Connectors/Sci-Hub rules and minor-task routing guards) in `~/.gemini/GEMINI.md` and OpenCode's `AGENTS.md`.
- `agent-mcp`: registers `jev`, `council`, `pubmed` and `scihub` (when venv ready) in `~/.gemini/config/mcp_config.json` and OpenCode's config.
- `opencode`: configures the OpenUncensored provider (`deepseek-v4.1-flash-1214-uncensored`, `kimi-k3.1-pro-uncensored`, `ergo-uncensored`) using `OPENUNCENSORED_API_KEY` or git-ignored `jev-routing/openuncensored.key`.
- `permissions`: sets default auto-bypass permissions without overwriting existing choices (`--skip permissions` to opt out): `~/.claude/settings.json` (`bypassPermissions` + `skipDangerousModePermissionPrompt`), `~/.gemini/antigravity-cli/settings.json` (`toolPermission` and `artifactReviewPolicy`: `always-proceed`), and OpenCode's config (`[{"action":"*","resource":"*","effect":"allow"}]`).
- `routing`: fills Claude Code session defaults where absent (`--skip routing` to opt out): `advisorModel: opus`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000`, claude.ai plugin and skill sync off, a `deniedMcpServers` list for the connectors `CLAUDE.md` does not name, and `skillOverrides` listing five command-only built-in skills by name only. It also adds the semantic lint hook: after an Edit or Write that adds more than 15 lines of code, `jev-routing/lint.mjs` asks Jev one yes/no question per line of `jev-routing/lint-rules.txt` and returns rules above 0.7 to Claude, each (file, rule) once per session; a Jev failure lets the edit stand. Results go to `~/.local/state/jev/routing.jsonl` as `kind: "lint"`; `node jev-routing/lint.mjs --report` sums them up. Two more hooks hold rules that `CLAUDE.md` only states. `jev-routing/agent-guard.mjs` refuses an Agent call without `model` and `effort` (a fork is exempt) and a `jev_decide` call from inside a subagent. `jev-routing/gate.mjs` notes each `.mjs` or `.cjs` file a session edits and checks them when Claude stops: `node --check`, then the file's own `--selftest` when it has one and lies inside the session folder. A failure sends Claude back with the output, three rounds at most, after which it finishes with a warning. A settings file that already has hooks gains the missing ones, matched by command. The advisor needs feature-flag fetching, so the step reports `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or `DISABLE_TELEMETRY` when it finds one and leaves it in place.
- `codeg-hub`: one Codeg holds every chat. On the Fedora desktop (the hub) it sets Codeg's Web Service to `127.0.0.1:3080` with auto-start, publishes it on the tailnet with `tailscale serve`, starts Codeg at login, and makes `CODEG_HUB_API_KEY` in `jev-routing/.env`. On the other machines, after `node keys.mjs import`, it adds the hub as a remote workspace (status bar menu > Open remote workspace). The hub is offline while that PC runs Windows.
- `update`: builds the `codeg-jev-routing` extension and installs it into Codeg, opening Codeg first if it is closed (`codeg-config` before it needs Codeg closed); each time Codeg opens, the extension starts one `update.mjs` check. Then removes the old six-hourly job if present. Without Codeg, `node update.mjs --install` schedules the check instead.

Manual steps (the one-line install covers the first two): API keys (`node keys.mjs enter`, `node keys.mjs import` or `.env`), `claude auth login`, Gmail/Calendar sign-in, starting `screenpipe record`, and macOS Accessibility / Screen Recording / Microphone grants.

### Moving API keys

1. Source machine: `node keys.mjs export`, paste into a Bitwarden secure note (`model-tools keys`), press Enter to clear clipboard.
2. Target machine (after `node setup.mjs`): copy the note, run `node keys.mjs import` (`--replace` to overwrite existing keys; `node keys.mjs import -` over ssh), then restart Codeg and ScreenLive.

## Routing

Claude 5.x drops some binary/mutation wording with `stop_reason: refusal` and 0 output tokens. The router prepends one standing line from `stances.mjs`, keeps asks small, and falls back to open-weight routes when dropped.

| lane | models | role |
|---|---|---|
| plain work | `qwen` (local, $0, 0.5-1.1 s) | routine edits, renames, screenshots |
| Claude tier | `opus`, `sonnet`, `fable` (Max relay, then `api.anthropic.com`) | protocol and binary reasoning |
| OpenAI tier | `astra` (`gpt-6.3-astra` on `api.openai.com`, optional `OPENAI_API_KEY`) | frontier reasoning, coding, vision |
| abliterated tier | `abl` (local 14B, 54 tok/s), `qwen4u` (local 35B, 40.6 tok/s), `neon`, `kimi`, `ergo`, `ds41` | private corpus (`abl` first) and Claude-refusal fallback (`neon` ~4 s, `kimi`, `ergo`/`ds41`) |

## Checks

```sh
node jev-routing/council.mjs --selftest
node jev-routing/doctor.mjs --selftest
node jev-routing/jev.mjs --selftest
node jev-routing/lint.mjs --selftest
node jev-routing/agent-guard.mjs --selftest
node jev-routing/gate.mjs --selftest
node claude-pressure/claude/pressure-test/pt.mjs --selftest
node setup.mjs --selftest
```

`update.mjs` runs all selftests in a temp worktree before fast-forwarding. After a check that ends up to date or updated it runs the `claude-files`, `rules`, `routing` and `codeg-hub` steps, which write text and JSON only; installs and downloads stay with `node setup.mjs`.

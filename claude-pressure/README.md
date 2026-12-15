# claude-pressure

`/pressure-test` for Claude Code, plus the Jev model router it relies on. These are the source; the live files are where the table says, and `node ../setup.mjs --only claude-files` refreshes the three under `~/.claude/` (a live copy with local edits is kept beside the new one as a dated `.bak`).

| Repo path | Live location | What it is |
|---|---|---|
| `claude/commands/pressure-test.md` | `~/.claude/commands/` | The `/pressure-test` command: neutralize, three independent agents, then a blind judge |
| `claude/pressure-test/pt.mjs` | `~/.claude/pressure-test/` | Helper: `judge` (blind check), `--selftest` |
| `claude/CLAUDE.md` | `~/.claude/CLAUDE.md` | Global rules: Jev, model routing, agreement bias |
| `../jev-routing/decider.mjs` | `~/.config/decider/` | MCP stdio server for `jev_decide` (TypeSafe API, key in `TYPESAFE_API_KEY`) |
| `../jev-routing/jev.mjs` | `~/.config/decider/` | `jev "task"` picks haiku/sonnet/opus/fable and starts Claude Code; runs on macOS and Windows |
| `../setup.mjs`, `../jev-routing/add-desktop.mjs` | `~/.claude/`, Claude Desktop config | `node ../setup.mjs` sets up all of this on Windows, macOS and Linux; `--only desktop` runs `add-desktop.mjs` (jev and council for Claude Desktop) |
| `claude/CLAUDE.md` (Jev, Agreement bias) and `../jev-routing/stances.mjs` (`VOICE`) | `~/.claude/rules/voice.md`; `~/.gemini/GEMINI.md` and OpenCode's `AGENTS.md`, inside the `model-tools` block | `node ../setup.mjs --only rules` writes them for Antigravity and OpenCode too; no second copy in the repo |
| `pressure-test-handoff.md` | | The spec, updated to what was built |

Checks: `node claude/pressure-test/pt.mjs --selftest` and `node ../jev-routing/jev.mjs --selftest`.

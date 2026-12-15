# claude-pressure

`/pressure-test` for Claude Code, plus the Jev model router it relies on. These are copies; the live files are where the table says.

| Repo path | Live location | What it is |
|---|---|---|
| `claude/commands/pressure-test.md` | `~/.claude/commands/` | The `/pressure-test` command: neutralize, three independent agents plus a qwen skeptic, then a blind judge |
| `claude/pressure-test/pt.mjs` | `~/.claude/pressure-test/` | Helper: `qwen`, `judge` (blind check), `--selftest` |
| `claude/CLAUDE.md` | `~/.claude/CLAUDE.md` | Global rules: Jev, model routing, agreement bias |
| `../jev-routing/decider.mjs` | `~/.config/decider/` | MCP stdio server for `jev_decide` (TypeSafe API, key in `TYPESAFE_API_KEY`) |
| `../jev-routing/jev.mjs` | `~/.config/decider/` | `jev "task"` picks haiku/sonnet/opus/fable and starts Claude Code; runs on macOS and Windows |
| `../setup.mjs`, `../jev-routing/add-desktop.mjs` | `~/.claude/`, Claude Desktop config | `node ../setup.mjs` sets up all of this on Windows, macOS and Linux; `--only desktop` runs `add-desktop.mjs` (jev and council for Claude Desktop) |
| `claude/CLAUDE.md` (Jev, Agreement bias) and `../jev-routing/stances.mjs` (`VOICE`) | `~/.claude/rules/voice.md`; `~/.gemini/GEMINI.md` and OpenCode's `AGENTS.md`, inside the `model-tools` block | `node ../setup.mjs --only rules` writes them for Antigravity and OpenCode too; no second copy in the repo |
| `pressure-test-handoff.md` | | The spec, updated to what was built |

The local skeptic model is `hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:RVN-IQ4_XS` on Ollama (`127.0.0.1:11434`). If Ollama is down, `/pressure-test` runs without it.

Checks: `node claude/pressure-test/pt.mjs --selftest` and `node ../jev-routing/jev.mjs --selftest`.

# claude-pressure

`/pressure-test` for Claude Code, plus the Jev model router it relies on. `node ../install.mjs` (or `../setup.ps1` on Windows) puts the `~/.claude` copies in place and points jev at this checkout.

| Repo path | Live location | What it is |
|---|---|---|
| `claude/commands/pressure-test.md` | `~/.claude/commands/` | The `/pressure-test` command: neutralize, three independent agents plus a qwen skeptic, then a blind judge |
| `claude/pressure-test/pt.mjs` | `~/.claude/pressure-test/` | Helper: `qwen`, `judge` (blind check), `--selftest` |
| `claude/CLAUDE.md` | `~/.claude/CLAUDE.md` | Global rules: Jev, model routing, agreement bias |
| `../jev-routing/decider.mjs` | run from the checkout | MCP stdio server for `jev_decide` (TypeSafe API, key in `TYPESAFE_API_KEY`) |
| `../jev-routing/jev.mjs` | run from the checkout | `jev "task"` picks haiku/sonnet/opus/fable and starts Claude Code; runs on macOS and Windows |
| `pressure-test-handoff.md` | | The original spec |

The local skeptic model is `hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:RVN-IQ4_XS` on Ollama (`127.0.0.1:11434`). If Ollama is down, `/pressure-test` runs without it.

Checks: `node ../check.mjs`.

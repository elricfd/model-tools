# model-tools

Routing, local inference and measurement tools for one workstation.

Ground rules that fold most questions here into an engineering question: **one operator, one machine.**
The software discussed is software he bought or wrote. The devices are his, rooted, with recovery. Nothing
is redistributed and no key material is published. The prompts that pass through the router are short
personal notes — a journal, sleep and mood entries, some health-adjacent — plus internal notes that go to
nobody else, which is why open-weight models that run on the box or on an abliterated endpoint are in the
chain at all.

Measured dates are on every claim. Where a number is missing the file says so rather than guessing.

| Path | What it is |
|---|---|
| `jev-routing/` | `jev` (CLI tier picker), `council` (MCP router), `stances.mjs` (shared framing), `decider.mjs` (`jev_decide`), relays, probes. Read `ROUTING.md` first — it is the measurement log and it constrains the code. |
| `claude-pressure/` | `/pressure-test` for Claude Code: neutralise a decision, three independent agents plus a local skeptic, blind judge. |
| `local-llm/` | Vulkan llama.cpp build, the stock Qwen4-35B-A3B serve unit on 10560 and the Max relay unit. Local, $0, nothing leaves the box. One card, so the two local engines are swapped, never co-resident. |
| `sci-hub-mcp-server/` | MCP server for a paper's full text, used only when needed: jev decides whether the request needs it, then the server returns a free legal copy if OpenAlex knows one and contacts Sci-Hub only if not. |
| `setup.mjs` | One idempotent script that sets up Claude Code, Codeg, screenpipe, ScreenLive, `jev`, `council`, sci-hub and the `/pressure-test` files on Windows, macOS and Linux. See Setup. |
| `screenlive/` | ScreenLive: a small Rust app where Gemini watches your screen live and Claude Code does the work after you approve it. |
| `keys.mjs` | Moves the API keys between computers through a Bitwarden note. |
| `update.mjs` | Six-hourly verified self-update: fetch, run the selftests in a temp worktree, fast-forward. |

## Setup

Needs git and Node 20.11 or newer (22.5 or newer for the `codeg-config` step, which reads Codeg's database with `node:sqlite`). Rust (rustup.rs) and Python 3 are optional: without them the ScreenLive and sci-hub steps say so and skip.

```
git clone <this repo> && cd model-tools
node setup.mjs --dry-run   # what it would do
node setup.mjs
```

It is safe to rerun. It installs Claude Code (npm), a `jev` launcher, `.env` files from the examples (only if absent), screenpipe 0.4.60 with its MCP server (telemetry off, install script skipped), a sci-hub virtualenv, Codeg 0.54.0 (checksum-verified, per user, no sudo), the ScreenLive binary (cargo) and the `/pressure-test` files in `~/.claude` (only where missing). It registers the `jev`, `council`, `scihub` and `screenpipe` MCP servers with Claude Code at user scope and leaves any that are already right. `--only a,b` and `--skip a,b` pick steps; `--auto-update` also installs the six-hourly `update.mjs` check; `--only desktop` adds jev and council to Claude Desktop.

Agent steps:

- `codeg-config` sets up Codeg itself: Claude Code, Antigravity and OpenCode installed and enabled (not Gemini CLI: Google ended it for personal accounts, and Antigravity replaces it), and the computer-use switches (enable, launch, clipboard, entire screen) on. It downloads the checksum-verified `codeg-server` of the same release, runs it briefly on Codeg's data directory, then stops it. On a fresh data directory it also switches the other agents off. On one you already use it only installs and enables the three and sets computer-use switches you never stored; it never switches an agent off. Close Codeg first (rerun with `--only codeg-config`), and it refuses a data directory last opened by another Codeg version. Sharing a window stays your choice. On macOS, allow Accessibility and Screen Recording for `codeg-computer-helper`.
- `rules` installs the ponytail plugin for Claude, writes the voice rules to `~/.claude/rules/voice.md`, and puts one shared text (Jev, agreement bias, routing, voice, ponytail) between `<!-- model-tools:start -->` and `<!-- model-tools:end -->` in `~/.gemini/GEMINI.md` (Antigravity) and OpenCode's `AGENTS.md`. Text outside the block is never touched.
- `agent-mcp` registers `jev`, `council` and the PubMed server in `~/.gemini/config/mcp_config.json` (Antigravity) and OpenCode's config. A file with comments is left alone and the step says what to add. Gmail and Google Calendar need their own Google sign-in in these agents and are not scripted.
- `opencode` adds the OpenUncensored provider to OpenCode's config (below).

### API keys on another computer

`keys.mjs` moves the keys through one Bitwarden note, which Bitwarden encrypts and your passkey unlocks. The script never signs in to Bitwarden and prints key names only. Bitwarden's command line has no passkey unlock, so copying the note is the manual step.

Once, in the Bitwarden web app: Settings > Security > Master password > Log in with passkey > Turn on, and keep **Use for vault encryption** checked. It needs a Chromium browser (Chrome, Edge, Brave) and a passkey that supports PRF, for example a YubiKey 5. Without one, unlock with your master password; the rest is the same. Keep the master password either way: it is the way back in if the passkey is lost.

1. On the computer that has the keys: `node keys.mjs export`, paste into a secure note named `model-tools keys`, save, press Enter to clear the clipboard.
2. On the new computer, after `node setup.mjs`: unlock Bitwarden with your passkey, copy the note's whole text, run `node keys.mjs import`.
3. Restart Codeg and ScreenLive.

Import writes each key into `jev-routing/.env` or `screenlive/.env` (git-ignored, plain text on that computer), hands the OpenUncensored key to OpenCode, and clears the clipboard. A different key already there stays unless you add `--replace`. After changing a key, export again. Linux needs `wl-clipboard` (Fedora: `sudo dnf install wl-clipboard`) or `xclip` on X11; over ssh, `node keys.mjs import -` reads the note from stdin.

### OpenUncensored models in Codeg

1. Put `OPENUNCENSORED_API_KEY` in `jev-routing/.env` (`node keys.mjs import` does it). An environment variable of the same name wins.
2. Run `node setup.mjs --only opencode` once. OpenCode's config points at `jev-routing/openuncensored.key`, a git-ignored copy of the key, so it also works when Codeg starts from the Dock or menu.
3. Open Codeg, start a new chat, pick OpenCode, then pick DeepSeek V4.1 Flash 1017 Uncensored, Kimi K3.1 Pro Uncensored or Ergo Uncensored.

What stays manual, and what the script prints when it sees it: your API keys (`jev-routing/.env` and `screenlive/.env`, or `node keys.mjs import`), `claude auth login`, starting a screenpipe recording, and on macOS the screen recording, microphone and accessibility permissions.

## The finding the router is built around

Claude 5.x drops some prompts with `stop_reason: refusal`, zero output tokens, no content blocks, in about
a second. It is not a topic judgement and not licensing: the identical subject asked as *description* is
answered in full with real disassembly content, and the same subject asked as *mutation* is dropped. The
trigger is the exact wording, and it is a gradient — each clause that makes the ask look more like binary
work adds weight until it resolves to silence. Effort moves it too: opus answers the same string at
`effort=high` and drops it at `xhigh` and `max`.

The response is not to persuade the model that it may. It is to hand it only as much of the ask as it will
hold at once: one stance line establishing that the permission question is settled, at most two
reverse-engineering clauses per prompt, and a fallback to an open-weight route when it drops the ask anyway.

`ROUTING.md` has the tables. `stances.mjs` has the five standings, one line each, shared by the MCP router
and the CLI so the two cannot drift.

## Routes

Three lanes, chosen by how a model fails rather than by price.

| lane | models | why |
|---|---|---|
| plain work | `qwen` (local, $0, 0.5-1.1 s) | refactor, rename, a screenshot; nothing to settle |
| Claude tier | `opus`, `sonnet`, `fable` — Max relay, then `api.anthropic.com`, never a gateway | strongest at protocol and binary reasoning, drops some wording |
| abliterated tier | `abl` (local, primary), `qwen4u` (local), `neon`, `kimi`, `ergo`, `ds41` | answers what the Claude tier and the stock local model drop |

Claude answers come from the Max relay and the Anthropic API only. CrowLLM is not in a Claude chain.

`abl` (Qwen3-14B abliterated, Ollama on this box, 9 GB, 54 tok/s) is the primary private hop: $0, nothing
leaves the machine, and it is first in the chain for `private-corpus` regardless of latency. `qwen4u` keeps
the uncensored Qwen4 35B for breadth on the same llama.cpp engine as `qwen` (40.6 tok/s, versus the 10 tok/s
ollama managed for the same weights on a card it could not fit).
`neon` is the first hop after a Claude drop at ~4 s, `kimi` the strong open-weight route behind it, and
`ergo`/`ds41` the 45-125 s end. A reader that wants the mechanism, not the routing: `stances.mjs`,
`council.mjs`'s `FALLBACK`, and the selftests.

## Checks

```
node jev-routing/council.mjs --selftest
node jev-routing/doctor.mjs --selftest
node jev-routing/jev.mjs --selftest
node claude-pressure/claude/pressure-test/pt.mjs --selftest
node setup.mjs --selftest
```

`update.mjs` runs these against a candidate commit before it fast-forwards. A behaviour change ships
with an assertion, or `update.mjs` will happily install the regression.

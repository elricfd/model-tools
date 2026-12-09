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
| `sci-hub-mcp-server/` | MCP server that looks up a paper by DOI, title or keyword and fetches the PDF. |
| `cherry-studio/` | Provider and MCP setup for Cherry Studio. |
| `install.mjs`, `setup.ps1` | Set up this checkout on a PC (see Install). `setup.ps1` is the Windows front door. |
| `check.mjs` | The one-command check: selftests, mutants, what this PC runs (see Checks). |
| `update.mjs` | Six-hourly verified self-update: fetch, run the selftests in a temp worktree, fast-forward. |

## Install

Clone the repo where it will stay (the routing runs from this checkout, and `update.mjs` keeps it current), then:

```
node install.mjs --dry-run      # macOS, Linux: what would change
node install.mjs                # do it; rerun any time
```

```
powershell -ExecutionPolicy Bypass -File setup.ps1 -DryRun    # Windows: same, after installing git, node and Claude Code
powershell -ExecutionPolicy Bypass -File setup.ps1 -Fastsh
```

| | every OS | Windows | macOS | Linux |
|---|---|---|---|---|
| routing | `jev_decide` MCP in Claude Code and Claude Desktop, the `jev` command, typesafe and ponytail plugins, all pointing at this checkout | `jev.cmd` in `~\.local\bin`; jev finds the native `claude.exe` | `~/.local/bin/jev` link | `~/.local/bin/jev` link |
| pressure-test | `CLAUDE.md`, `/pressure-test` and `pt.mjs` into `~/.claude` | | | |
| web | sharp-search MCP (pinned image, read-only, no capabilities, 512 MB) when podman or docker is there | | | |
| updates | `update.mjs --install` | Task Scheduler | launchd | systemd user timer |
| OS-specific | | `--fastsh`: fastsh MCP shell, pinned release checked by sha256, rules without hooks | none yet | Max relay unit when Cherry Studio is installed; `--local-llm`: qwen4/qwen4u units and the Ollama fit drop-in (RX 9070 XT tuning) |

On a first run it asks for what it cannot find, with the input hidden: the TypeSafe key for jev (saved to
`~/.config/jev/typesafe.key`, readable only by you; an existing `TYPESAFE_API_KEY` is used instead, and on macOS
copied to that file, because Claude Desktop started from the Dock cannot see shell variables), and on Linux
the Cherry provider keys that Cherry does not have yet (`cherry-studio/setup.sh --missing`). Enter skips any of
them. Without a terminal it asks nothing and says what is missing.

Files that already exist and differ from the repo are reported and left alone; `--force` replaces them and
keeps the old one as `<file>.bak` (`.bak.1`, `.bak.2` on later runs, never overwritten). A user `override.conf` for Ollama is never replaced. Cherry Studio keys
stay with `bash cherry-studio/setup.sh`, which asks for each one. Restart Claude Code and Claude Desktop
afterwards.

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
node check.mjs
```

Offline, no keys, about 5 s, exit 1 on any `FAIL`. It runs four sections:

- **selftests**: every file in `update.mjs`'s `TESTS` (the same list the six-hourly update runs, `update.mjs`
  included) and the sci-hub Python test (skipped unless `scihub` and `requests` are installed). A pass is exit 0
  and an `ok` line, so a selftest that silently did not run is a failure.
- **mutants**: each entry in `MUTANTS` breaks one line on a scratch copy of the repo (the blind check off,
  the original handed to the judge, a guessed tier allowed to run, a failing commit fast-forwarded...) and
  must make a selftest fail. `SURVIVED` means a selftest no longer guards that line. `stale mutant` means
  the code moved: update the entry.
- **live copies**: the repo against `~/.claude` and `~/.config/decider`. The repo is the source, so a
  difference is a `warn`, not a failure.
- **`--live`** (opt-in, spends Jev credits): nine fixed tasks through `jev --pick`, each with the tier the
  CLAUDE.md rule gives it. A miss means the `TIERS` text or Jev drifted.

`update.mjs` runs the selftests against a candidate commit before it fast-forwards. A behaviour change ships
with an assertion and, if the line matters, a mutant. Otherwise `update.mjs` will install the regression.

# Codex routing

| Task | Model | Effort |
|---|---|---|
| Search, summarize, rename or format | `gpt-6.2-sol` | low |
| Implement a specified change, fix a local bug or write tests | `gpt-6.2-sol` | medium |
| Design a system, debug across components or review security | `gpt-6.3-astra` | high |
| Run an unusually large migration or extended analysis | `gpt-6.3-astra` | xhigh |

## Existing installations

From the repository root, run `node setup.mjs --only codex,jev,mcp,codex-files,rules,routing,lint-check`. Sign in with `codex login` if prompted. Set `CODEX_BIN` if the executable lives outside the usual locations. Start a new session to load updated MCP servers and instructions.

Rebuild ScreenLive with `node setup.mjs --only screenlive`. Setup leaves existing credentials and personal instructions in place.

## Sheprd

On Mac, Fedora desktop or Windows PC, run `node setup.mjs --only jev,sheprd` from the repository root. In Sheprd, open your project and run `jev --sheprd` in a new Herdr 2 terminal. The built-in Codex chat uses its own model controls.

The command labels the terminal so Sheprd can show **Jev (Codex)** as a native chat. On Windows and Node builds without `process.execve`, the chat may stay in the terminal. Custom agents lack [automatic continuation and switching](https://github.com/sheprd-labs/sheprd/blob/v20261220.350/crates/sheprd-acp/README.md). To start a new session, use another Herdr 2 terminal.

Before each new task, the wrapper sends Jev up to 6,000 characters of the current prompt after masking credentials. The live decision excludes attachments and prior messages. It sets the model first, then the reasoning effort, and checks both before forwarding the original prompt. If the adapter rejects the settings, the wrapper stops that prompt and reports an error.

The current settings stay in effect for `bypass jev`, acknowledgments and continuations such as `keep going`, prompts without text, confidence below 0.6, or a Jev outage. Messages that steer a running turn keep that turn's settings.

Check `via: "acp"` events in `~/.local/state/jev/routing.jsonl` for the session ID and confirmed selections.

Run `node jev-routing/jev-acp.mjs --uninstall` to remove only the Jev launcher. The pinned adapter stays under `~/.local/share/jev-acp`.

## ChatGPT desktop

In local Codex chats, the prompt hook sends Jev up to 6,000 characters after masking credentials. It asks for a tier and checks for design work in one request. It skips one-word messages, standalone acknowledgments and continuations, subagents and prompts containing `bypass jev`.

The submit hook skips both tier and design requests when Codex explicitly reports a null transcript path. This also affects deliberate `codex exec --ephemeral` use. Set `JEV_ROUTE_EPHEMERAL=1` for that invocation to opt in. The installer does this for its temporary test session. Hosts that omit the field still get the normal checks.

The app selects the current turn's model and effort before the hook runs. The hook gives Codex a recommendation for fresh agents doing the same work. For a different assignment, a missing recommendation or confidence below 0.6, the main agent chooses directly. A follow-up with new instructions, such as “continue with the security review”, still goes through classification.

Run `node setup.mjs --only lint-check` to verify the installed hooks with a sample Codex prompt and patch. In `~/.local/state/jev/routing.jsonl`, a tier event with `via: "prompt"` records the recommendation and the active model separately.

## Jev CLI

Set `TYPESAFE_API_KEY` in `jev-routing/.env` for task classification. Preview one task with `jev --pick "task"` or a checklist with `jev --tasks tasks.txt`. Mark finished lines with `[x]`.

Use `jev "task"` to set the model and effort before starting an interactive Codex session. Run a checklist with `jev --run tasks.txt`. Each step resumes the first Codex thread by ID and sets its own model and effort. Add `--fresh` for independent sessions. If Jev is bypassed, unavailable or below 0.6 confidence, single tasks default to Sol medium and checklist execution stops before the first task.

## Context trial

Saved Desktop and Jev ACP sessions compare Jev's normal decision with a second decision on selected short follow-ups. The comparison cannot change the live model, effort, design guidance or forwarded prompt. The threshold stays at 0.6. Standalone CLI tasks do not participate. Set `JEV_CONTEXT=off` in the launcher environment and restart the host to disable the trial.

- The local matcher looks for references such as “same issue”, “apply that”, or “second option” in messages up to 300 characters. It runs independently of confidence so it can catch confident disagreements. A topic reset, unavailable baseline or missing description skips the comparison.
- The matcher extracts an action and up to four topics from a fixed vocabulary. It recognizes explicitly numbered alternatives 1–4 in the first 8,000 characters of the previous assistant reply when the host provides it. It skips an unresolved option. It never reads transcripts.
- A cache under `context-v1` next to the routing log uses separate hashed keys per host and session. It stores vocabulary indices, scope and time. Descriptions expire after 15 minutes without sliding renewal. Later cache activity removes stale files. A bypass clears the current description.
- Each eligible comparison sends one extra tier request to TypeSafe containing the redacted current prompt and a locally constructed sentence. No previous message excerpts, session IDs or previous tier are included in that request. Desktop waits up to 1.5 seconds for the comparison. ACP forwards the real prompt before it starts the comparison.

Inspect `contextTrial` in `node jev-routing/usage.mjs --routing --days 7`. Each host reports timings and transitions from the normal result to the contextual result. `unsure` means the score was below 0.6. Failed comparisons appear in outcomes and are excluded from paired counts. Check disagreements against the work requested before enabling any live changes. A more confident answer can still be wrong.

## Verification and measurement

The prompt hook and Jev ACP wrapper share a short list of exact replies that need no classification. The CLI treats each task as independent. In Sheprd, the prompt hook can still check for design work after ACP selects a tier.

The stop hook records edits, including multi-file patches. It checks JavaScript modules (`.mjs` and `.cjs`) for syntax and runs their supported self-tests within the session folder. In this model-tools checkout it also runs these checks when the corresponding files change.

| Files | Check |
|---|---|
| Python modules directly under `sci-hub-mcp-server` | Compile in memory with the project virtual environment, without importing the edited module |
| Rust sources under `screenlive/src` | Parse with Rust 2024 rustfmt, discarding formatted output |

Missing files or tools produce a warning. Failed checks can request up to three corrections before the hook warns and lets the turn end. Run relevant project tests separately. Prose revision and research verification remain agent instructions. The hook does not forward final answers to a second model.

Run `node jev-routing/usage.mjs --routing` for a local JSON summary, optionally with `--days 7`. It reads only the retained routing log, which rotates by size. Desktop counts events and distinct known turn IDs separately. ACP confirms settings, while CLI selections can include previews. None of these counts establish task success.

Use `promptDiagnostics.bySession.saved` for saved Desktop sessions. Temporary skips are counted separately from requests. Older events and hosts without transcript metadata appear under `unknown`. For low-confidence responses, `lowConfidencePairs` counts the top two positive tier scores in descending order when supplied. These pairs are diagnostic only. No transcript paths or prompt text are added to the report.

The 95th percentile covers timed samples only. Desktop timing includes the combined design and tier request. ACP timing excludes adapter configuration. Gate events count verification attempts, including retries and incomplete checks. They record counts and elapsed time without file names or diagnostics.

## Council

Run `codex login` and choose ChatGPT. Council checks the login before each Sol or Astra call. All four aliases use your ChatGPT subscription and accept images. Council stops on a Codex error and never switches to API billing.

| Alias | Model | Effort |
|---|---|---|
| `sol-low` | GPT-6.2 Sol | low |
| `sol` | GPT-6.2 Sol | medium |
| `astra` | GPT-6.3 Astra | high |
| `astra-xhigh` | GPT-6.3 Astra | xhigh |

Each call runs in a temporary directory with a read-only sandbox. Council passes the prompt and instructions over stdin. Codex treats `max_tokens` as a requested answer length. HTTP providers still enforce their token limits.

Run `node jev-routing/doctor.mjs --live=sol-low,sol,astra,astra-xhigh` to check all four routes against your subscription. The [December measurements](measurements-2026-12.md) describe the previous setup.

Other Council aliases include local `qwen`, Gemini through the Antigravity AI Pro relay (`hyd` tries `gemini-3-flash` then `gemini-4-hydrogen-high`, `hydr` pins Hydrogen High), and `abl`, `qwen4u`, `kimi`, `ergo` and `ds41`. See [providers and fallback order](council.mjs). To enable the relay, set `ANTIGRAVITY_RELAY_KEY` in `jev-routing/.env` to the relay’s `--key` value (default `local`).

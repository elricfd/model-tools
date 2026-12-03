# Cherry Studio setup

One script sets up Cherry Studio (Flatpak, 2.2.6+) with DeepSeek V4.1 uncensored, Gemini 4 Neon, Claude Fable 5.2, SubQ Savant, jev and council:

```bash
bash cherry-studio/setup.sh              # every provider, then jev and council
bash cherry-studio/setup.sh batchwell    # only the ones you name: crowllm batchwell gemini anthropic subq jev council
```

The script first reads Cherry Studio's own data, without changing it, to see which providers already have a key (matched by ID or base URL) and whether jev is already installed. It skips those unless you choose to replace them. A replacement goes into the existing provider, so you don't get a duplicate. For anything missing, the script asks for the key with the input hidden. Press Enter to skip a provider. Cherry Studio then opens its own import dialog, and you click Add. Keys go straight into Cherry and are never written to disk. For jev, the script gives the Flatpak read-only access to `jev-routing/` and copies an MCP JSON to the clipboard, which you paste under Settings → MCP → Add → Import from JSON. Cherry runs it with its bundled Bun, so install Bun when the MCP page offers it.

## Models to add (provider → Manage)

| Want | Provider | Model id | $ / 1M in / out |
|---|---|---|---|
| DeepSeek V4.1 uncensored | Batchwell | `batchwell/deepseek-v4.1-flash-uncensored` | 0.58 / 1.98 |
| DeepSeek V4.1 uncensored | CrowLLM | `deepseek-v4.1-flash-abliterated` (`-thinking` variant too) | see crowllm.com/pricing |
| Gemini 4 Neon | Gemini (AI Studio key) | `gemini-4-neon` | 3 / 15 (reported) |
| Gemini 4 Neon | CrowLLM | `gemini-4-neon`, `gemini-4-neon-thinking` | CrowLLM credits |
| Claude Fable 5.2 | Anthropic | `claude-fable-5-2` | 8 / 40 |
| Claude Opus 5.5 (cheaper fallback) | Anthropic or CrowLLM | `claude-opus-5-5` | 4 / 20 (Anthropic) |
| SubQ Savant 1.4 (4M context, preview) | SubQ | `subq-savant-1.4` | 0.10 / 0.50 (cached input 0.01) |

CrowLLM lists only `claude-fable-5`, not 5.2, so Fable 5.2 needs an Anthropic API key.

**CrowLLM's Claude models add a hidden prompt of about 70K tokens to every call.** A one-word request to `claude-sonnet-5-5` was billed 70,271 input tokens. The same request to Gemini Neon or DeepSeek used about 30 (measured 2026-12-03). That's roughly $0.14 per Sonnet call before your own text. Use an Anthropic key for Claude where you can.

SubQ Savant always reasons and only accepts temperature 1. In any Cherry Studio assistant that uses it, turn the temperature setting off (or set it to 1), and don't set thinking to "off". Either one makes SubQ return `400 unsupported_value`. SubQ keeps prompts and completions for up to 60 days unless you ask them for zero data retention.

## What the subscriptions do and don't cover

- **Claude Pro/Max** don't give you API access. Fable in Cherry Studio is billed per token on an Anthropic API key (platform.claude.com), whichever plan you keep. Dropping Max to Pro changes only claude.ai and Claude Code limits.
- **Google AI Pro** covers Gemini 4 Neon in the Gemini app and Gemini CLI. Cherry Studio needs an AI Studio API key, which is billed or rate-limited separately. Check whether your plan includes any API credit. If it doesn't, use `gemini-4-neon` on CrowLLM credits instead.
- **Batchwell and CrowLLM** use prepaid credit. Batchwell credit never expires.

## jev in Cherry Studio

Cherry can't switch models by itself. jev decides, and you switch with `@model` in the message box. Paste this into an assistant's prompt (with the jev MCP server enabled on that assistant):

> Before choosing between materially different routes, retrying a failed approach, or proposing a consequential action, call jev_decide. If it returns status unavailable, decide yourself.
> When I ask "which model?", call jev_decide with options: ds41 = DeepSeek V4.1 Flash uncensored (cheap, no refusals, routine and sensitive-topic work); neon = Gemini 4 Neon (mid-tier coding, knowledge and science work); opus = Claude Opus 5.5 (hard reasoning, design, debugging); fable = Claude Fable 5.2 (extreme, long-horizon work only, 2x Opus cost). Tell me the choice and the probabilities.

## Attach a repo (Agents only)

Normal assistant chats only take attachments. To give a model a whole folder, use an **Agent** (Cherry Studio runs agents on a built-in Claude Code engine, with file, search and shell tools):

1. Open **Agents** and start a conversation.
2. Below the message box, click **Select work directory** (it shows **No work directory** until you pick one), then **Add new work directory**, and pick the repo.

Cherry Studio's file picker goes through Flatpak's folder-sharing service (the document portal), so picking the folder gives the app read-write access with no terminal step. The agent then sees it under a path like `/run/user/1000/doc/…/repo`. If the agent says the work directory is inaccessible, or git is slow through that shared path, grant the real path once and fully restart Cherry Studio (quit from the tray, not just close the window):

```bash
flatpak override --user --filesystem=$HOME/path/to/repo com.cherry_ai.CherryStudio
```

Keep repos where they normally live, not under `~/.var/app/com.cherry_ai.CherryStudio`. That's Cherry Studio's private app data, and resetting or uninstalling the app with its data deletes it.

## DeepSeek V4.1 as the router (council)

`council` is an MCP server (`jev-routing/council.mjs`) that lets the chat's own model call the others. Install it with `bash cherry-studio/setup.sh council`. It reads the keys Cherry Studio already has (read-only), so there's nothing extra to configure, and tool descriptions mark any model without a key as unavailable.

- `ask_model(model, prompt)` hands one self-contained step to another model.
- `deliberate(question, models)` puts one question to 2 or more models in parallel and returns every answer, labelled.

Model names: `ds41` (Batchwell, falling back to CrowLLM), `savant` (SubQ), `neon` (CrowLLM), `sonnet` and `opus` (Anthropic key first, then CrowLLM), and `fable` (Anthropic `claude-fable-5-2`, or `claude-fable-5` on CrowLLM).

Set up an assistant or agent with **DeepSeek V4.1 uncensored (Batchwell)** as its model, turn on the **council** server (and **jev** if you want), and use this as its prompt:

> You are the router. You run on DeepSeek V4.1 uncensored, the only model here that never refuses.
> For each request:
> 1. Do every part that needs uncensored reasoning yourself, in full.
> 2. Split the rest into steps. For each step, choose the cheapest model that will do it well and call ask_model with a self-contained prompt, because the other model sees nothing else. Use savant for anything that needs huge context, sonnet or neon for ordinary work, opus for hard reasoning or review, and fable only for extreme problems.
> 3. For judgment calls, design choices or anything high-stakes, call deliberate with the question and 2 to 4 models. Compare the answers, say where they disagree and why, and give your verdict.
> 4. Send other models only work they can do as asked; keep anything they would refuse.
> 5. When choosing between materially different routes, call jev_decide if it's available.
> 6. Finish with which model did which step, then the combined result.

In an Agent with a work directory, DeepSeek reads the repo with its own tools and passes the relevant files or excerpts to the other models in its prompts.

## Other providers explored (2026-12-03, vendor pages, not verified)

**DeepSeek V4.1 Flash abliterated/uncensored** (most of these are the `1017` build):

| Provider | $ / 1M in / out | Notes |
|---|---|---|
| [AnonRouter](https://toolscout.ai/news/deepseek-v4-1-flash-abliterated-api) | 0.12 / 0.46 | cheapest listed |
| [Uncensored Labs](https://uncensoredlabs.dev/) | 0.12 / 0.45 | |
| [OpenUncensored](https://openuncensored.com/) | 0.28 / 1.12 | |
| [Lyber](https://www.lyber.ai/) | 0.29 / 0.99 | zero data retention, OpenAI- and Anthropic-compatible endpoint |
| [NEAR AI Cloud](https://near.ai/uncensored-llm-api) | 0.30 / 1.20 | runs in a TEE (private) |
| Venice | 0.33 / 1.32 | |
| [Silk Compute](https://silkcompute.com/), [TrustedRouter](https://trustedrouter.com/abliterated-deepseek) | – | TrustedRouter runs through Maple's confidential API |

All of them are OpenAI-compatible, so any of them can be added to `PROVIDERS` in `setup.sh` as one line.

**Amazon Ergo** (open weights, released 2026-12-01, 1.1T MoE with 55B active, 1M context, text only):
- The stock model is on [Amazon Bedrock](https://aws.amazon.com/products/ergo/) at $1 / $3 per 1M tokens. It's censored.
- Uncensored weights are on Hugging Face: [OpenUncensored/Ergo-Uncensored](https://huggingface.co/OpenUncensored/Ergo-Uncensored), [mrfakename/Ergo-Abliterated](https://huggingface.co/mrfakename/Ergo-Abliterated) and [lyber-ai/Ergo-UNCENSORED-BF16](https://huggingface.co/lyber-ai/Ergo-UNCENSORED-BF16). At 626 GB in MXFP4 it needs 8× H200-class GPUs, so it can't run locally.
- No hosted uncensored Ergo API exists yet. [OpenUncensored says "coming soon"](https://openuncensored.com/blog/ergo-uncensored). Lyber, which already serves abliterated models, is the other likely host.
- On licensing, [one commentator argues](https://x.com/pranesh/status/2128012782654419231) that abliteration breaks the Ergo licence's ban on removing alignment features, so hosts may pull these models.

# Cherry Studio setup

One script sets up Cherry Studio (Flatpak, 2.2.6+) with DeepSeek V4.1 uncensored, Gemini 4 Neon, Claude Fable 5.2 and jev:

```bash
bash cherry-studio/setup.sh              # every provider, then jev
bash cherry-studio/setup.sh batchwell    # only the providers you name: crowllm batchwell gemini anthropic subq jev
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

SubQ Savant always reasons and only accepts temperature 1. In any Cherry Studio assistant that uses it, turn the temperature setting off (or set it to 1), and don't set thinking to "off". Either one makes SubQ return `400 unsupported_value`. SubQ keeps prompts and completions for up to 60 days unless you ask them for zero data retention.

## What the subscriptions do and don't cover

- **Claude Pro/Max** don't give you API access. Fable in Cherry Studio is billed per token on an Anthropic API key (platform.claude.com), whichever plan you keep. Dropping Max to Pro changes only claude.ai and Claude Code limits.
- **Google AI Pro** covers Gemini 4 Neon in the Gemini app and Gemini CLI. Cherry Studio needs an AI Studio API key, which is billed or rate-limited separately. Check whether your plan includes any API credit. If it doesn't, use `gemini-4-neon` on CrowLLM credits instead.
- **Batchwell and CrowLLM** use prepaid credit. Batchwell credit never expires.

## jev in Cherry Studio

Cherry can't switch models by itself. jev decides, and you switch with `@model` in the message box. Paste this into an assistant's prompt (with the jev MCP server enabled on that assistant):

> Before choosing between materially different routes, retrying a failed approach, or proposing a consequential action, call jev_decide. If it returns status unavailable, decide yourself.
> When I ask "which model?", call jev_decide with options: ds41 = DeepSeek V4.1 Flash uncensored (cheap, no refusals, routine and sensitive-topic work); neon = Gemini 4 Neon (mid-tier coding, knowledge and science work); opus = Claude Opus 5.5 (hard reasoning, design, debugging); fable = Claude Fable 5.2 (extreme, long-horizon work only, 2x Opus cost). Tell me the choice and the probabilities.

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

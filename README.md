# model-tools

Set up Codex, Codeg and Jev on a Mac, Fedora desktop or Windows PC. The Jev CLI and Codeg adapter select the model and effort. In Codex desktop, Jev recommends them for delegated work. [How routing works](jev-routing/ROUTING.md)

The [shared writing rules](jev-routing/stances.mjs) cut excess prose and common AI writing patterns such as canned openings, forced contrasts and repetitive summaries. [ChatGPT desktop preferences](jev-routing/chatgpt-desktop-writing-preferences.md) cover the same defaults.

## Install

The installer adds missing prerequisites, checks out the repo in `~/Documents/Github/model-tools` and opens the setup window. It may ask for an administrator password or approval.

**Mac or Fedora desktop**

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh
```

For terminal setup, replace `| sh` with `| sh -s -- --cli`.

**Windows PC · PowerShell**

```powershell
irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1 | iex
```

## Accounts in Codeg

Open the installer with `node installer/install-gui.mjs`. It checks existing Claude Code, Codex and Antigravity sign-ins. Sign in through the installer for any account you want to add. Antigravity uses the Google plan selected at sign-in. If a running Codeg has the agent disabled, enable it in **Settings → Agents**.

The API keys step connects Claude, OpenAI, Gemini, OpenUncensored and OpenRouter through OpenCode. It also accepts existing environment variables and a Bitwarden `.env` block. Keep custom providers in OpenCode or add them under **Codeg → Settings → Model Providers**. If OpenCode already has custom settings for a provider or a commented JSONC config, review that config when the installer reports a pending sync.

In a Codeg workspace, open **Jev Routing → New routed chat**. Refresh connected accounts, then use **Automatic** to follow the enabled account order or choose a specific account. Jev selects the Codex model when available. For API use, start a chat with the selected model, confirm it in the composer, and send when ready.

On a Windows PC, if the Codex browser login cannot return to the CLI, enable device code login in ChatGPT security settings and choose **Use a device code** in the installer. Verify the CLI session with `codex login status` in PowerShell.

## Existing checkout

Run these commands from the repo root with Node 22.5+ on Mac, Fedora desktop or Windows PC.

| Task | Command |
|---|---|
| Open the installer | `node installer/install-gui.mjs` |
| Preview changes | `node setup.mjs --dry-run` |
| Refresh writing preferences for new sessions | `node setup.mjs --only rules` |
| Rebuild and install the [Codeg extension](codeg-jev-routing/) | `node setup.mjs --only update` |
| Enter or transfer keys via Bitwarden | `node installer/keys.mjs enter` (replace `enter` with `export` or `import` to transfer) |
| Check the installer and updater | `node setup.mjs --selftest` and `node update.mjs --selftest` |

On Windows, macOS and Linux, Codeg's Jev Routing extension checks for model-tools updates on launch. The first routed chat and prompt hooks wait for the check. Jev CLI, the Codex prompt hook, the Codeg adapter and the Jev and Council servers also check when they start. Already running servers load changes on restart.

The [updater](update.mjs) tests the incoming commit in a temporary worktree before fast-forwarding. Offline, failed checks and tracked local edits leave the current checkout in use. See `~/.model-tools-update.log` for the result. Optional six-hour checks are available with `node update.mjs --install`. See [all checks](.github/workflows/setup.yml).

<details>
<summary>Optional setup and manual steps</summary>

Use `node setup.mjs --only a,b` to select steps or `--skip a,b` to omit them.

- Close Codeg before changing its database. Enable the background in Appearance. On Mac, grant Accessibility, Screen Recording and Microphone access as needed.
- Sign in to Gmail and Calendar separately. Start recording manually with `screenpipe record`.
- For Gmail in Antigravity, enable the Gmail and Gmail MCP APIs in Google Cloud with `gmail.readonly`, `gmail.compose` and `gmail.modify`. Create an AI-agent Web OAuth client with redirect `https://antigravity.google/oauth-callback`. Add its ID and secret to `jev-routing/.env` on each machine and rerun `node setup.mjs --only agent-mcp`. Key transfer excludes those credentials.
- `--only design` installs pinned [taste-skill](https://github.com/Leonxlnx/taste-skill) guidance for Jev’s [design checks](https://github.com/miqdadbadjuber/anti-slop).
- `--only freefall` opts into unsigned [Freefall v0.3.0](https://github.com/walidboulanouar/freefall). It sends screen frames to the planner and TypeSafe. Its Codeg MCP server supports Mac arm64 and Windows x64.

</details>

## Tools

[Model routing and Council](jev-routing/ROUTING.md) · [Pressure test](codex-pressure/) · [Paper lookup](sci-hub-mcp-server/) · [ScreenLive](screenlive/) · [Local inference](local-llm/)

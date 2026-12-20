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

Run `codex login` once. Preview a routing decision with `jev --pick "task"` or start Codex with `jev "task"`.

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

Codeg checks for updates on launch with the extension installed. Without Codeg, `node update.mjs --install` schedules checks every six hours. The [updater](update.mjs) tests new commits in a temporary worktree before it fast-forwards and refreshes local settings. See [all checks](.github/workflows/setup.yml).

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

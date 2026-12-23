# model-tools

Set up [DeskFleet](https://www.deskfleet.org/guide/), Codex and Jev on a Mac, Fedora desktop or Windows PC. The Jev CLI and the **Jev (Codex)** agent in DeskFleet select the model and effort. In Codex desktop, Jev recommends them for delegated work. [How routing works](jev-routing/ROUTING.md)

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

## DeskFleet and agent accounts

Run `node setup.mjs --only deskfleet,update` from an existing checkout on each computer. The installer verifies the DeskFleet 0.35.0 download and installs the Jev adapter. On Fedora the AppImage requires FUSE. If you already installed the official RPM, setup can use it.

1. Open DeskFleet. Choose a server before signing in. [DeskFleet syncs conversation and tool history](https://www.deskfleet.org/privacy) to that server. Agent logins stay on the computer running the agent.
2. Select a team and choose **Add machine → This computer**. Repeat on each host. On [iPhone or iPad](https://apps.apple.com/us/app/deskfleet/id6833434060), sign in to the same server and team.
3. Under **Settings → Agents**, test **Jev (Codex)**. For a fresh desktop profile, setup prepares this agent and the installed Codex, Claude Code, Antigravity and OpenCode CLIs. Existing profiles stay intact. See [manual agent setup](jev-routing/ROUTING.md#deskfleet).
4. Use **Import Workspaces** on a built-in provider to register project directories. [DeskFleet skips past conversations](https://www.deskfleet.org/guide/agents). Keep the old agent data for CLI resume. For desktop control, choose **Remote control → Desktop** on an enrolled machine.

Run `node installer/install-gui.mjs` to check Claude Code, Codex and Antigravity sign-ins. The API keys step connects Claude, OpenAI, Gemini, OpenUncensored and OpenRouter through OpenCode. It accepts environment variables and a Bitwarden `.env` block. Keep custom providers in OpenCode. Review existing provider settings and commented JSONC files if the installer reports a pending sync.

On a Windows PC, if the Codex browser login cannot return to the CLI, enable device code login in ChatGPT security settings and choose **Use a device code** in the installer. Verify the CLI session with `codex login status` in PowerShell.

## Existing checkout

Run these commands from the repo root with Node 22.5+ on Mac, Fedora desktop or Windows PC.

| Task | Command |
|---|---|
| Open the installer | `node installer/install-gui.mjs` |
| Preview changes | `node setup.mjs --dry-run` |
| Refresh writing preferences for new sessions | `node setup.mjs --only rules` |
| Install DeskFleet, Jev ACP and the scheduled updater | `node setup.mjs --only deskfleet,update` |
| Enter or transfer keys via Bitwarden | `node installer/keys.mjs enter` (replace `enter` with `export` or `import` to transfer) |
| Check the installer and updater | `node setup.mjs --selftest` and `node update.mjs --selftest` |

Jev CLI, the Codex prompt hook, the DeskFleet Jev adapter and the Jev and Council servers check for updates when they start. Already running servers load changes on restart. Setup also schedules a check every six hours. To remove the schedule, run `node update.mjs --uninstall`.

The [updater](update.mjs) tests the incoming commit in a temporary worktree before fast-forwarding. Offline, failed checks and tracked local edits leave the current checkout in use. Check `~/.model-tools-update.log` for the result. The [CI workflow](.github/workflows/setup.yml) lists the platform checks.

<details>
<summary>Optional setup and manual steps</summary>

Use `node setup.mjs --only a,b` to select steps or `--skip a,b` to omit them.

- On Mac, grant DeskFleet Screen Recording and Accessibility for remote desktop control. On Fedora Wayland, desktop sharing requires the XDG portal, PipeWire and a supported GPU driver.
- Sign in to Gmail and Calendar separately. Start recording manually with `screenpipe record`.
- For Gmail in Antigravity, enable the Gmail and Gmail MCP APIs in Google Cloud with `gmail.readonly`, `gmail.compose` and `gmail.modify`. Create an AI-agent Web OAuth client with redirect `https://antigravity.google/oauth-callback`. Add its ID and secret to `jev-routing/.env` on each machine and rerun `node setup.mjs --only agent-mcp`. Key transfer excludes those credentials.
- `--only design` installs pinned [taste-skill](https://github.com/Leonxlnx/taste-skill) guidance for Jev’s [design checks](https://github.com/miqdadbadjuber/anti-slop).
- `--only freefall` opts into unsigned [Freefall v0.3.0](https://github.com/walidboulanouar/freefall). It sends screen frames to the planner and TypeSafe. Configure its MCP server separately if needed.

</details>

## Tools

[Model routing and Council](jev-routing/ROUTING.md) · [Pressure test](codex-pressure/) · [Paper lookup](sci-hub-mcp-server/) · [ScreenLive](screenlive/) · [Local inference](local-llm/)

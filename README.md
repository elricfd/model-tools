# model-tools

Set up [OpenCode Desktop](https://opencode.ai/download) with [Jev model routing](jev-routing/opencode/) and local desktop control. The installer also has **Guided** and **Advanced** modes for the full model-tools setup.

The [shared writing rules](jev-routing/stances.mjs) cut excess prose and common AI writing patterns such as canned openings, forced contrasts and repetitive summaries. [ChatGPT desktop preferences](jev-routing/chatgpt-desktop-writing-preferences.md) cover the same defaults.

## Install

The commands below install missing OpenCode prerequisites and open the installer. They use `~/Documents/Github/model-tools` by default. Your computer may ask for an administrator password or permission to install software.

**Mac or Fedora desktop**

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh -s -- --desktop
```

**Windows PC, PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1))) -Desktop
```

Omit `--desktop` or `-Desktop` to install prerequisites for the full toolkit, including the ScreenLive build tools. Use `--cli` for the full terminal setup.

## OpenCode Desktop

1. Choose **Set up OpenCode**. The installer verifies downloads, keeps existing apps and adds the local Jev plugin and desktop tools to OpenCode. Leave this checkout in place. On Mac, allow Documents access for the default checkout.
2. Choose **Sign in with ChatGPT** or connect **OpenAI** in OpenCode. Codex signs in separately. Check the active connection before use. An API key bills the API account. [OpenCode providers](https://opencode.ai/docs/providers/)
3. For automatic routing, save your TypeSafe key in the installer and select **GPT-6.2 Sol → jev** in OpenCode. Jev gets up to 6,000 characters of the current prompt after credential masking. Keep secrets out. Choose a normal effort to stop routing.
4. To test control, open an empty editor window and ask OpenCode to type `test` in it without saving. Review each tool request. A screenshot or window text may reach your active model provider.

| Computer | Desktop control |
|---|---|
| Mac | [Peekaboo](https://github.com/openclaw/Peekaboo/blob/v4.11.0/docs/MCP.md) runs in the background. Use **Open Peekaboo** to check Accessibility and Screen Recording. |
| Windows PC, x64 | [Backdesk](https://github.com/pithpusher/backdesk/releases/tag/v0.4.0) uses a virtual pointer. **Use Windows-MCP** switches to [foreground control](https://github.com/CursorTouch/Windows-MCP/tree/v0.9.1) and requires uv. |
| Fedora desktop, KDE Plasma Wayland, x64 | [Computer Use](https://github.com/mirsella/computer-use-mcp) supports a private desktop. Ask for `desktop: "background"` when finding or launching an app. |
| Fedora desktop, GNOME Wayland, x64 or ARM64 | [Wayland MCP](https://github.com/alex-oleshkevich/wayland-mcp) uses the active session. Review the system screen-sharing prompt. |

The installer adds an OpenCode [ask rule](https://opencode.ai/docs/permissions/) for `desktop_*`. Shell commands, project overrides and saved approvals have separate permissions. Setup leaves conflicting server settings, denials and commented JSONC for manual review. Run Fedora setup inside your Wayland session.

**iPhone**. Follow [OpenCode mobile setup](https://opencode.ai/mobile) to pair with the computer running the session. Pairing gives the phone access to that server. The installer keeps remote access off and never creates a tunnel.

Run `node installer/install-gui.mjs` to check Claude Code, Codex and Antigravity sign-ins. The API keys step connects Claude, OpenAI, Gemini, OpenUncensored and OpenRouter through OpenCode. It accepts environment variables and a Bitwarden `.env` block. Keep custom providers in OpenCode. Review existing provider settings and commented JSONC files if the installer reports a pending sync.

On a Windows PC, if the Codex browser login cannot return to the CLI, enable device code login in ChatGPT security settings and choose **Use a device code** in the installer. Verify the CLI session with `codex login status` in PowerShell.

## Existing checkout

Run these commands from the repo root with Node 22.5+ on Mac, Fedora desktop or Windows PC.

| Task | Command |
|---|---|
| Open the installer | `node installer/install-gui.mjs` |
| Preview changes | `node setup.mjs --dry-run` |
| Refresh writing preferences for new sessions | `node setup.mjs --only rules` |
| Install OpenCode Desktop, providers, Jev routing and desktop control | `node setup.mjs --only oc-desktop,opencode,oc-jev,computer-use` |
| Enter or transfer keys via Bitwarden | `node installer/keys.mjs enter` (replace `enter` with `export` or `import` to transfer) |
| Check the installer and updater | `node setup.mjs --selftest` and `node update.mjs --selftest` |

The Jev CLI, the Codex prompt hook and the Jev and Council servers check for updates when they start. Already running servers load changes on restart. Full setup also schedules a check every six hours. To remove the schedule, run `node update.mjs --uninstall`.

The [updater](update.mjs) tests the incoming commit in a temporary worktree before fast-forwarding. Offline, failed checks and tracked local edits leave the current checkout in use. Check `~/.model-tools-update.log` for the result. The [CI workflow](.github/workflows/setup.yml) lists the platform checks.

<details>
<summary>Optional setup and manual steps</summary>

Use `node setup.mjs --only a,b` to select steps or `--skip a,b` to omit them.

- Sign in to Gmail and Calendar separately. Start recording manually with `screenpipe record`.
- For Gmail in Antigravity, enable the Gmail and Gmail MCP APIs in Google Cloud with `gmail.readonly`, `gmail.compose` and `gmail.modify`. Create an AI-agent Web OAuth client with redirect `https://antigravity.google/oauth-callback`. Add its ID and secret to `jev-routing/.env` on each machine and rerun `node setup.mjs --only agent-mcp`. Key transfer excludes those credentials.
- `--only design` installs pinned [taste-skill](https://github.com/Leonxlnx/taste-skill) guidance for Jev’s [design checks](https://github.com/miqdadbadjuber/anti-slop).
- `--only freefall` opts into unsigned [Freefall v0.3.0](https://github.com/walidboulanouar/freefall). It sends screen frames to the planner and TypeSafe. Configure its MCP server separately if needed.

</details>

## Tools

[Model routing and Council](jev-routing/ROUTING.md) · [Pressure test](codex-pressure/) · [Paper lookup](sci-hub-mcp-server/) · [ScreenLive](screenlive/) · [Local inference](local-llm/)

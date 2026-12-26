# model-tools

Set up [OpenCode Desktop](https://opencode.ai/download) with [Jev model routing](jev-routing/opencode/) and local desktop control. The installer opens in **Guided install**. Choose **Custom install** on the first screen to select individual tools.

The installer opens in its own window with no browser toolbar. It uses WebView2 on Windows, WebKit on Mac and WebKitGTK on Fedora when its Python bindings are present. If that fails, it opens a Chrome, Edge or Brave app window, then your default browser. The first Windows launch downloads a checksum-verified 10 MB WebView2 SDK package from NuGet.

If npm rejects a saved token or private registry, setup retries against the public registry without those credentials. It leaves your `.npmrc` credentials alone.

The [shared writing rules](jev-routing/stances.mjs) cut excess prose and common AI writing patterns such as canned openings, forced contrasts and repetitive summaries. [ChatGPT desktop preferences](jev-routing/chatgpt-desktop-writing-preferences.md) cover the same defaults.

## Install

The commands below install missing prerequisites, including the ScreenLive build tools, and open the installer. They use `~/Documents/Github/model-tools` by default. Your computer may ask for an administrator password or permission to install software.

**Mac or Fedora desktop**

```sh
curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh
```

**Windows PC, PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/elricfd/model-tools/main/install.ps1)))
```

Choose **Continue**, skip any accounts you don’t use, then choose **Install all**. Guided includes the desktop control tool for your system, ScreenLive, the OpenCode pet and RustDesk. Screen recording, live sharing and phone pairing stay off until you start them.

For OpenCode alone, pass `--desktop` to install.sh or `-Desktop` to install.ps1. Use `--cli` for terminal setup. Terminal setup and automatic updates keep their existing tool selection.

## OpenCode Desktop

1. After installation, choose **OpenCode settings** to manage desktop tools. In the OpenCode-only installer, choose **Set up OpenCode**. The installer verifies downloads, keeps existing apps and adds the local Jev plugin and desktop tools to OpenCode. Leave this checkout in place. On Mac, allow Documents access for the default checkout.
2. If Codex is signed in with ChatGPT and OpenCode has no OpenAI connection, setup offers **Sign in with ChatGPT**. Choose **Not now** to skip it. You can connect **OpenAI** later in OpenCode. The installer never copies your Codex credentials. Check the active connection before use. An API key bills the API account. [OpenCode providers](https://opencode.ai/docs/providers/)
3. For automatic routing, save your TypeSafe key in the installer and select **GPT-6.2 Sol → jev** in OpenCode. Jev gets up to 6,000 characters of the current prompt after credential masking. Keep secrets out. Choose a normal effort to stop routing.
4. To test control, open an empty editor window and ask OpenCode to type `test` in it without saving. Review each tool request. A screenshot or window text may reach your active model provider.

| Computer | Desktop control |
|---|---|
| Mac | [Peekaboo](https://github.com/openclaw/Peekaboo/blob/v4.11.0/docs/MCP.md) runs in the background. Use **Open Peekaboo** to check Accessibility and Screen Recording. |
| Windows PC, x64 | [Backdesk](https://github.com/pithpusher/backdesk/releases/tag/v0.4.0) uses a virtual pointer. **Use Windows-MCP** switches to [foreground control](https://github.com/CursorTouch/Windows-MCP/tree/v0.9.1) and requires uv. |
| Fedora desktop, KDE Plasma Wayland, x64 | [Computer Use](https://github.com/mirsella/computer-use-mcp) supports a private desktop. Ask for `desktop: "background"` when finding or launching an app. |
| Fedora desktop, GNOME Wayland, x64 or ARM64 | [Wayland MCP](https://github.com/alex-oleshkevich/wayland-mcp) uses the active session. Review the system screen-sharing prompt. |

On Mac, use `/screen In Ableton Live, add a MIDI track` in a regular OpenCode chat for a one-off task. The active model can receive window images. This route uses Peekaboo without starting a live share.

The installer adds an OpenCode [ask rule](https://opencode.ai/docs/permissions/) for `desktop_*`. Shell commands, project overrides and saved approvals have separate permissions. Setup leaves conflicting server settings, denials and commented JSONC for manual review. Run Fedora setup inside your Wayland session.

**Gemini.** [OpenCode](https://opencode.ai/docs/providers/#google) supports API billing or a Google AI Ultra sign-in. For Google AI Pro, sign in to Antigravity and run `agy` in a terminal. On Mac, use **Antigravity → Open in Terminal**. That sign-in only applies to Antigravity.

### Desktop tools

- **OpenCode remote.** Connect both devices to the same Tailscale network. Open OpenCode Desktop and choose **Enable and pair** in the installer. Scan the code in [OpenCode for iPhone](https://opencode.ai/mobile). Anyone with the code and network access can pair. The installer forwards TCP port 49374 through Tailscale Serve to the authenticated local server. **Turn off** removes this route. Paired devices stay authorized.
- **RustDesk.** Install [RustDesk on iPhone](https://apps.apple.com/us/app/rustdesk-remote-desktop/id1581225015). On a Mac with a fresh RustDesk profile, choose **Allow iPhone** before opening RustDesk. This requires one iOS peer on your Tailscale account. Grant RustDesk Screen Recording and Accessibility, leave its window open and connect to the address shown in the installer. Approve each session on the Mac. The listener binds all interfaces on TCP 21118 and limits logins to that phone's Tailscale IPv4 address. Public ID registration is disabled. On Windows, Linux or an existing profile, configure [direct IP access](https://tailscale.com/blog/tailscale-rustdesk-remote-desktop-access) and the allowlist manually.
- **Screen sharing.** Click the monitor icon in a local chat. [ScreenLive](screenlive/#share-in-opencode-desktop) uses your Gemini API key. Mic starts off. Displays are view-only. For a Mac window, enable **Control** to approve each action. Try “Add a MIDI track” in Ableton Live.
- **OpenCode pet.** A floating pig that works through your ongoing duties one at a time, searching the web from a new angle on each check. It starts with no duties. Click it to add one or see what it found, drag it anywhere, stroke it back and forth to pet it, right-click it (or use `/pig-lie`) to have it lie down or get up, or ask any chat to have the pet watch something. It also lies down after three quiet minutes. If Windows animation effects are off it holds still until you choose **Animate** in its panel. `/pig` shows or hides it. Checks are at least 20 minutes apart, at most 24 a day, and use your default model. To use a cheaper one, change the `pet` entry in `opencode.json` to `{ "package": "<same URL>", "options": { "model": "provider/model" } }`. A check can only search and read web pages. Checks run while OpenCode is running. Recompile the art with `node pet/sprite.mjs <sheet.png>`, using a codeg or Codex pet sheet with 8-pixel blocks.

Run `node installer/install-gui.mjs` to check Claude Code, Codex and Antigravity sign-ins. The API keys step connects Claude, OpenAI, Gemini, OpenUncensored and OpenRouter through OpenCode. It accepts environment variables and a Bitwarden `.env` block. Keep custom providers in OpenCode. Review existing provider settings and commented JSONC files if the installer reports a pending sync.

On a Windows PC, if the Codex browser login cannot return to the CLI, enable device code login in ChatGPT security settings and choose **Use a device code** in the installer. Verify the CLI session with `codex login status` in PowerShell.

## Existing checkout

Run these commands from the repo root with Node 22.5+ on Mac, Fedora desktop or Windows PC.

| Task | Command |
|---|---|
| Open the installer | `node installer/install-gui.mjs` |
| Preview changes | `node setup.mjs --dry-run` |
| Refresh writing preferences for new sessions | `node setup.mjs --only rules` |
| Add screen sharing to OpenCode | `node setup.mjs --only oc-live` |
| Install RustDesk and the pet without enabling remote access | `node setup.mjs --only rustdesk,oc-buddy` |
| Install OpenCode Desktop, providers, Jev routing and desktop control | `node setup.mjs --only oc-desktop,opencode,oc-jev,computer-use` |
| Enter or transfer keys via Bitwarden | `node installer/keys.mjs enter` (replace `enter` with `export` or `import` to transfer) |
| Check the installer and updater | `node setup.mjs --selftest` and `node update.mjs --selftest` |

The Jev CLI, the Codex prompt hook and the Jev and Council servers check for updates when they start. Startup refreshes local settings only when this checkout’s Codex prompt hook is installed. They share one check an hour. Already running servers load changes on restart. Full setup also schedules a check every six hours. To remove the schedule, run `node update.mjs --uninstall`.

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

[Model routing and Council](jev-routing/ROUTING.md) · [Pressure test](codex-pressure/) · [Paper lookup](welib-mcp-server/) · [ScreenLive](screenlive/) · [Local inference](local-llm/)

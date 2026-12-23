# ScreenLive

A small native app for Windows, macOS and Linux. Gemini watches your screen live and talks with you.
Codex handles coding and file tasks after you approve them.

## Share in OpenCode Desktop

1. On your Mac, Windows PC or Linux desktop, install Rust and the build dependencies below. Save a Gemini API key in the installer. Under **OpenCode Desktop**, choose **Screen sharing → Install**. From this checkout you can also run `node setup.mjs --only oc-live`. Reopen OpenCode if necessary and allow ScreenLive to run its helper.
2. In a local chat, click the monitor icon beside the model selector, pick a display or Mac window, then **Start**. On Mac, allow Screen Recording for OpenCode in System Settings. Mic starts off. Enabling it may prompt for Microphone access.
3. Toggle **Mic** or **Sound** in the row above the composer. The speech bubble opens the Gemini Live text field. **Stop** ends the share. On Mac, hover over Stop to check if Control + Option + Escape is available. Switching chats or losing the connection ends the session.

The helper sends the selected view, Live messages and optional mic audio to the [Gemini Live API](https://ai.google.dev/gemini-api/docs/live). API charges can apply separately from your Google AI plan. It samples about once a second, skips unchanged frames for up to ten seconds and opens no listening port. Display sharing includes everything visible on that display. The Live conversation stays separate from the regular chat.

Displays are view-only. On macOS 14 or later, select one window and enable **Control** before starting. Ask by voice or through the speech bubble. Peekaboo 4.11 supports clicks, double-clicks, scrolling and dragging within the window. Review each action and choose **Allow once** or **Deny**. Approval expires after 20 seconds. Check the target before approving. An input already sent can take effect after Stop. Peekaboo uses a private temporary snapshot folder for approved actions. A forced quit may leave it behind.

For Ableton Live, try “Add a MIDI track.” The helper also supports adding audio tracks, return tracks and MIDI clips, toggling the browser and switching between Session and Arrangement. It uses [Ableton’s Mac shortcuts](https://www.ableton.com/en/manual/live-keyboard-shortcuts/) only in windows owned by `com.ableton.live`. Check the selection first. Custom bindings, plug-ins or missing focus may prevent the expected result. If Peekaboo cannot confirm the window, the helper stops the action.

Windows and Linux X11 support displays only. The helper disables sharing on Wayland because the capture backend can grab other displays before cropping.

## Standalone setup

1. Copy `.env.example` to `.env` and paste your key from https://aistudio.google.com/api-keys.
   On Google's free tier your screen can be used to improve their products, so use the paid tier for private work.
2. Install the Codex CLI and run `codex login`.
3. Run `ScreenLive.exe` (Windows) or `ScreenLive` (macOS, Linux), tick **Share screen** and **Mic**, then **Go live**.

Pick **Run it** to approve a task from Gemini, or use **Send to Codex** to send it yourself.
Codex runs in a read-only sandbox by default. **Allow file edits** switches to a workspace-write sandbox,
so use a folder under Git. ScreenLive attaches a screenshot to the task while **Share screen** is on.

Choose **Sol low** for mechanical tasks, **Sol medium** for everyday work, **Astra high** for hard tasks,
or **Astra xhigh** for extreme cases. ScreenLive starts on **Sol medium**.

## Codex and screenpipe

- ScreenLive creates regular Codex sessions. Run `codex resume` in the project directory from a terminal, including a Sheprd terminal.
- ScreenLive gives Codex access to screenpipe's search tool when you have configured the server in Codex.
  Start recording with `screenpipe record --disable-audio --disable-telemetry`.

## Build and test

`cargo build --release`, `cargo test`. The default tests use synthetic inputs. Only run `cargo test -- --ignored` when ready for real display capture, audio device access, Codex use and Gemini API charges.
If linking fails with LNK1104, the folder path is too long: set `CARGO_TARGET_DIR` to a short one.

## macOS and Linux

`node setup.mjs` in the repo root builds it for you. By hand: `cargo build --release`, then run `target/release/screenlive`.
Install Rust from https://rustup.rs first.

- macOS: nothing else to install. Allow **Screen Recording** and **Microphone** (System Settings > Privacy & Security)
  for the terminal or app that launches it, then restart that app.
- Linux, Debian/Ubuntu: `sudo apt install build-essential pkg-config clang libclang-dev libssl-dev libasound2-dev libpipewire-0.3-dev libegl-dev libgbm-dev libxcb1-dev libxcb-randr0-dev`
- Linux, Fedora: `sudo dnf install gcc pkgconf-pkg-config clang clang-devel openssl-devel alsa-lib-devel pipewire-devel mesa-libEGL-devel mesa-libgbm-devel libxcb-devel`
- Linux, Wayland: xcap documents screen capture there as not fully supported. It tries the GNOME Shell, the desktop
  portal, then wlroots screenshot interfaces, so some desktops may ask permission or fail. X11 is the reliable choice.

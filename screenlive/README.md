# ScreenLive

A small native app for Windows, macOS and Linux. Gemini watches your screen live and talks with you.
Codex handles coding and file tasks after you approve them.

## Set up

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

- ScreenLive creates regular Codex sessions. Run `codex resume` in the project directory from a terminal, including a DeskFleet terminal.
- ScreenLive gives Codex access to screenpipe's search tool when you have configured the server in Codex.
  Start recording with `screenpipe record --disable-audio --disable-telemetry`.

## Build and test

`cargo build --release`, `cargo test`. Run the live tests with `cargo test -- --ignored`. They use your Codex plan and Gemini quota.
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

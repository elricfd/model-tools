# ScreenLive

A small native app for Windows, macOS and Linux (Rust, no browser engine). Gemini watches your screen live and talks with you;
Claude Code does the work after you approve it.

## Set up

1. Copy `.env.example` to `.env` and paste your key from https://aistudio.google.com/api-keys.
   On Google's free tier your screen can be used to improve their products, so use the paid tier for private work.
2. Sign in to Claude Code once: `claude auth login`
3. Run `ScreenLive.exe` (Windows) or `ScreenLive` (macOS, Linux), tick **Share screen** and **Mic**, then **Go live**.

Claude Code can only read files until you tick **Allow file edits**. Edits are then accepted automatically,
so use a folder under Git. Shell commands still follow your own Claude Code permission rules.

## Codeg and screenpipe

- Codeg: ScreenLive's Claude sessions are normal Claude Code sessions, so import them in Codeg to continue them there.
- screenpipe: installed and connected to Claude Code. It only has something to search while it is recording:
  `screenpipe record --disable-audio --disable-telemetry`.
  ScreenLive lets Claude search it, but blocks its other tools.

## Build and test

`cargo build --release`, `cargo test`. Two tests use your Claude plan and Gemini quota: `cargo test -- --ignored`.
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

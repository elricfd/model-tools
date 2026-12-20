#!/bin/sh
# model-tools on macOS or Fedora in one line:  curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh
# installs whatever is missing (Homebrew on macOS, git, Node 22.5+, GitHub CLI, Python 3.10+, tmux, Rust, and on Fedora
# the ScreenLive build packages), clones the repo, and opens the GUI installer (keys, setup, GitHub & agent logins, Codeg).
# Pass --cli or setup.mjs args for terminal mode:  curl -fsSL https://raw.githubusercontent.com/elricfd/model-tools/main/install.sh | sh -s -- --dry-run
# MODEL_TOOLS_DIR picks the folder (default ~/Documents/Github/model-tools)
set -eu

# everything sits in main so sh has read the whole script before brew, dnf or gh can read stdin, which is this script
main() {
  REPO=https://github.com/elricfd/model-tools.git
  DIR=${MODEL_TOOLS_DIR:-$HOME/Documents/Github/model-tools}
  SUDO=sudo
  if [ "$(id -u)" = 0 ]; then SUDO=; fi

  case "$(uname -s)" in
    Darwin) mac ;;
    Linux) fedora ;;
    *) die "this installer covers macOS and Fedora; on Windows use install.ps1" ;;
  esac
  rust
  npm_prefix

  if [ -d "$DIR/.git" ]; then
    say "Updating $DIR"
    git -C "$DIR" pull --ff-only || say "pull failed (local changes?), continuing with the current checkout"
  else
    mkdir -p "$(dirname "$DIR")"
    if ! GIT_TERMINAL_PROMPT=0 git clone -q "$REPO" "$DIR" 2>/dev/null; then
      if ! gh auth status >/dev/null 2>&1; then
        say "Sign in to GitHub in the browser"
        gh auth login --hostname github.com --git-protocol https --web </dev/tty
      fi
      gh auth setup-git
      git clone -q "$REPO" "$DIR"
    fi
  fi
  cd "$DIR"

  # A failed pull can leave a checkout with the old layout.
  installer=installer
  [ -f "$installer/install-gui.mjs" ] || installer=.
  use_gui=1
  if [ "$#" -gt 0 ]; then use_gui=0; fi
  if [ "$(uname -s)" = Linux ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then use_gui=0; fi
  if [ "${1:-}" = "--cli" ]; then shift; use_gui=0; fi

  if [ "$use_gui" = 1 ]; then
    say "Opening the GUI installer window"
    node "$installer/install-gui.mjs" </dev/tty
    say "Done. Open a new terminal so the PATH changes apply."
    return
  fi

  say "API keys"
  node "$installer/keys.mjs" enter </dev/tty
  say "node setup.mjs $*"
  # a failed step leaves setup's exit code at 1; its table already names the step, so the install carries on
  node setup.mjs "$@" </dev/tty || true

  codex_bin=$(node --input-type=module -e 'import { findCodex } from "./setup.mjs"; process.stdout.write(findCodex() || "")')
  if [ -n "$codex_bin" ] && ! "$codex_bin" login status >/dev/null 2>&1; then
    say "Sign in to Codex"
    if [ "$(uname -s)" = Linux ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
      "$codex_bin" login --device-auth </dev/tty || say "sign in later with: codex login --device-auth"
    else
      "$codex_bin" login </dev/tty || say "sign in later with: codex login"
    fi
  fi
  say "Done. Open a new terminal so the PATH changes apply."
}

# adds a line to a shell startup file once
remember() { grep -qsF "$1" "$2" || printf '\n%s\n' "$1" >>"$2"; }
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }
# setup needs Node 22.5+ (node:sqlite in codeg-config) and Python 3.10+ (sci-hub server)
node_ok() { has node && node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 5) ? 0 : 1)'; }
py_ok() { has python3 && python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'; }

brew_env() {
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "$b" ]; then eval "$("$b" shellenv)"; return; fi
  done
}

mac() {
  brew_env
  if ! has brew; then
    say "Installing Homebrew (sudo asks for your Mac password)"
    sudo -v </dev/tty
    NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/null
    brew_env
    # the unattended install leaves the shell profile alone, so new terminals would not find brew
    remember "eval \"\$($(command -v brew) shellenv)\"" "$HOME/.zprofile"
  fi
  want=
  has git || want="$want git"
  node_ok || want="$want node"
  has gh || want="$want gh"
  py_ok || want="$want python"
  has tmux || want="$want tmux"
  if [ -n "$want" ]; then
    say "brew install$want"
    # shellcheck disable=SC2086
    brew install $want </dev/null
  fi
}

fedora() {
  has dnf || die "this installer covers Fedora (dnf); elsewhere install git, Node 22.5+, gh, Python 3.10+ and Rust, then run node setup.mjs"
  want=
  has git || want="$want git"
  node_ok || want="$want nodejs"
  has npm || want="$want npm"
  has gh || want="$want gh"
  py_ok || want="$want python3"
  has tmux || want="$want tmux"
  # ScreenLive build packages, from screenlive/README.md
  for p in gcc pkgconf-pkg-config clang clang-devel openssl-devel alsa-lib-devel pipewire-devel mesa-libEGL-devel mesa-libgbm-devel libxcb-devel; do
    rpm -q "$p" >/dev/null 2>&1 || want="$want $p"
  done
  if [ -n "$want" ]; then
    say "dnf install$want${SUDO:+ (sudo asks for your password)}"
    # shellcheck disable=SC2086
    $SUDO dnf install -y $want </dev/null
  fi
  node_ok || say "Node $(node -v) is older than 22.5, so setup skips codeg-config; a newer Fedora release ships a newer nodejs"
}

rust() {
  if [ -f "$HOME/.cargo/env" ]; then . "$HOME/.cargo/env"; fi
  if ! has cargo; then
    say "Installing Rust (rustup), for ScreenLive"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
    . "$HOME/.cargo/env"
  fi
}

# a system Node (Fedora's, or the macOS .pkg) keeps global packages under root, so npm install -g in setup would fail
npm_prefix() {
  prefix=$(npm config get prefix)
  if [ ! -w "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib" ]; then
    say "npm global packages go to ~/.local"
    npm config set prefix "$HOME/.local"
    case "${SHELL:-}" in */zsh) rc=$HOME/.zshrc ;; *) rc=$HOME/.bashrc ;; esac
    grep -qs '\.local/bin' "$rc" || remember 'export PATH="$HOME/.local/bin:$PATH"' "$rc"
  fi
  export PATH="$HOME/.local/bin:$PATH"
}

main "$@"

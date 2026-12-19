# Pressure-test for Codex

Run `node setup.mjs --only codex-files,rules,routing` from the repository root. Setup installs the skill and its helper in `~/.agents/skills/pressure-test/` and adds the routing instructions to the managed block in `~/.codex/AGENTS.md`.

Invoke `$pressure-test` with a decision. Three independent Sol agents use medium effort to examine the proposal. An Astra judge reads their positions and the neutral question at high effort, or xhigh for extreme work.

Run `node codex-pressure/pressure-test/pt.mjs --selftest` to check the blind review.

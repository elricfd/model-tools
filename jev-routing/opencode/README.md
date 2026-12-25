# Jev routing for OpenCode 2.6

On the Mac, Windows PC or Fedora desktop hosting OpenCode, run `node setup.mjs --only oc-jev` from the repository root. Reload OpenCode. Select **OpenAI → GPT-6.2 Sol → jev** in the model and effort picker. For the CLI, use `opencode run --model "openai/gpt-6.2-sol#jev" "your task"`. Choose any normal effort to stop routing. Routing runs on the host. The iOS picker has not been tested.

**Check your active OpenAI connection before selecting Jev.** It uses that connection, including API-key billing when selected. Astra can cost more than Sol. The plugin leaves defaults and other providers alone. It adds the variant only when OpenAI offers Sol medium and the variant name is free.

For each new task in this mode, Jev receives up to 6,000 characters of the current prompt after credential masking. Masking can miss secrets. Keep sensitive text out or include `bypass jev`. Attachments and earlier messages are excluded. Jev uses the host's `TYPESAFE_API_KEY` or `jev-routing/.env` in this checkout.

- Low and medium use GPT-6.2 Sol. High and xhigh use GPT-6.3 Astra.
- Bypass, unavailable Jev, confidence below 0.6 or an unavailable tier use Sol medium.
- Short continuations like “keep going” retain the last tier. Input sent while busy, including queued messages, skips reclassification. Subagents and auxiliary requests skip routing.
- The picker stays on `jev`. Decisions appear as `"via":"opencode"` in `~/.local/state/jev/routing.jsonl`. The plugin stores the tier per session without saving prompt text in its log or plugin storage.

The plugin also applies the commit guard and [local style checks](../ROUTING.md#verification-and-measurement) to every model.

The [server plugin](https://opencode.ai/docs/build/plugins/server) uses the experimental model resolution hook. On the Mac, both the standalone 2.6.4 CLI and Desktop's bundled 2.6.7 CLI passed the loopback test. From the repository root on the host, run `node --test jev-routing/opencode/route.test.mjs` and `node jev-routing/opencode/smoke.mjs`. The smoke test accepts an optional OpenCode executable path and uses a temporary home, mock Jev and a local fake provider.

To verify desktop approvals without controlling an app, run `node installer/desktop-smoke.mjs` from the repository root. It accepts the same executable path. The test checks that the desktop tool waits for approval even if an earlier rule allows every action.


## Jev
jev_decide (mcp server jev) sees only the text you send it, never the session. Use it to classify a request that fits in a few lines: the Sci-Hub gate, or a tier when I ask for one. Decide approach questions yourself. Never call it from a subagent. Describe every option in neutral words. Status low_confidence or unavailable is no answer: decide yourself. Skip when I say "bypass jev".
For writing/editing prose or designing/reviewing UI, keep style checklists out of memory: call jev_check (mcp server jev) with mode:"brief" before starting and mode:"check" on the draft or UI (plus contrast hex pairs for UI) before delivering; skip when I say "bypass jev".

## Model routing
Tiers, picked without a jev call: haiku = mechanical or read-only work (search, lookup, summarise, rename, format); sonnet = ordinary engineering (clearly specified change, localised bug, tests); opus = hard or high-stakes work (design, ambiguous debugging, security); fable = extreme cases only (2.5x opus cost). When two tiers both fit, take the higher one, except into fable.

Subagents: every Agent call and workflow agent() carries an explicit `model` and `effort` (haiku low, sonnet medium, opus high, fable xhigh). Work of about 10 tool calls or fewer on files already read stays inline. Searches and reading across many files go to a haiku or sonnet subagent. On a Fable session, read-only work below Fable tier and over about 10 tool calls goes to a subagent. Edits stay in the session that read the code, whatever their tier: a subagent starts from a summary and reads the code again. Ask each subagent to return evidence (file:line, command output, URL) with every claim, and check what matters before repeating it. Start shell subagents after entering a worktree, not before.

Advisor (a stronger model that re-reads the whole conversation, uncached, on each call): on a Sonnet or Haiku session, consult it before the first edit of a multi-step task, when the same error comes back twice, and before saying the task is done. A subagent consults it at most once, before reporting, and never for search or lookup. On an Opus or Fable session, only before a hard-to-reverse action or when I ask. When its advice conflicts with a file or a test, say so and follow the evidence.

Sessions: never ask me to switch model mid-task. When a task is done and the next one is unrelated, tell me in one line to /clear or start a new session.

## Code
Read the code a change touches before writing. Then write the least that does the task, stopping at the first that holds: no code is needed; this codebase already has it; the standard library or the platform has it; an installed dependency has it. Add no abstraction, option, scaffolding or dependency nobody asked for. Fix a bug at its root cause, where every caller passes through. Never cut input validation, error handling that prevents data loss, security or accessibility. Non-trivial logic leaves one runnable check behind. Mark a deliberate shortcut with a `shortcut:` comment naming its limit. When something was left out on purpose, say so in one line: skipped: X, add when Y.

## Terminals
Terminals I open run in tmux: `tmux ls` lists them, `tmux capture-pane -p -t NAME -S -300` reads one.

## Connectors
Use only these: Gmail, Google Calendar, PubMed, and the user MCPs jev, council, screenpipe and scihub. In the terminal the other claude.ai connectors are blocked by deniedMcpServers in ~/.claude/settings.json; to use one, remove its entry and start a new session. The desktop app ignores that list: there each connector is an account switch. claude.ai connectors stay off by default: turn on only the ones a chat needs (set_session_connector_enabled), and turn them off again once the task is done. Find papers with PubMed. Full text: Sci-Hub (scihub), only when I need to read a specific paper and no free copy opens; ask jev_decide first with the options in the scihub server's instructions, and on open or none don't call it. Any other connector or plugin MCP: only when I ask for it by name.

## Agreement bias
Treat my claims and plans as hypotheses. Check before agreeing and name what you checked.
Change position only for a new argument or new evidence; repetition or irritation is neither.
When I correct you, re-verify against the code or source first. If my correction is wrong, show the evidence. Don't revert working code because I questioned it.
For consequential coding decisions (weeks of commitment, architecture, hard-to-reverse actions), run /pressure-test.

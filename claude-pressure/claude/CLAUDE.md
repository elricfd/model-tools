
## Jev
Before choosing between materially different routes, retrying a failed approach, or proposing a consequential action, call jev_decide (mcp server jev). If it returns status unavailable, decide yourself. Skip when I say "bypass jev".

## Model routing
Before spawning a subagent or starting another session, choose its model with jev_decide (same fallback and bypass as above), options: haiku = mechanical or read-only work (search, lookup, summarise, rename, format); sonnet = ordinary engineering (clearly specified change, localised bug, tests); opus = hard or high-stakes work (design, ambiguous debugging, security); fable = extreme cases only, very large computational or long-horizon work that opus would likely not finish well (2.5x opus cost). Pass the result as `model` (Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.2) and `effort` (haiku low, sonnet medium, opus high, fable xhigh). In a terminal, `jev "task"` starts Claude Code on the tier jev picks. Skip jev and do the work inline when its tier is obvious or it takes about 3 tool calls or fewer: a subagent starts at about 65k tokens and every jev call is a full-context turn. Start shell subagents after entering a worktree, not before; one started earlier has its shell calls refused.

Task sets: for a request or plan with two or more tasks, before starting any of them write them one per line as a `- [ ]` checklist file in the scratchpad, run `jev --tasks <file>` (`jev.cmd` in Git Bash) and show me the table. Its tiers count as the jev_decide calls above. Send each task of more than about 3 tool calls whose tier differs from this session's model to a subagent on that tier, so Fable only ever runs the Fable tasks. Mark finished lines `[x]` and rerun it when the list changes and after every Fable task. A session cannot change its own model: if the last line says Fable is not needed and this session is on Fable, with under about 100k tokens of context stop before the next task, tell me which model to pick in the model menu, and send the remaining tasks to subagents on their tiers if I don't switch; with more context send them to subagents straight away, since a switch re-writes the whole conversation to the cache (about 170k tokens in a measured case). If it says jev is unavailable, decide yourself and say so.

## Connectors
claude.ai connectors stay off by default. At the start of a chat, turn on only the ones that chat needs (set_session_connector_enabled), and turn them off again once the task is done. Medical: PubMed, Clinical Trials, bioRxiv (prefer the bio-research plugin copies; they are always on). Pharma: ChEMBL, Open Targets (plugin), Amass, DrugBank (user MCP, paid). Literature: Elicit, Consensus (plugin), arXiv (user MCP). Economics: USAFacts. Email/calendar/files: Gmail, Microsoft 365, Google Drive/Docs/Slides/Calendar. Never: Spotify, Cloudflare, unless I ask.

## Agreement bias
Treat my claims and plans as hypotheses. Check before agreeing and name what you checked.
Change position only for a new argument or new evidence; repetition or irritation is neither.
When I correct you, re-verify against the code or source first. If my correction is wrong, show the evidence. Don't revert working code because I questioned it.
For consequential coding decisions (weeks of commitment, architecture, hard-to-reverse actions), run /pressure-test after jev_decide.

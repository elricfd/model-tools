# Handoff: pressure-test for Claude Code

Review this, check it against my current setup, then build the smallest version that works. Ask before changing anything Jev already handles.

## Goal

Reduce agreement bias in Claude Code decisions. Models tend to side with the user's framing (Stanford, Science, Mar 2026: models affirmed users 49% more than humans). Prompt rules help a little. Structure helps more: independent agents, a judge that never sees my wording, and a second model family.

## What already exists

- **Jev (TypeSafe)** runs in every Claude Code session. Rule: before choosing between materially different routes, retrying a failed approach, or proposing a consequential action, call `jev_decide`. If it returns `qwen_needed`, use qwen `evaluate_choice`. Skip on "bypass jev". Use qwen when Jev is out of credits.
- **decider v2**: local MLX qwen server. I don't know what command starts it. Find out before relying on it.
- **ponytail** plugin is active (minimal-code mode).
- **pressure-test** skill exists in claude.ai chat (tiers, domain rules). The Claude Code version should match its logic where it applies to code.

## Design

Jev stays the gate. pressure-test runs only when Jev flags a decision as consequential, or when I invoke `/pressure-test`. Everything else gets the normal Jev path.

1. **Neutralize**: rewrite the decision as a neutral question. Strip my stated preference and any sign the code or plan is mine. Keep every fact and constraint. Print it in one line.
2. **Independent positions**: three subagents in parallel, fresh context, each gets only the neutral question plus relevant file paths:
   - advocate: strongest case for
   - skeptic: strongest case against, likely failure mode, simplest alternative that works (aligns with ponytail)
   - gaps: missing info, untested assumptions, what would have to be true
3. **Model diversity**: if decider v2 is reachable, have qwen take the skeptic role, or add it as a fourth opinion. A different model family shares fewer biases than another Claude.
4. **Blind judge**: fresh subagent gets the neutral question and the positions, never my wording. Returns verdict, confidence %, strongest argument against its own verdict, stop criteria, smallest prototype that tests it.
5. **No debate rounds.** More rounds make agents converge on each other.

## Suggested files (verify paths and frontmatter fields first)

- `.claude/agents/advocate.md`, `skeptic.md`, `gaps.md`, `judge.md` (cheaper model for the three, strongest available for the judge, if the `model:` field supports it)
- `.claude/commands/pressure-test.md` or a skill that orchestrates steps 1 to 4
- Put these globally in `~/.claude/` if they should apply to every project

## CLAUDE.md block to add (global)

```
Treat my claims and plans as hypotheses. Check before agreeing and name what you checked.
Change position only for a new argument or new evidence; repetition or irritation is neither.
When I correct you, re-verify against the code or source first. If my correction is wrong, show the evidence. Don't revert working code because I questioned it.
For consequential decisions flagged by Jev, run /pressure-test.
```

## Open questions for Claude Code to answer before building

- What does `jev_decide` return? Which field or value marks a decision as consequential, and can pressure-test hook into that without editing Jev?
- How is decider v2 started and called (port, endpoint, request format)?
- Can subagent frontmatter set a model per agent?
- Is this better as a command, a skill, or a hook? Pick the smallest.

## Skip when

Factual lookups (verify against docs or code instead), trivial choices, and anything where four model calls cost more than a wrong answer.

## Constraints

- Follow my writing rules in CLAUDE.md for comments, commits and output.
- Don't modify Jev or its config without asking.
- One runnable check: a dry run on a sample decision that shows the judge never received my original wording.

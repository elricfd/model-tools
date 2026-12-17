# Handoff: pressure-test for Claude Code

Status, 2026-12-15: built. The command is `claude/commands/pressure-test.md` and its helper is `claude/pressure-test/pt.mjs`; both are copied to `~/.claude/`. This file is the spec, updated to match what was built and my current setup.

## Goal

Reduce agreement bias in Claude Code decisions. Models tend to side with the user's framing (Stanford, Science, Mar 2026: models affirmed users 49% more than humans). Prompt rules help a little. Structure helps more: independent agents and a judge that never sees my wording.

## What already exists

- **Jev (TypeSafe)** is in every Claude Code session as `jev_decide`. It sees only the text sent to it and classifies a short request: the Sci-Hub gate, or a model tier when I ask for one. Claude decides approach questions itself. Status `low_confidence` (under 0.6) or `unavailable` is no answer. Skip on "bypass jev".
- **Code section** in `CLAUDE.md`: least code that does the task, root-cause fixes, one runnable check. It replaced the ponytail plugin on 2026-12-15.
- **pressure-test** skill exists in claude.ai chat (tiers, domain rules). The Claude Code version should match its logic where it applies to code.

## Design

pressure-test runs when I invoke `/pressure-test`, or when the Agreement bias rule in `CLAUDE.md` calls for it (weeks of commitment, architecture, hard-to-reverse actions). Jev does not gate it: across 319 logged calls reviewed on 2026-12-15, Jev picked the caller's first-listed option 85% of the time.

1. **Neutralize**: rewrite the decision as a neutral question. Strip my stated preference and any sign the code or plan is mine. Keep every fact and constraint. Print it in one line.
2. **Independent positions**: three fresh `general-purpose` agents in parallel (sonnet, medium effort), each given only the neutral question plus relevant file paths, each under 250 words:
   - advocate: strongest case for
   - skeptic: strongest case against, likely failure mode, simplest alternative that works
   - gaps: missing info, untested assumptions, what would have to be true
3. **Blind judge**: `pt.mjs judge` builds the judge's input from the neutral question and the positions, and fails if my wording or first person leaked. A fresh agent (opus, high effort; fable, xhigh on a Fable session) reads that file only. It returns verdict, confidence %, strongest argument against its own verdict, stop criteria, smallest prototype that tests it.
4. **No debate rounds.** More rounds make agents converge on each other.

## Files

- `~/.claude/commands/pressure-test.md`: the command, runs steps 1 to 3
- `~/.claude/pressure-test/pt.mjs`: `judge`, `--selftest`
- `~/.claude/pressure-test/last/`: run files, overwritten each run
- No agent definition files. The positions and the judge are `general-purpose` agents with model and effort set on each call.

## CLAUDE.md block (global, Agreement bias section)

```
Treat my claims and plans as hypotheses. Check before agreeing and name what you checked.
Change position only for a new argument or new evidence; repetition or irritation is neither.
When I correct you, re-verify against the code or source first. If my correction is wrong, show the evidence. Don't revert working code because I questioned it.
For consequential coding decisions (weeks of commitment, architecture, hard-to-reverse actions), run /pressure-test.
```

## Answers to the original open questions

- `jev_decide` returns status, choice, probabilities and confidence. No field marks a decision as consequential, so pressure-test does not hook into Jev.
- No local model takes part. A Qwen 14B skeptic on Ollama was removed on 2026-12-15: it saw only the one-line question, never the code, and gave the judge two skeptics against one advocate.
- Model and effort are set per agent call, so no subagent frontmatter is needed.
- The judge is never weaker than the session model (changed 2026-12-17): a weaker reviewer lowered accuracy from 91.4% to 82.8% in Xiang et al., arXiv 2607.21656. The three positions stay. That study and the ones favouring a single reviewer (arXiv 2610.34577, 2611.23283) cover code review; none tests role-split positions that never see each other.
- It is a command with one helper script.

## Skip when

Factual lookups (verify against docs or code instead), trivial choices, and anything where four model calls cost more than a wrong answer. A smaller choice with a tradeoff gets the light pass: neutral question, strongest case against the favored option, what would change the answer, recommendation with confidence %, no agents.

## Constraints

- Follow my writing rules in CLAUDE.md for comments, commits and output.
- Don't modify Jev or its config without asking.
- One runnable check: `node pt.mjs --selftest` shows that a neutral question passes and that leaked wording and first person are caught.

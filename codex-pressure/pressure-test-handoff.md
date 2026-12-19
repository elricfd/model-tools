# Handoff: pressure-test for Codex

The skill is `pressure-test/SKILL.md` and its helper is `pressure-test/pt.mjs`; both are copied to `~/.agents/skills/`. This file is the spec, updated to match what was built and my current setup.

## Goal

Reduce agreement bias in Codex decisions. Models tend to side with the user's framing (Stanford, Science, Mar 2026: models affirmed users 49% more than humans). Prompt rules help a little. Structure helps more: independent agents and a judge that never sees my wording.

## What already exists

- **Jev (TypeSafe)** is in every Codex session as `jev_decide`. It sees only the text sent to it and classifies a short request: the Sci-Hub gate, or a model tier when I ask for one. Codex decides approach questions itself. Status `low_confidence` (under 0.6) or `unavailable` is no answer. Skip on "bypass jev".
- **Code section** in `AGENTS.md`: least code that does the task, root-cause fixes, one runnable check. It replaced the ponytail plugin on 2026-12-15.
- **pressure-test** skill exists in chat (tiers, domain rules). The Codex version should match its logic where it applies to code.

## Design

pressure-test runs when I invoke `$pressure-test`, or when the Agreement bias rule in `AGENTS.md` calls for it (weeks of commitment, architecture, hard-to-reverse actions). Jev does not gate it: across 319 logged calls reviewed on 2026-12-15, Jev picked the caller's first-listed option 85% of the time.

1. **Neutralize**: rewrite the decision as a neutral question. Strip my stated preference and any sign the code or plan is mine. Keep every fact and constraint. Print it in one line.
2. **Independent positions**: three fresh independent agents in parallel (gpt-6.2-sol, medium effort), each given only the neutral question plus relevant file paths, each under 250 words:
   - advocate: strongest case for
   - skeptic: strongest case against, likely failure mode, simplest alternative that works
   - gaps: missing info, untested assumptions, what would have to be true
3. **Blind judge**: `pt.mjs judge` builds the judge's input from the neutral question and the positions, and fails if my wording or first person leaked. A fresh agent (gpt-6.3-astra at high effort, or xhigh for extreme work) reads that file only. It returns verdict, confidence %, strongest argument against its own verdict, stop criteria, smallest prototype that tests it.
4. **No debate rounds.** More rounds make agents converge on each other.

## Files

- `~/.agents/skills/pressure-test/SKILL.md`: the skill instructions
- `~/.agents/skills/pressure-test/pt.mjs`: `judge`, `--selftest`
- `~/.codex/pressure-test/last/`: run files, overwritten each run
- No agent definition files. The positions and the judge are independent agents with model and effort set on each call.

## AGENTS.md block (global, Agreement bias section)

```
Treat my claims and plans as hypotheses. Check before agreeing and name what you checked.
Change position only for a new argument or new evidence; repetition or irritation is neither.
When I correct you, re-verify against the code or source first. If my correction is wrong, show the evidence. Don't revert working code because I questioned it.
For consequential coding decisions (weeks of commitment, architecture, hard-to-reverse actions), use the $pressure-test skill.
```

## Answers to the original open questions

- `jev_decide` returns status, choice, probabilities and confidence. No field marks a decision as consequential, so pressure-test does not hook into Jev.
- No local model takes part. A Qwen 14B skeptic on Ollama was removed on 2026-12-15: it saw only the one-line question, never the code, and gave the judge two skeptics against one advocate.
- Model and effort are set per agent call, so no subagent frontmatter is needed.
- The judge is never weaker than the session model (changed 2026-12-17): a weaker reviewer lowered accuracy from 91.4% to 82.8% in Xiang et al., arXiv 2607.21656. The three positions stay. That study and the ones favouring a single reviewer (arXiv 2610.34577, 2611.23283) cover code review; none tests role-split positions that never see each other.
- It is a skill with one helper script.

## Skip when

Factual lookups (verify against docs or code instead), trivial choices, and anything where four model calls cost more than a wrong answer. A smaller choice with a tradeoff gets the light pass: neutral question, strongest case against the favored option, what would change the answer, recommendation with confidence %, no agents.

## Constraints

- Follow my writing rules in AGENTS.md for comments, commits and output.
- Don't modify Jev or its config without asking.
- One runnable check: `node pt.mjs --selftest` shows that a neutral question passes and that leaked wording and first person are caught.

---
description: Pressure-test a consequential coding decision with independent agents and a blind judge
argument-hint: [decision]
---

Pressure-test this decision: $ARGUMENTS
(If empty, use the decision currently under discussion.)

My enthusiasm, effort already spent and stated hopes are not evidence. Never weigh them.

Skip for factual lookups (check the code or docs instead) and trivial choices. For a smaller choice with a real tradeoff, do the light pass: neutral one-line question, strongest case against the option I seem to favor, what would change the answer, recommendation with confidence %. No agents. Otherwise run all steps. State the tier in one line first.

Run files go in `~/.claude/pressure-test/last/` (overwrite each run). Helper: `node "$HOME/.claude/pressure-test/pt.mjs"`.

Models: before each spawn, pick model and effort with jev_decide per the Model routing rule. Give Jev only the role and the neutral question, never my wording. If Jev is unavailable, use sonnet/medium for the three positions and opus/high for the judge.

1. **Neutralize.** Write my wording verbatim to `last/original.txt`. Rewrite the decision as a neutral question: no stated preference, no first person, no sign the code or plan is mine, statements turned into questions, every fact and constraint kept. Write it to `last/neutral.txt` and print it in one line. Don't wait.

2. **Independent positions.** In one message, spawn three fresh `general-purpose` agents (not forks). Each prompt is only the neutral question, the relevant file paths, and one role:
   - advocate: strongest case for.
   - skeptic: strongest case against, the most likely failure mode, the simplest alternative that works.
   - gaps: missing information, untested assumptions, what would have to be true.
   Each reads the files it needs, cites file:line or sources for factual claims, and stays under 250 words. In the same message run `pt.mjs qwen` (a second skeptic from another model family; it says so and moves on if Ollama is down).
   Save each agent's reply verbatim to `last/advocate.txt`, `last/skeptic.txt`, `last/gaps.txt`.

3. **Blind judge.** Run `pt.mjs judge`. It builds `last/judge.txt` from the neutral question and the positions only, and fails if my wording or first person leaked. On failure, fix `neutral.txt`, rerun steps 2 and 3. Then spawn one fresh `general-purpose` agent with exactly this prompt and nothing else:
   > Read ~/.claude/pressure-test/last/judge.txt. It holds a decision and independent positions on it. You may read the code it names. Return: verdict; confidence %; the strongest argument against your own verdict; stop criteria (observable results that mean change course); the smallest prototype that tests the verdict. Under 250 words.

4. **Report.** Give the judge's output without softening. If my framing leaned one way and the verdict went the other, say so in the first line. Then: verdict, counterargument, stop criteria, prototype, and one line noting where qwen agreed or disagreed.

No debate rounds: agents never see each other's positions, only the judge sees them all.

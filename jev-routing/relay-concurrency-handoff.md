# Handoff: let the Max relay run more than one `claude -p` at a time

Status: done 2026-12-09 on branch `harness`; measurements in ROUTING.md (Claude through Max, Parallel runs).
Written 2026-12-09 from the MCP audit. Not done from this list: the `idleTimeout` mutant (Bun.serve is not in the
selftest; checked live instead).
File: `jev-routing/claude-max-relay.mjs` (179 lines). Unit: `local-llm/jev-max-relay.service` (runs under Cherry's bun).

## The problem

`run()` calls `spawnSync` (`claude-max-relay.mjs:80`). Bun's event loop is blocked for the whole `claude -p` run,
so the relay serves one request at a time. Three things follow:

- **`deliberate` is serial for Claude.** council sends opus, sonnet and fable together (`Promise.all`,
  `council.mjs:508`); the relay answers them one after another.
- **Abandoned runs keep billing.** council gives up after 10 minutes (`AbortSignal.timeout`, `council.mjs:343`,
  `TIMEOUT` at `:150`). A request that waited behind others is aborted on council's side while the relay still
  runs it, and the run counts against the Max windows. Nothing kills the child when the client goes away.
- **One slow run blocks everything.** Every Claude route and `/healthz` wait up to `TIMEOUT` (600 s,
  `claude-max-relay.mjs:19`) behind it.

## Proposed fix

1. **Async spawn.** Replace `spawnSync` with `spawn` from `node:child_process` (works under both bun and node,
   so the selftest keeps running under node). Collect stdout and stderr, write the prompt to stdin, resolve on
   `close`. Keep the 32 MB cap by counting bytes and killing the child past it.
2. **Kill on timeout and on client abort.** A `setTimeout(TIMEOUT)` that kills the child (don't rely on the
   `timeout` option of async `spawn`; check bun honours it before using it). Also kill when `req.signal`
   aborts, so a run council gave up on stops billing. **Verify first** that Bun's `Request.signal` fires on a
   client disconnect for this Bun version; if it does not, the timeout is the only bound.
3. **`idleTimeout: 0` in `Bun.serve`.** Required. Bun's default idle timeout is 10 s; the audit confirmed it
   cuts an async handler at 10 s ("timed out a request after 10 seconds"), while today's sync handler only
   survives because it blocks the loop. Bun's maximum non-zero value is 255 s, under a long fable run, so 0
   (off) is the only workable setting. The kill timer in step 2 is what bounds a request.
4. **A small cap.** At most 3 concurrent runs (opus, sonnet and fable from one `deliberate`), the rest wait in
   a FIFO. Each `claude -p` is a full Node process, and parallel runs draw on the same Max windows as
   interactive Claude Code. `--parallel N` flag, default 3.
   `// ponytail: in-process counter; per-model limits if the Max windows start refusing parallel runs`
5. **Image names that cannot collide.** `placeImages` names files `${Date.now()}-${i}-${name}` (`:62`). Two
   concurrent requests in the same millisecond with the same name overwrite each other. Use `randomUUID()`
   instead of `Date.now()`, and delete the placed files once the run finishes (they are only for that run).
6. **Timeout order.** Set the relay's `TIMEOUT` a little under council's 10 minutes (590 s), so the relay
   returns its own error instead of council aborting first and the relay finding out only through step 2.

`/healthz` and `/v1/models` then answer during a long run with no further change. The Host gate (`hostOk`) and
the key check stay first in `handle()`.

## Checks to add (selftest, offline)

The selftest already calls `handle()` directly. Point `CLAUDE_BIN` at a fake: a node script that sleeps for
an argument-controlled time and prints the JSON shape `run()` parses (`result`, `stop_reason`, `usage`).

- **Parallel:** two requests that each sleep 1 s finish in well under 2 s together.
- **Cap:** with `--parallel 1`, the same two take about 2 s.
- **Abort kills:** abort a request's `AbortController` mid-run; the fake's pid is gone shortly after.
- **Timeout kills:** with a 1 s `TIMEOUT` and a 3 s sleep, the request gets an error and the child is gone.
- **Refusal still passes through:** exit 1 with `stop_reason: "refusal"` still returns `content_filter` and empty content.

Mutants for `check.mjs` (each must be caught): drop the abort listener; drop the cap check; set
`idleTimeout` back to the default (only catchable if a selftest request outlives 10 s, so keep the long test
cheap or leave this one as a manual check below).

## Rollout and measurement

1. `node check.mjs` green, and `bun jev-routing/claude-max-relay.mjs --selftest` with Cherry's bun
   (`~/.var/app/com.cherry_ai.CherryStudio/.cherrystudio/bin/bun`), since the unit runs under bun.
2. `systemctl --user restart jev-max-relay.service`, then `/healthz` with the real Host returns 200 and a forged
   Host 403.
3. Fire three one-sentence asks at once (opus, sonnet, fable) with `probe.mjs` or curl. Today they take about
   the sum of their times (3.2 + 3.8 + 3.2 s in ROUTING.md); after the change, about the longest one.
4. During a long run, `/healthz` answers at once.
5. Add the measured numbers to ROUTING.md under the Max relay section, dated.

## Not in scope

- Streaming responses: council reads whole bodies.
- Retry logic in the relay: council owns retries and fallback.
- The Antigravity relay (`antigravity-relay.mjs`) is already async `fetch`, so it does not have this problem.

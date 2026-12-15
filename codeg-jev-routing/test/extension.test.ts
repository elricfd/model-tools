import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createTestHost } from "@spacering-net/codeg-extension/testing"
import extension from "../src/index.js"
import { summarizeRouting, type RoutingEvent } from "../src/routing.js"

const temps: string[] = []
afterEach(() => {
  delete process.env.JEV_ROUTING_LOG
  delete process.env.JEV_USAGE
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("summarizeRouting", () => {
  it("reports idle when no events exist", () => {
    const s = summarizeRouting([], [], 1_000_000)
    expect(s.statusBar.text).toBe("Jev: idle")
    expect(s.statusBar.tone).toBe("neutral")
    expect(s.navBadge.count).toBe(0)
  })

  it("tracks in-flight council hops and clears badge on completion", () => {
    const now = 1_000_000
    const evs: RoutingEvent[] = [
      { t: now - 3000, id: "a1", kind: "council", phase: "start", requested: "opus", alias: "opus", model: "claude-opus-5-5", provider: "Claude Max", stance: "reverse-engineering", effort: "high" },
      { t: now - 1500, id: "a1", kind: "council", phase: "hop", from: "opus", to: "kimi", model: "kimi-k3.1-pro-uncensored", why: "empty answer, content_filter" },
      { t: now - 1400, id: "a1", kind: "council", phase: "start", requested: "opus", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering" },
    ]
    const live = summarizeRouting(evs, [], now)
    expect(live.statusBar.tone).toBe("attention")
    expect(live.statusBar.text).toContain("opus -> kimi")
    expect(live.navBadge.count).toBe(1)

    const done = summarizeRouting(
      [...evs, { t: now, id: "a1", kind: "council", phase: "done", requested: "opus", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering", hops: 1, ms: 3000, err: 0 }],
      [],
      now
    )
    expect(done.navBadge.count).toBe(0)
    expect(done.statusBar.text).toBe("Jev: opus -> kimi [reverse-engineering]")
    expect(done.panelState.routeRows[0][1]).toBe("opus -> kimi")
    expect(done.panelState.routeRows[0][5]).toBe("ok (1 hop)")
  })

  it("summarizes jev_decide choices and tier picks", () => {
    const now = 2_000_000
    const s = summarizeRouting(
      [
        { t: now - 5000, kind: "tier", phase: "done", tier: "sonnet", model: "claude-sonnet-5-5", effort: "medium", via: "jev", task: "fix parser bug" },
        { t: now - 1000, id: "d1", kind: "decide", phase: "done", question: "Use declarative panel?", choice: "declarative", confidence: 0.99, status: "ok", ms: 180 },
      ],
      [],
      now
    )
    expect(s.statusBar.text).toBe("Jev: declarative (99%)")
    expect(s.panelState.decisionRows[0]).toEqual(["1s", "declarative", "99%", "Use declarative panel?"])
    expect(s.panelState.routeRows[0][1]).toBe("tier:sonnet")
  })
})

describe("codeg-jev-routing extension runtime", () => {
  it("sets status bar on activate, handles refresh and open commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeg-jev-ext-"))
    temps.push(dir)
    const rlog = join(dir, "routing.jsonl")
    const ulog = join(dir, "usage.jsonl")
    writeFileSync(
      rlog,
      JSON.stringify({ t: Date.now(), id: "c1", kind: "council", phase: "done", requested: "opus", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering", hops: 1, ms: 1200, err: 0 }) + "\n"
    )
    writeFileSync(ulog, "")
    process.env.JEV_ROUTING_LOG = rlog
    process.env.JEV_USAGE = ulog

    const host = createTestHost({ grantedCapabilities: [] })
    host.mock("ui/openPanel", {})
    await host.load(extension)

    expect(host.statusBar.get("active")?.text).toContain("opus -> kimi")
    const summary = await host.requestPanel("main", "refresh")
    expect(String(summary)).toContain("1 routes")
    expect(host.panelPosts.length).toBeGreaterThan(0)

    await host.invokeCommand("open")
    host.assertCalled("ui/openPanel", { panel: "main" })

    await host.unload()
  })
})

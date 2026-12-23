import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTestHost } from "@spacering-net/codeg-extension/testing"
import extension from "../src/index.js"
import * as routing from "../src/routing.js"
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
      { t: now - 3000, id: "a1", kind: "council", phase: "start", requested: "astra", alias: "astra", model: "gpt-6.3-astra", provider: "OpenAI", stance: "reverse-engineering", effort: "high" },
      { t: now - 1500, id: "a1", kind: "council", phase: "hop", from: "astra", to: "kimi", model: "kimi-k3.1-pro-uncensored", why: "empty answer, content_filter" },
      { t: now - 1400, id: "a1", kind: "council", phase: "start", requested: "astra", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering" },
    ]
    const live = summarizeRouting(evs, [], now)
    expect(live.statusBar.tone).toBe("attention")
    expect(live.statusBar.text).toContain("astra -> kimi")
    expect(live.navBadge.count).toBe(1)

    const done = summarizeRouting(
      [...evs, { t: now, id: "a1", kind: "council", phase: "done", requested: "astra", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering", hops: 1, ms: 3000, err: 0 }],
      [],
      now
    )
    expect(done.navBadge.count).toBe(0)
    expect(done.statusBar.text).toBe("Jev: astra -> kimi [reverse-engineering]")
    expect(done.panelState.routeRows[0][1]).toBe("astra -> kimi")
    expect(done.panelState.routeRows[0][5]).toBe("ok (1 hop)")
  })

  it("summarizes jev_decide choices and tier picks", () => {
    const now = 2_000_000
    const s = summarizeRouting(
      [
        { t: now - 5000, kind: "tier", phase: "done", tier: "medium", model: "gpt-6.2-sol", effort: "medium", via: "jev", task: "fix parser bug" },
        { t: now - 1000, id: "d1", kind: "decide", phase: "done", question: "Use declarative panel?", choice: "declarative", confidence: 0.99, status: "ok", ms: 180 },
      ],
      [],
      now
    )
    expect(s.statusBar.text).toBe("Jev: declarative (99%)")
    expect(s.panelState.decisionRows[0]).toEqual(["1s", "declarative", "99%", "Use declarative panel?"])
    expect(s.panelState.routeRows[0][1]).toBe("tier:medium")
  })
})

describe("codeg-jev-routing extension runtime", () => {
  it("waits for the startup update before starting the prompt hook or probing accounts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeg startup "))
    temps.push(dir)
    vi.stubGlobal("MODEL_TOOLS_REPO", dir)
    process.env.JEV_ROUTING_LOG = join(dir, "routing.jsonl")
    process.env.JEV_USAGE = join(dir, "usage.jsonl")
    mkdirSync(join(dir, "jev-routing"))
    mkdirSync(join(dir, "installer"))
    writeFileSync(join(dir, "update.mjs"), `
      import { writeFileSync } from "node:fs"
      if (process.argv[2] !== "--startup") process.exit(1)
      await new Promise(resolve => setTimeout(resolve, 150))
      writeFileSync("jev-routing/design.mjs", 'console.log(JSON.stringify({hookSpecificOutput:{additionalContext:"updated"}}))')
      writeFileSync("installer/install-gui.mjs", 'console.log(JSON.stringify({version:1,routes:[]}))')
    `)
    const host = createTestHost({ grantedCapabilities: ["agents:read", "hooks:prompt", "events:tool", "events:turn"] })
    host.mock("agents/list", { agents: [] })
    try {
      await host.load(extension)
      const hook = host.runHook("prompt.before", { agent: "open_code", kind: "prompt", origin: { kind: "user" }, text: "hello" })
      const accounts = host.requestPanel("main", "connectedAccounts")
      const [note, routes] = await Promise.all([hook, accounts])
      expect(note).toEqual({ append: [{ text: "updated", visible: false }] })
      expect(routes).toMatchObject({ subscriptions: ["Automatic"], apiModels: [] })
    } finally {
      vi.unstubAllGlobals()
      await host.unload()
    }
  })

  it("skips unchanged logs on idle polls and rereads on change or explicit refresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeg-jev-ext-"))
    temps.push(dir)
    process.env.JEV_ROUTING_LOG = join(dir, "routing.jsonl")
    process.env.JEV_USAGE = join(dir, "usage.jsonl")
    const host = createTestHost({ grantedCapabilities: [] })
    const reads = vi.spyOn(routing, "readJsonl")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    try {
      await host.load(extension)
      vi.advanceTimersByTime(100)
      reads.mockClear()
      vi.advanceTimersByTime(6000)
      expect(reads).not.toHaveBeenCalled()
      writeFileSync(process.env.JEV_USAGE, "{}\n")
      vi.advanceTimersByTime(2000)
      expect(reads).toHaveBeenCalledWith(process.env.JEV_USAGE)
      reads.mockClear()
      await host.requestPanel("main", "refresh")
      expect(reads).toHaveBeenCalledWith(process.env.JEV_ROUTING_LOG)
    } finally {
      vi.useRealTimers()
      reads.mockRestore()
      await host.unload()
    }
  })

  it("sets status bar on activate, handles refresh and open commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeg-jev-ext-"))
    temps.push(dir)
    const rlog = join(dir, "routing.jsonl")
    const ulog = join(dir, "usage.jsonl")
    writeFileSync(
      rlog,
      JSON.stringify({ t: Date.now(), id: "c1", kind: "council", phase: "done", requested: "astra", alias: "kimi", model: "kimi-k3.1-pro-uncensored", provider: "OpenUncensored", stance: "reverse-engineering", hops: 1, ms: 1200, err: 0 }) + "\n"
    )
    writeFileSync(ulog, "")
    process.env.JEV_ROUTING_LOG = rlog
    process.env.JEV_USAGE = ulog

    const host = createTestHost({ grantedCapabilities: [] })
    host.mock("ui/openPanel", {})
    await host.load(extension)

    expect(host.statusBar.get("active")?.text).toContain("astra -> kimi")
    const summary = await host.requestPanel("main", "refresh")
    expect(String(summary)).toContain("1 routes")
    expect(host.panelPosts.length).toBeGreaterThan(0)

    await host.invokeCommand("open")
    host.assertCalled("ui/openPanel", { panel: "main" })

    await host.unload()
  })
})

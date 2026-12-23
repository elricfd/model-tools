import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { defineExtension } from "@spacering-net/codeg-extension"
import { createTestHost } from "@spacering-net/codeg-extension/testing"
import { committed, registerHooks, runScript, type Ran, type Run } from "../src/hooks.js"

const REPO = resolve(__dirname, "../..")
const temps: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "codeg-jev-hooks-"))
  temps.push(dir)
  return dir
}
afterEach(() => {
  vi.unstubAllEnvs()
  delete process.env.JEV_ROUTING_LOG
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const NONE: Ran = { code: 0, stdout: "", stderr: "" }
const CAPS = ["hooks:prompt", "events:tool", "events:turn", "conversations:read", "conversations:write", "folders:read"] as const

// fake codeg with the hooks registered; answers gives each script's result, calls records what each was sent
async function load(answers: Record<string, (payload: any) => Ran>, kind: "regular" | "delegate" = "regular", cwd = "/w") {
  const calls: { script: string; payload: any }[] = []
  const run: Run = async (script, payload) => {
    calls.push({ script, payload })
    return answers[script]?.(payload) ?? NONE
  }
  const host = createTestHost({ grantedCapabilities: [...CAPS] })
  host.mock("conversations/get", { id: "c1", folderId: "f1", agent: "open_code", status: "pendingReview", kind, messageCount: 2, createdAt: 0, updatedAt: 0 })
  host.mock("folders/get", { id: "f1", name: "w", path: cwd, lastOpenedAt: 0 })
  host.mock("conversations/sendPrompt", { kind: "sent" })
  await host.load(defineExtension({ activate: (codeg) => registerHooks(codeg, run, async (file) => `was ${file}`) }))
  return { host, calls }
}

const prompt = (agent: string, text: string, more: object = {}) =>
  ({ agent, kind: "prompt", origin: { kind: "user" }, text, ...more }) as const
const edit = (toolCallId: string, paths: string[], kind = "edit") =>
  ({ conversationId: "c1", toolCallId, kind, title: "t", status: "pending", locations: paths.map((path) => ({ path })), rawInputTruncated: false })
const turnEnd = (agent = "open_code", stopReason = "end_turn") =>
  ({ conversationId: "c1", agent, origin: "prompt", stopReason }) as const

describe("prompt.before", () => {
  const design = () => ({ code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "design note" } }), stderr: "" })

  it("adds design.mjs's note as hidden context for agents other than Codex", async () => {
    const { host, calls } = await load({ "design.mjs": design })
    expect(await host.runHook("prompt.before", prompt("open_code", "build a landing page"))).toEqual({ append: [{ text: "design note", visible: false }] })
    expect(calls).toEqual([{ script: "design.mjs", payload: { prompt: "build a landing page" } }])
    expect(await host.runHook("prompt.before", prompt("antigravity", "build a landing page"))).toEqual({ append: [{ text: "design note", visible: false }] })
    await host.unload()
  })

  it("leaves Codex, steers and its own gate prompts alone, and adds nothing when design.mjs says nothing", async () => {
    const { host, calls } = await load({ "design.mjs": design })
    expect(await host.runHook("prompt.before", prompt("codex", "build a landing page"))).toBeNull()
    expect(await host.runHook("prompt.before", prompt("open_code", "more blue", { kind: "steer" }))).toBeNull()
    expect(await host.runHook("prompt.before", prompt("open_code", "Stop gate: ...", { origin: { kind: "extension", instance: "model-tools.jev-routing" } }))).toBeNull()
    expect(calls).toEqual([])
    await host.unload()
    const quiet = await load({ "design.mjs": () => ({ code: 1, stdout: "not json", stderr: "boom" }) })
    expect(await quiet.host.runHook("prompt.before", prompt("open_code", "fix the sql migration"))).toBeNull()
    await quiet.host.unload()
  })
})

describe("turn end", () => {
  it("lints and gates the files the turn edited and sends what they flag back to the agent", async () => {
    const dir = temp()
    const a = join(dir, "a.mjs"), b = join(dir, "b.md")
    writeFileSync(a, "export const a = 1\n")
    writeFileSync(b, "words\n")
    let gate = 2
    const { host, calls } = await load({
      "lint.mjs": (p) => (p.tool_input.file_path === b ? { code: 2, stdout: "", stderr: "LINT b\n" } : NONE),
      "gate.mjs": () => (gate ? { code: gate, stdout: "", stderr: "GATE a\n" } : NONE),
    }, "regular", dir)

    await host.emit("tool.called", edit("read1", [join(dir, "c.mjs")], "read"))
    await host.emit("tool.called", edit("e1", [a]))
    // locations that arrive later belong to the same edit; a relative path names no file the checks could find
    await host.emit("tool.updated", { conversationId: "c1", toolCallId: "e1", locations: [{ path: b }, { path: "rel.mjs" }], rawInputTruncated: false })
    await host.emit("tool.updated", { conversationId: "c1", toolCallId: "read1", locations: [{ path: join(dir, "d.mjs") }], rawInputTruncated: false })
    // a turn the person stopped is not checked, and its files wait for the next clean end
    await host.emit("turn.completed", turnEnd("open_code", "cancelled"))
    expect(calls).toEqual([])
    await host.emit("turn.completed", turnEnd())

    expect(calls.map((c) => c.script)).toEqual(["lint.mjs", "lint.mjs", "gate.mjs"])
    expect(calls[0].payload).toEqual({ tool_name: "Write", session_id: "codeg-c1", cwd: dir, tool_input: { file_path: a, content: "export const a = 1\n" }, tool_response: { originalFile: `was ${a}` } })
    expect(calls[2].payload).toEqual({ hook_event_name: "Stop", session_id: "codeg-c1", cwd: dir, files: [a, b] })
    host.assertCalled("conversations/sendPrompt", { id: "c1", text: "LINT b\n\nGATE a" })

    // sent back by the gate: the next end is checked without a new edit, and a pass ends it
    host.clearRecords()
    calls.length = 0
    await host.emit("turn.completed", turnEnd())
    expect(calls.map((c) => [c.script, c.payload.files])).toEqual([["gate.mjs", []]])
    host.assertCalled("conversations/sendPrompt", { text: "GATE a" })
    gate = 0
    host.clearRecords()
    await host.emit("turn.completed", turnEnd())
    host.assertNotCalled("conversations/sendPrompt")
    calls.length = 0
    await host.emit("turn.completed", turnEnd())
    expect(calls).toEqual([])
    await host.unload()
  })

  it("checks nothing for Codex or for a delegated session", async () => {
    const codex = await load({})
    await codex.host.emit("tool.called", edit("e1", [resolve("/w/a.mjs")]))
    await codex.host.emit("turn.completed", turnEnd("codex"))
    // dropped, so a later turn of another agent in the same conversation does not inherit them
    await codex.host.emit("turn.completed", turnEnd())
    expect(codex.calls).toEqual([])
    codex.host.assertNotCalled("conversations/get")
    await codex.host.unload()

    const child = await load({ "gate.mjs": () => ({ code: 2, stdout: "", stderr: "GATE" }) }, "delegate")
    await child.host.emit("tool.called", edit("e1", [resolve("/w/a.mjs")]))
    await child.host.emit("turn.completed", turnEnd())
    expect(child.calls).toEqual([])
    child.host.assertNotCalled("conversations/sendPrompt")
    await child.host.unload()
  })
})

describe("the checkout's own scripts", () => {
  it("runs gate.mjs with a stop that names its files, and design.mjs without a Jev call for one word", async () => {
    const dir = temp()
    process.env.JEV_ROUTING_LOG = join(dir, "state", "routing.jsonl")
    const bad = join(dir, "bad.mjs")
    writeFileSync(bad, "export const a = ;\n")
    vi.stubEnv("MODEL_TOOLS_CHECKED", "1")
    const run = runScript(REPO)
    const sent = await run("gate.mjs", { hook_event_name: "Stop", session_id: "codeg-t", cwd: dir, files: [bad] }, 60000)
    expect(sent.code).toBe(2)
    expect(sent.stderr).toMatch(/Stop gate: 1 edited file fails its check[\s\S]*bad\.mjs/)
    expect(await run("design.mjs", { prompt: "yes" }, 60000)).toEqual(NONE)
    expect((await run("missing.mjs", {}, 60000)).code).toBe(1)
  }, 60000)

  it("reads a file's committed text, and '' for a file its repository has not committed", async () => {
    expect(await committed(join(REPO, "codeg-jev-routing", "package.json"))).toContain('"name": "jev-routing"')
    const dir = temp()
    execFileSync("git", ["init", "-q", dir])
    expect(await committed(join(dir, "new.md"))).toBe("")
  })
})

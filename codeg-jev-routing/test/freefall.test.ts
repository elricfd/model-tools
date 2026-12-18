import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { brainPython, childEnv, stubReply } from "../src/freefall.js"

describe("freefall mcp passthrough", () => {
  it("finds the brain's python only where the install puts it", () => {
    const win = join("D:\\Apps", "Freefall", "brain", "python", "python.exe")
    expect(brainPython("win32", { ProgramFiles: "D:\\Apps" }, (p) => p === win)).toBe(win)
    expect(brainPython("win32", { ProgramFiles: "D:\\Apps" }, () => false)).toBeUndefined()
    expect(brainPython("darwin", { HOME: "/Users/a" }, (p) => p.includes("Users"))).toContain("Freefall.app")
    expect(brainPython("linux", { HOME: "/home/a" }, () => true)).toBeUndefined()
  })

  it("fills keys from the .env files, keeps a set variable and never adds an OpenAI key", () => {
    const files: Record<string, string> = {
      "jev-routing/.env": 'TYPESAFE_API_KEY="ts-1"\nANTHROPIC_API_KEY=\nOPENAI_API_KEY=oa-1\n# GEMINI_API_KEY=no\n',
      "screenlive/.env": "export GEMINI_API_KEY=gm-1 # note\n",
    }
    const env = childEnv({ PATH: "p", GEMINI_API_KEY: "mine" }, (rel) => files[rel])
    expect(env).toEqual({ PATH: "p", GEMINI_API_KEY: "mine", TYPESAFE_API_KEY: "ts-1" })
    expect(childEnv({}, () => { throw new Error("no file") })).toEqual({})
  })

  it("answers as an empty server when freefall is missing", () => {
    expect(stubReply({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } })
    expect(stubReply({ id: 2, method: "tools/list" })).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: [] } })
    expect(stubReply({ method: "notifications/initialized" })).toBeNull()
    expect(stubReply({ id: 3, method: "tools/call" })).toMatchObject({ id: 3, error: { code: -32601 } })
  })
})

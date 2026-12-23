import { createTestHost } from "@spacering-net/codeg-extension/testing"
import { defineExtension } from "@spacering-net/codeg-extension"
import { describe, expect, it, vi } from "vitest"
import { registerNewChats } from "../src/new-chat.js"

const codex = { agent: "codex", name: "Codex", available: true, enabled: true, models: [] }
const claude = { agent: "claude_code", name: "Claude Code", available: true, enabled: true, models: [] }
const openCode = { agent: "open_code", name: "OpenCode", available: true, enabled: true, models: [] }
const context = { folderId: "1", conversationId: "74" }
const apiModel = "OpenCode · openuncensored/kimi-test"
const api = { agent: "open_code", billing: "api", model: "openuncensored/kimi-test" } as const

async function setup(routes: Parameters<typeof registerNewChats>[1], agents = [codex, claude, openCode]) {
  const host = createTestHost({ grantedCapabilities: ["agents:read", "conversations:write"] })
  const pick = vi.fn(async () => "gpt-6.2-sol")
  host.mock("agents/list", { agents })
  host.mock("conversations/create", { id: "92" })
  host.mock("conversations/sendPrompt", { kind: "sent" })
  await host.load(defineExtension({ activate: (codeg) => { registerNewChats(codeg, routes, pick) } }))
  return { host, pick }
}

describe("new routed Codeg chats", () => {
  it("selects a connected subscription in Codeg order and routes Codex's model", async () => {
    const { host, pick } = await setup(async () => [api, { agent: "claude_code", billing: "subscription" }, { agent: "codex", billing: "subscription" }], [openCode, codex, claude])
    try {
      await expect(host.requestPanel("main", "startSubscription", { task: "find tests" }, context))
        .resolves.toEqual({ id: "92", message: "Sent to Codex · gpt-6.2-sol" })
      expect(pick).toHaveBeenCalledWith("find tests", expect.any(AbortSignal))
      host.assertCalled("conversations/create", { folderId: "1", agent: "codex", model: "gpt-6.2-sol" })
      host.assertCalled("conversations/sendPrompt", { id: "92", text: "find tests" })
    } finally {
      await host.unload()
    }
  })

  it("requires an API choice and never falls back to it from a subscription action", async () => {
    const { host, pick } = await setup(async () => [api, { agent: "codex", billing: "subscription" }], [{ ...codex, enabled: false }, openCode])
    try {
      await expect(host.requestPanel("main", "startSubscription", { task: "review" }, context)).rejects.toThrow("No connected subscription agent")
      await expect(host.requestPanel("main", "createApi", { task: "review" }, context)).rejects.toThrow("Choose an API model")
      await expect(host.requestPanel("main", "createApi", { task: "review", apiModel: "different" }, context)).rejects.toThrow("unavailable")
      await expect(host.requestPanel("main", "connectedAccounts", undefined, context))
        .resolves.toEqual({ subscriptions: ["Automatic"], apiModels: [apiModel], message: "" })
      const send = vi.fn(() => ({ kind: "sent" } as const))
      host.mock("conversations/sendPrompt", send)
      await expect(host.requestPanel("main", "createApi", { task: "review", apiModel }, context))
        .resolves.toEqual({ id: "92", message: "Confirm openuncensored/kimi-test in the new chat before sending. API usage may be billed." })
      host.assertCalled("conversations/create", { folderId: "1", agent: "open_code", model: "openuncensored/kimi-test" })
      expect(pick).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    } finally {
      await host.unload()
    }
  })

  it("opens a chosen subscription and never substitutes another for a stale choice", async () => {
    const { host, pick } = await setup(async () => [{ agent: "codex", billing: "subscription" }, { agent: "claude_code", billing: "subscription" }])
    try {
      await expect(host.requestPanel("main", "connectedAccounts", undefined, context))
        .resolves.toEqual({ subscriptions: ["Automatic", "Codex", "Claude Code"], apiModels: [], message: "" })
      await expect(host.requestPanel("main", "startSubscription", { task: "review", subscriptionAgent: "Unavailable" }, context))
        .rejects.toThrow("No connected subscription agent")
      await host.requestPanel("main", "startSubscription", { task: "review", subscriptionAgent: "Claude Code" }, context)
      host.assertCalled("conversations/create", { folderId: "1", agent: "claude_code" })
      expect(pick).not.toHaveBeenCalled()
    } finally {
      await host.unload()
    }
  })

  it("blocks concurrent starts and reports an unconfirmed send without retrying", async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => { release = resolve })
    const getRoutes = vi.fn(async () => {
      await wait
      return [{ agent: "codex", billing: "subscription" } as const]
    })
    const { host } = await setup(getRoutes)
    try {
      const send = vi.fn(() => { throw new Error("connection lost") })
      host.mock("conversations/sendPrompt", send)
      const start = host.requestPanel("main", "startSubscription", { task: "review" }, context)
      await vi.waitFor(() => expect(getRoutes).toHaveBeenCalledTimes(1))
      await expect(host.requestPanel("main", "startSubscription", { task: "review" }, context)).rejects.toThrow("already starting")
      release()
      await expect(start).resolves.toEqual({ id: "92", message: "Codeg could not confirm sending. Open the new chat to check." })
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await host.unload()
    }
  })
})

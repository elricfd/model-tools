import { join } from "node:path"

// where the installed freefall keeps its brain's python; the linux AppImage runs only brain and client, so it has no mcp to reach
export function brainPython(plat: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string | undefined {
  const found =
    plat === "win32" ? [join(env.ProgramFiles ?? "C:\\Program Files", "Freefall", "brain", "python", "python.exe")]
    : plat === "darwin" ? ["/Applications", join(env.HOME ?? "", "Applications")].map((d) => join(d, "Freefall.app/Contents/Resources/brain/python/bin/python3"))
    : []
  return found.find(exists)
}

// freefall reads keys from its environment only; these come from the checkout's .env files, and a variable already set wins
// OPENAI_API_KEY is left out on purpose: with it in reach the brain's defaults send speech and risk checks to OpenAI
const KEYS: Record<string, string[]> = {
  "jev-routing/.env": ["TYPESAFE_API_KEY", "ANTHROPIC_API_KEY"],
  "screenlive/.env": ["GEMINI_API_KEY"],
}
export function childEnv(env: NodeJS.ProcessEnv, read: (rel: string) => string): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const [rel, names] of Object.entries(KEYS)) {
    let text = ""
    try { text = read(rel) } catch {}
    for (const name of names) {
      const value = text.match(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*["']?([^\\s"'#]+)`, "m"))?.[1]
      if (value && !out[name]) out[name] = value
    }
  }
  return out
}

// without freefall the server still answers, with no tools, so a session on such a machine shows no failed server
export function stubReply(msg: { id?: unknown; method?: string; params?: { protocolVersion?: string } }): object | null {
  if (msg?.id === undefined) return null
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result })
  if (msg.method === "initialize") {
    return ok({
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "freefall", version: "0" },
      instructions: "Freefall's MCP server is not available on this machine (not installed, or Linux). Install: node setup.mjs --only freefall",
    })
  }
  if (msg.method === "tools/list") return ok({ tools: [] })
  if (msg.method === "ping") return ok({})
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "freefall is not available on this machine" } }
}

import { execFile } from "node:child_process"
import { join } from "node:path"
import type { AgentSummary, Codeg, PanelRequestContext } from "@spacering-net/codeg-extension"

type Route = { agent: string; billing: "subscription" | "api"; model?: string }
type ConnectedRoute = Route & { name: string }
type GetRoutes = (signal: AbortSignal) => Promise<Route[]>
type PickModel = (task: string, signal: AbortSignal) => Promise<string | undefined>

function readJson(repo: string, args: string[], signal: AbortSignal, timeout: number, input?: string) {
  return new Promise<unknown>((resolve, reject) => {
    const child = execFile(process.execPath, args, { cwd: repo, signal, timeout, windowsHide: true, maxBuffer: 256 * 1024 }, (error, out) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(out)) } catch (err) { reject(err) }
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function providerRoutes(value: unknown): Route[] {
  const { version, routes } = record(value)
  if (version !== 1 || !Array.isArray(routes)) throw new Error("Invalid provider status")
  return routes.flatMap((entry): Route[] => {
    const { agent, billing, model } = record(entry)
    if (typeof agent !== "string" || !agent || (billing !== "subscription" && billing !== "api")) return []
    if (typeof model === "string" && model.trim()) return [{ agent, billing, model }]
    return billing === "subscription" ? [{ agent, billing }] : []
  })
}

export const probeRoutes = (repo: string): GetRoutes => async (signal) => {
  try {
    return providerRoutes(await readJson(repo, [join(repo, "installer/install-gui.mjs"), "--provider-status"], signal, 15000))
  } catch {
    throw new Error("Could not check accounts. Open Model Tools and check provider setup.")
  }
}

export const pickCodexModel = (repo: string): PickModel => async (task, signal) => {
  try {
    const result = record(await readJson(repo, [join(repo, "jev-routing/codeg-acp.mjs"), "--pick-stdin"], signal, 6500, task))
    if (result.status === "ok" && typeof result.model === "string") return result.model
  } catch { /* keep the agent's default if Jev is unavailable */ }
}

const apiLabel = ({ name, model }: ConnectedRoute) => `${name} · ${model}`
const AUTOMATIC = "Automatic"

function connectedRoutes(routes: Route[], agents: AgentSummary[]): ConnectedRoute[] {
  return agents.filter((agent) => agent.enabled && agent.available).flatMap((agent) => routes
    .filter((route) => route.agent === agent.agent)
    .map((route) => ({ ...route, name: agent.name })))
}

export function registerNewChats(codeg: Codeg, getRoutes: GetRoutes, pick: PickModel) {
  const busyFolders = new Set<string>()
  const routed = new Set<string>()

  async function connected(signal: AbortSignal) {
    const [{ agents }, routes] = await Promise.all([codeg.agents.list({}, { signal }), getRoutes(signal)])
    return connectedRoutes(routes, agents)
  }

  async function start(billing: Route["billing"], input: unknown, { where, signal }: PanelRequestContext) {
    const folderId = where.folderId
    if (!folderId) throw new Error("Open a Codeg workspace folder first.")
    const { task, apiModel, subscriptionAgent } = record(input)
    if (typeof task !== "string" || !task.trim() || task.length > 6000) throw new Error("Enter a task of up to 6,000 characters.")
    if (billing === "api" && (typeof apiModel !== "string" || !apiModel)) throw new Error("Choose an API model first.")
    if (busyFolders.has(folderId)) throw new Error("A new chat is already starting in this workspace.")
    busyFolders.add(folderId)
    try {
      const routes = await connected(signal)
      const automatic = subscriptionAgent === undefined || subscriptionAgent === AUTOMATIC
      const matches = routes.filter((r) => r.billing === billing && (billing === "subscription"
        ? automatic || r.name === subscriptionAgent
        : r.model && apiLabel(r) === apiModel))
      const route = (billing === "subscription" && automatic) || matches.length === 1 ? matches[0] : undefined
      if (!route) throw new Error(billing === "subscription"
        ? "No connected subscription agent is available in this workspace."
        : "This API model is unavailable. Refresh the API models and choose again.")
      const model = route.model ?? (route.agent === "codex" ? await pick(task, signal) : undefined)
      signal.throwIfAborted()
      const { id } = await codeg.conversations.create({ folderId, agent: route.agent, model }, { signal })
      // Codeg treats the saved model as a preference. Confirm the actual API model in the composer before sending.
      if (billing === "api") return { id, message: `Confirm ${model} in the new chat before sending. API usage may be billed.` }
      routed.add(id)
      try {
        const sent = await codeg.conversations.sendPrompt({ id, text: task }, { signal })
        if (sent.kind === "denied") return { id, message: sent.reason }
        return { id, message: `Sent to ${route.name}${model ? ` · ${model}` : ""}` }
      } catch {
        return { id, message: "Codeg could not confirm sending. Open the new chat to check." }
      } finally {
        routed.delete(id)
      }
    } finally {
      busyFolders.delete(folderId)
    }
  }

  codeg.panels.handle("main", {
    connectedAccounts: async (_, { signal }) => {
      const routes = await connected(signal)
      const unique = (labels: string[]) => labels.filter((label) => labels.indexOf(label) === labels.lastIndexOf(label))
      const subscriptions = unique(routes.filter((route) => route.billing === "subscription").map((route) => route.name))
      const apiModels = unique(routes.filter((route) => route.billing === "api" && route.model).map(apiLabel))
      return {
        subscriptions: [AUTOMATIC, ...subscriptions],
        apiModels,
        message: subscriptions.length || apiModels.length ? "" : "No connected accounts are available.",
      }
    },
    startSubscription: (input, context) => start("subscription", input, context),
    createApi: (input, context) => start("api", input, context),
  })
  return routed
}

import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { NavBadgeTone, StatusBarTone } from "@spacering-net/codeg-extension"

export interface RoutingEvent {
  t?: number
  id?: string
  kind?: "decide" | "council" | "deliberate" | "tier"
  phase?: "start" | "hop" | "done"
  question?: string
  options?: string[]
  choice?: string | null
  confidence?: number | null
  status?: string
  reason?: string
  requested?: string
  alias?: string
  model?: string | null
  models?: string[]
  provider?: string | null
  stance?: string | null
  effort?: string | null
  from?: string
  to?: string
  why?: string
  hops?: number
  tier?: string
  via?: string
  task?: string
  ms?: number
  in?: number | null
  out?: number | null
  cached?: number | null
  err?: number
}

export interface UsageRow {
  t?: number
  alias?: string
  model?: string
  provider?: string
  effort?: string | null
  ms?: number
  in?: number
  out?: number
  err?: number
}

export interface RoutingSnapshot {
  statusBar: {
    text: string
    icon: string
    tone: StatusBarTone
    tooltip: string
  }
  navBadge: {
    count: number
    tone: NavBadgeTone
  }
  panelState: {
    summary: string
    statusBadge: string
    statusVariant: "default" | "secondary" | "destructive" | "outline"
    activeLine: string
    activeDetail: string
    routeRows: string[][]
    routeCaption: string
    decisionRows: string[][]
    decisionCaption: string
  }
}

export function defaultRoutingLogPath(env = process.env): string {
  return env.JEV_ROUTING_LOG || join(homedir(), ".local/state/jev/routing.jsonl")
}

export function defaultUsageLogPath(env = process.env): string {
  return env.JEV_USAGE || join(homedir(), ".local/state/jev/usage.jsonl")
}

export function fileStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

export function readJsonl<T>(path: string, maxLines = 400): T[] {
  let raw = ""
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const lines = raw.split("\n").filter((l) => l.trim())
  const slice = lines.slice(-maxLines)
  const out: T[] = []
  for (const line of slice) {
    try {
      out.push(JSON.parse(line) as T)
    } catch {
      // skip partial line written mid-flush
    }
  }
  return out
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`)

export function age(ts: number | undefined, now = Date.now()): string {
  if (!ts) return "-"
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 90) return `${s}s`
  if (s < 5400) return `${Math.round(s / 60)}m`
  if (s < 172800) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

const fmtMs = (ms: number | undefined): string =>
  ms == null ? "-" : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`

const INFLIGHT_TTL_MS = 10 * 60_000

interface ActiveCall {
  id: string
  kind: "decide" | "council" | "deliberate"
  startedAt: number
  label: string
  detail: string
  hops: string[]
}

export function summarizeRouting(
  events: RoutingEvent[],
  usageRows: UsageRow[] = [],
  now = Date.now()
): RoutingSnapshot {
  const inflight = new Map<string, ActiveCall>()
  const hopsById = new Map<string, string[]>()
  const routeRows: string[][] = []
  const decisionRows: string[][] = []
  let lastEvent: { text: string; detail: string; tone: StatusBarTone; badge: string; variant: "default" | "secondary" | "destructive" | "outline" } | null = null

  for (const e of events) {
    const id = e.id ?? ""
    if (e.kind === "council") {
      if (e.phase === "hop" && id) {
        const list = hopsById.get(id) ?? []
        list.push(`${e.from ?? "?"}->${e.to ?? "?"}${e.why ? ` (${e.why})` : ""}`)
        hopsById.set(id, list)
        const cur = inflight.get(id)
        if (cur) {
          cur.hops = list
          cur.label = `${e.from ?? "?"} -> ${e.to ?? "?"}`
        }
      } else if (e.phase === "start" && id) {
        const hops = hopsById.get(id) ?? []
        const route = e.requested && e.alias && e.requested !== e.alias ? `${e.requested} -> ${e.alias}` : (e.alias ?? e.requested ?? "model")
        inflight.set(id, {
          id,
          kind: "council",
          startedAt: e.t ?? now,
          label: route,
          detail: [e.model, e.provider, e.effort ? `effort=${e.effort}` : "", e.stance ? `stance=${e.stance}` : ""].filter(Boolean).join(" · "),
          hops,
        })
      } else if (e.phase === "done") {
        const hops = id ? (hopsById.get(id) ?? []) : []
        if (id) inflight.delete(id)
        const route = e.requested && e.alias && e.requested !== e.alias ? `${e.requested} -> ${e.alias}` : (e.alias ?? e.requested ?? "?")
        const status = e.err ? `err (${e.reason ?? "failed"})` : hops.length ? `ok (${hops.length} hop${hops.length > 1 ? "s" : ""})` : "ok"
        routeRows.unshift([
          age(e.t, now),
          route,
          e.model ?? "-",
          e.stance ?? "-",
          fmtMs(e.ms),
          status,
        ])
        lastEvent = {
          text: `Jev: ${route}${e.stance ? ` [${e.stance}]` : ""}`,
          detail: [e.model, e.provider, e.effort ? `effort=${e.effort}` : "", fmtMs(e.ms), hops.length ? `hops: ${hops.join(", ")}` : "", e.err ? `error: ${e.reason ?? "failed"}` : ""].filter(Boolean).join(" · "),
          tone: e.err ? "error" : hops.length ? "attention" : "success",
          badge: e.err ? "Error" : hops.length ? "Fallback" : "Routed",
          variant: e.err ? "destructive" : hops.length ? "outline" : "default",
        }
      }
    } else if (e.kind === "deliberate") {
      const list = (e.models ?? []).join("+") || "models"
      if (e.phase === "start" && id) {
        inflight.set(id, {
          id,
          kind: "deliberate",
          startedAt: e.t ?? now,
          label: `deliberate(${list})`,
          detail: e.stance ? `stance=${e.stance}` : "parallel comparison",
          hops: [],
        })
      } else if (e.phase === "done") {
        if (id) inflight.delete(id)
        routeRows.unshift([age(e.t, now), `deliberate`, list, e.stance ?? "-", fmtMs(e.ms), e.err ? "err" : "ok"])
        lastEvent = {
          text: `Jev: deliberate(${list})`,
          detail: [list, e.stance ? `stance=${e.stance}` : "", fmtMs(e.ms)].filter(Boolean).join(" · "),
          tone: e.err ? "error" : "success",
          badge: e.err ? "Error" : "Deliberated",
          variant: e.err ? "destructive" : "default",
        }
      }
    } else if (e.kind === "tier") {
      const tier = e.tier ?? "?"
      routeRows.unshift([
        age(e.t, now),
        `tier:${tier}`,
        e.model ?? "-",
        e.effort ?? "-",
        "-",
        e.via ?? "jev",
      ])
      lastEvent = {
        text: `Jev: ${tier}${e.effort ? ` (${e.effort})` : ""}`,
        detail: [e.model, `via ${e.via ?? "jev"}`, e.task ? clip(e.task, 70) : ""].filter(Boolean).join(" · "),
        tone: e.via === "default" ? "warning" : "success",
        badge: e.via === "default" ? "Fallback" : "Tier Pick",
        variant: e.via === "default" ? "outline" : "default",
      }
    } else if (e.kind === "decide") {
      if (e.phase === "start" && id) {
        inflight.set(id, {
          id,
          kind: "decide",
          startedAt: e.t ?? now,
          label: `deciding (${(e.options ?? []).length} opts)`,
          detail: e.question ? clip(e.question, 90) : "jev_decide",
          hops: [],
        })
      } else if (e.phase === "done") {
        if (id) inflight.delete(id)
        const unsure = e.status === "low_confidence"
        const ok = e.status === "ok" || unsure
        const conf = typeof e.confidence === "number" ? `${Math.round(e.confidence * 100)}%` : "-"
        decisionRows.unshift([
          age(e.t, now),
          ok ? (e.choice ?? "-") : `unavailable`,
          conf,
          clip(e.question ?? e.reason ?? "-", 60),
        ])
        lastEvent = {
          text: ok ? `Jev: ${e.choice}${conf !== "-" ? ` (${conf})` : ""}` : "Jev: unavailable",
          detail: [ok ? `choice=${e.choice}` : `reason=${e.reason ?? "unavailable"}`, fmtMs(e.ms), e.question ? clip(e.question, 80) : ""].filter(Boolean).join(" · "),
          tone: ok && !unsure ? "success" : "warning",
          badge: unsure ? "Unsure" : ok ? "Decided" : "Unavailable",
          variant: ok ? "default" : "outline",
        }
      }
    }
  }

  // fall back to historical usage.jsonl rows when routing.jsonl has no council entries yet
  if (routeRows.length === 0 && usageRows.length > 0) {
    for (const u of usageRows.slice(-15).reverse()) {
      routeRows.push([
        age(u.t, now),
        u.alias ?? "?",
        u.model ?? "-",
        u.effort ?? "-",
        fmtMs(u.ms),
        u.err ? "err" : "ok",
      ])
    }
    if (!lastEvent) {
      const u = usageRows[usageRows.length - 1]
      lastEvent = {
        text: `Jev: ${u.alias ?? "?"}`,
        detail: [u.model, u.provider, fmtMs(u.ms), u.err ? "error" : "ok"].filter(Boolean).join(" · "),
        tone: u.err ? "error" : "neutral",
        badge: u.err ? "Last Error" : "Last Route",
        variant: u.err ? "destructive" : "secondary",
      }
    }
  }

  // drop stale in-flight entries (e.g. crashed process)
  const active = [...inflight.values()].filter((c) => now - c.startedAt < INFLIGHT_TTL_MS)
  const trimmedRoutes = routeRows.slice(0, 15)
  const trimmedDecisions = decisionRows.slice(0, 12)

  if (active.length > 0) {
    const cur = active[active.length - 1]
    const sbText = clip(`Jev: ${cur.label}...`, 64)
    const tooltip = clip(`Active (${active.length}): ${cur.label}${cur.detail ? ` — ${cur.detail}` : ""}`, 512)
    return {
      statusBar: { text: sbText, icon: "activity", tone: "attention", tooltip },
      navBadge: { count: active.length, tone: "attention" },
      panelState: {
        summary: `${active.length} active · ${trimmedRoutes.length} routes · ${trimmedDecisions.length} decisions`,
        statusBadge: "Routing",
        statusVariant: "default",
        activeLine: cur.label,
        activeDetail: cur.detail || "In progress",
        routeRows: trimmedRoutes,
        routeCaption: trimmedRoutes.length ? `Showing ${trimmedRoutes.length} recent routes` : "No completed routes yet.",
        decisionRows: trimmedDecisions,
        decisionCaption: trimmedDecisions.length ? `Showing ${trimmedDecisions.length} recent decisions` : "No decisions recorded yet.",
      },
    }
  }

  if (lastEvent) {
    return {
      statusBar: {
        text: clip(lastEvent.text, 64),
        icon: "git-branch",
        tone: lastEvent.tone,
        tooltip: clip(`${lastEvent.text}\n${lastEvent.detail}`, 512),
      },
      navBadge: { count: 0, tone: "attention" },
      panelState: {
        summary: `${trimmedRoutes.length} routes · ${trimmedDecisions.length} decisions`,
        statusBadge: lastEvent.badge,
        statusVariant: lastEvent.variant,
        activeLine: lastEvent.text,
        activeDetail: lastEvent.detail || "Idle",
        routeRows: trimmedRoutes,
        routeCaption: trimmedRoutes.length ? `Showing ${trimmedRoutes.length} recent routes` : "No routes recorded yet.",
        decisionRows: trimmedDecisions,
        decisionCaption: trimmedDecisions.length ? `Showing ${trimmedDecisions.length} recent decisions` : "No decisions recorded yet.",
      },
    }
  }

  return {
    statusBar: {
      text: "Jev: idle",
      icon: "git-branch",
      tone: "neutral",
      tooltip: "No Jev routing activity recorded yet. Click to open Jev Routing.",
    },
    navBadge: { count: 0, tone: "attention" },
    panelState: {
      summary: "No activity recorded yet",
      statusBadge: "Idle",
      statusVariant: "secondary",
      activeLine: "Jev: idle",
      activeDetail: "Waiting for jev_decide, council, or jev CLI activity.",
      routeRows: [],
      routeCaption: "No routes recorded yet.",
      decisionRows: [],
      decisionCaption: "No decisions recorded yet.",
    },
  }
}

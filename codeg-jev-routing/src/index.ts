import { execFile } from "node:child_process"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { dirname, join } from "node:path"
import { defineExtension, type Codeg } from "@spacering-net/codeg-extension"
import { registerHooks, runScript } from "./hooks.js"
import { pickCodexModel, probeRoutes, registerNewChats } from "./new-chat.js"
import {
  defaultRoutingLogPath,
  defaultUsageLogPath,
  fileStamp,
  readJsonl,
  summarizeRouting,
  type RoutingEvent,
  type RoutingSnapshot,
  type UsageRow,
} from "./routing.js"

let watcher: FSWatcher | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let initTimer: ReturnType<typeof setTimeout> | null = null

// checkout path baked in by build.mjs; codeg runs an installed copy, so the repo cannot be found from here
declare const MODEL_TOOLS_REPO: string

// Keep the Codeg handshake responsive while all routing callbacks await the same check.
function startUpdate(repo: string, codeg: Codeg) {
  return new Promise<void>((resolve) => {
    execFile(process.execPath, [join(repo, "update.mjs"), "--startup"], { cwd: repo, windowsHide: true }, (error) => {
      if (error) codeg.log.warn("Update failed, using local routing", { error: error.message })
      resolve()
    })
  })
}

export default defineExtension({
  activate(codeg: Codeg) {
    if (typeof MODEL_TOOLS_REPO !== "undefined") {
      const ready = startUpdate(MODEL_TOOLS_REPO, codeg)
      const routes = probeRoutes(MODEL_TOOLS_REPO)
      const run = runScript(MODEL_TOOLS_REPO)
      const routed = registerNewChats(codeg, async (signal) => {
        await ready
        signal.throwIfAborted()
        return routes(signal)
      }, pickCodexModel(MODEL_TOOLS_REPO))
      registerHooks(codeg, async (...args) => {
        await ready
        return run(...args)
      }, undefined, routed)
    }
    const routingPath = defaultRoutingLogPath()
    const usagePath = defaultUsageLogPath()
    const stamp = () => `${fileStamp(routingPath)}|${fileStamp(usagePath)}`

    const compute = (): RoutingSnapshot => {
      const events = readJsonl<RoutingEvent>(routingPath)
      const usage = readJsonl<UsageRow>(usagePath)
      return summarizeRouting(events, usage)
    }

    const setStatus = (snap: RoutingSnapshot) => {
      codeg.statusBar.set("active", {
        text: snap.statusBar.text,
        icon: snap.statusBar.icon,
        tone: snap.statusBar.tone,
        tooltip: snap.statusBar.tooltip,
        command: { id: "open" },
      })
      codeg.nav.setBadge("main", snap.navBadge.count, snap.navBadge.tone)
    }

    let lastStamp = stamp()
    let snap = compute()
    setStatus(snap)

    const push = (force = false): RoutingSnapshot => {
      const current = stamp()
      if (!force && current === lastStamp) return snap
      snap = compute()
      lastStamp = current
      setStatus(snap)
      codeg.panels.post("main", {
        state: {
          "/summary": snap.panelState.summary,
          "/statusBadge": snap.panelState.statusBadge,
          "/statusVariant": snap.panelState.statusVariant,
          "/activeLine": snap.panelState.activeLine,
          "/activeDetail": snap.panelState.activeDetail,
          "/routeRows": snap.panelState.routeRows,
          "/routeCaption": snap.panelState.routeCaption,
          "/decisionRows": snap.panelState.decisionRows,
          "/decisionCaption": snap.panelState.decisionCaption,
        },
      })
      return snap
    }

    codeg.commands.register("open", async () => {
      push(true)
      await codeg.ui.openPanel({ panel: "main" })
      return { ok: true }
    })

    codeg.commands.register("refresh", () => {
      const snap = push(true)
      return { summary: snap.panelState.summary }
    })

    codeg.panels.handle("main", "refresh", () => {
      const snap = push(true)
      return snap.panelState.summary
    })

    const schedulePush = () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        push(false)
      }, 150)
      debounceTimer.unref?.()
    }

    const dir = dirname(routingPath)
    if (existsSync(dir)) {
      try {
        watcher = watch(dir, () => schedulePush())
        watcher.on("error", (err) => codeg.log.warn("watcher error", { error: String(err) }))
      } catch (err) {
        codeg.log.warn("could not watch routing dir", { dir, error: String(err) })
      }
    }

    // populate declarative panel state right after the handshake finishes
    initTimer = setTimeout(() => {
      initTimer = null
      push(true)
    }, 50)
    initTimer.unref?.()

    // lightweight fallback poll catches directory creation or atomic file rewrites
    pollTimer = setInterval(() => push(false), 2000)
    pollTimer.unref?.()
    codeg.log.info("jev-routing active", { routingPath, usagePath })
  },

  deactivate() {
    if (initTimer) clearTimeout(initTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    watcher?.close()
    initTimer = null
    debounceTimer = null
    pollTimer = null
    watcher = null
  },
})

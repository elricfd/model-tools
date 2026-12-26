const ui = require("@opencode/ui")
const sheet = require("./frames")
const pixels = require("./pixels")

// Timings and rows match codeg's src/lib/pet/animation.ts.
const ANIM = {
  idle: [0, [1680, 660, 660, 840, 840, 1920]],
  right: [1, [120, 120, 120, 120, 120, 120, 120, 220]],
  left: [2, [120, 120, 120, 120, 120, 120, 120, 220]],
  waving: [3, [140, 140, 140, 280]],
  jumping: [4, [140, 140, 140, 140, 280]],
  failed: [5, [140, 140, 140, 140, 140, 140, 140, 240]],
  waiting: [6, [150, 150, 150, 150, 150, 260]],
  running: [7, [120, 120, 120, 120, 120, 220]],
  review: [8, [150, 150, 150, 150, 150, 280]],
  petted: [0, [170, 170, 170, 170, 170, 170]],
  lying: [9, [600, 600, 600, 600, 600, 600]],
  cuddled: [9, [170, 170, 170, 170, 170, 170]]
}
// Minutes of quiet before he lies down.
const NAP = 3
const SCALE = 5, PET_W = sheet.w * SCALE, PET_H = sheet.h * SCALE, CAPTION = 24
// The count sits beside his head, clear of the art, on 2-point pixels.
const TAG = 2, WIN_W = PET_W + 14
const PANEL_W = 360, PANEL_H = 480
// Floating windows can follow a different light or dark scheme than the app, so the panel sets its own colors.
const BLACK = ui.hex("#000000"), WHITE = ui.hex("#FFFFFF"), BODY = ui.hex("#C4C4C4"), QUIET = ui.hex("#949494")
const LINE = ui.hex("#333333"), HOVER = ui.hex("#262626")
const colors = sheet.colors.map(c => ui.hex(c))
const shapes = [...sheet.frames, pixels.lying(sheet)].map(row => row.map(runs =>
  runs.map(([x, y, w, c]) => ({ kind: "rect", rect: [x, y, w, 1], fill: colors[c] }))))
const extra = runs => runs.map(([x, y, w, c]) => ({ kind: "rect", rect: [x, y, w, 1], fill: c ? WHITE : BLACK }))

module.exports = require("@opencode/plugin").defineWindow(ctx => {
  const { Server, Sessions, Store, Windows, Tabs, System, Notifications, App, Toast } = ctx.services
  const visible = Store.Value("visible", true)
  const position = Store.Value("position", null)
  // Windows' animation switch also stops the pig. The panel offers an override.
  const lively = Store.Value("lively", false)
  const still = () => App.ReducedMotion() && !lively.Get()
  // Every app window runs this file, so one of them has to own the pet.
  const owner = Store.Memory("owner", { id: "", at: 0 })
  const me = System.RandomId()
  const changed = ctx.CreateSignal()
  const editor = ctx.CreateEditor()
  let state = null, error = "", known = null
  let anim = "idle", frame = 0, shot = null, laps = 0, frameTimer = 0
  let drag = null, stopped = false
  const stroke = pixels.petting()
  let told = false, stirred = Date.now()

  const mine = () => owner.Get().id === me
  const isPet = s => s.title.startsWith("Pet: ")
  const active = () => state?.duties.find(d => d.running && Date.now() - d.running < 12 * 60000)
  const urgent = () => state ? state.findings.filter(f => f.attention && !f.done) : []

  // Codeg's order: failed, waiting, busy. The pet's own search comes before other busy sessions.
  function mood() {
    const all = Sessions.List({ server: "*" }).filter(s => !isPet(s))
    if (all.some(s => s.status === "error" && Date.now() - (s.updated || 0) < 10000)) return "failed"
    if (urgent().length || all.some(s => s.status === "waiting-permission" || s.status === "waiting-question")) return "waiting"
    if (active()) return "search"
    if (all.some(s => s.busy)) return "running"
    return "idle"
  }

  // He lies down when told to, while resting, or after a quiet spell. Anything he reacts to gets him up.
  function pose() {
    const now = mood()
    if (now !== "idle" && now !== "waiting") stirred = Date.now()
    if (told) return "lying"
    if (now === "failed" || now === "search" || now === "running") return now
    return state?.paused || Date.now() - stirred > NAP * 60000 ? "lying" : now
  }

  function rouse() {
    told = false
    stirred = Date.now()
  }

  function play() {
    if (stopped) return
    clearTimeout(frameTimer)
    const want = shot ? shot.name : pose()
    // Searching trots both ways, two laps each.
    const name = want === "search" ? (laps % 4 < 2 ? "right" : "left") : want
    if (name !== anim) { anim = name; frame = 0 }
    changed.Fire()
    if (still()) { frame = 0; shot = null; frameTimer = setTimeout(play, 1000); return }
    frameTimer = setTimeout(() => {
      frame++
      if (frame >= ANIM[anim][1].length) {
        frame = 0
        laps++
        if (shot && --shot.loops <= 0) shot = null
        else if (!shot && anim === "idle" && Math.random() < 0.6) shot = { name: Math.random() < 0.5 ? "waving" : "jumping", loops: 1 }
      }
      play()
    }, ANIM[anim][1][frame])
  }

  function react(name, loops) {
    shot = { name, loops }
    frame = 0
    play()
  }

  function onStroke(e) {
    if (drag || !stroke(e.x, Date.now())) return
    // Petting doesn't make him get up.
    const name = anim === "lying" || anim === "cuddled" ? "cuddled" : "petted"
    if (shot?.name === name) shot.loops = 2
    else react(name, 2)
  }

  function onLie() {
    if (anim === "lying" || anim === "cuddled") {
      rouse()
      return react("jumping", 1)
    }
    told = true
    shot = null
    play()
  }

  function accept(next) {
    const fresh = known ? next.findings.filter(f => !known.has(f.id)) : []
    known = new Set(next.findings.map(f => f.id))
    state = next
    error = ""
    if (fresh.length && mine()) {
      rouse()
      react("review", 3)
      for (const f of fresh.filter(f => f.attention)) Notifications.Notify({ id: f.id, title: f.title, body: f.detail })
    }
    changed.Fire()
  }

  async function call(method, input) {
    const res = await Server.RpcAsync("pet", method, input, { server: "local" })
    // The HTTP API wraps the result in "output".
    if (res.ok) accept(res.json.output || res.json)
    else {
      error = res.json?.message || res.error || "The pet's server part is not running."
      changed.Fire()
    }
    return res.ok
  }

  async function act(input) {
    if (!await call("act", input)) Toast.Error("Pet", error)
  }

  // Displays() reports physical pixels, but Open() takes logical points.
  const displays = () => Windows.Displays().map(d => {
    const k = d.scale || 1
    return { primary: d.primary, x: d.workX / k, y: d.workY / k, w: d.workWidth / k, h: d.workHeight / k }
  })

  function place() {
    const all = displays()
    const saved = position.Get()
    const near = (d, p) => p.x > d.x - PET_W / 2 && p.x < d.x + d.w - PET_W / 2 && p.y >= d.y && p.y < d.y + d.h - PET_H / 2
    if (saved && all.some(d => near(d, saved))) return saved
    const d = all.find(d => d.primary) || all[0]
    return d ? { x: d.x + d.w - WIN_W - 24, y: d.y + d.h - PET_H - CAPTION - 8 } : { x: 80, y: 80 }
  }

  function togglePanel() {
    if (Windows.IsOpen("panel")) return Windows.Close("panel")
    const at = place(), mid = at.x + PET_W / 2
    const d = displays().find(d => mid >= d.x && mid < d.x + d.w && at.y >= d.y && at.y < d.y + d.h)
    const left = at.x - PANEL_W - 8
    const x = !d || left >= d.x ? left : at.x + WIN_W + 8
    const y = d ? Math.max(d.y + 8, Math.min(at.y + PET_H - PANEL_H, d.y + d.h - PANEL_H - 8)) : at.y
    Windows.Open("panel", { x, y })
  }

  // Keep the whole pig on the display it is closest to.
  function fit(p) {
    const gap = d => Math.max(d.x - p.x, 0, p.x + WIN_W - d.x - d.w) + Math.max(d.y - p.y, 0, p.y + PET_H - d.y - d.h)
    const d = displays().sort((a, b) => gap(a) - gap(b))[0]
    if (!d) return p
    return { x: Math.max(d.x, Math.min(p.x, d.x + d.w - WIN_W)), y: Math.max(d.y, Math.min(p.y, d.y + d.h - PET_H)) }
  }

  // dx and dy are relative to the window, and Open() moves it about 10 ms late, so events can still
  // carry an offset that was already handled. Adding each in full throws the pig off the screen.
  // Closing 40% of the gap every 8 ms stays stable for moves that land up to 24 ms late.
  function follow(e) {
    const now = Date.now(), wait = now - drag.last
    if (wait < 8) return false
    const part = e.phase === "up" && wait > 30 ? 1 : 0.4
    const at = fit({ x: drag.at.x + (e.dx || 0) * part, y: drag.at.y + (e.dy || 0) * part })
    if (Math.abs(at.x - drag.at.x) + Math.abs(at.y - drag.at.y) < 0.3) return false
    drag.last = now
    drag.at = at
    Windows.Open("pet", at)
    return true
  }

  function onDrag(e) {
    if (e.phase === "down") drag = { at: place(), moved: false, last: 0 }
    else if (drag && e.phase === "move") {
      if (!drag.moved && Math.abs(e.dx) + Math.abs(e.dy) < 8) return
      drag.moved = true
      rouse()
      if (!follow(e)) return
      const name = e.dx > 0 ? "right" : e.dx < 0 ? "left" : null
      if (name && shot?.name !== name) react(name, 1)
    } else if (drag) {
      if (drag.moved) follow(e)
      const { moved, at } = drag
      drag = null
      if (moved) return position.Set(at)
      rouse()
      react("jumping", 1)
      togglePanel()
    }
  }

  // The canvas keeps its presses from a parent's onDrag, so it handles dragging, clicking and petting itself.
  let grab = null
  const travel = (e, phase) => ({ phase, dx: e.x - grab.x, dy: e.y - grab.y })

  function onDown(e) {
    if (e.button === "right") return onLie()
    if (e.button !== "left") return
    grab = { x: e.x, y: e.y }
    onDrag({ phase: "down" })
  }

  function onMove(e) {
    if (drag) onDrag(travel(e, "move"))
    else onStroke(e)
  }

  function onUp(e) {
    if (drag && e.button === "left") onDrag(travel(e, "up"))
  }

  function ago(at) {
    const m = Math.round((Date.now() - at) / 60000)
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
  }

  function until(at) {
    const m = Math.round((at - Date.now()) / 60000)
    return m < 1 ? "Next in line" : m < 60 ? `Next check in ${m} min` : `Next check in ${Math.round(m / 60)} h`
  }

  const small = (text, onPress, disabled) => ui.box({
    key: text, role: "button", label: text, focusable: !disabled, disabled, opacity: disabled ? 0.4 : 1,
    cursor: disabled ? "default" : "pointer", px: 7, py: 4, radius: 5, border: LINE, hover: HOVER, onPress
  }, [ui.text(text, { size: 11, color: WHITE, noWrap: true })])
  const heading = text => ui.text(text, { size: 12, weight: "semibold", color: QUIET })

  function findingRow(f) {
    const duty = state.duties.find(d => d.id === f.dutyID)
    return ui.col({ key: f.id, gap: 3, py: 8 }, [
      ui.text(f.title, { weight: "medium", color: WHITE, wrap: true }),
      !!f.detail && ui.text(f.detail, { size: 12, color: BODY, wrap: true, selectable: true }),
      ui.row({ gap: 6, pt: 4, align: "center" }, [
        ui.text(`${duty ? duty.title + ", " : ""}${ago(f.at)}`, { size: 11, color: QUIET, grow: 1, minW: 0, truncate: true }),
        !!f.url && small("Source", () => System.OpenExternal(f.url)),
        !f.done && small("Done", () => act({ action: "dismiss", id: f.id }))
      ])
    ])
  }

  function dutyRow(d) {
    const now = active()?.id === d.id
    const status = now ? "Searching now" : d.status === "paused" ? "Paused" : until(d.nextAt)
    return ui.col({ key: d.id, gap: 3, py: 8 }, [
      ui.text(d.title, { weight: "medium", color: WHITE, wrap: true }),
      !!d.note && ui.text(d.note, { size: 12, color: BODY, wrap: true, maxLines: 3 }),
      ui.text(d.lastAt ? `${status}, checked ${ago(d.lastAt)}` : status, { size: 11, color: QUIET }),
      ui.row({ gap: 6, pt: 4, align: "center" }, [
        small("Check now", () => act({ action: "check", id: d.id }), !!active() || d.status !== "active"),
        d.status === "paused" ? small("Resume", () => act({ action: "resume", id: d.id })) : small("Pause", () => act({ action: "pause", id: d.id })),
        small("Finish", () => act({ action: "done", id: d.id })),
        !!d.sessionID && small("Open thread", () => Tabs.Open({ sessionId: d.sessionID, server: "local" }))
      ])
    ])
  }

  function panel() {
    const now = active()
    const duties = state ? state.duties.filter(d => d.status !== "done") : []
    const recent = state ? state.findings.filter(f => f.done || !f.attention).slice(-15).reverse() : []
    const alerts = urgent().slice().reverse()
    const status = error || (!state ? "Waking up" : state.paused ? "Resting" : now ? `Looking into ${now.title}` : duties.length ? "Between searches" : "Nothing to look for yet")
    const submit = async () => {
      const text = editor.Text().trim()
      if (!text) return
      editor.SetText("")
      await act({ action: "add", title: text, brief: text })
    }
    return ui.col({ w: "full", h: "full", fill: BLACK, border: LINE, radius: 10, clip: 10 }, [
      ui.row({ px: 14, py: 10, gap: 6, align: "center" }, [
        ui.col({ grow: 1, minW: 0 }, [
          ui.text("Pig", { weight: "semibold", color: WHITE }),
          ui.text(status, { size: 12, color: QUIET, truncate: true, help: status })
        ]),
        App.ReducedMotion() && small(lively.Get() ? "Hold still" : "Animate", () => { lively.Set(!lively.Get()); play() }),
        !!state && small(state.paused ? "Wake" : "Rest", () => act({ action: state.paused ? "resume" : "pause" })),
        ui.iconButton({ icon: "close", label: "Close", size: "small", variant: "ghost", color: WHITE, onPress: () => Windows.Close("panel") })
      ]),
      ui.divider({ color: LINE }),
      ui.col({ key: "list", grow: 1, minH: 0, scrollY: true, px: 14, py: 10, gap: 14 }, [
        alerts.length > 0 && ui.col({}, [heading("Needs attention"), ...alerts.map(findingRow)]),
        duties.length > 0 && ui.col({}, [heading("In progress"), ...duties.map(dutyRow)]),
        recent.length > 0 && ui.col({}, [heading("Found"), ...recent.map(findingRow)])
      ]),
      ui.divider({ color: LINE }),
      ui.row({ px: 10, py: 10, gap: 6, align: "center" }, [
        ui.field({ key: "add", editor, grow: 1, minW: 0, label: "New duty", placeholder: "Keep an eye on\u2026", onSubmit: submit }),
        ui.iconButton({ icon: "arrow-up", label: "Add duty", variant: "ghost", color: WHITE, onPress: submit })
      ])
    ])
  }

  ctx.AddWindow({
    id: "pet", title: "Pig", width: WIN_W, height: PET_H + CAPTION,
    resizable: false, alwaysOnTop: true, frameless: true, transparent: true,
    render(view) {
      const count = urgent().length, now = active(), tag = count > 0 && pixels.badge(count)
      const label = error ? "Pig, offline" : now ? `Pig, looking into ${now.title}` : count ? `Pig, ${count} need attention` : "Pig"
      return view.Memo("pet", `${changed.Version()}:${anim}:${frame}`, () => ui.box({ w: WIN_W, h: PET_H + CAPTION }, [
        ui.box({
          key: "body", pin: { left: 0, top: 0 }, w: PET_W, h: PET_H, cursor: drag?.moved ? "grabbing" : "pointer",
          role: "button", label
        }, [ui.canvas({
          w: PET_W, h: PET_H, viewBox: [sheet.w, sheet.h], crisp: true, onPointerDown: view.Handler(onDown),
          onPointerMove: view.Handler(onMove), onPointerUp: view.Handler(onUp),
          shapes: [
            ...shapes[ANIM[anim][0]][frame],
            ...(anim === "lying" ? extra(pixels.snore(frame)) : []),
            ...(anim === "petted" || anim === "cuddled" ? extra(pixels.hearts(frame)) : [])
          ]
        })]),
        tag && ui.canvas({
          key: "badge", pin: { left: PET_W - 10, top: 44 }, w: tag.w * TAG, h: tag.h * TAG, viewBox: [tag.w, tag.h], crisp: true, shapes: extra(tag.runs)
        }),
        !!now && ui.row({ pin: { left: 0, right: 0, bottom: 0 }, justify: "center" }, [
          ui.box({ fill: BLACK, radius: 8, px: 7, py: 3, maxW: PET_W }, [ui.text(now.title, { size: 10, color: WHITE, truncate: true })])
        ])
      ]))
    }
  })
  ctx.AddWindow({
    id: "panel", title: "Pig", width: PANEL_W, height: PANEL_H, resizable: true, minWidth: 300, minHeight: 260,
    alwaysOnTop: true, frameless: true, transparent: true, render: panel
  })

  function hold() {
    const lease = owner.Get(), now = Date.now()
    if (lease.id !== me && now - lease.at < 8000) return
    owner.Set({ id: me, at: now })
    const open = Windows.IsOpen("pet")
    if (visible.Get() && !open) Windows.Open("pet", place())
    if (!visible.Get() && open) { Windows.Close("pet"); Windows.Close("panel") }
    // Pet threads stay out of the session list. The panel links to them.
    for (const s of Sessions.List({ server: "local" })) if (isPet(s)) Sessions.SetOwner(s.id, { hideFromList: true, badge: "Pig" })
  }

  const show = on => { visible.Set(on); hold() }
  ctx.AddCommand({ id: "toggle", title: "Show or hide the pig", slash: { name: "pig" }, run: () => show(!visible.Get()) })
  ctx.AddCommand({ id: "lie", title: "Tell the pig to lie down or get up", slash: { name: "pig-lie" }, run: onLie })
  ctx.AddCommand({ id: "panel", title: "Show what the pig is looking for", slash: { name: "pig-duties" }, run: () => { show(true); if (!Windows.IsOpen("panel")) togglePanel() } })

  const leaseTimer = setInterval(hold, 3000)
  const pollTimer = setInterval(() => { if (mine()) task.spawn(() => call("state", {})) }, 10000)
  ctx.Disposing.Connect(() => {
    stopped = true
    clearInterval(leaseTimer)
    clearInterval(pollTimer)
    clearTimeout(frameTimer)
    if (mine()) owner.Set({ id: "", at: 0 })
  })
  hold()
  play()
  task.spawn(() => call("state", {}))
})

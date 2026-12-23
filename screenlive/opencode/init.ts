const ui = require("@opencode/ui")
const HELPER = "__SCREENLIVE_PROGRAM__"

module.exports = require("@opencode/plugin").defineWindow(ctx => {
  const app = ctx.GetService("App")
  const servers = ctx.GetService("Servers")
  const local = () => servers.List().some(s => s.current && s.isLocal)
  let share = null
  let error = ""

  function refresh() {
    // Desktop 2.6.7 can cache the pressed toolbar button across Refresh().
    toolbar.Withdraw()
    toolbar = addToolbar()
    strip.Refresh()
  }

  function stop(message = "") {
    const old = share
    share = null
    error = message
    if (old) {
      if (old.timer) clearInterval(old.timer)
      const child = old.child
      if (child.Running()) {
        setTimeout(() => { if (child.Running()) child.Kill() }, 500)
        child.Write('{"op":"stop"}\n', true)
      }
    }
    refresh()
  }

  function send(s, data) {
    if (s !== share) return false
    if (!local()) return stop()
    if (s.child.Write(JSON.stringify(data) + "\n")) return true
    stop("ScreenLive disconnected.")
    return false
  }

  function transcript(s, who, text) {
    if (!s.newTurn && s.who === who) s.caption += text
    else s.caption += (s.caption ? "\n" : "") + who + " · " + text
    s.newTurn = false
    s.who = who
    s.caption = s.caption.slice(-4096)
  }

  function receive(s, data) {
    if (data.event === "error") return stop(data.text || "ScreenLive failed.")
    if (data.event === "stopped") return stop()
    if (data.event === "shortcut") s.shortcut = data.text
    if (data.event === "status") {
      s.status = data.text
      if (s.live && data.text === "Live") s.ready = true
    }
    if (data.event === "sources" && !s.sources) {
      s.sources = data.sources
      if (!s.sources.length) return stop("No screens or windows available.")
      s.source = s.sources.find(item => item.kind === "monitor") || s.sources[0]
    }
    if (s.live) {
      if (data.event === "transcript") transcript(s, data.who, data.text)
      if (data.event === "turn") s.newTurn = true
      if (data.event === "action") {
        if (!s.control || s.action || !data.text) return send(s, { op: "deny", id: data.id })
        s.action = data
      }
      if (data.event === "result") {
        if (s.action?.id === data.id) s.action = null
        s.status = data.text
      }
    }
    strip.Refresh()
  }

  function open() {
    if (share || !local()) return
    error = ""
    let child
    try {
      // The stdin handle may not accept Write() until the child launches.
      child = ctx.GetService("Process").Spawn({
        program: HELPER, args: ["--service"], stdin: '{"op":"list"}\n', keepStdin: true
      })
    } catch {
      return stop("Allow ScreenLive to run its helper in OpenCode.")
    }
    const s = share = {
      child, status: "Finding screens…", shortcut: "", sources: null, source: null, live: false, ready: false,
      mic: false, speaker: true, control: false, action: null, caption: "", who: "",
      newTurn: true, editor: ctx.CreateEditor(), timer: 0
    }
    child.Exited.Connect(() => {
      if (share === s) stop("ScreenLive closed unexpectedly.")
    })
    let pending = ""
    child.Output.Connect((stream, chunk) => {
      if (stream !== "stdout") return
      const lines = (pending + chunk).split("\n")
      pending = lines.pop()
      if (pending.length > 1048576 && s === share) return stop("Invalid ScreenLive response.")
      for (const line of lines) {
        if (share !== s) return
        if (!line.trim()) continue
        try { receive(s, JSON.parse(line)) }
        catch { return stop("Invalid ScreenLive response.") }
      }
    })
    refresh()
  }

  function picker(s) {
    const canControl = s.source.kind === "window" && s.source.control
    const option = (key, text) => ui.checkbox({
      key, text, checked: s[key],
      onChange(e) {
        if (s.live || (key === "control" && !s.source.control)) return
        s[key] = !!e.checked
        strip.Refresh()
      }
    })
    return [
      ui.text("Gemini Live API receives this view, your messages and mic audio if enabled.", { size: 12, wrap: true }),
      ui.row({ gap: 8, align: "center" }, [
        ui.select({
          key: "source", label: "Screen or window", help: s.source.label, grow: 1, minW: 0, value: s.source.id,
          options: s.sources.map(item => ({ value: item.id, label: item.label })),
          onChange(e) {
            const source = s.sources.find(item => item.id === e.value)
            if (!source || s.live) return
            s.source = source
            s.control = false
            strip.Refresh()
          }
        }),
        ui.button({
          text: "Start", variant: "contrast", size: "small",
          onPress() {
            if (s !== share || s.live) return
            s.control = !!(s.control && s.source.kind === "window" && s.source.control)
            s.live = true
            s.status = "Connecting…"
            s.timer = setInterval(() => send(s, { op: "ping" }), 2000)
            send(s, { op: "start", source: s.source.id, mic: s.mic, speaker: s.speaker, control: s.control })
            refresh()
          }
        })
      ]),
      ui.row({ gap: 14, wrap: true }, [
        option("mic", "Mic"), option("speaker", "Speaker"),
        canControl && option("control", "Clicks and scrolling with approval")
      ])
    ]
  }

  function live(s) {
    const action = s.action
    function decide(op) {
      if (s !== share || action !== s.action) return
      s.action = null
      send(s, { op, id: action.id })
      strip.Refresh()
    }
    function submit() {
      const text = s.editor.Text().trim()
      if (!s.ready || !text || !send(s, { op: "text", text })) return
      s.editor.SetText("")
      s.newTurn = true
      transcript(s, "You", text)
      s.newTurn = true
      strip.Refresh()
    }
    return [
      ui.row({ gap: 8, align: "center" }, [
        ui.text(s.source.label, { grow: 1, minW: 0, truncate: true, size: 12, help: s.source.label }),
        ui.text(s.mic ? "Mic on" : "Mic off", { size: 12 }),
        ui.text(s.status, { size: 12, color: "text-weak", truncate: true, shrink: true, help: s.status }),
        !!s.shortcut && ui.text(s.shortcut, { size: 12, color: "text-weak", help: "Stop sharing" })
      ]),
      !!s.caption && ui.col({ key: "transcript", scrollY: true, stickBottom: true, maxH: 84 }, [
        ui.text(s.caption, { size: 13, wrap: true, selectable: true })
      ]),
      action && ui.row({ gap: 8, align: "center" }, [
        ui.text(action.text, { grow: 1, minW: 0, size: 13, wrap: true }),
        ui.button({ text: "Deny", size: "small", onPress: () => decide("deny") }),
        ui.button({ text: "Allow once", size: "small", onPress: () => decide("approve") })
      ]),
      ui.row({ gap: 8, align: "center" }, [
        ui.field({ key: "message", editor: s.editor, disabled: !s.ready, grow: 1, minW: 0, size: "small",
          label: "Message Gemini Live", placeholder: "Message Gemini Live", onSubmit: submit }),
        ui.button({ text: "Send", disabled: !s.ready, size: "small", onPress: submit })
      ])
    ]
  }

  const addToolbar = () => ctx.AddSlot({
    id: "share", at: "composer.toolbar",
    render() {
      if (!local()) return null
      const active = share?.live
      const close = !!share || !!error
      return ui.button({
        text: active ? "Stop" : error ? "Dismiss" : share ? "Cancel" : "Share",
        icon: active ? "stop" : "monitor", size: "small", variant: active ? "contrast" : "ghost",
        help: active ? "Stop sharing with Gemini Live" : close ? "Close" : "Share with Gemini Live",
        onPress: close ? () => stop() : open
      })
    }
  })
  let toolbar = addToolbar()
  const strip = ctx.AddSlot({
    id: "live", at: "composer.before",
    render() {
      if (!local() || (!share && !error)) return null
      const s = share
      const content = !s || !s.source ? [ui.text(error || s.status, { size: 13, wrap: true })]
        : s.live ? live(s) : picker(s)
      return ui.col({ w: "full", gap: 8, pad: 10, radius: 10, fill: "surface-1", border: "border-weak" }, content)
    }
  })
  app.RouteChanged.Connect(() => stop())
  servers.Changed.Connect(() => {
    if (!local()) stop()
    else toolbar.Refresh()
  })
})

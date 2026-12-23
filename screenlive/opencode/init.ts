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
    if (data.event === "shortcut") {
      s.shortcut = data.text
      toolbar.Refresh()
    }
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
      newTurn: true, typing: false, editor: ctx.CreateEditor(), timer: 0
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

  function audio(s, key, text, help) {
    const live = s.live
    return ui.checkbox({
      key, text, help, checked: s[key], disabled: live && !s.ready,
      onChange(e) {
        if (s !== share || live !== s.live || (live && !s.ready)) return
        const on = !!e.checked
        if (live && !send(s, { op: "audio", device: key, on })) return
        s[key] = on
        strip.Refresh()
      }
    })
  }

  function sound(s) {
    return [
      audio(s, "mic", "Mic", "Send microphone audio to Gemini Live"),
      audio(s, "speaker", "Sound", "Play Gemini replies")
    ]
  }

  function picker(s) {
    const canControl = s.source.kind === "window" && s.source.control
    return [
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
          text: "Start", help: "Share this view with the Gemini Live API", variant: "contrast", size: "small",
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
      ui.row({ gap: 12, align: "center", wrap: true }, [
        ui.text("Gemini Live API", { size: 12, color: "text-weak", grow: 1,
          help: "Sends the selected view, messages and optional mic audio to Google. API charges may apply." }),
        ...sound(s),
        canControl && ui.checkbox({
          key: "control", text: "Control", checked: s.control, help: "Approve each action in this window",
          onChange(e) {
            if (s !== share || s.live || !s.source.control) return
            s.control = !!e.checked
            strip.Refresh()
          }
        })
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
        ui.text(s.status, { size: 12, color: "text-weak", truncate: true, shrink: true, help: s.status }),
        ui.text(s.source.label, { grow: 1, minW: 0, truncate: true, size: 12,
          help: s.source.label + (s.control ? " · Control with approval" : " · View only") }),
        ...sound(s),
        ui.iconButton({
          key: "type", label: "Message Gemini Live", help: "Message Gemini Live", icon: "speech-bubble",
          size: "small", variant: "ghost", pressed: s.typing, expanded: s.typing, disabled: !s.ready,
          onPress() {
            if (s !== share || !s.ready) return
            s.typing = !s.typing
            strip.Refresh()
            // Wait for the host to mount the field before moving focus.
            if (s.typing) setTimeout(() => {
              if (s === share && s.typing) ctx.GetService("Layout").Focus("message")
            }, 35)
          }
        })
      ]),
      !!s.caption && ui.col({ key: "transcript", scrollY: true, stickBottom: true, maxH: 56 }, [
        ui.text(s.caption, { size: 13, wrap: true, selectable: true })
      ]),
      action && ui.row({ gap: 8, align: "center" }, [
        ui.text(action.text, { grow: 1, minW: 0, size: 13, wrap: true }),
        ui.button({ text: "Deny", size: "small", onPress: () => decide("deny") }),
        ui.button({ text: "Allow once", size: "small", onPress: () => decide("approve") })
      ]),
      s.typing && ui.row({ gap: 6, align: "center" }, [
        ui.field({ key: "message", editor: s.editor, disabled: !s.ready, grow: 1, minW: 0, size: "small",
          label: "Message Gemini Live", placeholder: s.control ? "Ask for an action" : "Message Gemini Live", onSubmit: submit }),
        ui.iconButton({ label: "Send", help: "Send to Gemini Live", icon: "arrow-up", variant: "ghost", disabled: !s.ready, size: "small", onPress: submit })
      ])
    ]
  }

  const addToolbar = () => ctx.AddSlot({
    id: "share", at: "composer.toolbar",
    render() {
      if (!local()) return null
      if (share?.live) return ui.button({
        text: "Stop", icon: "stop", size: "small", variant: "contrast",
        help: "Stop sharing" + (share.shortcut ? " · " + share.shortcut : ""),
        onPress: () => stop()
      })
      const close = !!share || !!error
      return ui.iconButton({
        label: error ? "Dismiss" : share ? "Cancel" : "Share",
        icon: close ? "close" : "monitor", size: "small", variant: "ghost",
        help: close ? "Close" : "Share with Gemini Live",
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
      return ui.col({ w: "full", gap: 6, px: 4, py: 4 }, content)
    }
  })
  app.RouteChanged.Connect(() => stop())
  servers.Changed.Connect(() => {
    if (!local()) stop()
    else toolbar.Refresh()
  })
})

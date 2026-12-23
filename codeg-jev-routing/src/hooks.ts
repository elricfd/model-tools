import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import type { Codeg } from "@spacering-net/codeg-extension"

// Codex runs design, lint and gate itself, through the hooks setup.mjs writes to ~/.codex/hooks.json
const CODEX = "codex"

export type Ran = { code: number | null; stdout: string; stderr: string }
export type Run = (script: string, payload: unknown, timeoutMs: number) => Promise<Ran>

// one of the checkout's Codex hook scripts, fed the payload Codex would send it,
// so both hosts run one copy of each hook and update.mjs keeps it current
export const runScript = (repo: string): Run => (script, payload, timeoutMs) =>
  new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [join(repo, "jev-routing", script)],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, stdout, stderr })
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end(JSON.stringify(payload))
  })

const git = (dir: string, args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile("git", ["-C", dir, ...args], { timeout: 10000, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout) => resolve(err ? null : stdout))
  })

// file's text at the last commit: '' for one the repository has not committed, null outside a repository
export async function committed(file: string): Promise<string | null> {
  const dir = dirname(file)
  const text = await git(dir, ["show", `HEAD:./${basename(file)}`])
  if (text !== null) return text
  return (await git(dir, ["rev-parse", "--is-inside-work-tree"])) === null ? null : ""
}

export function registerHooks(codeg: Codeg, run: Run, before: (file: string) => Promise<string | null> = committed, routed: ReadonlySet<string> = new Set()) {
  // conversation -> edit calls and files of its running turn; a tool event does not name its agent, so codex's are dropped at turn end
  const turns = new Map<string, { calls: Set<string>; files: Set<string> }>()
  // conversations the stop gate sent back: checked again at the next turn end, edit or no edit
  const gated = new Set<string>()

  // design.mjs as on UserPromptSubmit; its note reaches the agent unseen by the person
  codeg.hooks.on("prompt.before", async (input) => {
    if (input.agent === CODEX || input.kind !== "prompt") return
    if (input.origin.kind === "extension" && !routed.has(input.conversationId ?? "")) return
    const r = await run("design.mjs", { prompt: input.text }, 7000)
    let note: unknown
    try { note = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext } catch {}
    if (typeof note === "string" && note) return { append: [{ text: note, visible: false }] }
  })

  const noteFiles = (id: string | null | undefined, call: string, locations: { path: string }[] | null | undefined, isEdit: boolean) => {
    if (!id) return
    let turn = turns.get(id)
    if (isEdit) {
      if (!turn) turns.set(id, (turn = { calls: new Set(), files: new Set() }))
      turn.calls.add(call)
    }
    if (!turn?.calls.has(call)) return
    for (const l of locations ?? []) if (isAbsolute(l.path)) turn.files.add(l.path)
  }
  codeg.events.on("tool.called", (e) => noteFiles(e.conversationId, e.toolCallId, e.locations, e.kind === "edit"))
  codeg.events.on("tool.updated", (e) => noteFiles(e.conversationId, e.toolCallId, e.locations, false))

  // codeg has no hook after one edit or before a stop, so lint.mjs and gate.mjs run once the turn has ended and
  // what they flag goes back as the next prompt
  // shortcut: lint compares each file with its last commit, so an agent that commits during its turn is not linted,
  // and a file outside a repository has nothing to compare with and is skipped
  codeg.events.on("turn.completed", async (e) => {
    const id = e.conversationId
    if (!id) return
    if (e.agent === CODEX) { turns.delete(id); return }
    const files = [...(turns.get(id)?.files ?? [])]
    if (e.stopReason !== "end_turn" || (!files.length && !gated.has(id))) return
    turns.delete(id)
    try {
      const conv = await codeg.conversations.get({ id })
      // skipped: delegated and assistant sessions, whose agent answers another session and not the person, add when their edits go unchecked too often
      if (conv.kind !== "regular" && conv.kind !== "chat") return
      const cwd = await codeg.folders.get({ id: conv.folderId }).then((f) => f.path, () => undefined)
      const session = `codeg-${id}`
      const notes: string[] = []
      for (const file of files) {
        const was = await before(file)
        if (was === null) continue
        let now: string
        try { now = readFileSync(file, "utf8") } catch { continue }
        const r = await run("lint.mjs", { tool_name: "Write", session_id: session, cwd, tool_input: { file_path: file, content: now }, tool_response: { originalFile: was } }, 30000)
        if (r.code === 2 && r.stderr.trim()) notes.push(r.stderr.trim())
      }
      const gate = await run("gate.mjs", { hook_event_name: "Stop", session_id: session, cwd, files }, 300000)
      if (gate.code === 2 && gate.stderr.trim()) { gated.add(id); notes.push(gate.stderr.trim()) } else gated.delete(id)
      // refused while the person's own next prompt is already running; what was flagged is then dropped
      if (notes.length) await codeg.conversations.sendPrompt({ id, text: notes.join("\n\n") })
    } catch (err) {
      codeg.log.warn("turn end checks failed", { conversation: id, error: String(err) })
    }
  })
}

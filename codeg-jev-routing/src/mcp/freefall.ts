// stdio MCP server Codeg starts for Claude Code: hands stdin and stdout to the installed freefall brain's own MCP server
// -I -B as freefall's launcher runs it: isolated python, so PYTHONPATH and user site-packages cannot load code into the brain
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { brainPython, childEnv, stubReply } from "../freefall.js"

// checkout path baked in by build.mjs
declare const MODEL_TOOLS_REPO: string

const python = brainPython(process.platform, process.env, existsSync)
if (python) {
  const env = childEnv(process.env, (rel) => readFileSync(join(MODEL_TOOLS_REPO, rel), "utf8"))
  const child = spawn(python, ["-I", "-B", "-m", "freefall.cli", "mcp"], { stdio: "inherit", env, windowsHide: true })
  child.on("error", () => process.exit(1))
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill())
  child.on("exit", (code) => process.exit(code ?? 1))
} else {
  createInterface({ input: process.stdin }).on("line", (line) => {
    let reply: object | null = null
    try { reply = stubReply(JSON.parse(line)) } catch {}
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
  })
}

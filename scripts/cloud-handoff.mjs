// This script runs inside the task VM and needs only Node.js and the official CLIs.
import { execFileSync, spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const commands = {
  claude: ["claude", "-p", "--permission-mode", "acceptEdits", "--output-format", "stream-json", "--verbose"],
  codex: ["codex", "--ask-for-approval", "never", "exec", "--json", "--sandbox", "workspace-write", "-"],
  gemini: ["agy", "--mode", "accept-edits", "--input-format", "stream-json", "--output-format", "stream-json"],
  command: ["cmd", "-p", "--accept-edits", "--output-format", "json"],
}

// Use each CLI's sign-in on the VM. Do not inherit API keys or endpoint overrides.
const cliEnvKeys = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "DBUS_SESSION_BUS_ADDRESS",
]
const allowanceError =
  /\b(?:usage_limit_reached|usage_limit_exceeded|insufficient_quota|quota_exceeded|credit_balance_too_low|insufficient credits|out of credits|out of (?:free )?usage)\b|\b(?:hit|reached|exceeded) (?:your |the )?(?:[\w-]+ ){0,4}(?:usage|rate|session|weekly|daily|monthly|credit) limit\b|\b(?:usage|rate|session|weekly|daily|monthly|credit) limit (?:reached|exceeded|exhausted)\b|\b(?:you(?:'ve| have) )?(?:hit|reached) your limit\b|\bquota (?:has been )?(?:exceeded|exhausted)\b/i

function diagnosticText(value) {
  if (typeof value === "string") return value
  if (!value || typeof value !== "object") return ""
  return [value.code, value.type, value.errorCode, value.message].filter((part) => typeof part === "string").join(" ")
}

export function validateRequest(value) {
  if (
    !value || !/^[a-f0-9]{32}$/.test(value.id) ||
    typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 16000 ||
    !Array.isArray(value.order) || value.order.length < 2 || value.order.length > 4 ||
    new Set(value.order).size !== value.order.length ||
    !value.order.every((name) => typeof name === "string" && Object.hasOwn(commands, name))
  ) {
    throw new Error("Invalid Agentrick cloud handoff request.")
  }
  return value
}

export function observe(state, provider, message) {
  const kind = typeof message.event === "string" ? message.event : message.type
  if (provider === "claude" && kind === "rate_limit_event") {
    state.rejected = message.rate_limit_info?.status === "rejected"
  }
  if (provider === "codex" && kind === "turn.completed") {
    state.completed = true
    state.failed = false
    return
  }
  if (kind === "result") {
    const status = String(message.result?.status ?? message.status ?? message.subtype ?? "").toLowerCase()
    const failed = message.is_error === true || !!message.error ||
      (!!status && !["success", "ok", "completed"].includes(status))
    state.completed = !failed
    state.failed = failed
    if (failed) {
      const error = [
        message.error, message.result?.error, message.error_code, message.errors?.[0],
        message.message, typeof message.result === "string" ? message.result : undefined, message.finalText,
      ]
      state.diagnostic = error.map(diagnosticText).join(" ").slice(0, 4096)
    }
  }
  if (kind === "turn.failed" || kind === "error") {
    state.failed = true
    state.diagnostic = [message.error, message.message].map(diagnosticText).join(" ").slice(0, 4096)
  }
}

function runCli(provider, prompt, cwd, signal) {
  const [name, ...args] = commands[provider]
  const env = Object.fromEntries(cliEnvKeys.map((key) => [key, process.env[key]]))
  const child = spawn(name, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] })
  const state = { completed: false, failed: false, rejected: false, diagnostic: "" }
  let stderr = ""
  let startError
  child.on("error", (error) => { startError = error.code })
  child.stdin.on("error", () => { /* The CLI may exit before consuming the prompt. */ })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096) })
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const message = JSON.parse(line)
      if (message && typeof message === "object") observe(state, provider, message)
    } catch {
      // Ignore banners and progress text. Only structured stdout reports completion.
    }
  })
  return new Promise((resolve) => {
    child.once("close", (code, stopped) => {
      if (signal.aborted || stopped || code === 130) return resolve("interrupted")
      if (startError === "ENOENT") return resolve("cli_missing")
      if (startError) return resolve("execution_error")
      if (code === 0 && state.completed && !state.failed && !state.rejected) return resolve("completed")
      if (provider === "command") {
        if (code === 3) return resolve("authentication_required")
        if (code === 4) return resolve("permission_denied")
        if (code === 5 || code === 10) return resolve("quota")
      }
      if (state.rejected || allowanceError.test(state.diagnostic) ||
          (code !== 0 && allowanceError.test(stderr))) return resolve("quota")
      return resolve("execution_error")
    })
    const input = provider === "gemini"
      ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n"
      : prompt
    child.stdin.end(input)
  })
}

export async function runHandoff(request, cwd, signal, report = console.log, run = runCli) {
  const { prompt, order } = validateRequest(request)
  const limited = []
  for (const provider of order) {
    if (signal.aborted) return 1
    report(`[Agentrick] ${provider}: started`)
    const previous = limited.length
      ? `\n\nPrevious providers (${limited.join(", ")}) reached their usage limits. Continue in this same directory. Inspect git status and diffs, including untracked files. Keep prior work, verify what is already complete, and finish the remaining steps.`
      : ""
    const result = await run(provider, prompt + previous, cwd, signal)
    report(`[Agentrick] ${provider}: ${result}`)
    if (result === "completed") return 0
    if (result !== "quota") return 1
    limited.push(provider)
  }
  report("[Agentrick] All selected providers reached their usage limits. Changes are still in this workspace.")
  return 2
}

async function main() {
  let input = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) {
    input += chunk
    if (input.length > 131072) throw new Error("Cloud handoff request is too large.")
  }
  const request = validateRequest(JSON.parse(input))
  const cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  try {
    await mkdir(path.join(tmpdir(), `agentrick-cloud-${request.id}`), { mode: 0o700 })
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("This handoff has already started in this VM.")
    throw error
  }
  const controller = new AbortController()
  process.once("SIGINT", () => controller.abort())
  process.once("SIGTERM", () => controller.abort())
  process.exitCode = await runHandoff(request, cwd, controller.signal)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("[Agentrick] Handoff could not start. Check the request, Git checkout, and whether the job is already running.")
    process.exitCode = 1
  })
}

import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { claudeBrowserConfig, type BrowserEndpoint } from "./browser_config.ts"
import { acpTurn } from "./acp.ts"
import { Stop } from "../core/agents.ts"
import { directory } from "../core/files.ts"
import type { Store } from "../core/store.ts"
import type {
  AgentMode,
  CliInstallResult,
  InstallableProvider,
  ModelOption,
  ReasoningEffort,
  Subscription,
  TokenUsage,
  WebAccount,
} from "../shared/cloud.ts"
import { check, redact } from "../shared/safety.ts"
import type { SecurityPolicy } from "../shared/features.ts"
import { classifyProviderError, DEFAULT_QUOTA_COOLDOWN_SEC, parseResetTime } from "./failover.ts"

export interface ProviderInspection {
  identity: string
  status: Subscription
}

export interface ProviderRateUpdate {
  remaining?: number[]
  resets?: number[]
  durations?: (number | null)[]
  identity?: string
}

export interface ProviderToolEvent {
  tool: string
  summary: string
  status: "running" | "done" | "error"
  preview?: string
}

export interface ProviderTurnOptions {
  account: WebAccount
  prompt: string
  imagePaths?: string[]
  browserMcp?: BrowserEndpoint
  confirmAction?: (request: { title: string; detail: string; signal: AbortSignal }) => Promise<boolean>
  cwd?: string
  agentMode?: AgentMode
  effort?: ReasoningEffort
  model?: string
  webSearch?: boolean
  securityPolicy?: SecurityPolicy
  inheritHostConfig?: boolean
  sessionId?: string
  expectedIdentity?: string
  signal: AbortSignal
  onDelta: (text: string) => void
  onTool?: (event: ProviderToolEvent) => void
  onSession?: (sessionId: string, identity?: string) => void
  onRateLimit?: (update: ProviderRateUpdate) => void
}

export interface ProviderTurnResult {
  text: string
  sessionId?: string
  identity?: string
  usage?: TokenUsage
}

export interface ProviderAdapter {
  inspect(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection>
  login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection>
  logout(account: WebAccount, signal: AbortSignal): Promise<Subscription>
  turn(options: ProviderTurnOptions): Promise<ProviderTurnResult>
  detectHost?(signal: AbortSignal): Promise<ProviderInspection | null>
  listModels?(signal: AbortSignal, accountId?: string): Promise<ModelOption[]>
  close?(): void
}

export class SessionExpiredError extends Error {
  constructor(message = "저장된 CLI 대화를 찾을 수 없습니다.") {
    super(message)
  }
}

export function createRedactingStream(onEmit: (text: string) => void, maxLength = 64000) {
  let response = ""
  let buffered = ""
  const flush = (final = false) => {
    const sensitive = buffered.search(
      /-----BEGIN|\b(?:bearer|[\w-]*(?:token|api[_-]?key|secret)|password|authorization)\b/i,
    )
    const safeLength = sensitive < 0 ? buffered.length : sensitive
    const prefix = buffered.slice(0, safeLength)
    const split = final
      ? buffered.length
      : Math.max(prefix.lastIndexOf(" "), prefix.lastIndexOf("\n")) + 1
    if (!split) return
    const text = redact(buffered.slice(0, split))
    buffered = buffered.slice(split)
    response += text
    onEmit(text)
  }
  return {
    push(chunk: string) {
      if (!chunk) return true
      buffered += chunk
      if (response.length + buffered.length > maxLength) return false
      flush(false)
      return true
    },
    finish() {
      flush(true)
      return response
    },
    current() {
      return response + redact(buffered)
    },
  }
}

function isFile(candidate: string) {
  try {
    return existsSync(candidate) && statSync(candidate).isFile()
  } catch {
    return false
  }
}

export function isWindowsSystemCmd(candidate: string) {
  return /[\\/](?:system32|syswow64)[\\/]cmd(?:\.(?:exe|com|bat|cmd))?$/i.test(candidate)
}

// Guard against matching the Antigravity Desktop IDE (Antigravity.exe / antigravity.cmd)
// instead of the standalone Antigravity CLI binary (`agy`).
export function isAntigravityIdeBinary(candidate: string) {
  const base = path.basename(candidate).toLowerCase()
  if (/^antigravity(?:\.(?:exe|cmd|bat|com|sh))?$/.test(base)) return true
  if (/[\\/]programs[\\/]antigravity(?:[\\/]|$)/i.test(candidate)) return true
  return false
}

export function findCliBinary(name: "claude" | "agy" | "gemini" | "command"): string | undefined {
  const win = process.platform === "win32"
  const exts = win ? [".exe", ".cmd", ".bat", ""] : [""]
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const home = os.homedir()
  const names =
    name === "command"
      ? win
        ? ["cmdc", "commandcode", "command-code"]
        : ["cmd", "cmdc", "commandcode", "command-code"]
      : [name]

  const extraDirs = win
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".claude", "bin"),
        path.join(home, ".claude", "local"),
        path.join(home, ".antigravity", "bin"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "agy", "bin"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "antigravity", "bin"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", name),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "claude-code"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "AnthropicClaude"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"),
        process.env.APPDATA && path.join(process.env.APPDATA, "npm"),
        process.env.VOLTA_HOME && path.join(process.env.VOLTA_HOME, "bin"),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Volta", "bin"),
        process.env.NVM_SYMLINK,
        path.join(home, "scoop", "shims"),
        path.join(home, ".bun", "bin"),
      ].filter((v): v is string => !!v)
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".antigravity", "bin"),
        path.join(home, ".npm-global", "bin"),
        "/snap/bin",
        "/usr/local/bin",
        "/opt/homebrew/bin",
        "/usr/bin",
      ]

  const dirs = [...pathDirs, ...extraDirs]
  // On Windows, prefer native .exe binaries everywhere before falling back to .cmd/.bat shims.
  for (const ext of exts) {
    for (const dir of dirs) {
      for (const binName of names) {
        const candidate = path.join(dir, binName + ext)
        if (name === "command" && isWindowsSystemCmd(candidate)) continue
        if (name === "agy" && isAntigravityIdeBinary(candidate)) continue
        if (isFile(candidate)) return candidate
      }
    }
  }
  return undefined
}

function findNodeBinary(platform: NodeJS.Platform = process.platform): string | undefined {
  if (!process.versions.electron) return process.execPath
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const home = os.homedir()
  const extraDirs =
    platform === "win32"
      ? [
          process.env.ProgramFiles && path.join(process.env.ProgramFiles, "nodejs"),
          process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "nodejs"),
          process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "nodejs"),
          process.env.NVM_SYMLINK,
          process.env.VOLTA_HOME && path.join(process.env.VOLTA_HOME, "bin"),
          process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Volta", "bin"),
          path.join(home, "scoop", "shims"),
        ].filter((v): v is string => !!v)
      : ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"]
  const exe = platform === "win32" ? "node.exe" : "node"
  for (const dir of [...pathDirs, ...extraDirs]) {
    const candidate = path.join(dir, exe)
    if (isFile(candidate)) return candidate
  }
  return undefined
}

export interface SpawnTarget {
  command: string
  args: string[]
  envPatch?: NodeJS.ProcessEnv
  verbatim?: boolean
}

const UNSAFE_CMD_ARG = /[\r\n\0&|<>^%!"]/

// Resolve Windows .cmd/.bat shims so shell: false NEVER throws spawn EINVAL on Node 20+/24.
export function resolveSpawnTarget(
  binary: string,
  args: string[],
  opts?: { platform?: NodeJS.Platform; nodeBinary?: string | null; electron?: boolean },
): SpawnTarget {
  const platform = opts?.platform ?? process.platform
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)) {
    const dir = path.dirname(binary)
    try {
      const text = readFileSync(binary, "utf8")
      // 1. Check for a native .exe wrapper target inside the .cmd shim (Scoop / WinGet / vendor wrapper).
      const exeMatches = [
        ...text.matchAll(/(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.exe)/gi),
        ...text.matchAll(/"([A-Za-z]:[\\/][^"\r\n]+\.exe)"/g),
      ]
      for (const m of exeMatches) {
        const raw = m[1].replaceAll("\\", path.sep)
        if (/(?:^|[\\/])(?:node|cmd|powershell|pwsh)\.exe$/i.test(raw)) continue
        const exePath = /^[A-Za-z]:[\\/]/.test(raw) ? raw : path.resolve(dir, raw)
        if (isFile(exePath)) return { command: exePath, args }
      }
      // 2. Check for an npm / pnpm / yarn / bun JS shim target (.js, .mjs, .cjs).
      const jsMatches = [
        ...text.matchAll(/(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:m?js|cjs))/gi),
        ...text.matchAll(/"([A-Za-z]:[\\/][^"\r\n]+\.(?:m?js|cjs))"/g),
      ]
      for (const m of jsMatches) {
        const raw = m[1].replaceAll("\\", path.sep)
        const script = /^[A-Za-z]:[\\/]/.test(raw) ? raw : path.resolve(dir, raw)
        if (isFile(script)) {
          const nodeBin = opts?.nodeBinary !== undefined ? opts.nodeBinary : findNodeBinary(platform)
          if (nodeBin) return { command: nodeBin, args: [script, ...args] }
          // Fall back to Electron's built-in Node runtime if system node.exe is not on PATH.
          if (opts?.electron ?? Boolean(process.versions.electron)) {
            return {
              command: process.execPath,
              args: [script, ...args],
              envPatch: { ELECTRON_RUN_AS_NODE: "1" },
            }
          }
        }
      }
    } catch {
      // Fall through to safe cmd.exe fallback below.
    }
    // 3. Last resort for unrecognized .cmd/.bat shims: run via cmd.exe /d /s /c with strict arg checks.
    check(
      !UNSAFE_CMD_ARG.test(binary) && args.every((a) => !UNSAFE_CMD_ARG.test(a)),
      "실행 경로 또는 인자에 안전하지 않은 문자가 포함되어 있습니다.",
    )
    const cmdLine = `"${[binary, ...args].map((v) => `"${v}"`).join(" ")}"`
    return {
      command: process.env.COMSPEC || "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", cmdLine],
      verbatim: true,
    }
  }
  return { command: binary, args }
}

const TRUSTED_AUTH_ORIGINS = new Set([
  "https://claude.ai",
  "https://console.anthropic.com",
  "https://anthropic.com",
  "https://accounts.google.com",
  "https://antigravity.google",
  "https://antigravity.google.com",
  "https://commandcode.ai",
  "https://auth.openai.com",
  "https://chatgpt.com",
])

export function extractTrustedAuthUrl(text: string): string | undefined {
  const matches = text.match(/https:\/\/[^\s"'<>)\]]+/g)
  if (!matches) return undefined
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, "")
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password && TRUSTED_AUTH_ORIGINS.has(parsed.origin)) {
        return parsed.href
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return undefined
}

const SAFE_ENV_KEYS = [
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "LANG",
  "LC_ALL",
  "SHELL",
  "TERM",
  "SSH_AUTH_SOCK",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const

export function claudeEnv(configDir?: string, disableGitInstructions = false) {
  const env: NodeJS.ProcessEnv = {}
  if (disableGitInstructions) env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = "1"
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

export function geminiEnv(homeDir?: string, inheritAuthEnv = false) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (homeDir) env.GEMINI_CLI_HOME = homeDir
  if (inheritAuthEnv) {
    for (const key of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GENAI_USE_VERTEXAI",
    ]) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return env
}

export function commandCodeEnv(inheritAuthEnv = false) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (inheritAuthEnv && process.env.COMMAND_CODE_API_KEY) {
    env.COMMAND_CODE_API_KEY = process.env.COMMAND_CODE_API_KEY
  }
  return env
}

export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

export type CliExec = (
  binary: string,
  args: string[],
  opts: {
    cwd: string
    env: NodeJS.ProcessEnv
    signal: AbortSignal
    timeout: number
    openUrl?: (url: string) => Promise<void>
  },
) => Promise<ExecResult>

export type CliStreamExec = (
  binary: string,
  args: string[],
  opts: {
    cwd: string
    env: NodeJS.ProcessEnv
    signal: AbortSignal
    stdin: string
    onLine: (line: string) => void
  },
) => Promise<{ code: number | null; stderr: string }>

export const defaultCliExec: CliExec = (binary, args, opts) =>
  new Promise((resolve, reject) => {
    try {
      opts.signal.throwIfAborted()
      const target = resolveSpawnTarget(binary, args)
      const env = target.envPatch ? { ...opts.env, ...target.envPatch } : opts.env
      if (opts.openUrl) {
        // Streaming interactive-safe execution for CLI login commands: auto-opens trusted OAuth URL if CLI prints it.
        const child = spawn(target.command, target.args, {
          cwd: opts.cwd,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: target.verbatim,
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        let settled = false
        let openedUrl = false
        let urlTimer: NodeJS.Timeout | undefined
        const timeoutTimer = setTimeout(() => {
          if (child.exitCode === null) child.kill()
          finish(() => reject(new Error("CLI 로그인 응답 시간이 초과되었습니다.")))
        }, opts.timeout)
        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timeoutTimer)
          if (urlTimer) clearTimeout(urlTimer)
          opts.signal.removeEventListener("abort", onAbort)
          fn()
        }
        const onAbort = () => {
          if (child.exitCode === null) child.kill()
          finish(() => reject(opts.signal.reason))
        }
        opts.signal.addEventListener("abort", onAbort, { once: true })
        const inspectForUrl = (chunk: string) => {
          if (openedUrl || urlTimer || !opts.openUrl) return
          const url = extractTrustedAuthUrl(chunk)
          if (!url) return
          // Wait briefly in case the CLI itself launches the browser; otherwise open in user's browser automatically.
          urlTimer = setTimeout(() => {
            if (settled || openedUrl) return
            openedUrl = true
            void opts.openUrl?.(url).catch(() => {})
          }, 1500)
        }
        child.stdout.on("data", (buf: Buffer) => {
          const text = buf.toString("utf8")
          if (stdout.length < 262144) stdout += text
          inspectForUrl(stdout)
        })
        child.stderr.on("data", (buf: Buffer) => {
          const text = buf.toString("utf8")
          if (stderr.length < 262144) stderr += text
          inspectForUrl(stderr)
        })
        child.on("error", (err) => finish(() => reject(err)))
        child.on("close", (code) => finish(() => resolve({ stdout, stderr, code })))
        return
      }
      execFile(
        target.command,
        target.args,
        {
          cwd: opts.cwd,
          env,
          signal: opts.signal,
          timeout: opts.timeout,
          encoding: "utf8",
          windowsHide: true,
          windowsVerbatimArguments: target.verbatim,
          shell: false,
          maxBuffer: 2 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (err && opts.signal.aborted) return reject(opts.signal.reason)
          const code =
            err && typeof (err as { code?: unknown }).code === "number" ? Number(err.code) : err ? 1 : 0
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code })
        },
      )
    } catch (err) {
      reject(err)
    }
  })

export const defaultCliStreamExec: CliStreamExec = (binary, args, opts) =>
  new Promise((resolve, reject) => {
    try {
      opts.signal.throwIfAborted()
      const target = resolveSpawnTarget(binary, args)
      const env = target.envPatch ? { ...opts.env, ...target.envPatch } : opts.env
      const child = spawn(target.command, target.args, {
        cwd: opts.cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: target.verbatim,
        stdio: ["pipe", "pipe", "pipe"],
      })
      let stderr = ""
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        opts.signal.removeEventListener("abort", onAbort)
        fn()
      }
      const onAbort = () => {
        if (child.exitCode === null) child.kill()
        finish(() => reject(opts.signal.reason))
      }
      opts.signal.addEventListener("abort", onAbort, { once: true })
      child.on("error", (err) => finish(() => reject(err)))
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 16384) stderr += chunk.toString("utf8")
      })
      const rl = createInterface({ input: child.stdout })
      rl.on("line", (line) => {
        if (!settled) opts.onLine(line)
      })
      child.on("close", (code) => {
        rl.close()
        finish(() => resolve({ code, stderr }))
      })
      child.stdin.on("error", () => {})
      child.stdin.end(opts.stdin)
    } catch (err) {
      reject(err)
    }
  })

export function parseClaudeAuthStatus(stdout: string, accountId: string) {
  let raw: Record<string, unknown>
  const trimmed = stdout.trim()
  const jsonStart = trimmed.indexOf("{")
  const jsonEnd = trimmed.lastIndexOf("}")
  const jsonSlice = jsonStart >= 0 && jsonEnd > jsonStart ? trimmed.slice(jsonStart, jsonEnd + 1) : trimmed
  try {
    raw = JSON.parse(jsonSlice) as Record<string, unknown>
  } catch {
    return {
      identity: "",
      status: {
        signedIn: false,
        cliInstalled: true,
        cliSource: "system" as const,
        confirmed: false,
        reason: "Claude CLI 로그인 상태를 확인할 수 없습니다. claude --version을 확인하세요.",
      } as Subscription,
    }
  }
  const loggedIn = raw.loggedIn === true
  const authMethod = typeof raw.authMethod === "string" ? raw.authMethod : ""
  const subscriptionType = typeof raw.subscriptionType === "string" ? raw.subscriptionType : ""
  const email = typeof raw.email === "string" ? raw.email : ""
  const orgName = typeof raw.orgName === "string" ? raw.orgName : ""
  const loginExpiresAt =
    typeof raw.loginExpiresAt === "number"
      ? raw.loginExpiresAt > 1e11
        ? Math.floor(raw.loginExpiresAt / 1000)
        : raw.loginExpiresAt
      : typeof raw.loginExpiresAt === "string"
        ? Math.floor(Date.parse(raw.loginExpiresAt) / 1000)
        : undefined

  if (!loggedIn) {
    return {
      identity: "",
      status: {
        signedIn: false,
        cliInstalled: true,
        cliSource: "system" as const,
        confirmed: false,
        reason: "Claude Code CLI 로그인이 필요합니다.",
      } as Subscription,
    }
  }
  let reason = ""
  if (authMethod && /api[_-]?key|console/i.test(authMethod)) {
    reason = "Claude Console API 과금 로그인입니다. 구독 포함량 계정(claude.ai)으로 로그인하세요."
  } else if (loginExpiresAt && Number.isFinite(loginExpiresAt) && loginExpiresAt <= Date.now() / 1000) {
    reason = "Claude Code 로그인이 만료되었습니다. 다시 로그인하세요."
  }
  const masked = email ? email.replace(/^(.).+@/, "$1•••@") : orgName || "Claude 구독"
  const plan = subscriptionType || (authMethod === "claude.ai" ? "subscription" : authMethod || "claude")
  const identity = createHash("sha256")
    .update(["claude", email || orgName || accountId, plan, authMethod].join("\0"))
    .digest("hex")
  return {
    identity,
    status: {
      signedIn: true,
      label: masked,
      plan,
      authMethod,
      cliInstalled: true,
      cliSource: "system" as const,
      confirmed: false,
      reason,
    } as Subscription,
  }
}

function summarizeToolInput(input: unknown): string {
  if (!input) return ""
  if (typeof input === "string") return redact(input.replace(/\s+/g, " ").trim()).slice(0, 120)
  if (typeof input === "object") {
    const obj = input as Record<string, unknown>
    for (const key of [
      "file_path",
      "path",
      "AbsolutePath",
      "TargetFile",
      "command",
      "CommandLine",
      "pattern",
      "query",
      "url",
      "description",
      "name",
    ]) {
      if (typeof obj[key] === "string" && obj[key].trim()) {
        return redact(obj[key].replace(/\s+/g, " ").trim()).slice(0, 120)
      }
    }
  }
  return ""
}

function parseTokenUsage(raw: unknown, costUsd?: number): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return costUsd != null ? { costUsd } : undefined
  const u = raw as Record<string, unknown>
  const num = (...keys: string[]) => {
    for (const key of keys) {
      if (typeof u[key] === "number" && Number.isFinite(u[key])) return u[key]
    }
    return undefined
  }
  const input = num("input_tokens", "inputTokens", "input", "uncached_input", "prompt_tokens", "promptTokenCount")
  const cacheRead = num(
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read",
    "cacheRead",
    "cached_tokens",
    "cachedTokens",
    "cached",
    "cachedContentTokenCount",
  )
  const output = num("output_tokens", "outputTokens", "output", "completion_tokens", "candidatesTokenCount")
  const thinking = num("thinking_tokens", "thinkingTokens", "thinking", "thoughtsTokenCount")
  const cost = typeof costUsd === "number" && Number.isFinite(costUsd) ? costUsd : num("total_cost_usd", "costUsd")
  if (input == null && cacheRead == null && output == null && thinking == null && cost == null) return undefined
  return {
    ...(input != null ? { input } : {}),
    ...(cacheRead != null ? { cacheRead } : {}),
    ...(output != null ? { output } : {}),
    ...(thinking != null ? { thinking } : {}),
    ...(cost != null ? { costUsd: cost } : {}),
  }
}

export type ParsedClaudeEvent =
  | { kind: "init"; sessionId: string; mcpServers?: string[] }
  | { kind: "delta"; text: string }
  | { kind: "assistant"; text: string; tools?: ProviderToolEvent[] }
  | { kind: "tool"; event: ProviderToolEvent }
  | {
      kind: "rate_limit"
      status: string
      resetsAt?: number
      durationMins?: number | null
      remaining?: number
      isUsingOverage?: boolean
    }
  | { kind: "result"; sessionId?: string; isError: boolean; text: string; usage?: TokenUsage }
  | { kind: "error"; message: string }
  | { kind: "ignore" }

export function parseClaudeStreamLine(line: string): ParsedClaudeEvent {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return { kind: "ignore" }
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return { kind: "ignore" }
  }
  const type = typeof msg.type === "string" ? msg.type : ""
  if (type === "system" && msg.subtype === "init" && typeof msg.session_id === "string") {
    const servers = Array.isArray(msg.mcp_servers)
      ? msg.mcp_servers
          .map((s) =>
            typeof s === "string"
              ? s
              : s && typeof s === "object" && typeof (s as { name?: unknown }).name === "string"
                ? (s as { name: string }).name
                : "",
          )
          .filter(Boolean)
      : []
    return servers.length
      ? { kind: "init", sessionId: msg.session_id, mcpServers: servers }
      : { kind: "init", sessionId: msg.session_id }
  }
  if (type === "stream_event" && msg.event && typeof msg.event === "object") {
    const ev = msg.event as Record<string, unknown>
    if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
      const delta = ev.delta as Record<string, unknown>
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        return { kind: "delta", text: delta.text }
      }
    }
    return { kind: "ignore" }
  }
  if (type === "assistant" && msg.message && typeof msg.message === "object") {
    const content = (msg.message as { content?: unknown }).content
    if (Array.isArray(content)) {
      const text = content
        .filter(
          (b): b is { type: string; text: string } =>
            !!b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string",
        )
        .map((b) => b.text)
        .join("")
      const tools: ProviderToolEvent[] = content
        .filter(
          (b): b is { type: string; name: string; input?: unknown } =>
            !!b &&
            typeof b === "object" &&
            (b as { type?: string }).type === "tool_use" &&
            typeof (b as { name?: unknown }).name === "string",
        )
        .map((b) => ({
          tool: b.name,
          summary: summarizeToolInput(b.input),
          status: "running" as const,
        }))
      if (text || tools.length) {
        return tools.length ? { kind: "assistant", text, tools } : { kind: "assistant", text }
      }
    }
    return { kind: "ignore" }
  }
  if (type === "user" && msg.message && typeof msg.message === "object") {
    const content = (msg.message as { content?: unknown }).content
    if (Array.isArray(content)) {
      const tr = content.find(
        (b): b is { type: string; is_error?: boolean; content?: unknown } =>
          !!b && typeof b === "object" && (b as { type?: string }).type === "tool_result",
      )
      if (tr) {
        return {
          kind: "tool",
          event: {
            tool: "tool_result",
            summary: tr.is_error ? summarizeToolInput(tr.content) || "도구 실행 오류" : "완료",
            status: tr.is_error ? "error" : "done",
          },
        }
      }
    }
    return { kind: "ignore" }
  }
  if (type === "rate_limit_event" && msg.rate_limit_info && typeof msg.rate_limit_info === "object") {
    const info = msg.rate_limit_info as Record<string, unknown>
    const status = typeof info.status === "string" ? info.status : "allowed"
    const rawReset = typeof info.resetsAt === "number" ? info.resetsAt : undefined
    const resetsAt = rawReset ? (rawReset > 1e11 ? Math.floor(rawReset / 1000) : rawReset) : undefined
    const rateType = typeof info.rateLimitType === "string" ? info.rateLimitType : ""
    const durationMins =
      rateType === "five_hour" ? 300 : rateType === "seven_day" ? 10080 : null
    const threshold = typeof info.surpassedThreshold === "number" ? info.surpassedThreshold : undefined
    const utilization = typeof info.utilization === "number" ? info.utilization : threshold
    const remaining =
      status === "rejected"
        ? 0
        : utilization != null && utilization >= 0 && utilization <= 1
          ? Math.max(0, Math.min(100, Math.round((1 - utilization) * 100)))
          : undefined
    return {
      kind: "rate_limit",
      status,
      resetsAt,
      durationMins,
      remaining,
      isUsingOverage: info.isUsingOverage === true,
    }
  }
  if (type === "result") {
    const sessionId = typeof msg.session_id === "string" ? msg.session_id : undefined
    const subtype = typeof msg.subtype === "string" ? msg.subtype : ""
    const isError = msg.is_error === true || subtype.startsWith("error")
    const errors = Array.isArray(msg.errors) ? msg.errors.map(String).join("; ") : ""
    const text = typeof msg.result === "string" ? msg.result : errors
    const costUsd = typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined
    const usage = parseTokenUsage(msg.usage, costUsd)
    return usage
      ? { kind: "result", sessionId, isError, text, usage }
      : { kind: "result", sessionId, isError, text }
  }
  if (type === "error") {
    const errObj = msg.error && typeof msg.error === "object" ? (msg.error as Record<string, unknown>) : msg
    const message =
      typeof errObj.message === "string"
        ? errObj.message
        : typeof msg.message === "string"
          ? msg.message
          : "Claude CLI 실행 오류"
    return { kind: "error", message }
  }
  return { kind: "ignore" }
}

export type ParsedGeminiEvent =
  | { kind: "init"; sessionId: string; model?: string }
  | { kind: "delta"; text: string }
  | { kind: "tool"; event: ProviderToolEvent }
  | { kind: "result"; sessionId?: string; isError: boolean; text: string; usage?: TokenUsage }
  | { kind: "error"; message: string }
  | { kind: "ignore" }

export function parseGeminiStreamLine(line: string): ParsedGeminiEvent {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return { kind: "ignore" }
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return { kind: "ignore" }
  }
  const type = typeof msg.type === "string" ? msg.type : ""
  if (type === "init" && typeof msg.session_id === "string") {
    return {
      kind: "init",
      sessionId: msg.session_id,
      model: typeof msg.model === "string" ? msg.model : undefined,
    }
  }
  if (type === "message" && msg.role === "assistant" && typeof msg.content === "string") {
    return { kind: "delta", text: msg.content }
  }
  if (type === "tool_use" && typeof msg.tool_name === "string") {
    return {
      kind: "tool",
      event: {
        tool: msg.tool_name,
        summary: summarizeToolInput(msg.parameters ?? msg.args),
        status: "running",
      },
    }
  }
  if (type === "tool_result") {
    const isErr = msg.status === "error" || msg.is_error === true
    return {
      kind: "tool",
      event: {
        tool: typeof msg.tool_name === "string" ? msg.tool_name : "tool_result",
        summary: isErr ? summarizeToolInput(msg.output ?? msg.error) || "오류" : "완료",
        status: isErr ? "error" : "done",
      },
    }
  }
  if (type === "result") {
    const status = typeof msg.status === "string" ? msg.status : "success"
    const isError = status !== "success" && status !== "ok"
    const text =
      typeof msg.response === "string"
        ? msg.response
        : typeof msg.error === "string"
          ? msg.error
          : ""
    const usage = parseTokenUsage(msg.stats ?? msg.usage)
    return usage ? { kind: "result", isError, text, usage } : { kind: "result", isError, text }
  }
  if (type === "error") {
    const message =
      typeof msg.message === "string"
        ? msg.message
        : msg.error && typeof msg.error === "object" && typeof (msg.error as { message?: unknown }).message === "string"
          ? String((msg.error as { message: string }).message)
          : "Gemini CLI 실행 오류"
    return { kind: "error", message }
  }
  return { kind: "ignore" }
}

export function parseAgyUsageJson(stdout: string, accountId: string) {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(stdout.trim()) as Record<string, unknown>
  } catch {
    return null
  }
  const email = typeof raw.email === "string" ? raw.email : typeof raw.account === "string" ? raw.account : ""
  const plan =
    typeof raw.plan === "string"
      ? raw.plan
      : typeof raw.tier === "string"
        ? raw.tier
        : "Antigravity"
  const quotasRaw = Array.isArray(raw.quotas)
    ? raw.quotas
    : Array.isArray(raw.models)
      ? raw.models
      : []
  const remaining: number[] = []
  const resets: number[] = []
  const durations: (number | null)[] = []
  for (const item of quotasRaw) {
    if (!item || typeof item !== "object") continue
    const q = item as Record<string, unknown>
    let pct: number | undefined
    if (typeof q.remainingPercent === "number") pct = q.remainingPercent
    else if (typeof q.remaining_percent === "number") pct = q.remaining_percent
    else if (typeof q.remainingFraction === "number") pct = Math.round(q.remainingFraction * 100)
    else if (typeof q.usedPercent === "number") pct = 100 - q.usedPercent
    else if (typeof q.used_percent === "number") pct = 100 - q.used_percent
    if (pct == null || !Number.isFinite(pct)) continue
    remaining.push(Math.max(0, Math.min(100, Math.round(pct))))
    let resetSec = 0
    const rawReset = q.resetsAt ?? q.resets_at ?? q.resetTime ?? q.reset_time
    if (typeof rawReset === "number") resetSec = rawReset > 1e11 ? Math.floor(rawReset / 1000) : rawReset
    else if (typeof rawReset === "string") {
      const parsed = Date.parse(rawReset)
      if (Number.isFinite(parsed)) resetSec = Math.floor(parsed / 1000)
    }
    resets.push(resetSec)
    durations.push(typeof q.windowMinutes === "number" ? q.windowMinutes : null)
    if (remaining.length >= 2) break
  }
  const masked = email ? email.replace(/^(.).+@/, "$1•••@") : "Antigravity CLI (agy)"
  const identity = createHash("sha256")
    .update(["agy", email || accountId, plan].join("\0"))
    .digest("hex")
  return {
    identity,
    status: {
      signedIn: true,
      label: masked,
      plan,
      authMethod: "antigravity",
      cliInstalled: true,
      cliSource: "system" as const,
      cliFlavor: "agy",
      ...(remaining.length ? { remaining, resets, durations } : {}),
      confirmed: false,
      reason: "",
    } as Subscription,
  }
}

export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const cleaned = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim()
  if (!cleaned) return []
  const out: ModelOption[] = []
  const seen = new Set<string>()
  const push = (id: string, label?: string, isDefault?: boolean) => {
    const cleanId = id.trim()
    if (!cleanId || cleanId.length > 120 || seen.has(cleanId)) return
    seen.add(cleanId)
    const display = (label?.trim() || cleanId) + (isDefault && !label?.includes("기본") ? " (기본)" : "")
    out.push({ id: cleanId, label: display, ...(isDefault ? { isDefault: true } : {}) })
  }
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed = JSON.parse(cleaned) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object"
          ? ((parsed as Record<string, unknown>).models ?? (parsed as Record<string, unknown>).data ?? [])
          : []
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string") push(item)
          else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>
            const id = String(rec.id ?? rec.model ?? rec.name ?? "").trim()
            const label = String(rec.displayName ?? rec.label ?? rec.title ?? id).trim()
            if (id) push(id, label, rec.isDefault === true || rec.default === true)
          }
        }
        if (out.length) return out
      }
    } catch {
      // Fall through to plain text parser.
    }
  }
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^[-=─│┌┐└┘├┤┬┴┼\s]+$/.test(line)) continue
    if (/^(?:model|id|name|available\s+models|tier|plan)\b/i.test(line)) continue
    const isDefault = /\bdefault\b|\(default\)|^\*/i.test(line)
    const stripped = line.replace(/^[*•▸▶-]\s*/, "").trim()
    // Match `Orchestrator (Neon)` or standard slug `gemini-4-neon` at start of line
    const orchestrator = stripped.match(/^(Orchestrator\s*\([^)]+\))/i)
    if (orchestrator) {
      push(orchestrator[1], orchestrator[1], isDefault)
      continue
    }
    const slug = stripped.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{2,80})\b/)
    if (slug && /[a-zA-Z]/.test(slug[1]) && /[-._0-9]/.test(slug[1])) {
      const rest = stripped.slice(slug[0].length).replace(/^[\s|:-]+/, "").split(/\s{2,}|\t/)[0]?.trim()
      push(slug[1], rest && rest.length <= 40 && !/^(free|pro|ultra|paid|default)$/i.test(rest) ? rest : slug[1], isDefault)
    }
  }
  return out
}

export function parseAgyStreamLine(line: string): ParsedGeminiEvent {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return { kind: "ignore" }
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return { kind: "ignore" }
  }
  const event = typeof msg.event === "string" ? msg.event : typeof msg.type === "string" ? msg.type : ""
  const convId =
    typeof msg.conversation_id === "string"
      ? msg.conversation_id
      : typeof msg.session_id === "string"
        ? msg.session_id
        : undefined
  if (event === "init" && convId) {
    return { kind: "init", sessionId: convId, model: typeof msg.model === "string" ? msg.model : undefined }
  }
  if (event === "step_update" && msg.step_update && typeof msg.step_update === "object") {
    const step = msg.step_update as Record<string, unknown>
    const stepConv = typeof step.conversation_id === "string" ? step.conversation_id : convId
    const stepType = typeof step.step_type === "string" ? step.step_type : ""
    const state = typeof step.state === "string" ? step.state : ""
    if (stepType === "tool" && typeof step.tool_name === "string") {
      const info = step.tool_info && typeof step.tool_info === "object" ? (step.tool_info as Record<string, unknown>) : {}
      return {
        kind: "tool",
        event: {
          tool: step.tool_name,
          summary: summarizeToolInput(info.parameters ?? info.input ?? step.description),
          status: state === "DONE" ? "done" : state === "ERROR" || state === "FAILED" ? "error" : "running",
        },
      }
    }
    if (typeof step.text === "string" && step.text) return { kind: "delta", text: step.text }
    if (stepConv) return { kind: "init", sessionId: stepConv }
    return { kind: "ignore" }
  }
  if (event === "text_delta" || event === "delta" || event === "message") {
    const text =
      typeof msg.delta === "string"
        ? msg.delta
        : typeof msg.text === "string"
          ? msg.text
          : typeof msg.content === "string"
            ? msg.content
            : ""
    if (text) return { kind: "delta", text }
  }
  if (event === "result" || typeof msg.response === "string" || typeof msg.status === "string") {
    const status = typeof msg.status === "string" ? msg.status : "success"
    const isError =
      msg.is_error === true || (status !== "success" && status !== "ok" && status !== "completed" && !!msg.error)
    const errText =
      typeof msg.error === "string"
        ? msg.error
        : msg.error && typeof msg.error === "object" && typeof (msg.error as { message?: unknown }).message === "string"
          ? String((msg.error as { message: string }).message)
          : ""
    const text = isError ? errText || "Antigravity CLI 실행 오류" : typeof msg.response === "string" ? msg.response : ""
    const usage = parseTokenUsage(msg.usage)
    return {
      kind: "result",
      sessionId: convId,
      isError,
      text,
      ...(usage ? { usage } : {}),
    }
  }
  if (event === "error") {
    const message =
      typeof msg.message === "string"
        ? msg.message
        : typeof msg.error === "string"
          ? msg.error
          : "Antigravity CLI 실행 오류"
    return { kind: "error", message }
  }
  return parseGeminiStreamLine(line)
}

export function parseCommandCodeStatus(stdout: string, accountId: string) {
  const cleanOut = stdout.trim()
  if (!cleanOut || /not (?:logged in|authenticated)|unauthenticated/i.test(cleanOut)) {
    return {
      identity: "",
      status: {
        signedIn: false,
        cliInstalled: true,
        cliSource: "system" as const,
        cliFlavor: process.platform === "win32" ? "cmdc" : "cmd",
        confirmed: false,
        reason: "Command Code CLI 로그인이 필요합니다. (cmd login / cmdc login)",
      } as Subscription,
    }
  }
  const email = cleanOut.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0] ?? ""
  const planMatch = cleanOut.match(/\bplan\s*[:=]\s*([^\r\n]+)/i)
  const sourceMatch = cleanOut.match(/\bsource\s*[:=]\s*([^\r\n]+)/i)
  const userMatch = cleanOut.match(/\b(?:user|account)\s*[:=]\s*([^\r\n]+)/i)
  const plan = planMatch?.[1]?.trim() || "local-cli"
  const authMethod = sourceMatch?.[1]?.trim() || "oauth"
  const rawLabel = email || userMatch?.[1]?.trim() || "Command Code CLI"
  const masked = email ? email.replace(/^(.).+@/, "$1•••@") : rawLabel
  const identity = createHash("sha256")
    .update(["command", email || rawLabel || accountId, plan].join("\0"))
    .digest("hex")
  return {
    identity,
    status: {
      signedIn: true,
      label: masked,
      plan,
      authMethod,
      cliInstalled: true,
      cliSource: "system" as const,
      cliFlavor: process.platform === "win32" ? "cmdc" : "cmd",
      confirmed: false,
      reason: "",
    } as Subscription,
  }
}

export type ParsedCommandCodeEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "delta"; text: string }
  | { kind: "tool"; event: ProviderToolEvent }
  | { kind: "result"; sessionId?: string; isError: boolean; text: string; usage?: TokenUsage }
  | { kind: "ignore" }

export function parseCommandCodeStreamLine(line: string): ParsedCommandCodeEvent {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return { kind: "ignore" }
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return { kind: "ignore" }
  }
  const type = typeof msg.type === "string" ? msg.type : ""
  if (type === "event" && msg.event && typeof msg.event === "object") {
    const ev = msg.event as Record<string, unknown>
    const evType = typeof ev.type === "string" ? ev.type : ""
    if (evType === "tool_running" || evType === "tool_call" || evType === "tool_start") {
      return {
        kind: "tool",
        event: {
          tool: typeof ev.toolName === "string" ? ev.toolName : "tool",
          summary: summarizeToolInput(ev.description ?? ev.args ?? ev.input),
          status: "running",
        },
      }
    }
    if (evType === "tool_done" || evType === "tool_completed" || evType === "tool_result") {
      const isErr = ev.isError === true || ev.status === "error"
      return {
        kind: "tool",
        event: {
          tool: typeof ev.toolName === "string" ? ev.toolName : "tool",
          summary: summarizeToolInput(ev.description ?? ev.error) || (isErr ? "오류" : "완료"),
          status: isErr ? "error" : "done",
        },
      }
    }
    if (evType === "text_delta" || evType === "assistant_delta" || evType === "content_delta") {
      const text = typeof ev.text === "string" ? ev.text : typeof ev.delta === "string" ? ev.delta : ""
      if (text) return { kind: "delta", text }
    }
    if (typeof ev.sessionId === "string") return { kind: "session", sessionId: ev.sessionId }
    return { kind: "ignore" }
  }
  if (type === "result") {
    const subtype = typeof msg.subtype === "string" ? msg.subtype : "success"
    const isError = subtype !== "success" && subtype !== "ok"
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined
    const text =
      typeof msg.finalText === "string"
        ? msg.finalText
        : typeof msg.error === "string"
          ? msg.error
          : typeof msg.message === "string"
            ? msg.message
            : ""
    const usage = parseTokenUsage(msg.usage)
    return {
      kind: "result",
      sessionId,
      isError,
      text,
      ...(usage ? { usage } : {}),
    }
  }
  return { kind: "ignore" }
}

export class ClaudeCliAdapter implements ProviderAdapter {
  private store: Store
  private root: string
  private findBinary: () => string | undefined
  private exec: CliExec
  private stream: CliStreamExec
  private openUrl?: (url: string) => Promise<void>

  constructor(
    store: Store,
    root: string,
    opts?: {
      findBinary?: () => string | undefined
      exec?: CliExec
      stream?: CliStreamExec
      openUrl?: (url: string) => Promise<void>
    },
  ) {
    this.store = store
    this.root = root
    this.findBinary = opts?.findBinary ?? (() => findCliBinary("claude"))
    this.exec = opts?.exec ?? defaultCliExec
    this.stream = opts?.stream ?? defaultCliStreamExec
    this.openUrl = opts?.openUrl
  }

  private usesHostConfig(account: WebAccount, base: string) {
    if (account.hostCli) return true
    if (existsSync(path.join(base, ".credentials.json")) || existsSync(path.join(base, ".claude.json"))) {
      return false
    }
    const others = this.store.list("accounts").filter((a) => a.provider === "claude" && a.id !== account.id)
    return !others.some((a) => a.hostCli)
  }

  private workDir(account: WebAccount, workspaceCwd?: string) {
    const base = path.join(this.root, "claude", account.id)
    const chat = path.join(base, "chat")
    mkdirSync(chat, { recursive: true, mode: 0o700 })
    const useHost = this.usesHostConfig(account, base)
    return {
      configDir: useHost ? undefined : directory(base),
      cwd: workspaceCwd ? directory(workspaceCwd) : directory(chat),
    }
  }

  async inspect(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const binary = this.findBinary()
    if (!binary) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: false,
          confirmed: false,
          reason: "Claude Code CLI(claude)가 설치되어 있지 않습니다. 공식 CLI를 설치한 뒤 다시 확인하세요.",
        },
      }
    }
    const { configDir, cwd } = this.workDir(account)
    // OpenClaw #170503: allow 15s for claude auth status --json so valid logins never time out.
    const res = await this.exec(binary, ["auth", "status", "--json"], {
      cwd,
      env: claudeEnv(configDir, true),
      signal,
      timeout: 15000,
    })
    const parsed = parseClaudeAuthStatus(res.stdout, account.id)
    parsed.status.cliFlavor = "claude"
    const confirmed =
      !!parsed.identity &&
      this.store.list("approvals").some((v) => v.id === account.id && v.identity === parsed.identity)
    parsed.status.confirmed = confirmed
    return parsed
  }

  async detectHost(signal: AbortSignal): Promise<ProviderInspection | null> {
    const binary = this.findBinary()
    if (!binary) return null
    const probeDir = path.join(this.root, "claude", "probe")
    mkdirSync(probeDir, { recursive: true, mode: 0o700 })
    const res = await this.exec(binary, ["auth", "status", "--json"], {
      cwd: directory(probeDir),
      env: claudeEnv(undefined, true),
      signal,
      timeout: 15000,
    })
    const parsed = parseClaudeAuthStatus(res.stdout, "host-claude")
    parsed.status.cliFlavor = "claude"
    return parsed.status.signedIn && !parsed.status.reason ? parsed : null
  }

  async login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const binary = this.findBinary()
    check(binary, "Claude Code CLI(claude)가 설치되어 있지 않습니다.")
    const { configDir, cwd } = this.workDir(account)
    this.store.put("approvals", { id: account.id, identity: "" })
    let res = await this.exec(binary, ["auth", "login", "--claudeai"], {
      cwd,
      env: claudeEnv(configDir, true),
      signal,
      timeout: 180000,
      openUrl: this.openUrl,
    })
    if (res.code !== 0 && /unknown option|unrecognized|invalid option/i.test(`${res.stderr}\n${res.stdout}`)) {
      res = await this.exec(binary, ["auth", "login"], {
        cwd,
        env: claudeEnv(configDir, true),
        signal,
        timeout: 180000,
        openUrl: this.openUrl,
      })
    }
    const inspected = await this.inspect(account, signal)
    if (inspected.status.signedIn) return inspected
    check(res.code === 0, redact(res.stderr || res.stdout).trim() || "Claude CLI 로그인을 완료하지 못했습니다.")
    return inspected
  }

  async logout(account: WebAccount, signal: AbortSignal): Promise<Subscription> {
    this.store.put("approvals", { id: account.id, identity: "" })
    const binary = this.findBinary()
    if (binary) {
      const { configDir, cwd } = this.workDir(account)
      await this.exec(binary, ["auth", "logout"], {
        cwd,
        env: claudeEnv(configDir, true),
        signal,
        timeout: 15000,
      }).catch(() => {})
    }
    return {
      signedIn: false,
      cliInstalled: !!binary,
      confirmed: false,
      reason: "로그아웃했습니다.",
    }
  }

  async turn(options: ProviderTurnOptions): Promise<ProviderTurnResult> {
    const binary = this.findBinary()
    check(binary, "Claude Code CLI(claude)가 설치되어 있지 않습니다.")
    const { identity, status } = await this.inspect(options.account, options.signal)
    if (!status.signedIn || status.reason) {
      throw new Stop("authentication", status.reason || "Claude Code CLI 로그인이 필요합니다.")
    }
    if (!status.confirmed) {
      throw new Stop("authentication", "Claude 사용량 설정(추가 크레딧 해제)을 확인한 뒤 연동하세요.")
    }
    const mode: AgentMode = options.agentMode ?? "auto"
    const useWorkspace = mode !== "chat" && !!options.cwd
    const { configDir, cwd } = this.workDir(options.account, useWorkspace ? options.cwd : undefined)
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
    if (mode === "chat") {
      args.push("--tools", "", "--permission-mode", "default")
    } else if (mode === "plan") {
      args.push("--permission-mode", "plan")
    } else if (mode === "accept-edits") {
      args.push("--permission-mode", "acceptEdits")
    } else if (mode === "full-auto") {
      args.push("--permission-mode", "bypassPermissions")
    } else {
      args.push("--permission-mode", "auto")
    }
    if (options.model?.trim()) args.push("--model", options.model.trim())
    if (options.effort) args.push("--effort", options.effort)
    if (options.sessionId) args.push("--resume", options.sessionId)

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal.reason)
    options.signal.throwIfAborted()
    options.signal.addEventListener("abort", onAbort, { once: true })

    let sessionId = options.sessionId
    let sawDelta = false
    let sawAssistant = false
    let streamError = ""
    let rateReset: number | undefined
    let usage: TokenUsage | undefined
    const redactor = createRedactingStream(options.onDelta)

    let dispose: (() => void) | undefined
    try {
      if (options.browserMcp) dispose = claudeBrowserConfig(args, options.browserMcp)
      const { code, stderr } = await this.stream(binary, args, {
        cwd,
        env: claudeEnv(configDir, mode === "chat"),
        signal: controller.signal,
        stdin: options.prompt,
        onLine: (line) => {
          const ev = parseClaudeStreamLine(line)
          if (ev.kind === "init") {
            sessionId = ev.sessionId
            options.onSession?.(ev.sessionId, identity)
            const servers = ev.mcpServers?.filter((name) => !options.browserMcp || name !== "agentrick")
            if (servers?.length) {
              options.onTool?.({
                tool: "MCP",
                summary: servers.slice(0, 6).join(", "),
                status: "done",
              })
            }
          } else if (ev.kind === "delta") {
            sawDelta = true
            if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
          } else if (ev.kind === "assistant") {
            if (ev.tools?.length) {
              for (const toolEv of ev.tools) {
                if (options.browserMcp && toolEv.tool.startsWith("mcp__agentrick__browser_")) continue
                options.onTool?.(toolEv)
              }
            }
            if (!sawDelta && ev.text) {
              sawAssistant = true
              if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
            }
          } else if (ev.kind === "tool") {
            options.onTool?.(ev.event)
          } else if (ev.kind === "rate_limit") {
            if (ev.resetsAt) rateReset = ev.resetsAt
            options.onRateLimit?.({
              remaining: ev.remaining != null ? [ev.remaining] : undefined,
              resets: ev.resetsAt ? [ev.resetsAt] : undefined,
              durations: ev.durationMins !== undefined ? [ev.durationMins] : undefined,
              identity,
            })
            if (ev.isUsingOverage) {
              controller.abort(
                new Stop(
                  "quota",
                  "Claude 구독 포함량이 소진되어 추가 크레딧 전환을 차단했습니다.",
                  ev.resetsAt ?? Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC,
                ),
              )
            } else if (ev.status === "rejected") {
              controller.abort(
                new Stop(
                  "quota",
                  "Claude 구독 사용 한도에 도달했습니다.",
                  ev.resetsAt ?? Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC,
                ),
              )
            }
          } else if (ev.kind === "result") {
            if (ev.sessionId) {
              sessionId = ev.sessionId
              options.onSession?.(ev.sessionId, identity)
            }
            if (ev.usage) usage = ev.usage
            if (ev.isError) streamError = ev.text || "Claude 실행 오류"
            else if (!sawDelta && !sawAssistant && ev.text) {
              redactor.push(ev.text)
            }
          } else if (ev.kind === "error") {
            streamError = ev.message
          }
        },
      })
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      const text = redactor.finish().trim()
      const combinedError = (streamError || (code !== 0 ? stderr.trim() : "")).trim()
      if (combinedError) {
        if (options.sessionId && /session[_ ]not[_ ]found|no conversation found|could not resume/i.test(combinedError)) {
          throw new SessionExpiredError(combinedError)
        }
        const kind = classifyProviderError(combinedError)
        const resetAt =
          rateReset ??
          parseResetTime(combinedError) ??
          (kind === "quota" ? Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC : undefined)
        throw new Stop(kind, redact(combinedError).slice(0, 500), resetAt)
      }
      check(text, "Claude 응답 내용이 없습니다.")
      return { text, sessionId, identity, usage }
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      throw err
    } finally {
      options.signal.removeEventListener("abort", onAbort)
      dispose?.()
    }
  }
}

export class GeminiCliAdapter implements ProviderAdapter {
  private store: Store
  private root: string
  private findAgy: () => string | undefined
  private findGemini: () => string | undefined
  private exec: CliExec
  private stream: CliStreamExec
  private openUrl?: (url: string) => Promise<void>

  constructor(
    store: Store,
    root: string,
    opts?: {
      findBinary?: () => string | undefined
      findAgyBinary?: () => string | undefined
      exec?: CliExec
      stream?: CliStreamExec
      openUrl?: (url: string) => Promise<void>
    },
  ) {
    this.store = store
    this.root = root
    this.findAgy = opts?.findAgyBinary ?? (opts?.findBinary ? () => undefined : () => findCliBinary("agy"))
    this.findGemini = opts?.findBinary ?? (() => findCliBinary("gemini"))
    this.exec = opts?.exec ?? defaultCliExec
    this.stream = opts?.stream ?? defaultCliStreamExec
    this.openUrl = opts?.openUrl
  }

  private resolveBinary(): { binary: string; flavor: "agy" | "gemini" } | null {
    const agy = this.findAgy()
    if (agy) return { binary: agy, flavor: "agy" }
    const gemini = this.findGemini()
    if (gemini) return { binary: gemini, flavor: "gemini" }
    return null
  }

  private workDir(account: WebAccount, workspaceCwd?: string) {
    const base = path.join(this.root, "gemini", account.id)
    const chat = path.join(base, "chat")
    mkdirSync(chat, { recursive: true, mode: 0o700 })
    const homeDir = account.hostCli ? undefined : directory(base)
    return { homeDir, cwd: workspaceCwd ? directory(workspaceCwd) : directory(chat) }
  }

  private detectAuth(homeDir?: string, inheritEnv = false) {
    if (inheritEnv) {
      if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
        return { signedIn: true, method: "api-key", label: "Gemini API Key (환경 변수)" }
      }
      if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_GENAI_USE_VERTEXAI) {
        return { signedIn: true, method: "vertex", label: "Google Vertex AI (ADC)" }
      }
    }
    const base = homeDir ?? os.homedir()
    const geminiDir = path.join(base, ".gemini")
    const oauthPath = path.join(geminiDir, "oauth_creds.json")
    const settingsPath = path.join(geminiDir, "settings.json")
    if (existsSync(oauthPath)) {
      return { signedIn: true, method: "cli-oauth", label: "Gemini CLI 로그인" }
    }
    if (existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
        const selected =
          typeof parsed.selectedAuthType === "string"
            ? parsed.selectedAuthType
            : parsed.security &&
                typeof parsed.security === "object" &&
                typeof (parsed.security as { auth?: { selectedType?: unknown } }).auth?.selectedType === "string"
              ? String((parsed.security as { auth: { selectedType: string } }).auth.selectedType)
              : ""
        if (selected) {
          return { signedIn: true, method: selected, label: `Gemini CLI (${selected})` }
        }
      } catch {
        // Ignore malformed settings file.
      }
    }
    return { signedIn: false, method: "", label: "" }
  }

  async inspect(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const found = this.resolveBinary()
    if (!found) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: false,
          confirmed: false,
          reason:
            "Antigravity CLI(agy)가 설치되어 있지 않습니다. '1클릭 설치'로 공식 CLI(agy)를 설치한 뒤 로그인하세요.",
        },
      }
    }
    const { homeDir, cwd } = this.workDir(account)

    if (found.flavor === "agy") {
      // 1. Zero-token official quota & auth check via `agy usage --json`.
      const usageRes = await this.exec(found.binary, ["usage", "--json"], {
        cwd,
        env: geminiEnv(undefined, true),
        signal,
        timeout: 12000,
      })
      if (usageRes.code === 0) {
        const parsed = parseAgyUsageJson(usageRes.stdout, account.id)
        if (parsed) {
          const confirmed = this.store
            .list("approvals")
            .some((v) => v.id === account.id && v.identity === parsed.identity)
          parsed.status.confirmed = confirmed
          return parsed
        }
      }
      // 2. Fall back to `agy login --status` (exits 0 when signed in, even on plans/builds where `agy usage` isn't available).
      const statusRes = await this.exec(found.binary, ["login", "--status"], {
        cwd,
        env: geminiEnv(undefined, true),
        signal,
        timeout: 10000,
      })
      if (statusRes.code === 0) {
        const out = redact(statusRes.stdout || statusRes.stderr).trim()
        const emailMatch = out.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
        const label = emailMatch ? emailMatch[0] : "Antigravity CLI (agy)"
        const identity = createHash("sha256")
          .update(["agy", "host", emailMatch?.[0] || "signed-in"].join("\0"))
          .digest("hex")
        const confirmed = this.store
          .list("approvals")
          .some((v) => v.id === account.id && v.identity === identity)
        return {
          identity,
          status: {
            signedIn: true,
            label,
            plan: "Antigravity",
            authMethod: "agy-oauth",
            cliInstalled: true,
            cliSource: "system",
            cliFlavor: "agy",
            confirmed,
            reason: "",
          },
        }
      }
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: true,
          cliSource: "system",
          cliFlavor: "agy",
          confirmed: false,
          reason: "Antigravity CLI(agy) 로그인이 필요합니다. 로그인 버튼을 눌러 Google 계정으로 인증하세요.",
        },
      }
    }

    const ver = await this.exec(found.binary, ["--version"], {
      cwd,
      env: geminiEnv(homeDir, true),
      signal,
      timeout: 8000,
    })
    if (ver.code !== 0) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: false,
          confirmed: false,
          reason: "Gemini/Antigravity CLI 실행을 확인할 수 없습니다.",
        },
      }
    }
    const auth = this.detectAuth(homeDir, true)
    if (!auth.signedIn) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: true,
          cliSource: "system",
          cliFlavor: found.flavor,
          confirmed: false,
          reason:
            "Gemini CLI 인증 정보가 없습니다. Antigravity CLI(agy)를 설치하거나 터미널에서 gemini를 한 번 실행해 Google 로그인을 완료하세요.",
        },
      }
    }
    const identity = createHash("sha256")
      .update([found.flavor, account.hostCli ? "host" : account.id, auth.method].join("\0"))
      .digest("hex")
    const confirmed = this.store.list("approvals").some((v) => v.id === account.id && v.identity === identity)
    return {
      identity,
      status: {
        signedIn: true,
        label: auth.label,
        plan: auth.method,
        authMethod: auth.method,
        cliInstalled: true,
        cliSource: "system",
        cliFlavor: found.flavor,
        confirmed,
        reason: "",
      },
    }
  }

  async detectHost(signal: AbortSignal): Promise<ProviderInspection | null> {
    if (!this.resolveBinary()) return null
    const probe: WebAccount = { id: "host-gemini", provider: "gemini", name: "Gemini", browser: "chrome", hostCli: true }
    const inspected = await this.inspect(probe, signal)
    return inspected.status.signedIn && !inspected.status.reason ? inspected : null
  }

  async listModels(signal: AbortSignal): Promise<ModelOption[]> {
    const found = this.resolveBinary()
    if (!found || found.flavor !== "agy") return []
    const res = await this.exec(found.binary, ["models"], {
      cwd: this.root,
      env: geminiEnv(undefined, true),
      signal,
      timeout: 10000,
    })
    if (res.code !== 0) return []
    return parseAgyModelsOutput(res.stdout)
  }

  async login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const found = this.resolveBinary()
    check(found, "Antigravity CLI(agy)가 설치되어 있지 않습니다. 먼저 1클릭 설치를 진행하세요.")
    if (found.flavor === "agy") {
      const { cwd } = this.workDir(account)
      this.store.put("approvals", { id: account.id, identity: "" })
      const res = await this.exec(found.binary, ["login"], {
        cwd,
        env: geminiEnv(undefined, true),
        signal,
        timeout: 180000,
        openUrl: this.openUrl,
      })
      const inspected = await this.inspect(account, signal)
      if (inspected.status.signedIn) return inspected
      check(res.code === 0, redact(res.stderr || res.stdout).trim() || "Antigravity CLI 로그인을 완료하지 못했습니다.")
      return inspected
    }
    const inspected = await this.inspect(account, signal)
    if (!inspected.status.signedIn) {
      throw new Error(
        "Gemini CLI(gemini)는 대화형 터미널 로그인이 필요합니다. 위의 Antigravity CLI(agy) 공식 설치를 사용하거나 터미널에서 gemini를 실행해 로그인한 뒤 돌아오세요.",
      )
    }
    return inspected
  }

  async logout(account: WebAccount, _signal: AbortSignal): Promise<Subscription> {
    this.store.put("approvals", { id: account.id, identity: "" })
    const found = this.resolveBinary()
    return {
      signedIn: false,
      cliInstalled: !!found,
      cliFlavor: found?.flavor,
      confirmed: false,
      reason: "연동을 해제했습니다.",
    }
  }

  async turn(options: ProviderTurnOptions): Promise<ProviderTurnResult> {
    const found = this.resolveBinary()
    check(found, "Antigravity CLI(agy) 또는 Gemini CLI(gemini)가 설치되어 있지 않습니다.")
    const { identity, status } = await this.inspect(options.account, options.signal)
    if (!status.signedIn || status.reason) {
      throw new Stop("authentication", status.reason || "Antigravity/Gemini CLI 인증이 필요합니다.")
    }
    if (!status.confirmed) {
      throw new Stop("authentication", "Antigravity/Gemini 사용량 및 과금 설정을 확인한 뒤 연동하세요.")
    }
    const mode: AgentMode = options.agentMode ?? "auto"
    const useWorkspace = mode !== "chat" && !!options.cwd
    const { homeDir, cwd } = this.workDir(options.account, useWorkspace ? options.cwd : undefined)

    const args: string[] = []
    if (found.flavor === "agy") {
      args.push("-p", "--output-format", "stream-json")
      if (mode === "plan" || mode === "chat") args.push("--mode", "plan")
      else if (mode === "accept-edits") args.push("--mode", "accept-edits")
      else if (mode === "full-auto") args.push("--dangerously-skip-permissions")
      else args.push("--mode", "auto")
      if (options.model?.trim()) args.push("--model", options.model.trim())
      if (options.effort) args.push("--effort", options.effort)
      if (options.sessionId) args.push("--conversation", options.sessionId)
    } else {
      args.push("--output-format", "stream-json")
      if (mode === "plan" || mode === "chat") args.push("--approval-mode", "default")
      else if (mode === "full-auto") args.push("--approval-mode", "yolo")
      else args.push("--approval-mode", "auto_edit")
      if (options.model?.trim()) args.push("--model", options.model.trim())
      if (options.sessionId) args.push("--resume", options.sessionId)
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal.reason)
    options.signal.throwIfAborted()
    options.signal.addEventListener("abort", onAbort, { once: true })

    let sessionId = options.sessionId
    let streamError = ""
    let usage: TokenUsage | undefined
    const redactor = createRedactingStream(options.onDelta)
    const parseLine = found.flavor === "agy" ? parseAgyStreamLine : parseGeminiStreamLine

    try {
      const env = geminiEnv(found.flavor === "agy" ? undefined : homeDir, true)
      if (options.browserMcp) {
        const result = await acpTurn(found.flavor, found.binary, cwd, env, options, options.browserMcp, identity)
        if (result) return result
      }
      const { code, stderr } = await this.stream(found.binary, args, {
        cwd,
        env,
        signal: controller.signal,
        stdin: options.prompt,
        onLine: (line) => {
          const ev = parseLine(line)
          if (ev.kind === "init") {
            sessionId = ev.sessionId
            options.onSession?.(ev.sessionId, identity)
          } else if (ev.kind === "delta") {
            if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
          } else if (ev.kind === "tool") {
            options.onTool?.(ev.event)
          } else if (ev.kind === "result") {
            if (ev.sessionId) {
              sessionId = ev.sessionId
              options.onSession?.(ev.sessionId, identity)
            }
            if (ev.usage) usage = ev.usage
            if (ev.isError) streamError = ev.text || "Antigravity/Gemini 실행 오류"
            else if (!redactor.current().trim() && ev.text) redactor.push(ev.text)
          } else if (ev.kind === "error") {
            streamError = ev.message
          }
        },
      })
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      const text = redactor.finish().trim()
      const combinedError = (streamError || (code !== 0 ? stderr.trim() : "")).trim()
      if (combinedError || (found.flavor === "agy" && code === 3)) {
        if (
          options.sessionId &&
          /session.*not found|conversation.*not found|could not resume/i.test(combinedError)
        ) {
          throw new SessionExpiredError(combinedError)
        }
        // Antigravity CLI exits with code 3 on quota exhaustion.
        const kind = found.flavor === "agy" && code === 3 ? "quota" : classifyProviderError(combinedError)
        const resetAt =
          parseResetTime(combinedError) ??
          (kind === "quota" ? Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC : undefined)
        throw new Stop(
          kind,
          redact(combinedError || "Antigravity 사용 한도에 도달했습니다.").slice(0, 500),
          resetAt,
        )
      }
      check(text, "Gemini 응답 내용이 없습니다.")
      return { text, sessionId, identity, usage }
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      throw err
    } finally {
      options.signal.removeEventListener("abort", onAbort)
    }
  }
}

export class CommandCodeCliAdapter implements ProviderAdapter {
  private store: Store
  private root: string
  private findBinary: () => string | undefined
  private exec: CliExec
  private stream: CliStreamExec
  private openUrl?: (url: string) => Promise<void>

  constructor(
    store: Store,
    root: string,
    opts?: {
      findBinary?: () => string | undefined
      exec?: CliExec
      stream?: CliStreamExec
      openUrl?: (url: string) => Promise<void>
    },
  ) {
    this.store = store
    this.root = root
    this.findBinary = opts?.findBinary ?? (() => findCliBinary("command"))
    this.exec = opts?.exec ?? defaultCliExec
    this.stream = opts?.stream ?? defaultCliStreamExec
    this.openUrl = opts?.openUrl
  }

  private workDir(account: WebAccount, workspaceCwd?: string) {
    const base = path.join(this.root, "command", account.id)
    const chat = path.join(base, "chat")
    mkdirSync(chat, { recursive: true, mode: 0o700 })
    return { cwd: workspaceCwd ? directory(workspaceCwd) : directory(chat) }
  }

  async inspect(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const binary = this.findBinary()
    if (!binary) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: false,
          confirmed: false,
          reason:
            "Command Code 로컬 CLI(cmd / Windows는 cmdc)가 설치되어 있지 않습니다. npm i -g command-code 후 로그인하세요.",
        },
      }
    }
    const { cwd } = this.workDir(account)
    const res = await this.exec(binary, ["status"], {
      cwd,
      env: commandCodeEnv(true),
      signal,
      timeout: 8000,
    })
    const parsed = parseCommandCodeStatus(res.code === 0 ? res.stdout : "", account.id)
    const confirmed =
      !!parsed.identity &&
      this.store.list("approvals").some((v) => v.id === account.id && v.identity === parsed.identity)
    parsed.status.confirmed = confirmed
    return parsed
  }

  async detectHost(signal: AbortSignal): Promise<ProviderInspection | null> {
    const binary = this.findBinary()
    if (!binary) return null
    const probeDir = path.join(this.root, "command", "probe")
    mkdirSync(probeDir, { recursive: true, mode: 0o700 })
    const res = await this.exec(binary, ["status"], {
      cwd: directory(probeDir),
      env: commandCodeEnv(true),
      signal,
      timeout: 8000,
    })
    if (res.code !== 0) return null
    const parsed = parseCommandCodeStatus(res.stdout, "host-command")
    return parsed.status.signedIn && !parsed.status.reason ? parsed : null
  }

  async login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const binary = this.findBinary()
    check(binary, "Command Code 로컬 CLI가 설치되어 있지 않습니다.")
    const { cwd } = this.workDir(account)
    this.store.put("approvals", { id: account.id, identity: "" })
    const res = await this.exec(binary, ["login"], {
      cwd,
      env: commandCodeEnv(true),
      signal,
      timeout: 180000,
      openUrl: this.openUrl,
    })
    const inspected = await this.inspect(account, signal)
    if (inspected.status.signedIn) return inspected
    check(res.code === 0, redact(res.stderr || res.stdout).trim() || "Command Code CLI 로그인을 완료하지 못했습니다.")
    return inspected
  }

  async logout(account: WebAccount, signal: AbortSignal): Promise<Subscription> {
    this.store.put("approvals", { id: account.id, identity: "" })
    const binary = this.findBinary()
    if (binary) {
      const { cwd } = this.workDir(account)
      await this.exec(binary, ["logout"], {
        cwd,
        env: commandCodeEnv(true),
        signal,
        timeout: 15000,
      }).catch(() => {})
    }
    return {
      signedIn: false,
      cliInstalled: !!binary,
      confirmed: false,
      reason: "로그아웃했습니다.",
    }
  }

  async turn(options: ProviderTurnOptions): Promise<ProviderTurnResult> {
    const binary = this.findBinary()
    check(binary, "Command Code 로컬 CLI가 설치되어 있지 않습니다.")
    const { identity, status } = await this.inspect(options.account, options.signal)
    if (!status.signedIn || status.reason) {
      throw new Stop("authentication", status.reason || "Command Code CLI 로그인이 필요합니다.")
    }
    if (!status.confirmed) {
      throw new Stop("authentication", "Command Code 로컬 CLI 사용량 설정을 확인한 뒤 연동하세요.")
    }
    const mode: AgentMode = options.agentMode ?? "auto"
    const useWorkspace = mode !== "chat" && !!options.cwd
    const { cwd } = this.workDir(options.account, useWorkspace ? options.cwd : undefined)

    const args = ["-p", "--output-format", "json"]
    if (mode === "accept-edits" || mode === "auto") args.push("--accept-edits")
    else if (mode === "full-auto") args.push("--yolo")
    if (options.model?.trim()) args.push("--model", options.model.trim())
    if (options.sessionId) args.push("--resume", options.sessionId)

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal.reason)
    options.signal.throwIfAborted()
    options.signal.addEventListener("abort", onAbort, { once: true })

    let sessionId = options.sessionId
    let streamError = ""
    let usage: TokenUsage | undefined
    const redactor = createRedactingStream(options.onDelta)

    try {
      if (options.browserMcp) {
        const result = await acpTurn("command", binary, cwd, commandCodeEnv(true), options, options.browserMcp, identity)
        if (result) return result
      }
      const { code, stderr } = await this.stream(binary, args, {
        cwd,
        env: commandCodeEnv(true),
        signal: controller.signal,
        stdin: options.prompt,
        onLine: (line) => {
          const ev = parseCommandCodeStreamLine(line)
          if (ev.kind === "session") {
            sessionId = ev.sessionId
            options.onSession?.(ev.sessionId, identity)
          } else if (ev.kind === "delta") {
            if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
          } else if (ev.kind === "tool") {
            options.onTool?.(ev.event)
          } else if (ev.kind === "result") {
            if (ev.sessionId) {
              sessionId = ev.sessionId
              options.onSession?.(ev.sessionId, identity)
            }
            if (ev.usage) usage = ev.usage
            if (ev.isError) streamError = ev.text || "Command Code 실행 오류"
            else if (!redactor.current().trim() && ev.text) redactor.push(ev.text)
          }
        },
      })
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      const text = redactor.finish().trim()
      const combinedError = (streamError || (code !== 0 ? stderr.trim() : "")).trim()
      if (combinedError) {
        if (options.sessionId && /session.*not found|could not resume/i.test(combinedError)) {
          throw new SessionExpiredError(combinedError)
        }
        const kind = classifyProviderError(combinedError)
        const resetAt =
          parseResetTime(combinedError) ??
          (kind === "quota" ? Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC : undefined)
        throw new Stop(kind, redact(combinedError).slice(0, 500), resetAt)
      }
      check(text, "Command Code 응답 내용이 없습니다.")
      return { text, sessionId, identity, usage }
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      throw err
    } finally {
      options.signal.removeEventListener("abort", onAbort)
    }
  }
}

export interface CliInstallSpec {
  provider: InstallableProvider
  label: string
  officialUrl: string
  displayCommand: string
  executable: string
  args: string[]
  requiresNode?: boolean
}

// Hardcoded official vendor installer invocations only — never interpolate user input.
export function cliInstallSpec(
  provider: InstallableProvider,
  platform: NodeJS.Platform = process.platform,
): CliInstallSpec {
  const win = platform === "win32"
  if (provider === "claude") {
    return {
      provider,
      label: "Claude Code CLI (claude)",
      officialUrl: win ? "https://claude.ai/install.ps1" : "https://claude.ai/install.sh",
      displayCommand: win
        ? "irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash",
      executable: win ? "powershell.exe" : "bash",
      args: win
        ? [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; irm https://claude.ai/install.ps1 | iex",
          ]
        : ["-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
    }
  }
  if (provider === "gemini") {
    return {
      provider,
      label: "Antigravity CLI (agy)",
      officialUrl: win
        ? "https://antigravity.google/cli/install.ps1"
        : "https://antigravity.google/cli/install.sh",
      displayCommand: win
        ? "irm https://antigravity.google/cli/install.ps1 | iex"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      executable: win ? "powershell.exe" : "bash",
      args: win
        ? [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; irm https://antigravity.google/cli/install.ps1 | iex",
          ]
        : ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"],
    }
  }
  return {
    provider: "command",
    label: "Command Code CLI (cmdc / cmd)",
    officialUrl: "https://commandcode.ai/docs/windows",
    displayCommand: "npm install -g command-code@latest",
    executable: win ? "powershell.exe" : "bash",
    args: win
      ? [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "$ErrorActionPreference='Stop'; if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Write-Error 'NODE_MISSING'; exit 2 }; & npm install -g command-code@latest; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        ]
      : [
          "-lc",
          "command -v npm >/dev/null 2>&1 || { echo NODE_MISSING >&2; exit 2; }; npm install -g command-code@latest",
        ],
    requiresNode: true,
  }
}

function installerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

export async function installOfficialCli(
  provider: InstallableProvider,
  opts?: {
    exec?: CliExec
    findBinary?: (name: "claude" | "agy" | "gemini" | "command") => string | undefined
    platform?: NodeJS.Platform
    signal?: AbortSignal
  },
): Promise<CliInstallResult> {
  check(
    provider === "claude" || provider === "gemini" || provider === "command",
    "설치를 지원하지 않는 CLI입니다.",
  )
  const platform = opts?.platform ?? process.platform
  const spec = cliInstallSpec(provider, platform)
  const exec = opts?.exec ?? defaultCliExec
  const findBinary = opts?.findBinary ?? findCliBinary
  const controller = new AbortController()
  const onAbort = () => controller.abort(opts?.signal?.reason)
  opts?.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const res = await exec(spec.executable, spec.args, {
      cwd: os.homedir(),
      env: installerEnv(),
      signal: controller.signal,
      timeout: 240_000,
    })
    if (res.code !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`
      if (provider === "command" && /NODE_MISSING/i.test(combined)) {
        throw new Error(
          "Command Code CLI 설치에는 Node.js(npm)가 필요합니다. https://nodejs.org 에서 Node.js를 설치한 뒤 다시 시도하세요.",
        )
      }
      const lastLine = combined
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1)
      const detail = lastLine ? redact(lastLine).slice(0, 220) : `종료 코드 ${res.code ?? 1}`
      throw new Error(
        `${spec.label} 설치에 실패했습니다. (${detail}) 터미널에서 직접 실행하려면: ${spec.displayCommand}`,
      )
    }

    const binary =
      provider === "claude"
        ? findBinary("claude")
        : provider === "gemini"
          ? (findBinary("agy") ?? findBinary("gemini"))
          : findBinary("command")
    const flavor =
      provider === "claude"
        ? binary
          ? "claude"
          : undefined
        : provider === "gemini"
          ? findBinary("agy")
            ? "agy"
            : binary
              ? "gemini"
              : undefined
          : binary
            ? platform === "win32"
              ? "cmdc"
              : "cmd"
            : undefined

    // Make the newly installed CLI immediately discoverable in this running Electron process.
    if (binary && !opts?.findBinary) {
      const binDir = path.dirname(binary)
      const parts = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
      const exists = parts.some((p) =>
        platform === "win32" ? p.toLowerCase() === binDir.toLowerCase() : p === binDir,
      )
      if (!exists) {
        process.env.PATH = [binDir, ...parts].join(path.delimiter)
      }
    }

    return {
      provider,
      installed: !!binary,
      binary,
      flavor,
      command: spec.displayCommand,
      message: binary
        ? `${spec.label} 설치가 완료되었습니다. 이제 바로 로그인 버튼으로 계정을 연결하세요.`
        : `${spec.label} 설치를 실행했습니다. 바로 인식되지 않으면 Agentrick을 한 번 재시작한 뒤 CLI 연결 확인을 눌러 주세요.`,
    }
  } finally {
    opts?.signal?.removeEventListener("abort", onAbort)
  }
}


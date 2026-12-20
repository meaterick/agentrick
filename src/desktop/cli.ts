import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { Stop } from "../core/agents.ts"
import { directory } from "../core/files.ts"
import type { Store } from "../core/store.ts"
import type { Subscription, WebAccount } from "../shared/cloud.ts"
import { check, redact } from "../shared/safety.ts"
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

export interface ProviderTurnOptions {
  account: WebAccount
  prompt: string
  sessionId?: string
  expectedIdentity?: string
  signal: AbortSignal
  onDelta: (text: string) => void
  onSession?: (sessionId: string, identity?: string) => void
  onRateLimit?: (update: ProviderRateUpdate) => void
}

export interface ProviderTurnResult {
  text: string
  sessionId?: string
  identity?: string
}

export interface ProviderAdapter {
  inspect(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection>
  login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection>
  logout(account: WebAccount, signal: AbortSignal): Promise<Subscription>
  turn(options: ProviderTurnOptions): Promise<ProviderTurnResult>
  detectHost?(signal: AbortSignal): Promise<ProviderInspection | null>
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

export function findCliBinary(name: "claude" | "gemini"): string | undefined {
  const win = process.platform === "win32"
  const exts = win ? [".exe", ".cmd", ".bat", ""] : [""]
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const home = os.homedir()
  const extraDirs = win
    ? [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", name),
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "claude-code"),
        process.env.APPDATA && path.join(process.env.APPDATA, "npm"),
        path.join(home, ".local", "bin"),
      ].filter((v): v is string => !!v)
    : [path.join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"]

  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

// Resolve npm .cmd shims on Windows into direct node invocations so shell: false always works safely.
function resolveSpawnTarget(binary: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)) {
    try {
      const text = readFileSync(binary, "utf8")
      const jsMatch = text.match(/%dp0%\\([^"\r\n]+\.(?:m?js|cjs))/i)
      if (jsMatch) {
        const script = path.resolve(path.dirname(binary), jsMatch[1])
        if (isFile(script)) return { command: process.execPath, args: [script, ...args] }
      }
    } catch {
      // Fall through to binary path.
    }
  }
  return { command: binary, args }
}

const SAFE_ENV_KEYS = [
  "SYSTEMROOT",
  "WINDIR",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "LANG",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
] as const

export function claudeEnv(configDir?: string) {
  const env: NodeJS.ProcessEnv = {
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  }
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

export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

export type CliExec = (
  binary: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeout: number },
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
    const target = resolveSpawnTarget(binary, args)
    execFile(
      target.command,
      target.args,
      {
        cwd: opts.cwd,
        env: opts.env,
        signal: opts.signal,
        timeout: opts.timeout,
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err && opts.signal.aborted) return reject(opts.signal.reason)
        const code = err && typeof (err as { code?: unknown }).code === "number" ? Number(err.code) : err ? 1 : 0
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code })
      },
    )
  })

export const defaultCliStreamExec: CliStreamExec = (binary, args, opts) =>
  new Promise((resolve, reject) => {
    opts.signal.throwIfAborted()
    const target = resolveSpawnTarget(binary, args)
    const child = spawn(target.command, target.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: true,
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
  })

export function parseClaudeAuthStatus(stdout: string, accountId: string) {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(stdout.trim()) as Record<string, unknown>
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

export type ParsedClaudeEvent =
  | { kind: "init"; sessionId: string }
  | { kind: "delta"; text: string }
  | { kind: "assistant"; text: string }
  | {
      kind: "rate_limit"
      status: string
      resetsAt?: number
      durationMins?: number | null
      remaining?: number
      isUsingOverage?: boolean
    }
  | { kind: "result"; sessionId?: string; isError: boolean; text: string }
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
    return { kind: "init", sessionId: msg.session_id }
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
        .filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string")
        .map((b) => b.text)
        .join("")
      if (text) return { kind: "assistant", text }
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
    return { kind: "result", sessionId, isError, text }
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
  | { kind: "result"; isError: boolean; text: string }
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
  if (type === "result") {
    const status = typeof msg.status === "string" ? msg.status : "success"
    const isError = status !== "success" && status !== "ok"
    const text =
      typeof msg.response === "string"
        ? msg.response
        : typeof msg.error === "string"
          ? msg.error
          : ""
    return { kind: "result", isError, text }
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

export class ClaudeCliAdapter implements ProviderAdapter {
  private store: Store
  private root: string
  private findBinary: () => string | undefined
  private exec: CliExec
  private stream: CliStreamExec

  constructor(
    store: Store,
    root: string,
    opts?: {
      findBinary?: () => string | undefined
      exec?: CliExec
      stream?: CliStreamExec
    },
  ) {
    this.store = store
    this.root = root
    this.findBinary = opts?.findBinary ?? (() => findCliBinary("claude"))
    this.exec = opts?.exec ?? defaultCliExec
    this.stream = opts?.stream ?? defaultCliStreamExec
  }

  private workDir(account: WebAccount) {
    const base = path.join(this.root, "claude", account.id)
    const chat = path.join(base, "chat")
    mkdirSync(chat, { recursive: true, mode: 0o700 })
    return { configDir: account.hostCli ? undefined : directory(base), cwd: directory(chat) }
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
    // OpenClaw #170503: allow 10s for claude auth status --json so valid logins never time out.
    const res = await this.exec(binary, ["auth", "status", "--json"], {
      cwd,
      env: claudeEnv(configDir),
      signal,
      timeout: 10000,
    })
    const parsed = parseClaudeAuthStatus(res.stdout, account.id)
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
      env: claudeEnv(undefined),
      signal,
      timeout: 10000,
    })
    const parsed = parseClaudeAuthStatus(res.stdout, "host-claude")
    return parsed.status.signedIn && !parsed.status.reason ? parsed : null
  }

  async login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    const binary = this.findBinary()
    check(binary, "Claude Code CLI(claude)가 설치되어 있지 않습니다.")
    const { configDir, cwd } = this.workDir(account)
    this.store.put("approvals", { id: account.id, identity: "" })
    const res = await this.exec(binary, ["auth", "login"], {
      cwd,
      env: claudeEnv(configDir),
      signal,
      timeout: 180000,
    })
    check(res.code === 0, redact(res.stderr || res.stdout).trim() || "Claude CLI 로그인을 완료하지 못했습니다.")
    return this.inspect(account, signal)
  }

  async logout(account: WebAccount, signal: AbortSignal): Promise<Subscription> {
    this.store.put("approvals", { id: account.id, identity: "" })
    const binary = this.findBinary()
    if (binary) {
      const { configDir, cwd } = this.workDir(account)
      await this.exec(binary, ["auth", "logout"], {
        cwd,
        env: claudeEnv(configDir),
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
    const { configDir, cwd } = this.workDir(options.account)
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--tools",
      "",
      "--permission-mode",
      "default",
    ]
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
    const redactor = createRedactingStream(options.onDelta)

    try {
      const { code, stderr } = await this.stream(binary, args, {
        cwd,
        env: claudeEnv(configDir),
        signal: controller.signal,
        stdin: options.prompt,
        onLine: (line) => {
          const ev = parseClaudeStreamLine(line)
          if (ev.kind === "init") {
            sessionId = ev.sessionId
            options.onSession?.(ev.sessionId, identity)
          } else if (ev.kind === "delta") {
            sawDelta = true
            if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
          } else if (ev.kind === "assistant") {
            if (!sawDelta) {
              sawAssistant = true
              if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
            }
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
      return { text, sessionId, identity }
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      throw err
    } finally {
      options.signal.removeEventListener("abort", onAbort)
    }
  }
}

export class GeminiCliAdapter implements ProviderAdapter {
  private store: Store
  private root: string
  private findBinary: () => string | undefined
  private exec: CliExec
  private stream: CliStreamExec

  constructor(
    store: Store,
    root: string,
    opts?: {
      findBinary?: () => string | undefined
      exec?: CliExec
      stream?: CliStreamExec
    },
  ) {
    this.store = store
    this.root = root
    this.findBinary = opts?.findBinary ?? (() => findCliBinary("gemini"))
    this.exec = opts?.exec ?? defaultCliExec
    this.stream = opts?.stream ?? defaultCliStreamExec
  }

  private workDir(account: WebAccount) {
    const base = path.join(this.root, "gemini", account.id)
    const chat = path.join(base, "chat")
    mkdirSync(chat, { recursive: true, mode: 0o700 })
    const homeDir = account.hostCli ? undefined : directory(base)
    return { homeDir, cwd: directory(chat) }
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
    const binary = this.findBinary()
    if (!binary) {
      return {
        identity: "",
        status: {
          signedIn: false,
          cliInstalled: false,
          confirmed: false,
          reason: "Gemini CLI(gemini)가 설치되어 있지 않습니다. 공식 CLI를 설치하거나 Antigravity 공식 웹을 사용하세요.",
        },
      }
    }
    const { homeDir, cwd } = this.workDir(account)
    const ver = await this.exec(binary, ["--version"], {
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
          reason: "Gemini CLI 실행을 확인할 수 없습니다.",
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
          confirmed: false,
          reason:
            "Gemini CLI 인증 정보가 없습니다. 터미널에서 gemini 인증(API 키·Vertex AI·Code Assist)을 완료하거나 환경 변수를 설정하세요.",
        },
      }
    }
    const identity = createHash("sha256")
      .update(["gemini", account.hostCli ? "host" : account.id, auth.method].join("\0"))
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
        confirmed,
        reason: "",
      },
    }
  }

  async detectHost(signal: AbortSignal): Promise<ProviderInspection | null> {
    const binary = this.findBinary()
    if (!binary) return null
    const probe: WebAccount = { id: "host-gemini", provider: "gemini", name: "Gemini", browser: "chrome", hostCli: true }
    const inspected = await this.inspect(probe, signal)
    return inspected.status.signedIn && !inspected.status.reason ? inspected : null
  }

  async login(account: WebAccount, signal: AbortSignal): Promise<ProviderInspection> {
    // Gemini CLI ended consumer OAuth in June 2026; re-inspect local auth setup without extracting credentials.
    return this.inspect(account, signal)
  }

  async logout(account: WebAccount, _signal: AbortSignal): Promise<Subscription> {
    this.store.put("approvals", { id: account.id, identity: "" })
    return {
      signedIn: false,
      cliInstalled: !!this.findBinary(),
      confirmed: false,
      reason: "연동을 해제했습니다.",
    }
  }

  async turn(options: ProviderTurnOptions): Promise<ProviderTurnResult> {
    const binary = this.findBinary()
    check(binary, "Gemini CLI(gemini)가 설치되어 있지 않습니다.")
    const { identity, status } = await this.inspect(options.account, options.signal)
    if (!status.signedIn || status.reason) {
      throw new Stop("authentication", status.reason || "Gemini CLI 인증이 필요합니다.")
    }
    if (!status.confirmed) {
      throw new Stop("authentication", "Gemini 사용량 및 과금 설정을 확인한 뒤 연동하세요.")
    }
    const { homeDir, cwd } = this.workDir(options.account)
    const args = ["--output-format", "stream-json"]
    if (options.sessionId) args.push("--resume", options.sessionId)

    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal.reason)
    options.signal.throwIfAborted()
    options.signal.addEventListener("abort", onAbort, { once: true })

    let sessionId = options.sessionId
    let streamError = ""
    const redactor = createRedactingStream(options.onDelta)

    try {
      const { code, stderr } = await this.stream(binary, args, {
        cwd,
        env: geminiEnv(homeDir, true),
        signal: controller.signal,
        stdin: options.prompt,
        onLine: (line) => {
          const ev = parseGeminiStreamLine(line)
          if (ev.kind === "init") {
            sessionId = ev.sessionId
            options.onSession?.(ev.sessionId, identity)
          } else if (ev.kind === "delta") {
            if (!redactor.push(ev.text)) controller.abort(new Stop("failure", "응답이 너무 깁니다."))
          } else if (ev.kind === "result") {
            if (ev.isError) streamError = ev.text || "Gemini 실행 오류"
            else if (!redactor.current().trim() && ev.text) redactor.push(ev.text)
          } else if (ev.kind === "error") {
            streamError = ev.message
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
      check(text, "Gemini 응답 내용이 없습니다.")
      return { text, sessionId, identity }
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason) throw controller.signal.reason
      throw err
    } finally {
      options.signal.removeEventListener("abort", onAbort)
    }
  }
}

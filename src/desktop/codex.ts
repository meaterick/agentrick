import { execFile, spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { z } from "zod"
import manifest from "../../package.json" with { type: "json" }
import { directory } from "../core/files.ts"
import type { Engine } from "../core/engine.ts"
import type { BrowserEndpoint } from "./browser_config.ts"
import { Stop } from "../core/agents.ts"
import { uid, type Store } from "../core/store.ts"
import {
  cloudHandoffOrder,
  MODEL_ID_PATTERN,
  taskLink,
  type ModelOption,
  type Provider,
  type Subscription,
  type TokenUsage,
} from "../shared/cloud.ts"
import { check, clean, redact } from "../shared/safety.ts"
import { createRedactingStream, SessionExpiredError, type ProviderAdapter } from "./cli.ts"
import { classifyProviderError, DEFAULT_QUOTA_COOLDOWN_SEC, parseResetTime } from "./failover.ts"
import { reviewCodexRequest, type ConfirmCodexAction } from "./codex_approvals.ts"

type Notice = { method: string; params: Record<string, unknown> }
type RequestHandler = (request: Notice, signal: AbortSignal) => Promise<unknown>
export interface Rpc {
  call(method: string, params?: unknown): Promise<unknown>
  notice(method: string): Promise<Notice["params"]>
  listen(cb: (notice: Notice) => void, request?: RequestHandler): void
  close(): Promise<void>
}

// An account gets its own CODEX_HOME and OS keyring entry. Never forward model
// credentials, custom endpoints or login variables from the launching process.
export function codexEnv(home: string) {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home }
  for (const key of [
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "SYSTEMDRIVE",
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
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

export async function connectCodex(
  executable: string,
  home: string,
  signal: AbortSignal,
  agentCapable = false,
  browser?: BrowserEndpoint,
): Promise<Rpc> {
  signal.throwIfAborted()
  const cwd = path.join(home, "chat")
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const workingDirectory = directory(cwd)
  const config = path.join(home, "config.toml")
  if (!existsSync(config))
    writeFileSync(config, 'forced_login_method="chatgpt"\ncli_auth_credentials_store="keyring"\n', {
      flag: "wx",
      mode: 0o600,
    })
  const settings = agentCapable
    ? [
        'forced_login_method="chatgpt"',
        'cli_auth_credentials_store="keyring"',
        'model_provider="openai"',
        'approval_policy="on-request"',
      ]
    : [
        'forced_login_method="chatgpt"',
        'cli_auth_credentials_store="keyring"',
        'model_provider="openai"',
        'web_search="disabled"',
        'sandbox_mode="read-only"',
        'approval_policy="never"',
        ...[
          "apps",
          "image_generation",
          "shell_tool",
          "unified_exec",
          "multi_agent",
          "code_mode",
          "memories",
          "shell_snapshot",
        ].map((k) => "features." + k + "=false"),
      ]
  // An isolated Windows profile has no interactive CLI onboarding to select a sandbox.
  if (agentCapable && process.platform === "win32") {
    const configured = /^\s*(?:\[windows\]|windows\.sandbox\s*=|(?:elevated_|experimental_)windows_sandbox\s*=)/m
    if (!configured.test(readFileSync(config, "utf8"))) settings.push('windows.sandbox="unelevated"')
  }
  const env = codexEnv(home)
  if (agentCapable && browser) {
    env.AGENTRICK_BROWSER_TOKEN = browser.token
    settings.push('mcp_servers.agentrick={url=' + JSON.stringify(browser.url) +
      ',bearer_token_env_var="AGENTRICK_BROWSER_TOKEN",tool_timeout_sec=120}')
  }
  const child = spawn(
    executable,
    ["app-server", "--listen", "stdio://", ...settings.flatMap((s) => ["-c", s])],
    {
      env,
      cwd: workingDirectory,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  )
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const pending = new Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >()
  let stopped: Error | undefined
  let seq = 0
  let listener: (n: Notice) => void = () => {}
  let handleRequest: RequestHandler | undefined
  // Server-initiated request IDs can overlap our outgoing RPC IDs.
  const reviews = new Map<number | string, AbortController>()
  const stop = (cause: Error) => {
    if (stopped) return
    stopped = cause
    for (const waiter of pending.values()) waiter.reject(cause)
    pending.clear()
    for (const review of reviews.values()) review.abort(cause)
    reviews.clear()
    child.stdin.destroy()
    if (child.exitCode === null) child.kill()
  }
  const abort = () => stop(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  const failure = () => stop(new Error("Codex 연결이 종료되었습니다. 설치와 OS 보안 저장소를 확인하세요."))
  child.on("error", failure)
  child.on("close", failure)
  child.stdin.on("error", failure)
  const send = (data: unknown) => child.stdin.write(JSON.stringify(data) + "\n")
  const respond = async (id: string | number, request: Notice) => {
    const controller = new AbortController()
    reviews.set(id, controller)
    try {
      const result = await handleRequest?.(request, controller.signal)
      if (stopped || controller.signal.aborted) return
      if (result === undefined) send({ id, error: { code: -32601, message: "Operation not supported" } })
      else send({ id, result })
    } catch {
      if (!stopped && !controller.signal.aborted)
        send({ id, error: { code: -32603, message: "Could not review request" } })
    } finally {
      if (reviews.get(id) === controller) reviews.delete(id)
    }
  }
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    if (stopped) return
    try {
      const msg = JSON.parse(line)
      if (msg.method && msg.id != null) {
        if (!reviews.has(msg.id)) void respond(msg.id, msg)
        return
      }
      if (msg.method === "serverRequest/resolved") reviews.get(msg.params?.requestId)?.abort()
      const key = msg.id ?? msg.method
      const waiter = pending.get(key)
      if (waiter) {
        pending.delete(key)
        if (msg.error) {
          const detail =
            typeof msg.error?.message === "string"
              ? redact(msg.error.message).replace(/\s+/g, " ").trim().slice(0, 220)
              : ""
          waiter.reject(
            new Error(
              detail
                ? `Codex가 요청을 거절했습니다: ${detail}`
                : "Codex가 요청을 거절했습니다. 로그인, 구독 상태와 사용 한도를 확인하세요.",
            ),
          )
        } else waiter.resolve(msg.method ? msg.params : msg.result)
      }
      if (msg.method) listener(msg)
    } catch {
      stop(new Error("Codex 응답 형식이 올바르지 않습니다."))
    }
  })
  const wait = (id: string | number) =>
    new Promise<unknown>((resolve, reject) => {
      if (stopped) return reject(stopped)
      pending.set(id, { resolve, reject })
    })
  const rpc: Rpc = {
    async call(method, params = {}) {
      const id = ++seq
      if (stopped) throw stopped
      const result = wait(id)
      send({ id, method, params })
      return result
    },
    notice: (method) => wait(method) as Promise<Notice["params"]>,
    listen: (cb, request) => {
      listener = cb
      handleRequest = request
    },
    async close() {
      signal.removeEventListener("abort", abort)
      stop(new Error("Codex 연결 종료"))
      await closed
    },
  }
  try {
    await rpc.call("initialize", {
      clientInfo: { name: "agentrick", title: "Agentrick", version: manifest.version },
      capabilities: { experimentalApi: false },
    })
    send({ method: "initialized", params: {} })
    return rpc
  } catch (err) {
    await rpc.close()
    throw err
  }
}

const windowSchema = z.object({
  usedPercent: z.int().min(0).max(100),
  resetsAt: z.int().positive(),
  windowDurationMins: z.int().positive().nullish(),
})
const limitsSchema = z.object({
  limitId: z.literal("codex"),
  planType: z.enum(["plus", "pro"]),
  credits: z.object({
    hasCredits: z.literal(false),
    unlimited: z.literal(false),
    balance: z.string().regex(/^0(?:\.0+)?$/),
  }),
  primary: windowSchema.nullish(),
  secondary: windowSchema.nullish(),
  rateLimitReachedType: z.null().optional(),
  spendControlReached: z.literal(false).nullish(),
})
export function quota(raw: unknown, plan: string) {
  const limits = limitsSchema.safeParse(raw)
  if (!limits.success || limits.data.planType !== plan)
    return { reason: "Plus·Pro 개인 구독과 추가 크레딧 잔액 0을 확인할 수 없어 전송을 차단했습니다." }
  const windows = [limits.data.primary, limits.data.secondary].filter((w) => w != null)
  if (!windows.length || windows.some((w) => w.resetsAt <= Date.now() / 1000))
    return { reason: "구독 한도 갱신 정보가 없습니다. 다시 확인하세요." }
  const remaining = windows.map((w) => 100 - w.usedPercent)
  return {
    remaining,
    resets: windows.map((w) => w.resetsAt),
    durations: windows.map((w) => w.windowDurationMins ?? null),
    reason: remaining.includes(0) ? "구독 한도 소진 · 갱신 후 다시 시도하세요." : "",
  }
}

const usageSchema = z.object({
  accountId: z.string().nullish(),
  ordinaryUsageAllowed: z.boolean().nullish(),
  rateLimits: z.record(z.string(), z.unknown()),
  rateLimitsByLimitId: z.object({ codex: z.record(z.string(), z.unknown()).optional() }).nullish(),
})

// A rolling notification may omit plan and credits. It may revoke an existing
// permission but only a fresh, explicit ordinaryUsageAllowed can grant it.
export function readUsage(raw: unknown, plan: string) {
  const limits = usageSchema.parse(raw)
  const snapshot = limits.rateLimitsByLimitId?.codex ?? limits.rateLimits
  const status = quota(snapshot, plan)
  if (!status.reason && limits.ordinaryUsageAllowed !== true)
    status.reason = "서버가 구독 포함량 사용을 허용했는지 확인할 수 없어 전송을 차단했습니다."
  return { snapshot, status, accountId: limits.accountId ?? "" }
}
const accountSchema = z.object({
  account: z
    .object({ type: z.literal("chatgpt"), planType: z.string(), email: z.string().min(3) })
    .nullable(),
})
const id = z.string().regex(/^[a-zA-Z0-9_-]{6,120}$/)
export function loginDestination(input: unknown) {
  const { authUrl, loginId } = z
    .object({ type: z.literal("chatgpt"), authUrl: z.string(), loginId: id })
    .parse(input)
  const url = new URL(authUrl)
  check(
    ["https://auth.openai.com", "https://chatgpt.com"].includes(url.origin) && !url.username && !url.password,
    "공식 로그인 주소가 아닙니다.",
  )
  return { authUrl: url.href, loginId }
}
export function cloudHandoffPrompt(id: string, prompt: string, order: Provider[]) {
  check(
    Array.isArray(order) && order.length >= 2 && order.length <= cloudHandoffOrder.length &&
      new Set(order).size === order.length && order.every((provider) => cloudHandoffOrder.includes(provider)),
    "자동 인계에 사용할 AI를 두 개 이상 선택하세요.",
  )
  const input = Buffer.from(JSON.stringify({ id, prompt, order })).toString("base64")
  return [
    "Run this Agentrick handoff once, from the selected repository in this Codex Cloud task.",
    "Run the command in the foreground and wait for its exit. The encoded user request is input to the runner.",
    "The runner owns provider selection and edits. Do not attempt the requested edits yourself.",
    "Report which provider completed or why execution stopped, and leave the worktree available for review.",
    "If the runner is missing, report that the environment needs setup. Do not install it or retry automatically.",
    "",
    `printf '%s' '${input}' | base64 -d | node "$HOME/.local/share/agentrick/cloud-handoff.mjs"`,
  ].join("\n")
}

type CloudCli = (home: string, signal: AbortSignal, args: string[], prompt?: string) => Promise<string>
export function runCodexCloud(executable: string): CloudCli {
  return (home, signal, args, prompt) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        executable,
        ["cloud", ...args],
        {
          cwd: path.join(home, "chat"),
          env: codexEnv(home),
          signal,
          encoding: "utf8",
          windowsHide: true,
          shell: false,
          maxBuffer: 1024 * 1024,
        },
        (err, stdout) => {
          if (err)
            reject(
              new Error(
                "Codex Cloud 요청을 확인하지 못했습니다. 공식 화면에서 환경, 브랜치와 최근 작업을 확인하세요.",
              ),
            )
          else resolve(stdout.trim())
        },
      )
      child.stdin?.on("error", () => {})
      child.stdin?.end(prompt)
    })
}
type Factory = (home: string, signal: AbortSignal, agentCapable?: boolean, browser?: BrowserEndpoint) => Promise<Rpc>
export class Subscriptions {
  private cloud?: CloudCli
  private confirmAction?: ConfirmCodexAction
  private create: Factory
  private store: Store
  private root: string
  private active = new Map<string, AbortController>()
  private probes = new Map<string, EventEmitter>()
  private identities = new Map<string, string>()
  private authorize: (id: string, url: string) => Promise<void>
  constructor(
    store: Store,
    root: string,
    create: Factory,
    authorize: (id: string, url: string) => Promise<void>,
    cloud?: CloudCli,
    confirmAction?: ConfirmCodexAction,
  ) {
    this.cloud = cloud
    this.confirmAction = confirmAction
    this.store = store
    this.root = root
    this.create = create
    this.authorize = authorize
  }
  groupIdentity(key: string) {
    return this.identities.get(key)
  }
  private async run<T>(
    key: string,
    task: (rpc: Rpc, home: string, signal: AbortSignal) => Promise<T>,
    timeout: number,
    signal?: AbortSignal,
    opts?: { agentCapable?: boolean; browser?: BrowserEndpoint; probe?: boolean; turn?: boolean },
  ) {
    check(
      /^[a-f0-9]{32}$/.test(key) && this.store.get("accounts", key).provider === "codex",
      "Codex 계정을 선택하세요.",
    )
    // A background quota refresh can start just as the user sends a message.
    // Wait only for status reads. Never queue a second turn or race a login/logout.
    const pending = opts?.turn && this.probes.get(key)
    if (pending) await once(pending, "complete", { signal })
    check(!this.active.has(key), "이 계정에서 진행 중인 요청을 먼저 마치세요.")
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason)
    signal?.throwIfAborted()
    signal?.addEventListener("abort", abort, { once: true })
    this.active.set(key, controller)
    const probe = opts?.probe && new EventEmitter()
    if (probe) this.probes.set(key, probe)
    const timer = setTimeout(() => controller.abort(new Error("Codex 응답 시간이 초과되었습니다.")), timeout)
    let rpc: Rpc | undefined
    try {
      const home = path.join(this.root, "codex", key)
      rpc = await this.create(home, controller.signal, opts?.agentCapable ?? false, opts?.browser)
      return await task(rpc, home, controller.signal)
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason
      if (e instanceof z.ZodError) throw new Error("Codex의 계정 정보 또는 응답 형식을 확인할 수 없습니다.")
      throw e
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      try {
        await rpc?.close()
      } finally {
        this.active.delete(key)
        if (probe) {
          this.probes.delete(key)
          probe.emit("complete")
        }
      }
    }
  }
  close() {
    for (const controller of this.active.values()) controller.abort(new Stop("paused", "앱 종료"))
  }
  private async inspect(rpc: Rpc, key: string) {
    const { account } = accountSchema.parse(await rpc.call("account/read", { refreshToken: false }))
    if (!account) {
      this.identities.delete(key)
      return {
        identity: "",
        groupIdentity: "",
        status: {
          signedIn: false,
          cliInstalled: true,
          cliSource: "bundled",
          reason: "ChatGPT 로그인이 필요합니다.",
          confirmed: false,
        } as Subscription,
      }
    }
    const {
      accountId,
      snapshot,
      status: info,
    } = readUsage(await rpc.call("account/rateLimits/read"), account.planType)
    const identity = createHash("sha256")
      .update([key, account.email, account.planType, accountId].join("\0"))
      .digest("hex")
    const groupIdentity = createHash("sha256")
      .update(["codex", account.email.toLowerCase(), accountId].join("\0"))
      .digest("hex")
    this.identities.set(key, groupIdentity)
    const confirmed = this.store.list("approvals").some((v) => v.id === key && v.identity === identity)
    const status: Subscription = {
      signedIn: true,
      label: account.email.replace(/^(.).+@/, "$1•••@"),
      plan: account.planType,
      cliInstalled: true,
      cliSource: "bundled",
      authMethod: "chatgpt",
      confirmed,
      ...info,
    }
    return { identity, groupIdentity, status, snapshot }
  }
  async account(key: string, action: string): Promise<Subscription> {
    check(
      ["login", "status", "logout", "confirm", "revoke", "cancel"].includes(action),
      "잘못된 계정 작업입니다.",
    )
    if (action === "cancel") {
      this.active.get(key)?.abort(new Stop("cancelled", "사용자가 연결을 취소했습니다."))
      return { signedIn: false, confirmed: false, reason: "연결을 취소했습니다." }
    }
    return this.run(
      key,
      async (rpc) => {
        if (action === "logout" || action === "revoke" || action === "login")
          this.store.put("approvals", { id: key, identity: "" })
        if (action === "logout") {
          await rpc.call("account/logout")
          return { signedIn: false, confirmed: false, reason: "로그아웃했습니다." }
        }
        if (action === "login") {
          const { authUrl, loginId } = loginDestination(
            await rpc.call("account/login/start", { type: "chatgpt" }),
          )
          const [done] = await Promise.all([
            rpc.notice("account/login/completed"),
            this.authorize(key, authUrl),
          ])
          check(done.loginId === loginId && done.success === true, "ChatGPT 로그인을 완료하지 못했습니다.")
        }
        const { identity, status } = await this.inspect(rpc, key)
        if (action === "confirm") {
          check(status.signedIn && !status.reason && identity, status.reason || "계정을 먼저 확인하세요.")
          this.store.put("approvals", { id: key, identity })
          status.confirmed = true
        }
        return status
      },
      action === "login" ? 180000 : 30000,
      undefined,
      { probe: action === "status" },
    )
  }
  async submit(
    sessionId: string,
    key: string,
    environment: string,
    branch: string,
    value: string,
    order?: Provider[],
  ) {
    check(
      typeof value === "string" && value.trim() && value.length <= 16000,
      "클라우드에 보낼 요청을 입력하세요.",
    )
    const prompt = clean(value.trim())
    const run = uid()
    const remotePrompt = order === undefined ? prompt : cloudHandoffPrompt(run, prompt, order)
    check(
      /^[\p{L}\d][\p{L}\d_. /-]{0,139}$/u.test(clean(environment)) && !environment.includes(".."),
      "Codex 환경 이름 또는 ID를 확인하세요.",
    )
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,140}$/.test(clean(branch)) &&
        !branch.includes("..") &&
        !branch.endsWith("/"),
      "Git 브랜치를 확인하세요.",
    )
    const selected = () => {
      const session = this.store.get("sessions", sessionId)
      check(session.cloudAccount === key && session.direct, "Codex 직접 연결을 선택하세요.")
      return session
    }
    selected()
    return this.run(
      key,
      async (rpc, home, signal) => {
        const { status } = await this.inspect(rpc, key)
        check(status.confirmed && !status.reason, status.reason || "자동 충전 설정을 확인하세요.")
        check(this.cloud, "Codex Cloud를 실행할 수 없습니다.")
        const session = selected()
        const target = { session: sessionId, id: run }
        this.store.append(target, "cloud_pending", { environment, branch, text: prompt, order })
        try {
          const output = await this.cloud(
            home,
            signal,
            ["exec", "--env", environment, "--branch", branch, "--attempts", "1", "-"],
            remotePrompt,
          )
          const link = taskLink("codex", output)
          this.store.transaction(() => {
            const latest = this.store.get("sessions", session.id)
            latest.cloudLinks = { ...latest.cloudLinks, [key]: link }
            if (latest.cloudAccount === key) delete latest.direct
            if (["새 세션", "New session"].includes(latest.name))
              latest.name = prompt.replace(/\s+/g, " ").slice(0, 42)
            this.store.put("sessions", latest)
            this.store.append(target, "cloud_submitted", { link })
          })
        } catch {
          this.store.append(target, "cloud_unknown", {})
          throw new Error(
            "제출 결과가 불확실합니다. 중복 실행을 피하려면 재시도 전에 Codex Cloud의 작업 목록을 확인하세요.",
          )
        }
      },
      90000,
    )
  }
  async status(sessionId: string, key: string) {
    const session = this.store.get("sessions", sessionId)
    check(session.cloudAccount === key && session.cloudLinks?.[key], "Codex 작업 링크를 연결하세요.")
    const link = taskLink("codex", session.cloudLinks[key])
    const task = new URL(link).pathname.split("/").at(-1)!
    check(/^task_[a-z0-9_-]{6,128}$/i.test(task), "이 주소는 Codex 웹에서 확인하세요.")
    return this.run(
      key,
      async (_rpc, home, signal) => {
        check(this.cloud, "Codex Cloud를 실행할 수 없습니다.")
        const result = await this.cloud(home, signal, ["status", task])
        return redact(result).slice(0, 800)
      },
      30000,
    )
  }
  direct: NonNullable<Engine["direct"]> = async (job, signal, save, event) => {
    const key = job.subscription!
    const session = this.store.get("sessions", job.session)
    check(session.cloudAccount === key && session.direct, "이 요청에 연결된 계정을 다시 선택하세요.")
    const cursor = job.steps.message.cursor
    return this.run(
      key,
      async (rpc) => {
        const { identity, status, snapshot } = await this.inspect(rpc, key)
        check(!status.reason && snapshot, status.reason)
        check(status.confirmed, "계정에서 자동 충전이 꺼져 있는지 확인한 뒤 직접 연결을 켜세요.")
        check(
          !cursor.identity || cursor.identity === identity,
          "로그인 계정이 변경되었습니다. 새 세션을 여세요.",
        )
        const previous = cursor.thread
        const result = await rpc.call(previous ? "thread/resume" : "thread/start", {
          ...(previous ? { threadId: previous } : {}),
          sandbox: "read-only",
          approvalPolicy: "never",
          modelProvider: "openai",
        })
        const thread = z.object({ thread: z.object({ id }) }).parse(result).thread.id
        check(!previous || thread === previous, "같은 Codex 대화를 열 수 없습니다.")
        cursor.identity = identity
        cursor.thread = thread
        save()
        const attempt = uid()
        let response = ""
        let buffered = ""
        const flush = (final = false) => {
          // Keep possible multi-word credentials in the buffer until they can be redacted together.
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
          event("stream", { profile: "codex", attempt, text })
        }
        rpc.listen(({ method, params }) => {
          if (method === "account/rateLimits/updated") {
            const changes = z.record(z.string(), z.unknown()).parse(params.rateLimits)
            for (const [field, value] of Object.entries(changes)) if (value != null) snapshot[field] = value
            const current = quota(snapshot, status.plan!)
            if (current.reason) this.active.get(key)?.abort(new Stop("policy", current.reason))
          }
          if (params.threadId !== thread) return
          if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
            buffered += params.delta
            if (response.length + buffered.length > 64000)
              this.active.get(key)?.abort(new Stop("failure", "응답이 너무 깁니다."))
            else flush()
          }
        })
        signal.throwIfAborted()
        const [completed] = await Promise.all([
          rpc.notice("turn/completed"),
          rpc.call("turn/start", {
            threadId: thread,
            input: [{ type: "text", text: clean(job.prompt!), text_elements: [] }],
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly", networkAccess: false },
          }),
        ])
        check(
          completed.threadId === thread && (completed.turn as { status?: string })?.status === "completed",
          "Codex 응답이 중단되었습니다. 한도와 인증을 확인하세요.",
        )
        flush(true)
        check(response.trim(), "응답 내용이 없습니다.")
        return response
      },
      600000,
      signal,
      { turn: true },
    )
  }
  asAdapter(): ProviderAdapter {
    const exhaustedReset = (info: { remaining?: number[]; resets?: number[] }) => {
      const resets = (info.remaining ?? []).flatMap((n, i) => (n === 0 && info.resets?.[i] ? [info.resets[i]] : []))
      return resets.length ? Math.max(...resets) : Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC
    }
    return {
      inspect: async (account, signal) =>
        this.run(
          account.id,
          async (rpc) => {
            const { groupIdentity, status } = await this.inspect(rpc, account.id)
            return { identity: groupIdentity, status }
          },
          30000,
          signal,
          { probe: true },
        ),
      login: async (account, signal) =>
        this.run(
          account.id,
          async (rpc) => {
            this.store.put("approvals", { id: account.id, identity: "" })
            const { authUrl, loginId } = loginDestination(
              await rpc.call("account/login/start", { type: "chatgpt" }),
            )
            const [done] = await Promise.all([
              rpc.notice("account/login/completed"),
              this.authorize(account.id, authUrl),
            ])
            check(done.loginId === loginId && done.success === true, "ChatGPT 로그인을 완료하지 못했습니다.")
            const { groupIdentity, status } = await this.inspect(rpc, account.id)
            return { identity: groupIdentity, status }
          },
          180000,
          signal,
        ),
      logout: (account) => this.account(account.id, "logout"),
      turn: async (options) => {
        const key = options.account.id
        const mode = options.agentMode ?? "auto"
        return this.run(
          key,
          async (rpc) => {
            const { groupIdentity, status, snapshot } = await this.inspect(rpc, key)
            options.onRateLimit?.({
              remaining: status.remaining,
              resets: status.resets,
              durations: status.durations,
              identity: groupIdentity,
            })
            if (!status.signedIn) {
              throw new Stop("authentication", status.reason || "ChatGPT 로그인이 필요합니다.")
            }
            if (status.remaining?.includes(0)) {
              throw new Stop("quota", status.reason, exhaustedReset(status))
            }
            if (status.reason || !snapshot) {
              throw new Stop(classifyProviderError(status.reason), status.reason)
            }
            if (!status.confirmed) {
              throw new Stop(
                "authentication",
                "계정에서 자동 충전이 꺼져 있는지 확인한 뒤 직접 연결을 켜세요.",
              )
            }
            if (options.expectedIdentity && options.expectedIdentity !== groupIdentity) {
              throw new SessionExpiredError("로그인 계정이 변경되었습니다.")
            }
            const workspaceCwd = mode !== "chat" && options.cwd ? directory(options.cwd) : undefined
            const policy = options.securityPolicy
            const allowNetwork = !policy || policy.networkAccess === "allow"
            const unrestricted = mode === "full-auto" && policy?.sandboxMode !== "strict" && allowNetwork
            const sandbox = !workspaceCwd || mode === "plan"
              ? "read-only"
              : unrestricted ? "danger-full-access" : "workspace-write"
            const networkAccess = sandbox !== "read-only" && (mode === "auto" || mode === "full-auto") &&
              options.webSearch !== false && allowNetwork
            const approval = sandbox === "read-only" || !this.confirmAction
              ? { approvalPolicy: "never" }
              : { approvalPolicy: "on-request", approvalsReviewer: "user" }
            const sandboxPolicy =
              sandbox === "danger-full-access"
                ? { type: "dangerFullAccess" as const }
                : sandbox === "workspace-write" && workspaceCwd
                  ? {
                      type: "workspaceWrite" as const,
                      writableRoots: [workspaceCwd],
                      networkAccess,
                      excludeTmpdirEnvVar: false,
                      excludeSlashTmp: false,
                    }
                  : { type: "readOnly" as const, networkAccess }
            const webSearch = options.webSearch !== false && mode !== "chat" && allowNetwork

            const previous = options.sessionId
            let thread: string
            try {
              const result = await rpc.call(previous ? "thread/resume" : "thread/start", {
                ...(previous ? { threadId: previous } : {}),
                ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
                ...(options.model?.trim() ? { model: options.model.trim() } : {}),
                config: { web_search: webSearch ? "live" : "disabled" },
                sandbox,
                ...approval,
                modelProvider: "openai",
              })
              thread = z.object({ thread: z.object({ id }) }).parse(result).thread.id
              if (previous && thread !== previous) throw new SessionExpiredError("같은 Codex 대화를 열 수 없습니다.")
            } catch (err) {
              if (previous) throw new SessionExpiredError("기존 Codex 대화를 재개할 수 없습니다.")
              throw err
            }
            options.onSession?.(thread, groupIdentity)
            const redactor = createRedactingStream(options.onDelta)
            let usage: TokenUsage | undefined
            const edits = new Map<string, string[]>()
            const review: RequestHandler = (request, signal) =>
              reviewCodexRequest(request, {
                thread,
                workspace: sandbox === "read-only" ? undefined : workspaceCwd,
                account: options.account.name,
                policy,
                edits,
                signal,
                confirm: this.confirmAction,
                onTool: options.onTool,
              })
            rpc.listen(({ method, params }) => {
              if (method === "account/rateLimits/updated") {
                const changes = z.record(z.string(), z.unknown()).parse(params.rateLimits)
                for (const [field, value] of Object.entries(changes)) if (value != null) snapshot[field] = value
                const current = quota(snapshot, status.plan!)
                options.onRateLimit?.({
                  remaining: current.remaining,
                  resets: current.resets,
                  durations: current.durations,
                  identity: groupIdentity,
                })
                if (current.remaining?.includes(0)) {
                  this.active.get(key)?.abort(new Stop("quota", current.reason, exhaustedReset(current)))
                } else if (current.reason) {
                  this.active.get(key)?.abort(new Stop("policy", current.reason))
                }
              }
              if (params.threadId !== thread) return
              if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
                if (!redactor.push(params.delta))
                  this.active.get(key)?.abort(new Stop("failure", "응답이 너무 깁니다."))
              } else if (
                (method === "item/started" || method === "item/completed") &&
                params.item &&
                typeof params.item === "object"
              ) {
                const item = params.item as Record<string, unknown>
                const itemType = typeof item.type === "string" ? item.type : ""
                const itemStatus: "running" | "done" | "error" =
                  method === "item/started"
                    ? "running"
                    : item.status === "failed" || item.status === "declined" || item.error
                      ? "error"
                      : "done"
                if (itemType === "commandExecution" && typeof item.command === "string") {
                  options.onTool?.({
                    tool: "Bash",
                    summary: redact(item.command).slice(0, 120),
                    status: itemStatus,
                  })
                } else if (itemType === "fileChange" && Array.isArray(item.changes)) {
                  const paths = item.changes.flatMap((change) =>
                    [change?.path, change?.kind?.move_path].filter((p): p is string => typeof p === "string"),
                  )
                  if (typeof item.id === "string") {
                    if (method === "item/started") edits.set(item.id, paths)
                    else edits.delete(item.id)
                  }
                  options.onTool?.({
                    tool: "Edit",
                    summary: redact(paths.slice(0, 4).join(", ")) || "파일 변경",
                    status: itemStatus,
                  })
                } else if (itemType === "mcpToolCall") {
                  const server = typeof item.server === "string" ? item.server : "mcp"
                  if (options.browserMcp && server === "agentrick") return
                  const tool = typeof item.tool === "string" ? item.tool : "tool"
                  options.onTool?.({ tool: `MCP:${server}`, summary: tool, status: itemStatus })
                } else if (itemType === "webSearch") {
                  const q = typeof item.query === "string" ? item.query : "웹 검색"
                  options.onTool?.({ tool: "WebSearch", summary: redact(q).slice(0, 120), status: itemStatus })
                } else if (itemType === "collabAgentToolCall") {
                  options.onTool?.({
                    tool: "SubAgent",
                    summary: typeof item.tool === "string" ? item.tool : "협업 에이전트",
                    status: itemStatus,
                  })
                }
              } else if (method === "thread/tokenUsage/updated" && params.tokenUsage && typeof params.tokenUsage === "object") {
                const tu = params.tokenUsage as Record<string, unknown>
                const last =
                  tu.last && typeof tu.last === "object" ? (tu.last as Record<string, unknown>) : tu
                const input = typeof last.inputTokens === "number" ? last.inputTokens : undefined
                const cacheRead =
                  typeof last.cachedInputTokens === "number" ? last.cachedInputTokens : undefined
                const output = typeof last.outputTokens === "number" ? last.outputTokens : undefined
                const thinking =
                  typeof last.reasoningOutputTokens === "number" ? last.reasoningOutputTokens : undefined
                if (input != null || output != null) {
                  usage = {
                    ...(input != null ? { input } : {}),
                    ...(cacheRead != null ? { cacheRead } : {}),
                    ...(output != null ? { output } : {}),
                    ...(thinking != null ? { thinking } : {}),
                  }
                }
              }
            }, review)
            options.signal.throwIfAborted()
            const [completed] = await Promise.all([
              rpc.notice("turn/completed"),
              rpc.call("turn/start", {
                threadId: thread,
                ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
                ...(options.model?.trim() ? { model: options.model.trim() } : {}),
                ...(options.effort ? { effort: options.effort } : {}),
                input: [
                  { type: "text", text: clean(options.prompt), text_elements: [] },
                  ...(options.imagePaths ?? []).map((path) => ({ type: "localImage", path })),
                ],
                ...approval,
                sandboxPolicy,
              }),
            ])
            const turnInfo = completed.turn as { status?: string; error?: { message?: string } } | undefined
            if (completed.threadId !== thread || turnInfo?.status !== "completed") {
              const rawError = turnInfo?.error?.message || "Codex 응답이 중단되었습니다. 한도와 인증을 확인하세요."
              const kind = classifyProviderError(rawError)
              const resetAt =
                parseResetTime(rawError) ??
                (kind === "quota" ? exhaustedReset(status) : undefined)
              throw new Stop(kind, redact(rawError).slice(0, 500), resetAt)
            }
            const text = redactor.finish().trim()
            check(text, "응답 내용이 없습니다.")
            return { text, sessionId: thread, identity: groupIdentity, usage }
          },
          600000,
          options.signal,
          { turn: true, agentCapable: mode !== "chat", browser: options.browserMcp },
        )
      },
      listModels: (signal, accountId) => this.listModels(signal, accountId),
      close: () => this.close(),
    }
  }
  async listModels(signal: AbortSignal, accountId?: string): Promise<ModelOption[]> {
    if (accountId !== undefined) {
      check(
        /^[a-f0-9]{32}$/.test(accountId) && this.store.get("accounts", accountId).provider === "codex",
        "Codex 계정을 선택하세요.",
      )
    }
    const home = path.join(this.root, "codex", accountId ?? "_models_probe")
    const rpc = await this.create(home, signal, false)
    try {
      const models = new Map<string, ModelOption>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      const trimmed = (value: unknown) => typeof value === "string" ? value.trim() : ""
      while (true) {
        signal.throwIfAborted()
        const page = (await rpc.call("model/list", { cursor, includeHidden: false })) as {
          data: Record<string, unknown>[]
          nextCursor?: unknown
        }
        for (const item of page.data) {
          if (!item || item.hidden) continue
          const id = trimmed(item.model) || trimmed(item.id)
          if (!id || !MODEL_ID_PATTERN.test(id) || models.has(id)) continue
          const display = trimmed(item.displayName) || id
          models.set(id, item.isDefault === true ? { id, label: display + " (기본)", isDefault: true } : { id, label: display })
        }
        cursor = trimmed(page.nextCursor)
        if (!cursor || cursors.has(cursor)) break
        cursors.add(cursor)
      }
      return [...models.values()]
    } finally {
      await rpc.close().catch(() => {})
    }
  }
}

import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Stop, type NativeSession } from "../core/agents.ts"
import type { Engine, Job } from "../core/engine.ts"
import { readFile } from "../core/files.ts"
import type { Runtime } from "../core/runtime.ts"
import { uid, type CooldownRecord } from "../core/store.ts"
import { active } from "../shared/model.ts"
import {
  MODEL_ID_PATTERN,
  MODEL_PRESETS,
  browserRestriction,
  providers,
  type AccountAction,
  type AccountStatus,
  type AgentMode,
  type AutoSyncResult,
  type Browser,
  type CliInstallResult,
  type FailoverConfig,
  type InstallableProvider,
  type ModelOption,
  type Provider,
  type QuickConnectResult,
  type ReasoningEffort,
  type RemoteControlState,
  type RemoteProvider,
  type Subscription,
  type WebAccount,
  type WorkspaceCapabilities,
  type WorkspaceChanges,
} from "../shared/cloud.ts"
import { check, errorText } from "../shared/safety.ts"
import {
  discoverWorkspaceCapabilities,
  openNativeCliTerminal,
  RemoteControlManager,
} from "./capabilities.ts"
import {
  ClaudeCliAdapter,
  cliInstallSpec,
  CommandCodeCliAdapter,
  GeminiCliAdapter,
  installOfficialCli,
  SessionExpiredError,
  type CliInstallSpec,
  type ProviderAdapter,
  type ProviderTurnOptions,
} from "./cli.ts"
import { runBrowserTurn, type BrowserFactory } from "./browser.ts"
import type { Subscriptions } from "./codex.ts"
import {
  AGENT_RESEED_HISTORY_CAP,
  buildHandoffPrompt,
  classifyProviderError,
  DEFAULT_QUOTA_COOLDOWN_SEC,
  diffWorkspaceSnapshots,
  extractTranscript,
  formatResetClock,
  parseResetTime,
  readGitWorkspaceState,
  readWorkspaceChanges,
  RESEED_HISTORY_CAP,
  snapshotWorkspaceFiles,
  type FileSnapshot,
} from "./failover.ts"

import { sessionImagePath, type FeatureManager } from "./features.ts"
import { sendWebhookNotification } from "./remote_server.ts"
import type { AssistantManager } from "./assistant.ts"

const DIRECT_PROVIDERS = new Set<Provider>(["codex", "claude", "gemini", "command"])
const INSTALLABLE_PROVIDERS = new Set<InstallableProvider>(["claude", "gemini", "command"])
const AGENT_MODES = new Set<AgentMode>(["auto", "accept-edits", "plan", "full-auto", "chat"])
const EFFORT_LEVELS = new Set<ReasoningEffort>(["", "low", "medium", "high", "max"])

export interface RouterOptions {
  createBrowser?: BrowserFactory
  confirmAction?: ProviderTurnOptions["confirmAction"]
  claude?: ProviderAdapter
  gemini?: ProviderAdapter
  command?: ProviderAdapter
  codexAdapter?: ProviderAdapter
  codexBinary?: string
  defaultBrowser?: () => Browser
  retryDelayMs?: number
  confirmInstall?: (spec: CliInstallSpec) => Promise<boolean>
  installCli?: (provider: InstallableProvider, signal: AbortSignal) => Promise<CliInstallResult>
  onNotify?: (title: string, body: string) => void
  openUrl?: (url: string) => Promise<void>
}

export class ProviderRouter {
  private runtime: Runtime
  private codex: Subscriptions
  private adapters: Partial<Record<Provider, ProviderAdapter>>
  private features?: FeatureManager
  private assistant?: AssistantManager
  private active = new Map<string, AbortController>()
  private installing = new Map<InstallableProvider, AbortController>()
  private modelCache = new Map<string, { at: number; items: ModelOption[] }>()
  private remoteControl = new RemoteControlManager()
  private codexBinary?: string
  private createBrowser?: BrowserFactory
  private confirmAction?: ProviderTurnOptions["confirmAction"]
  private defaultBrowser: () => Browser
  private retryDelayMs: number
  private confirmInstall?: (spec: CliInstallSpec) => Promise<boolean>
  private runInstallCli: (provider: InstallableProvider, signal: AbortSignal) => Promise<CliInstallResult>
  private onNotify?: (title: string, body: string) => void

  constructor(runtime: Runtime, codex: Subscriptions, opts?: RouterOptions) {
    this.runtime = runtime
    this.codex = codex
    this.codexBinary = opts?.codexBinary
    this.createBrowser = opts?.createBrowser
    this.confirmAction = opts?.confirmAction
    this.adapters = {
      codex: opts?.codexAdapter ?? codex.asAdapter(),
      claude: opts?.claude ?? new ClaudeCliAdapter(runtime.store, runtime.data, { openUrl: opts?.openUrl }),
      gemini: opts?.gemini ?? new GeminiCliAdapter(runtime.store, runtime.data, { openUrl: opts?.openUrl }),
      command: opts?.command ?? new CommandCodeCliAdapter(runtime.store, runtime.data, { openUrl: opts?.openUrl }),
    }
    this.defaultBrowser = opts?.defaultBrowser ?? (() => "edge")
    this.retryDelayMs = opts?.retryDelayMs ?? 300
    this.confirmInstall = opts?.confirmInstall
    this.runInstallCli =
      opts?.installCli ?? ((provider, signal) => installOfficialCli(provider, { signal }))
    this.onNotify = opts?.onNotify
  }

  attachFeatures(features: FeatureManager) {
    this.features = features
  }

  attachAssistant(assistant: AssistantManager) {
    this.assistant = assistant
  }

  private notify(title: string, body: string) {
    if (this.getFailover().desktopNotifications === false) return
    try {
      this.onNotify?.(title, body)
    } catch {
      // Never break execution if desktop notification fails.
    }
  }

  private get store() {
    return this.runtime.store
  }

  getFailover(): FailoverConfig {
    return this.runtime.failoverConfig()
  }

  saveFailover(input: FailoverConfig): FailoverConfig {
    check(
      input &&
        typeof input === "object" &&
        typeof input.enabled === "boolean" &&
        typeof input.autoResume === "boolean" &&
        typeof input.includeFiles === "boolean" &&
        Array.isArray(input.order),
      "자동 전환 설정을 확인하세요.",
    )
    const valid = new Set(
      this.store
        .list("accounts")
        .filter((a) => DIRECT_PROVIDERS.has(a.provider))
        .map((a) => a.id),
    )
    const seen = new Set<string>()
    const order: string[] = []
    for (const id of input.order) {
      check(typeof id === "string" && valid.has(id) && !seen.has(id), "연동 계정 순서를 확인하세요.")
      seen.add(id)
      order.push(id)
    }
    const prev = this.getFailover()
    const agentMode: AgentMode =
      input.agentMode !== undefined ? input.agentMode : (prev.agentMode ?? "auto")
    check(AGENT_MODES.has(agentMode), "실행 모드를 확인하세요.")
    const effort: ReasoningEffort = input.effort !== undefined ? input.effort : (prev.effort ?? "")
    check(EFFORT_LEVELS.has(effort), "추론 강도를 확인하세요.")
    const webSearch = input.webSearch !== undefined ? Boolean(input.webSearch) : (prev.webSearch ?? true)
    const inheritHostConfig =
      input.inheritHostConfig !== undefined
        ? Boolean(input.inheritHostConfig)
        : (prev.inheritHostConfig ?? true)
    const autoDetectOnStart =
      input.autoDetectOnStart !== undefined
        ? Boolean(input.autoDetectOnStart)
        : (prev.autoDetectOnStart ?? true)
    const autoActivateFailover =
      input.autoActivateFailover !== undefined
        ? Boolean(input.autoActivateFailover)
        : (prev.autoActivateFailover ?? true)
    const autoRefreshQuota =
      input.autoRefreshQuota !== undefined
        ? Boolean(input.autoRefreshQuota)
        : (prev.autoRefreshQuota ?? true)
    const desktopNotifications =
      input.desktopNotifications !== undefined
        ? Boolean(input.desktopNotifications)
        : (prev.desktopNotifications ?? true)
    const defaultFolderWrite =
      input.defaultFolderWrite !== undefined
        ? Boolean(input.defaultFolderWrite)
        : (prev.defaultFolderWrite ?? true)
    const autoMemory =
      input.autoMemory !== undefined ? Boolean(input.autoMemory) : (prev.autoMemory ?? true)
    const autoCheckpoint =
      input.autoCheckpoint !== undefined ? Boolean(input.autoCheckpoint) : (prev.autoCheckpoint ?? true)
    const securityPolicy = input.securityPolicy !== undefined ? input.securityPolicy : prev.securityPolicy
    const webhook = input.webhook !== undefined ? input.webhook : prev.webhook

    const models: Partial<Record<Provider, string>> = {}
    const rawModels = input.models ?? prev.models ?? {}
    for (const key of DIRECT_PROVIDERS) {
      const value = rawModels[key]
      if (typeof value === "string" && value.trim()) {
        const trimmed = value.trim()
        check(MODEL_ID_PATTERN.test(trimmed), `${providers[key].name} 모델 이름을 확인하세요.`)
        models[key] = trimmed
      }
    }

    const config: FailoverConfig = {
      enabled: input.enabled,
      order,
      autoResume: input.autoResume,
      includeFiles: input.includeFiles,
      agentMode,
      effort,
      webSearch,
      browserTools: input.browserTools === undefined ? prev.browserTools : input.browserTools === true,
      inheritHostConfig,
      models,
      autoDetectOnStart,
      autoActivateFailover,
      autoRefreshQuota,
      desktopNotifications,
      defaultFolderWrite,
      autoMemory,
      autoCheckpoint,
      ...(securityPolicy ? { securityPolicy } : {}),
      ...(webhook ? { webhook } : {}),
    }
    this.store.put("failover", { id: "default", ...config })
    this.runtime.engine.syncAutoResume()
    return config
  }

  async listModels(provider: Provider, accountId?: string): Promise<ModelOption[]> {
    check(DIRECT_PROVIDERS.has(provider), "지원하지 않는 서비스입니다.")
    if (accountId) check(this.store.get("accounts", accountId).provider === provider, "AI 계정을 확인하세요.")
    const key = accountId ?? provider
    const cached = this.modelCache.get(key)
    const now = Date.now()
    if (cached && now - cached.at < 300_000) return cached.items

    const presets = MODEL_PRESETS[provider]
    let discovered: ModelOption[] = []
    const adapter = this.adapters[provider]
    if (adapter?.listModels) {
      discovered = await adapter.listModels(AbortSignal.timeout(provider === "codex" ? 20000 : 8000), accountId).catch(() => [])
    }

    // Do not reintroduce hidden models or cache an offline fallback after a failed probe.
    if (provider === "codex" && !discovered.length) return presets
    const merged: ModelOption[] = []
    const seen = new Set<string>()
    for (const item of provider === "codex" ? discovered : [...discovered, ...presets]) {
      if (!item.id || seen.has(item.id)) continue
      seen.add(item.id)
      merged.push(item)
    }
    this.modelCache.set(key, { at: now, items: merged })
    return merged
  }

  ensureLinked(accountId: string) {
    const account = this.store.find("accounts", accountId)
    if (!account || !DIRECT_PROVIDERS.has(account.provider)) return
    const current = this.getFailover()
    if (current.order.includes(accountId)) return
    this.store.put("failover", {
      id: "default",
      ...current,
      order: [...current.order, accountId],
    })
  }

  private activeCooldown(accountId: string, nowSec = Math.floor(Date.now() / 1000)): CooldownRecord | undefined {
    const record = this.store.find("cooldowns", accountId)
    if (!record) return undefined
    if (record.until <= nowSec) {
      this.store.remove("cooldowns", accountId)
      return undefined
    }
    return record
  }

  clearCooldown(accountId: string) {
    check(typeof accountId === "string" && /^[a-f0-9]{32}$/.test(accountId), "계정 ID를 확인하세요.")
    this.store.get("accounts", accountId)
    this.store.remove("cooldowns", accountId)
    const cached = this.store.find("quotas", accountId)
    if (cached) {
      const next: Subscription = { ...cached.status }
      delete next.cooldownUntil
      delete next.cooldownReason
      this.store.put("quotas", { ...cached, status: next, updatedAt: Date.now() / 1000 })
    }
  }

  private saveQuota(accountId: string, status: Subscription, identity?: string) {
    const nowSec = Math.floor(Date.now() / 1000)
    const prev = this.store.find("quotas", accountId)
    const resolvedIdentity = status.signedIn ? (identity || prev?.identity) : undefined
    if (prev?.identity !== resolvedIdentity) this.modelCache.delete(accountId)
    if (status.remaining?.includes(0)) {
      const resets = status.remaining.flatMap((n, i) => (n === 0 && status.resets?.[i] ? [status.resets[i]] : []))
      const until = resets.length ? Math.max(...resets) : nowSec + DEFAULT_QUOTA_COOLDOWN_SEC
      const account = this.store.find("accounts", accountId)
      if (account && until > nowSec) {
        this.store.put("cooldowns", {
          id: accountId,
          provider: account.provider,
          until,
          reason: status.reason || "구독 한도 소진",
          identity: resolvedIdentity,
          updatedAt: nowSec,
        })
      }
    } else if (status.signedIn && !status.reason) {
      // A fresh healthy check clears any stale cooldown if provider reports remaining quota.
      const existing = this.store.find("cooldowns", accountId)
      if (existing && (status.remaining?.every((n) => n > 0) || existing.until <= nowSec)) {
        this.store.remove("cooldowns", accountId)
      }
    }
    const cd = this.activeCooldown(accountId, nowSec)
    const merged: Subscription = {
      ...status,
      checkedAt: nowSec,
      ...(cd ? { cooldownUntil: cd.until, cooldownReason: cd.reason } : {}),
    }
    this.store.put("quotas", { id: accountId, status: merged, identity: resolvedIdentity, updatedAt: nowSec })
    return merged
  }

  async accountAction(id: string, action: AccountAction): Promise<Subscription> {
    check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id), "계정 ID를 확인하세요.")
    const account = this.store.get("accounts", id)
    check(DIRECT_PROVIDERS.has(account.provider), "이 서비스는 CLI 연동을 지원하지 않습니다.")
    check(
      ["login", "status", "logout", "confirm", "revoke", "cancel"].includes(action),
      "잘못된 계정 작업입니다.",
    )
    if (account.provider === "codex") {
      const result = await this.codex.account(id, action)
      if (action === "login" || action === "logout") this.modelCache.delete(id)
      if (action === "logout" || action === "revoke") this.store.remove("cooldowns", id)
      const saved = this.saveQuota(id, result, action === "logout" ? "" : this.codex.groupIdentity(id))
      if ((action === "login" || action === "confirm" || saved.confirmed) && saved.signedIn) {
        this.ensureLinked(id)
      }
      return saved
    }
    const adapter = this.adapters[account.provider]!
    if (action === "cancel") {
      this.active.get(id)?.abort(new Stop("cancelled", "사용자가 연결을 취소했습니다."))
      return { signedIn: false, confirmed: false, reason: "연결을 취소했습니다." }
    }
    check(!this.active.has(id), "이 계정에서 진행 중인 요청을 먼저 마치세요.")
    const controller = new AbortController()
    this.active.set(id, controller)
    try {
      if (action === "logout") {
        this.store.remove("cooldowns", id)
        const result = await adapter.logout(account, controller.signal)
        return this.saveQuota(id, result)
      }
      if (action === "revoke") {
        this.store.put("approvals", { id, identity: "" })
        const { identity, status } = await adapter.inspect(account, controller.signal)
        status.confirmed = false
        return this.saveQuota(id, status, identity)
      }
      const inspected =
        action === "login"
          ? await adapter.login(account, controller.signal)
          : await adapter.inspect(account, controller.signal)
      if (action === "confirm") {
        check(
          inspected.status.signedIn && !inspected.status.reason && inspected.identity,
          inspected.status.reason || "계정을 먼저 확인하세요.",
        )
        this.store.put("approvals", { id, identity: inspected.identity })
        inspected.status.confirmed = true
      }
      const saved = this.saveQuota(id, inspected.status, inspected.identity)
      if ((action === "login" || action === "confirm" || saved.confirmed) && saved.signedIn) {
        this.ensureLinked(id)
      }
      return saved
    } finally {
      this.active.delete(id)
    }
  }

  async detectAccounts(): Promise<WebAccount[]> {
    const added: WebAccount[] = []
    const existing = this.store.list("accounts")
    const browser = this.defaultBrowser()
    const signal = AbortSignal.timeout(12000)

    // 1. Auto-link any existing confirmed Codex accounts into failover order.
    for (const acc of existing) {
      if (acc.provider === "codex") {
        const hasApproval = this.store.list("approvals").some((a) => a.id === acc.id && a.identity)
        if (hasApproval) this.ensureLinked(acc.id)
      }
    }

    // 2. Detect host-installed Claude Code, Antigravity/Gemini, and Command Code local CLIs.
    for (const provider of ["claude", "gemini", "command"] as const) {
      const adapter = this.adapters[provider]
      if (!adapter?.detectHost) continue
      const detected = await adapter.detectHost(signal).catch(() => null)
      if (!detected || !detected.status.signedIn) continue
      const existingHost = existing.find((a) => a.provider === provider && a.hostCli)
      if (existingHost) {
        this.saveQuota(existingHost.id, detected.status, detected.identity)
        this.ensureLinked(existingHost.id)
        continue
      }
      const flavorTag = detected.status.cliFlavor === "agy" ? "Antigravity" : providers[provider].name
      const baseName = `${flavorTag} (로컬 CLI)`
      const nameTaken = existing.some((a) => a.provider === provider && a.name.toLowerCase() === baseName.toLowerCase())
      const name = nameTaken ? `${flavorTag} CLI ${existing.length + 1}` : baseName
      const account: WebAccount = { id: uid(), provider, name, browser, hostCli: true }
      this.store.put("accounts", account)
      this.saveQuota(account.id, detected.status, detected.identity)
      this.ensureLinked(account.id)
      added.push(account)
      existing.push(account)
    }

    return added
  }

  private maybeActivateAutoSwitch(sessionId?: string, allowNonEmpty = false): boolean {
    if (!sessionId || this.getFailover().autoActivateFailover === false) return false
    const session = this.store.find("sessions", sessionId)
    // Upgrade fresh/local or legacy external-web sessions (cloudAccount && !direct) into
    // in-app auto-switch once an eligible direct account is ready, while respecting an
    // explicitly pinned in-app direct account (session.cloudAccount && session.direct).
    if (!session || session.autoSwitch || (session.cloudAccount && session.direct)) return false
    if (this.store.runs(session.id).some((r) => active.has(r.state) || r.state === "attention")) return false
    if (!allowNonEmpty && this.store.latestSeq(session.id) > 0) return false
    const linked = new Set(this.getFailover().order)
    if (!linked.size) return false
    const nowSec = Math.floor(Date.now() / 1000)
    const hasEligible = [...linked].some((id) => {
      const cached = this.store.find("quotas", id)?.status
      return !!cached?.signedIn && cached.confirmed && !cached.reason && !this.activeCooldown(id, nowSec)
    })
    if (!hasEligible) return false
    const next = { ...session, autoSwitch: true }
    delete next.cloudAccount
    delete next.direct
    this.store.put("sessions", next)
    return true
  }

  async autoSync(sessionId?: string): Promise<AutoSyncResult> {
    const added = await this.detectAccounts()
    const pool = await this.poolStatus(true)
    const activatedSession = this.maybeActivateAutoSwitch(sessionId, false)
    return { added, pool, activatedSession }
  }

  async quickConnect(provider: Provider, sessionId?: string): Promise<QuickConnectResult> {
    check(DIRECT_PROVIDERS.has(provider), "지원하지 않는 서비스입니다.")
    const existing = this.store.list("accounts").filter((a) => a.provider === provider)
    let account = existing.find((a) => !this.store.find("quotas", a.id)?.status.signedIn)
    let created = false
    if (!account) {
      const base = providers[provider].name
      let idx = existing.length + 1
      let name = `${base} ${idx}`
      while (existing.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
        idx++
        name = `${base} ${idx}`
      }
      const needsHostCli =
        (provider === "claude" || provider === "gemini" || provider === "command") &&
        !existing.some((a) => a.hostCli)
      account = {
        id: uid(),
        provider,
        name,
        browser: this.defaultBrowser(),
        ...(needsHostCli ? { hostCli: true } : {}),
      }
      this.store.put("accounts", account)
      created = true
    }
    let status: Subscription
    if (provider !== "codex") {
      const probed = await this.accountAction(account.id, "status")
      if (probed.signedIn && !probed.reason) {
        this.ensureLinked(account.id)
        status = probed
      } else {
        status = await this.accountAction(account.id, "login")
      }
    } else {
      status = await this.accountAction(account.id, "login")
    }
    const activatedSession =
      status.signedIn && status.confirmed && !status.reason
        ? this.maybeActivateAutoSwitch(sessionId, true)
        : false
    return { account, status, created, activatedSession }
  }

  async confirmAllReady(sessionId?: string): Promise<{ confirmed: number; activatedSession: boolean }> {
    const pool = await this.poolStatus(false)
    let confirmed = 0
    for (const item of pool) {
      if (item.signedIn && !item.reason && !item.confirmed) {
        try {
          const next = await this.accountAction(item.accountId, "confirm")
          if (next.confirmed) confirmed++
        } catch {
          // Skip accounts that fail fresh billing verification.
        }
      }
    }
    const activatedSession = confirmed > 0 ? this.maybeActivateAutoSwitch(sessionId, true) : false
    return { confirmed, activatedSession }
  }

  async poolStatus(refresh = false): Promise<AccountStatus[]> {
    const accounts = this.store.list("accounts").filter((a) => DIRECT_PROVIDERS.has(a.provider))
    const byId = new Map(accounts.map((a) => [a.id, a]))
    const config = this.getFailover()
    const ordered: WebAccount[] = [
      ...config.order.map((id) => byId.get(id)).filter((a): a is WebAccount => !!a),
      ...accounts.filter((a) => !config.order.includes(a.id)),
    ]
    if (refresh) {
      await Promise.allSettled(
        ordered.map(async (account) => {
          if (this.active.has(account.id)) return
          const adapter = this.adapters[account.provider]
          if (!adapter) return
          try {
            const { identity, status } = await adapter.inspect(account, AbortSignal.timeout(12000))
            this.saveQuota(account.id, status, identity)
          } catch {
            // Preserve last known status on transient probe error.
          }
        }),
      )
    }
    const nowSec = Math.floor(Date.now() / 1000)
    return ordered.map((account) => {
      const cached = this.store.find("quotas", account.id)
      const cd = this.activeCooldown(account.id, nowSec)
      const base: Subscription = cached?.status ?? {
        signedIn: false,
        confirmed: false,
        reason: "연결 상태를 확인하세요.",
      }
      const status: Subscription = {
        ...base,
        cooldownUntil: cd?.until,
        cooldownReason: cd?.reason,
      }
      if (!cd) {
        delete status.cooldownUntil
        delete status.cooldownReason
      }
      const eligible = status.signedIn && status.confirmed && !status.reason && !cd
      return {
        ...status,
        accountId: account.id,
        provider: account.provider,
        name: account.name,
        eligible,
      }
    })
  }

  workspaceCapabilities(sessionId: string): WorkspaceCapabilities {
    const session = this.store.find("sessions", sessionId)
    const folder = session ? this.store.find("resources", session.resource) : undefined
    return discoverWorkspaceCapabilities(folder?.root, this.remoteControl.allStates(), { codexBinary: this.codexBinary })
  }

  async workspaceChanges(sessionId: string): Promise<WorkspaceChanges> {
    const session = this.store.find("sessions", sessionId)
    const folder = session ? this.store.find("resources", session.resource) : undefined
    if (!folder) return { isGit: false, files: [] }
    return readWorkspaceChanges(folder.root)
  }

  async remoteControlAction(
    provider: RemoteProvider,
    action: "start" | "stop" | "status",
    sessionId: string,
  ): Promise<RemoteControlState> {
    check(provider === "claude" || provider === "gemini", "원격 제어를 지원하지 않는 서비스입니다.")
    if (action === "status") return this.remoteControl.status(provider)
    if (action === "stop") return this.remoteControl.stop(provider)
    const session = this.store.get("sessions", sessionId)
    const folder = this.store.get("resources", session.resource)
    return this.remoteControl.start(provider, folder.root)
  }

  openCliTerminal(sessionId: string, accountId?: string): string {
    const session = this.store.get("sessions", sessionId)
    const folder = this.store.get("resources", session.resource)
    const config = this.getFailover()
    const targetId = accountId || session.activeAccount || session.cloudAccount || config.order[0]
    check(targetId, "연결된 계정이 없습니다. 먼저 계정을 등록하세요.")
    const account = this.store.get("accounts", targetId)
    check(DIRECT_PROVIDERS.has(account.provider), "이 서비스는 로컬 CLI 터미널을 지원하지 않습니다.")
    let nativeSessionId: string | undefined
    for (const past of this.store.runs(sessionId)) {
      const bound = past.steps.message?.cursor?.sessions?.[account.id]?.id
      if (bound) {
        nativeSessionId = bound
        break
      }
      if (past.subscription === account.id && past.steps.message?.cursor?.thread) {
        nativeSessionId = past.steps.message.cursor.thread
        break
      }
    }
    return openNativeCliTerminal(account.provider, folder.root, nativeSessionId, {
      codexBinary: this.codexBinary,
      codexHome: account.provider === "codex" ? path.join(this.runtime.data, "codex", account.id) : undefined,
    })
  }

  async installCli(provider: InstallableProvider): Promise<CliInstallResult> {
    check(INSTALLABLE_PROVIDERS.has(provider), "설치를 지원하지 않는 CLI입니다.")
    check(!this.installing.has(provider), "이미 해당 CLI 설치가 진행 중입니다.")
    const spec = cliInstallSpec(provider)
    if (this.confirmInstall) {
      const ok = await this.confirmInstall(spec)
      if (!ok) {
        return {
          provider,
          installed: false,
          canceled: true,
          command: spec.displayCommand,
          message: "공식 CLI 설치를 취소했습니다.",
        }
      }
    }
    const controller = new AbortController()
    this.installing.set(provider, controller)
    try {
      const result = await this.runInstallCli(provider, controller.signal)
      if (result.installed) {
        const existing = this.store.list("accounts").filter((a) => a.provider === provider)
        for (const account of existing) {
          await this.accountAction(account.id, "status").catch(() => {})
        }
      }
      return result
    } finally {
      this.installing.delete(provider)
    }
  }

  buildWebHandoff(sessionId: string): string {
    const events = this.store.transcript(sessionId, 0, 80)
    const turns = extractTranscript(events)
    const lastUser = [...turns].reverse().find((t) => t.role === "user")
    const runs = this.store.runs(sessionId)
    const waiting = runs.find((r) => r.state === "waiting" || r.state === "failed")
    const currentPrompt = waiting?.prompt ?? lastUser?.text ?? "이전 대화를 이어서 진행해 주세요."
    const prior = waiting
      ? turns.filter((t) => t.seq < (events.find((e) => e.run === waiting.id)?.seq ?? Infinity))
      : turns
    return buildHandoffPrompt({
      mode: "reseed",
      prompt: currentPrompt,
      transcript: prior,
      partial: waiting?.steps.message?.cursor?.partial,
    }).text
  }

  close() {
    for (const controller of this.active.values()) controller.abort(new Stop("paused", "앱 종료"))
    for (const controller of this.installing.values()) controller.abort(new Stop("paused", "앱 종료"))
    this.remoteControl.close()
    this.codex.close()
  }

  private readWorkspaceFiles(job: Job): FileSnapshot[] {
    if (!job.files.length) return []
    const folder = job.resources.session
    if (!folder) return []
    const snapshots: FileSnapshot[] = []
    for (const file of job.files) {
      try {
        const content = readFile(folder, file, true)
        if (content != null) snapshots.push({ path: file, content })
      } catch {
        // Never leak unreadable or protected files.
      }
    }
    return snapshots
  }

  direct: NonNullable<Engine["direct"]> = async (job, signal, save, event) => {
    const config = this.getFailover()
    let accounts: WebAccount[]
    if (!job.autoSwitch && job.subscription) {
      const pinned = this.store.find("accounts", job.subscription)
      check(pinned && DIRECT_PROVIDERS.has(pinned.provider), "선택한 AI 계정을 확인하세요.")
      const fallbacks = config.enabled
        ? config.order
            .filter((id) => id !== pinned.id)
            .map((id) => this.store.find("accounts", id))
            .filter((a): a is WebAccount => !!a && DIRECT_PROVIDERS.has(a.provider))
        : []
      accounts = [pinned, ...fallbacks]
    } else {
      accounts = config.order
        .map((id) => this.store.find("accounts", id))
        .filter((a): a is WebAccount => !!a && DIRECT_PROVIDERS.has(a.provider))
      check(accounts.length > 0, "자동 전환에 연동된 계정이 없습니다. 계정 및 클라우드에서 계정을 연결하세요.")
    }

    const folder = job.resources.session
    const workspaceRoot = folder?.root
    const requestedMode: AgentMode = config.agentMode ?? "auto"
    const strictSandbox = config.securityPolicy?.sandboxMode === "strict"
    const clampedMode: AgentMode = strictSandbox && requestedMode === "full-auto" ? "auto" : requestedMode
    const effectiveMode: AgentMode =
      folder && !folder.write && (clampedMode === "auto" || clampedMode === "accept-edits" || clampedMode === "full-auto")
        ? "plan"
        : clampedMode
    const isAgentMode = effectiveMode !== "chat"
    const explicitBrowser = /^\/browser(?:\s|$)/i.test(job.prompt ?? "")
    const browserBlock = browserRestriction(config)
    if (explicitBrowser && (browserBlock || !this.createBrowser)) {
      throw new Stop("policy", browserBlock || "브라우저는 데스크톱 앱에서 사용할 수 있습니다.")
    }
    const browser = !browserBlock && (explicitBrowser || config.browserTools !== false) ? this.createBrowser : undefined
    const requestText = explicitBrowser
      ? "Agentrick 브라우저 도구로 확인해 주세요.\n" + job.prompt!.replace(/^\/browser\s*/i, "")
      : job.prompt ?? ""
    const allowWebSearch =
      config.securityPolicy?.networkAccess === "deny" ? false : config.webSearch

    const cursor = job.steps.message.cursor
    cursor.sessions ??= {}
    const exhaustedGroups = new Set<string>()
    const exhaustedResets: number[] = []
    const diagnostics: string[] = []
    const nowSec = Math.floor(Date.now() / 1000)

    const previousAccount = cursor.activeAccount ? this.store.find("accounts", cursor.activeAccount) : undefined
    let lastFailedLabel = ""
    let partialText = cursor.partial ?? ""

    const sessionRecord = this.store.find("sessions", job.session)
    const compactedAfter = sessionRecord?.compactedBeforeSeq ?? 0
    const fullTranscript = extractTranscript(this.store.transcript(job.session, compactedAfter, 80), job.id)
    const workspaceFiles = this.readWorkspaceFiles(job)
    let gitStateCache: string | undefined
    const getGitState = async () => {
      if (!isAgentMode || !workspaceRoot) return ""
      if (gitStateCache === undefined) gitStateCache = await readGitWorkspaceState(workspaceRoot)
      return gitStateCache
    }
    const beforeSnap =
      isAgentMode && workspaceRoot && folder?.write ? await snapshotWorkspaceFiles(workspaceRoot) : null

    if (this.features && isAgentMode && folder?.write && config.autoCheckpoint !== false) {
      const cp = this.features.captureCheckpoint(job.session, job.prompt || "작업 스냅샷", job.id)
      if (cp) {
        event("checkpoint", {
          checkpointId: cp.id,
          label: cp.label,
          fileCount: cp.files.length,
        })
      }
    }

    if (this.features && workspaceRoot) {
      const beforeHooks = await this.features.runHooks("before_send", workspaceRoot, {
        AGENTRICK_SESSION: job.session,
      })
      for (const hr of beforeHooks) {
        event("hook", { ...hr })
      }
    }

    const images = job.attachments?.map((image) => ({
      name: image.name,
      path: sessionImagePath(this.runtime.data, job.session, image),
    }))
    const attachmentNote =
      images?.length
        ? `\n\n[첨부 이미지 — 직접 읽고 참고하세요]\n${images.map((a) => `- ${a.name}: ${a.path}`).join("\n")}`
        : ""
    const promptWithAttachments = requestText + attachmentNote
    const memoryContext = [
      this.features ? this.features.formatMemoriesContext(folder?.id) : "",
      config.autoMemory !== false && this.assistant ? this.assistant.formatVaultContext() : "",
    ]
      .filter(Boolean)
      .join("\n\n")
    const compactedPrefix = sessionRecord?.compactedSummary
      ? `<compacted_history>\n${sessionRecord.compactedSummary}\n</compacted_history>\n\n`
      : ""

    for (const account of accounts) {
      signal.throwIfAborted()
      const label = `${providers[account.provider].name} · ${account.name}`
      const cd = this.activeCooldown(account.id, nowSec)
      if (cd) {
        exhaustedResets.push(cd.until)
        if (cd.identity) exhaustedGroups.add(cd.identity)
        event("profile_skip", {
          profile: account.provider,
          accountId: account.id,
          accountName: account.name,
          reason: cd.reason,
          resetsAt: cd.until,
        })
        if (!lastFailedLabel) lastFailedLabel = label
        continue
      }

      const cached = this.store.find("quotas", account.id)
      if (cached?.identity && exhaustedGroups.has(cached.identity)) {
        event("profile_skip", {
          profile: account.provider,
          accountId: account.id,
          accountName: account.name,
          group: cached.identity,
          reason: "동일한 계정의 사용 한도가 이미 소진되었습니다.",
        })
        continue
      }

      const adapter = this.adapters[account.provider]
      if (!adapter) continue

      let savedSession: NativeSession | undefined = cursor.sessions[account.id]
      const switchingFromOther =
        !!lastFailedLabel || (!!previousAccount && previousAccount.id !== account.id)

      const maxTempRetries = 1
      let reseededAfterExpiry = false

      for (let retry = 0; retry <= maxTempRetries; retry++) {
        signal.throwIfAborted()
        const useNativeResume = !!savedSession?.id && !partialText && !reseededAfterExpiry
        const deltaTurns = useNativeResume
          ? fullTranscript.filter((t) => t.seq > (savedSession!.lastSeq ?? 0))
          : []
        // Zero-overhead 1:1 parity: normal Turn 0 or same-provider native resume sends raw prompt verbatim.
        const mode: "direct" | "delta" | "reseed" = useNativeResume
          ? deltaTurns.length > 0 || workspaceFiles.length > 0
            ? "delta"
            : "direct"
          : fullTranscript.length > 0 || !!partialText || workspaceFiles.length > 0
            ? "reseed"
            : "direct"

        // Only inspect git state when actually switching providers so normal turns incur 0 overhead.
        const workspaceState =
          mode !== "direct" && (switchingFromOther || reseededAfterExpiry || !!partialText)
            ? await getGitState()
            : ""

        const handoff = buildHandoffPrompt({
          mode,
          prompt: account.provider === "codex" ? requestText : promptWithAttachments,
          transcript: mode === "delta" ? deltaTurns : fullTranscript,
          partial: partialText || undefined,
          fromLabel:
            lastFailedLabel ||
            (previousAccount && previousAccount.id !== account.id
              ? `${providers[previousAccount.provider].name} · ${previousAccount.name}`
              : undefined),
          toLabel: label,
          files: workspaceFiles,
          workspaceState,
          cap: isAgentMode ? AGENT_RESEED_HISTORY_CAP : RESEED_HISTORY_CAP,
        })

        // Keep 0-overhead 1:1 parity on normal follow-up turns; inject cross-AI memory & compacted prefix only on fresh/reseed turns when present.
        const shouldAttachMemory =
          !!memoryContext && (mode === "reseed" || switchingFromOther || fullTranscript.length === 0)
        const shouldAttachCompacted = !!compactedPrefix && (mode === "reseed" || !useNativeResume)
        const finalPrompt =
          (shouldAttachMemory ? `${memoryContext}\n\n` : "") +
          (shouldAttachCompacted ? compactedPrefix : "") +
          handoff.text

        const fromLabel =
          lastFailedLabel ||
          (previousAccount && previousAccount.id !== account.id
            ? `${providers[previousAccount.provider].name} · ${previousAccount.name}`
            : "")

        if (retry === 0 && (switchingFromOther || reseededAfterExpiry) && (mode === "reseed" || mode === "delta")) {
          event("handoff", {
            profile: account.provider,
            accountId: account.id,
            accountName: account.name,
            from: fromLabel,
            to: label,
            mode,
            historyChars: handoff.historyChars,
            overheadChars: handoff.overheadChars,
            truncated: handoff.truncated,
            includedFiles: handoff.includedFiles,
            hasPartial: !!partialText,
            hasGitState: !!workspaceState,
          })
        }
        if (retry === 0 && fromLabel && fromLabel !== label && (switchingFromOther || !!lastFailedLabel)) {
          this.notify(
            "Agentrick · AI 계정 자동 전환",
            `${fromLabel} → ${label}로 자동 전환해 작업을 계속합니다.`,
          )
          if (config.webhook?.notifyOnFailover) {
            void sendWebhookNotification(
              config.webhook,
              "Agentrick · AI 자동 전환",
              `${fromLabel} → ${label}로 작업을 자동 인계했습니다.`,
            ).catch(() => {})
          }
          if (this.features && workspaceRoot) {
            const failHooks = await this.features.runHooks("on_failover", workspaceRoot, {
              AGENTRICK_FROM: fromLabel,
              AGENTRICK_TO: label,
            })
            for (const hr of failHooks) event("hook", { ...hr })
          }
        }

        const sessionModel = this.store.find("sessions", job.session)?.models?.[account.provider]
        const selectedModel = sessionModel || config.models?.[account.provider]
        const attemptId = uid()
        let streamedThisAttempt = ""
        event("profile", {
          attempt: attemptId,
          profile: account.provider,
          accountId: account.id,
          accountName: account.name,
          ...(selectedModel ? { model: selectedModel } : {}),
          retry,
          agentMode: effectiveMode,
          state: "running",
        })

        try {
          const turn: ProviderTurnOptions = {
            account,
            prompt: finalPrompt,
            imagePaths: account.provider === "codex" ? images?.map((image) => image.path) : undefined,
            cwd: isAgentMode ? workspaceRoot : undefined,
            confirmAction: this.confirmAction,
            agentMode: effectiveMode,
            effort: config.effort,
            model: selectedModel,
            webSearch: allowWebSearch,
            securityPolicy: config.securityPolicy,
            inheritHostConfig: config.inheritHostConfig,
            sessionId: useNativeResume ? savedSession!.id : undefined,
            expectedIdentity: useNativeResume ? savedSession!.identity : undefined,
            signal,
            onDelta: (chunk) => {
              streamedThisAttempt += chunk
              event("stream", {
                profile: account.provider,
                accountId: account.id,
                accountName: account.name,
                ...(selectedModel ? { model: selectedModel } : {}),
                attempt: attemptId,
                text: chunk,
              })
            },
            onTool: (toolEvent) => {
              event("agent_tool", {
                profile: account.provider,
                accountId: account.id,
                accountName: account.name,
                attempt: attemptId,
                tool: toolEvent.tool,
                summary: toolEvent.summary,
                status: toolEvent.status,
                ...(toolEvent.preview ? { preview: toolEvent.preview } : {}),
              })
            },
            onSession: (sessionId, identity) => {
              cursor.sessions![account.id] = {
                id: sessionId,
                identity: identity ?? cursor.sessions![account.id]?.identity,
                lastSeq: cursor.sessions![account.id]?.lastSeq,
              }
              save()
            },
            onRateLimit: (update) => {
              const existing = this.store.find("quotas", account.id)
              const base: Subscription = existing?.status ?? {
                signedIn: true,
                confirmed: true,
                reason: "",
              }
              this.saveQuota(
                account.id,
                {
                  ...base,
                  ...(update.remaining ? { remaining: update.remaining } : {}),
                  ...(update.resets ? { resets: update.resets } : {}),
                  ...(update.durations ? { durations: update.durations } : {}),
                },
                update.identity ?? existing?.identity,
              )
            },
          }
          const result = browser
            ? await runBrowserTurn(adapter, turn, browser)
            : await adapter.turn(turn)

          // Success! Clear stale cooldown, persist native session, usage telemetry & active account.
          this.store.remove("cooldowns", account.id)
          const nextSeq = this.store.latestSeq(job.session) + 1
          const resolvedSessionId = result.sessionId ?? (useNativeResume ? savedSession?.id : undefined)
          if (resolvedSessionId) {
            cursor.sessions[account.id] = {
              id: resolvedSessionId,
              identity: result.identity ?? savedSession?.identity,
              lastSeq: nextSeq,
            }
          }
          cursor.activeAccount = account.id
          delete cursor.partial
          job.activeAccount = account.id
          job.activeProvider = account.provider
          job.usage = {
            ...(result.usage ?? {}),
            overheadChars: handoff.overheadChars,
          }
          save()

          const session = this.store.find("sessions", job.session)
          if (session && session.activeAccount !== account.id) {
            session.activeAccount = account.id
            this.store.put("sessions", session)
          }

          let editedFilesCount = 0
          if (beforeSnap && workspaceRoot) {
            const changes = await diffWorkspaceSnapshots(workspaceRoot, beforeSnap)
            editedFilesCount = changes.length
            for (const change of changes) {
              event("file", {
                path: change.path,
                change: change.change,
                diff: change.diff,
                profile: account.provider,
                accountId: account.id,
                accountName: account.name,
              })
            }
          }

          if (this.features && workspaceRoot) {
            if (editedFilesCount > 0) {
              const editHooks = await this.features.runHooks("after_edit", workspaceRoot, {
                AGENTRICK_SESSION: job.session,
                AGENTRICK_PROVIDER: account.provider,
              })
              for (const hr of editHooks) event("hook", { ...hr })
            }
            const turnHooks = await this.features.runHooks("after_turn", workspaceRoot, {
              AGENTRICK_SESSION: job.session,
              AGENTRICK_PROVIDER: account.provider,
            })
            for (const hr of turnHooks) event("hook", { ...hr })
          }

          if (config.webhook?.notifyOnComplete) {
            void sendWebhookNotification(
              config.webhook,
              `Agentrick · ${providers[account.provider].name} 작업 완료`,
              `${(job.prompt || "").slice(0, 120)}${editedFilesCount > 0 ? `\n변경 파일 ${editedFilesCount}개` : ""}`,
            ).catch(() => {})
          }

          event("profile", {
            attempt: attemptId,
            profile: account.provider,
            accountId: account.id,
            accountName: account.name,
            retry,
            state: "complete",
          })
          return result.text
        } catch (err) {
          if (signal.aborted) throw signal.reason ?? err
          if (err instanceof Stop && err.state === "policy") throw err
          if (err instanceof SessionExpiredError && !reseededAfterExpiry) {
            delete cursor.sessions[account.id]
            savedSession = undefined
            reseededAfterExpiry = true
            save()
            retry--
            continue
          }
          const msg = errorText(err)
          const status = err instanceof Stop ? err.state : classifyProviderError(msg)
          if (status === "cancelled" || status === "paused") throw err

          if (status === "quota") {
            const resetAt =
              (err instanceof Stop && err.resumeAt) ||
              parseResetTime(msg) ||
              Math.floor(Date.now() / 1000) + DEFAULT_QUOTA_COOLDOWN_SEC
            const identity = cursor.sessions[account.id]?.identity ?? this.store.find("quotas", account.id)?.identity
            if (streamedThisAttempt.trim()) {
              partialText = partialText ? `${partialText}\n${streamedThisAttempt.trim()}` : streamedThisAttempt.trim()
              cursor.partial = partialText
            }
            this.store.put("cooldowns", {
              id: account.id,
              provider: account.provider,
              until: resetAt,
              reason: msg,
              identity,
              updatedAt: Math.floor(Date.now() / 1000),
            })
            const prevQuota = this.store.find("quotas", account.id)
            if (prevQuota) {
              this.store.put("quotas", {
                ...prevQuota,
                status: { ...prevQuota.status, cooldownUntil: resetAt, cooldownReason: msg },
                updatedAt: Math.floor(Date.now() / 1000),
              })
            }
            exhaustedResets.push(resetAt)
            exhaustedGroups.add(account.id)
            if (identity) exhaustedGroups.add(identity)
            cursor.groups = [...exhaustedGroups]
            save()
            lastFailedLabel = label
            event("profile", {
              attempt: attemptId,
              profile: account.provider,
              accountId: account.id,
              accountName: account.name,
              retry,
              state: "quota",
              message: msg,
              resetsAt: resetAt,
            })
            break
          }

          event("profile", {
            attempt: attemptId,
            profile: account.provider,
            accountId: account.id,
            accountName: account.name,
            retry,
            state: status,
            message: msg,
          })

          if (status === "temporary" && retry < maxTempRetries) {
            await sleep(this.retryDelayMs, undefined, { signal }).catch((e) => {
              throw signal.reason ?? e
            })
            continue
          }

          diagnostics.push(`${label}: ${msg}`)
          if (streamedThisAttempt.trim()) {
            partialText = partialText ? `${partialText}\n${streamedThisAttempt.trim()}` : streamedThisAttempt.trim()
            cursor.partial = partialText
            save()
          }
          if (!lastFailedLabel) lastFailedLabel = label
          break
        }
      }
    }

    if (exhaustedResets.length > 0) {
      const earliestReset = Math.min(...exhaustedResets)
      const resetLabel = formatResetClock(earliestReset)
      this.notify(
        "Agentrick · 모든 계정 한도 소진",
        `가장 빠른 갱신 시각(${resetLabel})에 자동으로 작업을 재개합니다.`,
      )
      throw new Stop(
        "waiting",
        `연동된 모든 AI 계정의 사용량이 소진되었습니다. 가장 빠른 갱신 시각(${resetLabel})에 자동으로 재개합니다.`,
        earliestReset,
      )
    }
    throw new Stop(
      "authentication",
      diagnostics.join(" / ") || "사용 가능한 연동 계정이 없습니다. 계정 및 클라우드에서 로그인과 확인을 완료하세요.",
    )
  }
}

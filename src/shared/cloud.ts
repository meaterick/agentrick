import { check, clean } from "./safety.ts"

export const providers = {
  claude: {
    name: "Claude Code",
    service: "Claude Code on the web",
    login: "https://claude.ai/code",
    usage: "https://claude.ai/settings/usage",
    docs: "https://code.claude.com/docs/en/claude-code-on-the-web",
    steps: "Claude 계정으로 로그인하고 GitHub 저장소와 Cloud 환경을 선택하세요.",
    billing: "Settings → Usage에서 Usage credits를 끄세요. 조직 계정은 관리자 정책도 확인하세요.",
    cloud: true,
  },
  codex: {
    name: "Codex",
    service: "Codex Cloud",
    login: "https://chatgpt.com/codex/",
    usage: "https://chatgpt.com/codex/settings/usage",
    docs: "https://developers.openai.com/codex/cloud",
    steps: "ChatGPT 계정으로 로그인하고 작업 위치에서 Cloud와 사용할 환경을 선택하세요.",
    billing:
      "잔여 크레딧이 있으면 한도 초과 시 자동으로 사용될 수 있습니다. 포함량만 사용 가능한지 확인하세요.",
    cloud: true,
  },
  gemini: {
    name: "Gemini",
    service: "Antigravity Remote Agents",
    login: "https://antigravity.google.com/",
    usage: "https://antigravity.google/docs/plans/",
    docs: "https://antigravity.google/docs/remote-agents/",
    steps:
      "Google AI Pro 또는 Ultra 계정으로 로그인하고 Remote Conversations에서 프로젝트와 Gemini 모델을 선택하세요.",
    billing: "Antigravity 앱의 Settings → Models에서 Enable AI credit overages를 끄세요.",
    cloud: true,
  },
  command: {
    name: "Command Code",
    service: "Command Code · DeepSeek",
    login: "https://commandcode.ai/signin",
    usage: "https://commandcode.ai/settings/usage",
    docs: "https://commandcode.ai/docs/cloud",
    steps:
      "Command Code 계정으로 로그인해 요금제와 사용량을 확인하세요. DeepSeek는 서비스에서 선택하는 모델입니다.",
    billing:
      "Cloud 베타는 모델 사용량 외에 실행 시간당 $0.10를 차감합니다. 구독 한도를 넘으면 추가 크레딧도 쓸 수 있어 클라우드 실행을 차단했습니다.",
    cloud: false,
  },
} as const

export type Provider = keyof typeof providers
export interface ModelOption {
  id: string
  label: string
  isDefault?: boolean
}
// Codex uses these only until the account's model/list is available.
export const MODEL_PRESETS: Record<Provider, ModelOption[]> = {
  claude: [
    { id: "opus", label: "Opus (최신)" },
    { id: "sonnet", label: "Sonnet (균형)" },
    { id: "haiku", label: "Haiku (빠름)" },
    { id: "fable", label: "Fable (심층 추론)" },
    { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  ],
  codex: [
    { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
    { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6.1-sol", label: "GPT-6.1-Sol" },
    { id: "gpt-6-astra", label: "GPT-6-Astra" },
    { id: "gpt-6-sol", label: "GPT-6-Sol" },
    { id: "gpt-6-luna", label: "GPT-6-Luna" },
    { id: "gpt-5.6-sol", label: "GPT-5.6-Sol" },
    { id: "gpt-5.5", label: "GPT-5.5" },
  ],
  gemini: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "gemini-carbon", label: "Gemini Carbon" },
    { id: "gemini-helium", label: "Gemini Helium (빠름)" },
    { id: "Orchestrator (Neon)", label: "Orchestrator (Neon)" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  ],
  command: [
    { id: "deepseek-v3", label: "DeepSeek V3" },
    { id: "deepseek-r1", label: "DeepSeek R1" },
    { id: "qwen3-coder", label: "Qwen3 Coder" },
  ],
}
// Allow standard model IDs plus Antigravity preset names like "Orchestrator (Neon)", while blocking shell/control chars.
export const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/ ()-]{0,119}$/
export const browserNames = {
  default: "현재 사용 중인 기본 브라우저",
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
  chromium: "Chromium",
} as const
export type Browser = keyof typeof browserNames
export interface WebAccount {
  id: string
  provider: Provider
  name: string
  browser: Browser
  isolatedBrowser?: boolean
  hostCli?: boolean
}
export type AccountPage = "login" | "usage" | "docs"
export type AgentMode = "auto" | "accept-edits" | "plan" | "full-auto" | "chat"
export type ReasoningEffort = "" | "low" | "medium" | "high" | "max"
export type RemoteProvider = "claude" | "gemini"
export type InstallableProvider = "claude" | "gemini" | "command"
export interface CliInstallResult {
  provider: InstallableProvider
  installed: boolean
  canceled?: boolean
  binary?: string
  flavor?: string
  command: string
  message: string
}
export interface TokenUsage {
  input?: number
  cacheRead?: number
  output?: number
  thinking?: number
  costUsd?: number
  overheadChars?: number
}
export interface Subscription {
  signedIn: boolean
  plan?: string
  label?: string
  remaining?: number[]
  resets?: number[]
  durations?: (number | null)[]
  cooldownUntil?: number
  cooldownReason?: string
  checkedAt?: number
  cliInstalled?: boolean
  cliSource?: "bundled" | "system"
  cliFlavor?: string
  authMethod?: string
  reason: string
  confirmed: boolean
}
export interface FailoverConfig {
  enabled: boolean
  order: string[]
  autoResume: boolean
  includeFiles: boolean
  agentMode?: AgentMode
  effort?: ReasoningEffort
  webSearch?: boolean
  browserTools?: boolean
  inheritHostConfig?: boolean
  models?: Partial<Record<Provider, string>>
  autoDetectOnStart?: boolean
  autoActivateFailover?: boolean
  autoRefreshQuota?: boolean
  desktopNotifications?: boolean
  defaultFolderWrite?: boolean
  autoMemory?: boolean
  autoCheckpoint?: boolean
  securityPolicy?: import("./features.ts").SecurityPolicy
  webhook?: import("./features.ts").WebhookConfig
}
export interface QuickConnectResult {
  account: WebAccount
  status: Subscription
  created: boolean
  activatedSession?: boolean
}
export function browserRestriction(config: Pick<FailoverConfig, "agentMode" | "securityPolicy">) {
  if (config.agentMode === "chat") return "텍스트 대화에서는 브라우저를 사용할 수 없습니다."
  if (config.securityPolicy?.networkAccess === "deny") return "보안 설정에서 인터넷 접근이 차단되어 있습니다."
  return ""
}
export interface AutoSyncResult {
  added: WebAccount[]
  pool: AccountStatus[]
  activatedSession: boolean
}
export interface AccountStatus extends Subscription {
  accountId: string
  provider: Provider
  name: string
  eligible: boolean
}
export interface RemoteControlState {
  provider: RemoteProvider
  running: boolean
  url?: string
  message?: string
}
export interface WorkspaceFileChange {
  path: string
  status: "added" | "modified" | "deleted"
  diff: string
}
export interface WorkspaceChanges {
  isGit: boolean
  branch?: string
  files: WorkspaceFileChange[]
}
export interface WorkspaceCapabilities {
  instructions: string[]
  mcpServers: { name: string; source: string }[]
  clis: Record<Provider, { installed: boolean; flavor?: string; features: string[] }>
  remoteControl: Record<RemoteProvider, RemoteControlState>
}
export type AccountAction = "status" | "login" | "logout" | "confirm" | "revoke" | "cancel"
export const cloudHandoffOrder = ["claude", "codex", "gemini", "command"] as const

export interface CloudOperations {
  subscription: (id: string, action: AccountAction) => Subscription
  cli_account: (id: string, action: AccountAction) => Subscription
  codex_submit: (
    session: string,
    account: string,
    environment: string,
    branch: string,
    prompt: string,
    order?: Provider[],
  ) => void
  codex_status: (session: string, account: string) => string
  browsers: () => Browser[]
  new_account: (
    provider: Provider,
    name: string,
    browser: Browser,
    isolatedBrowser?: boolean,
  ) => WebAccount
  delete_account: (id: string) => boolean
  account_page: (id: string, page: AccountPage) => void
  cloud_select: (session: string, account: string | null, direct?: boolean) => void
  cloud_link: (session: string, account: string, link: string) => void
  cloud_open: (session: string, account: string) => void
  cloud_prepare: (session: string, account: string, prompt: string) => void
  failover_get: () => FailoverConfig
  failover_save: (config: FailoverConfig) => FailoverConfig
  failover_select: (session: string, enabled: boolean) => void
  pool_status: (refresh?: boolean) => AccountStatus[]
  list_models: (provider: Provider, accountId?: string) => ModelOption[]
  detect_accounts: () => WebAccount[]
  auto_sync: (sessionId?: string) => AutoSyncResult
  quick_connect: (provider: Provider, sessionId?: string) => QuickConnectResult
  confirm_all_ready: (sessionId?: string) => { confirmed: number; activatedSession: boolean }
  clear_cooldown: (id: string) => void
  handoff_web: (session: string, account: string) => void
  workspace_capabilities: (session: string) => WorkspaceCapabilities
  workspace_changes: (session: string) => WorkspaceChanges
  remote_control: (
    provider: RemoteProvider,
    action: "start" | "stop" | "status",
    session: string,
  ) => RemoteControlState
  open_cli_terminal: (session: string, accountId?: string) => string
  install_cli: (provider: InstallableProvider) => CliInstallResult
}

export function isProvider(id: unknown): id is Provider {
  return typeof id === "string" && Object.hasOwn(providers, id)
}

// Only save canonical task paths. Redirect parameters, OAuth responses and fragments
// must never become persistent links or browser command arguments.
export function taskLink(provider: Provider, value: string) {
  const message = "선택한 서비스의 공식 클라우드 작업 주소를 입력하세요."
  check(
    isProvider(provider) && providers[provider].cloud && typeof value === "string" && value.length <= 2048,
    message,
  )
  const source = value.trim()
  check(/^https:\/\/[a-z0-9.]+\/[a-z0-9_/-]+(?:[?#].*)?$/i.test(source), message)
  const url = new URL(source)
  check(url.origin === new URL(providers[provider].login).origin, message)
  const path = url.pathname.replace(/\/$/, "")
  const valid =
    provider === "claude"
      ? /^\/code\/(?:session|cse)_[a-zA-Z0-9_-]{6,128}$/.test(path)
      : provider === "codex"
        ? /^\/(?:codex\/(?:tasks\/)?task_[a-zA-Z0-9_-]{6,128}|c\/[a-zA-Z0-9_-]{12,128})$/.test(path)
        : provider === "gemini" &&
          /^\/(?:(?:u\/\d+\/)?(?:[a-zA-Z0-9_-]{1,80}\/){0,5})[a-zA-Z0-9_-]{12,128}$/.test(path) &&
          !/\/(?:auth|oauth|signin|login|logout|redirect|callback|settings)(?:\/|$)/i.test(path)
  check(valid, message)
  return clean(url.origin + path)
}

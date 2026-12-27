import type { Provider } from "./cloud.ts"

export interface AttachmentRef {
  id: string
  name: string
  mime: string
  path: string
  size: number
  previewDataUrl?: string
}

export interface CheckpointFileEntry {
  path: string
  existed: boolean
  backupName?: string
}

export interface CheckpointRecord {
  id: string
  sessionId: string
  resourceId: string
  runId?: string
  label: string
  createdAt: number
  files: CheckpointFileEntry[]
}

export interface WorktreeInfo {
  path: string
  branch: string
  head: string
  isMain: boolean
  managed: boolean
}

export interface SkillItem {
  id: string
  name: string
  description: string
  content: string
  scope: "global" | "workspace"
  filePath: string
}

export type HookEvent = "before_send" | "after_edit" | "after_turn" | "on_failover"

export interface HookConfig {
  id: string
  name: string
  event: HookEvent
  command: string
  args: string[]
  enabled: boolean
  timeoutMs?: number
}

export interface HookRunResult {
  hookId: string
  name: string
  event: HookEvent
  ok: boolean
  code: number | null
  output: string
}

export interface MemoryItem {
  id: string
  scope: "global" | "workspace"
  resourceId?: string
  title: string
  content: string
  pinned?: boolean
  updatedAt: number
}

export interface McpServerConfig {
  name: string
  source: string
  editable: boolean
  transport: "stdio" | "http"
  command?: string
  args?: string[]
  url?: string
}

export interface RulesSyncState {
  workspaceName: string
  content: string
  files: { name: string; exists: boolean }[]
}

export type ScheduleKind = "interval" | "cron" | "one_off"

export interface ScheduleTask {
  id: string
  name: string
  prompt: string
  resourceId: string
  provider?: Provider | "auto"
  kind: ScheduleKind
  intervalMinutes?: number
  cron?: string
  fireAt?: number
  enabled: boolean
  lastRunAt?: number
  lastStatus?: "complete" | "failed" | "running"
  lastSessionId?: string
  lastSummary?: string
  nextRunAt?: number
  createdAt: number
}

export interface DoctorCheck {
  id: string
  category: "cli" | "account" | "workspace" | "system" | "automation"
  title: string
  status: "ok" | "warn" | "error"
  detail: string
  fixAction?: "clear_cooldowns" | "sync_accounts" | "install_claude" | "install_gemini" | "install_command"
  fixLabel?: string
}

export interface DoctorReport {
  checkedAt: number
  checks: DoctorCheck[]
}

export interface ProviderUsageSummary {
  provider: string
  runs: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  thinkingTokens: number
}

export interface UsageStats {
  totalRuns: number
  completedRuns: number
  failoverCount: number
  checkpointCount: number
  totalInputTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  totalThinkingTokens: number
  cacheHitRate: number
  byProvider: ProviderUsageSummary[]
}

export interface TerminalResult {
  command: string
  cwd: string
  code: number | null
  stdout: string
  stderr: string
  durationMs: number
  blocked?: boolean
}

export interface RemoteServerState {
  running: boolean
  host: string
  port: number
  url?: string
  lanUrls?: string[]
  mcpUrl?: string
  openaiBaseUrl?: string
  token?: string
  startedAt?: number
  error?: string
}

export interface SecurityPolicy {
  sandboxMode: "default" | "strict" | "off"
  networkAccess: "allow" | "ask" | "deny"
  nonWorkspaceAccess: "deny" | "ask" | "allow"
  commandDenylist: string[]
  commandAllowlist: string[]
}

export interface WebhookConfig {
  enabled: boolean
  platform: "discord" | "slack" | "telegram"
  url?: string
  chatId?: string
  notifyOnComplete: boolean
  notifyOnFailover: boolean
  notifyOnSchedule: boolean
}

export interface FanoutResult {
  sessions: { sessionId: string; runId: string; provider: Provider; worktreePath?: string; branch?: string }[]
}

export const DEFAULT_COMMAND_DENYLIST = [
  "rm -rf /",
  "rm -rf ~",
  "git push --force",
  "git reset --hard origin",
  "mkfs",
  "dd if=",
  ":(){",
  "format c:",
  "shutdown",
]

export const DEFAULT_SECURITY_POLICY: SecurityPolicy = {
  sandboxMode: "default",
  networkAccess: "allow",
  nonWorkspaceAccess: "deny",
  commandDenylist: [...DEFAULT_COMMAND_DENYLIST],
  commandAllowlist: ["git status", "git diff", "npm test", "npm run check", "npm run build"],
}

export interface FeatureOperations {
  // Phase 1: Attachments, Checkpoints/Rewind, Session Fork/Compact, Git Actions
  save_attachment: (
    sessionId: string,
    name: string,
    mime: string,
    base64: string,
  ) => AttachmentRef
  list_checkpoints: (sessionId: string) => CheckpointRecord[]
  rewind_checkpoint: (sessionId: string, checkpointId: string) => { restored: number; removed: number }
  fork_session: (sessionId: string) => import("./model.ts").Session
  compact_session: (sessionId: string) => { compactedEvents: number; summary: string }
  git_revert_file: (sessionId: string, relPath: string) => { reverted: string }
  git_commit: (sessionId: string, message: string, paths?: string[]) => { hash: string; summary: string }
  git_create_branch: (sessionId: string, branchName: string) => { branch: string }
  git_open_pr: (sessionId: string) => { url?: string; message: string }

  // Phase 2: Git Worktrees, Fan-out, Skills/Rules/MCP/Memory/Hooks, In-App Terminal
  worktree_list: (sessionId: string) => WorktreeInfo[]
  worktree_create: (
    sessionId: string,
    branchName?: string,
  ) => { session: import("./model.ts").Session; worktree: WorktreeInfo }
  worktree_merge: (sessionId: string, worktreePath: string) => { mergedBranch: string; message: string }
  worktree_remove: (sessionId: string, worktreePath: string) => { removed: boolean }
  fanout_run: (
    sessionId: string,
    prompt: string,
    providers: Provider[],
    useWorktrees: boolean,
  ) => FanoutResult
  skills_list: (sessionId: string) => SkillItem[]
  skill_save: (
    sessionId: string,
    scope: "global" | "workspace",
    name: string,
    description: string,
    content: string,
  ) => SkillItem
  skill_delete: (id: string, filePath: string) => boolean
  rules_read: (sessionId: string) => RulesSyncState
  rules_save: (sessionId: string, content: string, syncTargets: string[]) => RulesSyncState
  mcp_list: (sessionId: string) => McpServerConfig[]
  mcp_save: (
    sessionId: string,
    server: { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string },
  ) => McpServerConfig[]
  mcp_delete: (sessionId: string, name: string) => McpServerConfig[]
  memories_list: (resourceId?: string) => MemoryItem[]
  memory_save: (input: {
    id?: string
    scope: "global" | "workspace"
    resourceId?: string
    title: string
    content: string
    pinned?: boolean
  }) => MemoryItem
  memory_delete: (id: string) => boolean
  hooks_list: () => HookConfig[]
  hook_save: (hook: Omit<HookConfig, "id"> & { id?: string }) => HookConfig
  hook_delete: (id: string) => boolean
  terminal_run: (sessionId: string, commandLine: string) => TerminalResult

  // Phase 3: Schedules (Cron/Timer), Doctor & Usage Dashboard, Remote Server & Webhook
  schedules_list: () => ScheduleTask[]
  schedule_save: (input: Omit<ScheduleTask, "id" | "createdAt"> & { id?: string }) => ScheduleTask
  schedule_delete: (id: string) => boolean
  schedule_run_now: (id: string) => { sessionId: string; runId: string }
  run_doctor: (sessionId?: string) => DoctorReport
  doctor_fix: (action: NonNullable<DoctorCheck["fixAction"]>, sessionId?: string) => string
  usage_stats: () => UsageStats
  remote_server: (
    action: "status" | "start" | "stop" | "rotate",
    options?: { host?: "127.0.0.1" | "0.0.0.0"; port?: number },
  ) => RemoteServerState
  webhook_test: (config: WebhookConfig) => { ok: boolean; message: string }
}

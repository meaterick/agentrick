import type { AssistantOperations } from "./assistant.ts"
import type { CloudOperations, FailoverConfig, Provider, TokenUsage, WebAccount } from "./cloud.ts"
import type { AttachmentRef, FeatureOperations } from "./features.ts"

export type Values = Record<string, string | number | boolean>
export type PortType = "text" | "int" | "bool"
type Ports = Record<string, PortType>
export const kinds = ["read", "write", "test", "condition", "parallel", "join", "agent", "save"] as const
export type Kind = (typeof kinds)[number]
export const ports: Record<Kind, { inputs: Ports; outputs: Ports; label: string }> = {
  read: { inputs: { path: "text" }, outputs: { text: "text" }, label: "파일 읽기" },
  write: {
    inputs: { path: "text", text: "text" },
    outputs: { path: "text", text: "text" },
    label: "파일 쓰기",
  },
  test: {
    inputs: { text: "text", contains: "text" },
    outputs: { passed: "bool", summary: "text" },
    label: "텍스트 테스트",
  },
  condition: { inputs: { value: "bool" }, outputs: { passed: "bool" }, label: "조건 분기" },
  parallel: { inputs: {}, outputs: { done: "bool" }, label: "병렬 실행" },
  join: { inputs: {}, outputs: { done: "bool" }, label: "합류" },
  agent: { inputs: { prompt: "text" }, outputs: { text: "text" }, label: "에이전트" },
  save: {
    inputs: { path: "text", text: "text" },
    outputs: { path: "text", text: "text" },
    label: "결과 저장",
  },
}

export interface WorkflowNode {
  id: string
  type: Kind
  params: Values
  resource?: string
  delegate?: string
  profile?: string
}
export type Link = { from: string; to: string; when: "pass" | "fail" | "always" }
export type Binding = { from: string; out: string; to: string; in: string }
export interface Graph {
  name: string
  format: 1
  entry: string
  layout: Record<string, [number, number]>
  nodes: WorkflowNode[]
  edges: Link[]
  bindings: Binding[]
  resources: Record<string, "read" | "write">
  inputs: Record<string, { type: PortType; default?: Values[string] }>
}
export interface Preferences {
  order: string[]
  retries: number
  delay_ms: number
}
export interface Workflow {
  id: string
  revision: string
  graph: Graph
  links: Record<string, string>
  node_profiles?: Record<string, Preferences>
}
export interface Session {
  direct?: boolean
  autoSwitch?: boolean
  activeAccount?: string
  cloudAccount?: string
  cloudLinks?: Record<string, string>
  models?: Partial<Record<Provider, string>>
  worktreeBranch?: string
  compactedBeforeSeq?: number
  compactedSummary?: string
  updatedAt?: number
  id: string
  name: string
  resource: string
  files: string[]
  profiles: Preferences
}
export interface Resource {
  id: string
  name: string
  write: boolean
}
export type Folder = Resource & { root: string }
export interface Overview {
  accounts: WebAccount[]
  failover: FailoverConfig
  selected: string
  sessions: Session[]
  resources: Resource[]
  workflows: { id: string; name: string }[]
  catalog: Record<string, { name: string; group: string; reason: string }>
  remote: boolean
}
export const active = new Set(["running", "queued", "pausing", "cancelling"])
export const actions = [
  "pause",
  "resume",
  "cancel",
  "pause_node",
  "resume_node",
  "cancel_node",
  "retry",
  "confirm_retry",
  "confirm_complete",
] as const
export type Action = (typeof actions)[number]
export type Change = { path: string; change: "created" | "modified"; diff: string }
export type Effect = { resource: string; path: string; outputs: Values | null; change: Change }
export interface Step {
  state: string
  attempts: { id: string; state: string }[]
  outputs: Values
  effect: Effect | null
}
export interface Run {
  id: string
  type: "chat" | "workflow"
  name: string
  state: string
  steps: Record<string, Step>
  revision?: string
  resources: Record<string, string>
  profiles: Preferences
  node_profiles?: Record<string, Preferences>
  inputs?: Values
  resumeAt?: number
  activeAccount?: string
  activeProvider?: string
  usage?: TokenUsage
}
export interface Entry {
  run: string
  seq: number
  kind: string
  stamp: number
  body: Record<string, unknown>
}
export interface Conversation {
  session: Session
  events: Entry[]
  runs: Run[]
}

export interface Operations {
  overview: () => Overview
  new_session: () => Session
  select_session: (id: string) => Session
  rename_session: (id: string, name: string) => Session
  delete_session: (id: string) => boolean
  session: (id: string, after?: number) => Conversation
  configure_session: (id: string, resource: string, files: string[], profiles: Preferences) => Session
  set_session_model: (id: string, provider: Provider, model: string) => Session
  list_folder_files: (resourceId: string) => string[]
  read_folder_file: (resourceId: string, relPath: string) => { path: string; content: string; truncated: boolean }
  set_folder_write: (resourceId: string, write: boolean) => Resource
  delete_folder: (resourceId: string) => boolean
  send: (session: string, prompt: string, attachments?: AttachmentRef[]) => string
  workflow: (id: string) => Workflow
  save_workflow: (
    graph: Graph,
    links: Workflow["links"],
    id?: string | null,
    profiles?: Workflow["node_profiles"],
  ) => Workflow
  start_workflow: (session: string, id: string, inputs: Values) => string
  control: (id: string, action: Action, node?: string) => string
}
export type Update = { version: string; available?: string; installed: boolean }
export interface DesktopOperations
  extends Operations,
    CloudOperations,
    FeatureOperations,
    AssistantOperations {
  choose_folder: () => Resource | null
  show_folder: (id: string) => void
  open_data_folder: () => void
  import_graph: () => Graph | null
  export_graph: (graph: Graph) => boolean
  version: () => string
  check_update: () => Update
  install_update: () => void
}
export type Call = <K extends keyof DesktopOperations>(
  operation: K,
  ...args: Parameters<DesktopOperations[K]>
) => Promise<ReturnType<DesktopOperations[K]>>

export type ExternalAgentGroup = "korean_life" | "global_bigtech" | "errand_oss"

export type ExternalAgentId =
  | "pickle"
  | "naver_bird"
  | "meta_muse"
  | "adot_all"
  | "toktok_baksa"
  | "ieum_cube"
  | "openai_dots"
  | "claude_duet"
  | "gemini_tasks"
  | "grok_bot"
  | "copilot_autopilot"
  | "manus_cue"
  | "openclaw"
  | "noa"
  | "sidekick_pro"
  | "twinly"

export type DelegationChannel =
  | "calendar"
  | "email"
  | "openclaw"
  | "mcp_hub"
  | "webhook"
  | "desktop_handoff"
  | "mobile_relay"

export type ApprovalLevel = "L1_auto" | "L2_approve" | "L3_handoff"

export type IntentCategory =
  | "coding"
  | "calendar"
  | "email"
  | "call_reservation"
  | "life_errand"
  | "research_monitor"
  | "general"

export type DelegationStatus =
  | "pending_approval"
  | "queued"
  | "in_progress"
  | "awaiting_user"
  | "completed"
  | "failed"
  | "rejected"

export interface ExternalAgentProfile {
  id: ExternalAgentId
  name: string
  vendor: string
  group: ExternalAgentGroup
  channel: DelegationChannel
  summary: string
  capabilities: string[]
  officialUrl: string
  mobileFirst?: boolean
  supportsReverseMcp?: boolean
  supportsByokProxy?: boolean
  supportsEmailInbox?: boolean
}

export const EXTERNAL_AGENTS: Record<ExternalAgentId, ExternalAgentProfile> = {
  // 국내 생활 밀착형
  pickle: {
    id: "pickle",
    name: "피클 (Pickle)",
    vendor: "Pickle, Inc.",
    group: "korean_life",
    channel: "desktop_handoff",
    summary: "전화·식당/병원 예약·쇼핑·결제 대행 (PC/모바일 공식 앱 1클릭 핸드오프)",
    capabilities: ["전화 예약", "식당·병원 예약", "일상 심부름", "쇼핑·주문"],
    officialUrl: "https://pickle.com/ko",
  },
  naver_bird: {
    id: "naver_bird",
    name: "네이버 버드 (Bird)",
    vendor: "네이버",
    group: "korean_life",
    channel: "mobile_relay",
    summary: "네이버 쇼핑·예약·지도·캘린더·메일·네이버페이 7대 서비스 고속 연동 (모바일 릴레이)",
    capabilities: ["네이버 예약", "네이버 쇼핑 최저가", "네이버 지도·일정", "네이버 메일"],
    officialUrl: "https://www.naver.com/",
    mobileFirst: true,
  },
  meta_muse: {
    id: "meta_muse",
    name: "메타 뮤즈 (Meta Muse)",
    vendor: "Meta",
    group: "korean_life",
    channel: "mobile_relay",
    summary: "외부 앱 커넥터·클라우드 브라우저 기반 일상 작업 및 SNS/쇼핑 대행",
    capabilities: ["웹 자동 조사", "쇼핑·비교", "SNS·메일 연동", "일정 조율"],
    officialUrl: "https://www.meta.ai/",
    mobileFirst: true,
  },
  adot_all: {
    id: "adot_all",
    name: "에이닷올 (모두의 AI)",
    vendor: "SKT",
    group: "korean_life",
    channel: "mobile_relay",
    summary: "전국민 무료 공공·복지·생활 상담 및 전화/문자 연동 AI 비서",
    capabilities: ["복지·지원금 조회", "청약·민원 안내", "전화·문자 비서"],
    officialUrl: "https://adot.ai/",
    mobileFirst: true,
  },
  toktok_baksa: {
    id: "toktok_baksa",
    name: "톡톡박사 (모두의 AI)",
    vendor: "카카오",
    group: "korean_life",
    channel: "mobile_relay",
    summary: "카카오톡 기반 생활 상담·복지/공공 안내·일정 요약 비서",
    capabilities: ["카카오톡 상담", "복지·민원 안내", "생활 Q&A"],
    officialUrl: "https://www.kakaocorp.com/",
    mobileFirst: true,
  },
  ieum_cube: {
    id: "ieum_cube",
    name: "이음큐브 (모두의 AI)",
    vendor: "KT",
    group: "korean_life",
    channel: "mobile_relay",
    summary: "KT 기반 공공·행정·생활 밀착 AI 에이전트",
    capabilities: ["행정·공공 안내", "생활 민원", "통신·일정 지원"],
    officialUrl: "https://www.kt.com/",
    mobileFirst: true,
  },

  // 글로벌 빅테크 상시형
  openai_dots: {
    id: "openai_dots",
    name: "OpenAI dots",
    vendor: "OpenAI",
    group: "global_bigtech",
    channel: "mcp_hub",
    summary: "클라우드 PC 보유 24시간 상시 에이전트 · Agentrick 역방향 MCP(/mcp) 양방향 연동",
    capabilities: ["24시간 모니터링", "이메일·가격 추적", "Custom MCP 연동", "장기 백그라운드"],
    officialUrl: "https://chatgpt.com/",
    supportsReverseMcp: true,
  },
  claude_duet: {
    id: "claude_duet",
    name: "Claude Duet",
    vendor: "Anthropic",
    group: "global_bigtech",
    channel: "mcp_hub",
    summary: "선제형 업무 브리핑·백그라운드 업무 비서 · Agentrick 역방향 MCP(/mcp) 연동",
    capabilities: ["모닝 브리핑", "Slack·메일 정리", "Claude Code 협업", "Custom MCP 연동"],
    officialUrl: "https://claude.ai/",
    supportsReverseMcp: true,
  },
  gemini_tasks: {
    id: "gemini_tasks",
    name: "제미나이 에이전트 (Tasks)",
    vendor: "Google",
    group: "global_bigtech",
    channel: "desktop_handoff",
    summary: "Gmail·Google 캘린더·드라이브·전화/요금 납부 및 반복 업무 처리",
    capabilities: ["Gmail·캘린더·드라이브", "반복 업무 자동화", "전화·생활 업무"],
    officialUrl: "https://gemini.google.com/",
    supportsEmailInbox: true,
  },
  grok_bot: {
    id: "grok_bot",
    name: "Grok Bot",
    vendor: "xAI",
    group: "global_bigtech",
    channel: "mcp_hub",
    summary: "클라우드 VM 기반 상시 팀원 봇 · Agentrick 역방향 MCP(/mcp) 커스텀 툴 연동",
    capabilities: ["24시간 팀원 봇", "실시간 웹·X 모니터링", "Custom MCP 연동"],
    officialUrl: "https://grok.com/",
    supportsReverseMcp: true,
  },
  copilot_autopilot: {
    id: "copilot_autopilot",
    name: "Copilot Autopilot",
    vendor: "Microsoft",
    group: "global_bigtech",
    channel: "mcp_hub",
    summary: "M365·Teams 1:1 채팅·Outlook·문서 기반 상시 직장 AI 에이전트",
    capabilities: ["Outlook·Teams 연동", "M365 문서 준비", "반복 루틴 자동화", "MCP 플러그인"],
    officialUrl: "https://m365.cloud.microsoft/",
    supportsReverseMcp: true,
    supportsEmailInbox: true,
  },

  // 심부름 특화 · 오픈소스
  manus_cue: {
    id: "manus_cue",
    name: "Cue (Manus)",
    vendor: "Manus AI",
    group: "errand_oss",
    channel: "email",
    summary: "전용 이메일·전화번호·지출한도 지갑 보유 개인 에이전트 (전용 메일·PC 앱 위임)",
    capabilities: ["전용 전화·예약", "전용 이메일 위임", "지출 한도 심부름", "여행·리서치"],
    officialUrl: "https://manus.im/",
    supportsEmailInbox: true,
  },
  openclaw: {
    id: "openclaw",
    name: "OpenClaw",
    vendor: "OpenClaw Foundation (OSS)",
    group: "errand_oss",
    channel: "openclaw",
    summary: "셀프호스팅 24시간 오픈소스 에이전트 · Gateway 직결 + Agentrick BYOK 프록시 연동",
    capabilities: ["로컬/VPS 24시간 실행", "50+ 메신저 브리지", "브라우저·OS·스마트홈", "BYOK 자동 전환"],
    officialUrl: "https://openclaw.ai/",
    supportsReverseMcp: true,
    supportsByokProxy: true,
  },
  noa: {
    id: "noa",
    name: "Noa",
    vendor: "Noa",
    group: "errand_oss",
    channel: "webhook",
    summary: "음성 전화 응대·예약 접수·상담 자동화 특화 에이전트 (Webhook/핸드오프 연동)",
    capabilities: ["음성 전화 응대", "예약 접수", "고객 상담 요약"],
    officialUrl: "https://noa.ai/",
  },
  sidekick_pro: {
    id: "sidekick_pro",
    name: "Sidekick Pro",
    vendor: "Sidekick Pro",
    group: "errand_oss",
    channel: "email",
    summary: "이메일·캘린더·전화 응대·Zoom/Meet 회의 참여 집행 비서 (이메일/Slack 위임)",
    capabilities: ["이메일·받은편지함 정리", "전화 응대", "Zoom·Meet 회의 참여", "일정 조율"],
    officialUrl: "https://sidekickpro.com/",
    supportsEmailInbox: true,
  },
  twinly: {
    id: "twinly",
    name: "Twinly",
    vendor: "Twinly",
    group: "errand_oss",
    channel: "desktop_handoff",
    summary: "Windows/Mac 로컬 PC 앱 GUI 조작 + 음성 전화 · Agentrick BYOK(/v1) 두뇌 연결",
    capabilities: ["PC 앱 GUI 자동 조작", "이메일·파일·브라우저", "음성 복제 전화", "BYOK 자동 전환"],
    officialUrl: "https://www.twinly.tech/",
    supportsByokProxy: true,
  },
}

export const EXTERNAL_AGENT_LIST: ExternalAgentProfile[] = Object.values(EXTERNAL_AGENTS)

export function isExternalAgentId(value: unknown): value is ExternalAgentId {
  return typeof value === "string" && Object.hasOwn(EXTERNAL_AGENTS, value)
}

export interface DelegationPayload {
  emailTo?: string
  emailSubject?: string
  scheduledAt?: number
  location?: string
  contact?: string
  phone?: string
  followUpAt?: number
  officialUrl?: string
  chainAfterAi?: boolean
}

export interface DelegationItem {
  id: string
  sessionId?: string
  runId?: string
  title: string
  instruction: string
  category: IntentCategory
  targetAgent?: ExternalAgentId
  channel: DelegationChannel
  approvalLevel: ApprovalLevel
  status: DelegationStatus
  payload?: DelegationPayload
  resultSummary?: string
  dispatchNote?: string
  followUpNotified?: boolean
  createdAt: number
  updatedAt: number
}

export interface CalendarEvent {
  id: string
  title: string
  startAt: number
  endAt?: number
  location?: string
  notes?: string
  reminderMinutes: number
  reminded?: boolean
  source: "auto_chat" | "manual" | "mcp"
  status: "scheduled" | "done" | "cancelled"
  sessionId?: string
  createdAt: number
  updatedAt: number
}

export type PersonalFactCategory = "preference" | "contact" | "decision" | "todo" | "summary"

export interface PersonalFact {
  id: string
  category: PersonalFactCategory
  key: string
  value: string
  sourceSessionId?: string
  pinned?: boolean
  updatedAt: number
}

export interface DailyBriefing {
  generatedAt: number
  dateLabel: string
  headline: string
  todayEvents: CalendarEvent[]
  upcomingEvents: CalendarEvent[]
  pendingApprovals: DelegationItem[]
  activeDelegations: DelegationItem[]
  staleFollowUps: DelegationItem[]
  recentFacts: PersonalFact[]
  summaryText: string
}

export type ApprovalPolicy = "smart_two_step" | "max_auto" | "manual_first"

export interface AssistantConfig {
  enabled: boolean
  autoTriage: boolean
  autoExtractMemory: boolean
  autoChainAfterAi: boolean
  approvalPolicy: ApprovalPolicy
  defaultKoreanPublicAgent: "adot_all" | "toktok_baksa" | "ieum_cube"
  openClawUrl?: string
  openClawToken?: string
  emailRelayUrl?: string
  emailDefaultFrom?: string
  agentEmails?: Partial<Record<ExternalAgentId, string>>
  agentWebhooks?: Partial<Record<ExternalAgentId, string>>
  followUpHours: number
  briefingHour: number
  briefingMinute: number
}

export const DEFAULT_ASSISTANT_CONFIG: AssistantConfig = {
  enabled: true,
  autoTriage: true,
  autoExtractMemory: true,
  autoChainAfterAi: true,
  approvalPolicy: "smart_two_step",
  defaultKoreanPublicAgent: "adot_all",
  openClawUrl: "http://127.0.0.1:18789",
  followUpHours: 12,
  briefingHour: 9,
  briefingMinute: 0,
}

export interface TriageProposal {
  categories: IntentCategory[]
  primaryCategory: IntentCategory
  hasAiWork: boolean
  isCalendarReadOnly: boolean
  suggestedAgent?: ExternalAgentId
  delegations: Omit<DelegationItem, "id" | "createdAt" | "updatedAt">[]
  facts: Omit<PersonalFact, "id" | "updatedAt">[]
  summary: string
}

export interface AssistantOverview {
  config: AssistantConfig
  briefing: DailyBriefing
  delegations: DelegationItem[]
  events: CalendarEvent[]
  facts: PersonalFact[]
}

export interface AssistantOperations {
  assistant_overview: () => AssistantOverview
  assistant_config_save: (input: Partial<AssistantConfig>) => AssistantConfig
  assistant_triage_preview: (prompt: string) => TriageProposal
  assistant_delegation_create: (input: {
    title: string
    instruction: string
    category: IntentCategory
    targetAgent?: ExternalAgentId
    channel?: DelegationChannel
    approvalLevel?: ApprovalLevel
    payload?: DelegationPayload
    sessionId?: string
  }) => DelegationItem
  assistant_delegation_approve: (id: string) => DelegationItem
  assistant_delegation_reject: (id: string, reason?: string) => DelegationItem
  assistant_delegation_complete: (id: string, resultSummary: string) => DelegationItem
  assistant_delegation_delete: (id: string) => boolean
  assistant_calendar_list: () => CalendarEvent[]
  assistant_calendar_save: (input: {
    id?: string
    title: string
    startAt?: number
    naturalText?: string
    location?: string
    notes?: string
    reminderMinutes?: number
    status?: CalendarEvent["status"]
  }) => CalendarEvent
  assistant_calendar_delete: (id: string) => boolean
  assistant_calendar_export_ics: (id?: string) => { path: string; count: number }
  assistant_vault_list: () => PersonalFact[]
  assistant_vault_save: (input: {
    id?: string
    category: PersonalFactCategory
    key: string
    value: string
    pinned?: boolean
  }) => PersonalFact
  assistant_vault_delete: (id: string) => boolean
  assistant_briefing_ai: (sessionId: string) => { sessionId: string; runId: string }
  assistant_briefing_schedule: (hour: number, minute: number) => import("./features.ts").ScheduleTask
  assistant_openclaw_test: (url: string, token?: string) => { ok: boolean; models: string[]; message: string }
  assistant_open_agent: (agentId: ExternalAgentId) => boolean
}

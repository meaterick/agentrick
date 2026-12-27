import { useCallback, useEffect, useState } from "react"
import {
  Bell,
  BookMarked,
  Bot,
  Calendar,
  CalendarPlus,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Inbox,
  Mail,
  Pin,
  Play,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react"
import {
  EXTERNAL_AGENTS,
  EXTERNAL_AGENT_LIST,
  type ApprovalPolicy,
  type AssistantConfig,
  type AssistantOverview,
  type DelegationItem,
  type ExternalAgentGroup,
  type ExternalAgentId,
  type PersonalFactCategory,
} from "../shared/assistant.ts"
import type { RemoteServerState } from "../shared/features.ts"
import { call, ErrorLine, IconButton, message, Modal, ToggleSwitch } from "./common.tsx"

export type AssistantTab = "briefing" | "calendar" | "vault" | "agents"

const GROUP_META: Record<ExternalAgentGroup, { title: string; subtitle: string }> = {
  korean_life: {
    title: "국내 생활 밀착형 (6종)",
    subtitle: "전화·식당/병원 예약·네이버/카카오/SKT/KT 공공·생활 심부름 (1클릭 PC/모바일 릴레이)",
  },
  global_bigtech: {
    title: "글로벌 빅테크 상시형 (5종)",
    subtitle: "24시간 클라우드 PC·업무 브리핑·팀원 봇 (역방향 MCP /mcp 양방향 연동)",
  },
  errand_oss: {
    title: "심부름 특화 · 오픈소스 (5종)",
    subtitle: "OpenClaw 직결·로컬 BYOK 프록시(/v1)·전용 이메일·Webhook 연동",
  },
}

const CHANNEL_LABELS: Record<string, string> = {
  calendar: "내장 캘린더",
  email: "이메일 위임",
  openclaw: "OpenClaw 직결",
  mcp_hub: "역방향 MCP (/mcp)",
  webhook: "Webhook 연동",
  desktop_handoff: "PC 1클릭 핸드오프",
  mobile_relay: "모바일 릴레이 PWA",
}

const STATUS_LABELS: Record<string, string> = {
  pending_approval: "승인 대기",
  queued: "대기열",
  in_progress: "진행 중",
  awaiting_user: "사용자 확인 대기",
  completed: "완료",
  failed: "실패",
  rejected: "거절됨",
}

const FACT_CATEGORY_LABELS: Record<PersonalFactCategory, string> = {
  preference: "선호·규칙",
  contact: "연락처",
  decision: "결정 사항",
  todo: "할 일",
  summary: "자동 요약",
}

function fmtDateTime(epochSec?: number): string {
  if (!epochSec) return "—"
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function AssistantHubModal({
  sessionId,
  initialTab = "briefing",
  onRefreshApp,
  close,
}: {
  sessionId: string
  initialTab?: AssistantTab
  onRefreshApp: () => Promise<void>
  close: () => void
}) {
  const [tab, setTab] = useState<AssistantTab>(initialTab)
  const [data, setData] = useState<AssistantOverview>()
  const [remoteState, setRemoteState] = useState<RemoteServerState>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  // Briefing / Delegation state
  const [completionNotes, setCompletionNotes] = useState<Record<string, string>>({})
  const [manualTitle, setManualTitle] = useState("")
  const [manualInstruction, setManualInstruction] = useState("")
  const [manualAgent, setManualAgent] = useState<ExternalAgentId>("openclaw")

  // Calendar state
  const [eventNatural, setEventNatural] = useState("")
  const [eventLocation, setEventLocation] = useState("")
  const [eventReminder, setEventReminder] = useState(10)

  // Vault state
  const [vaultFilter, setVaultFilter] = useState<"all" | PersonalFactCategory>("all")
  const [vaultQuery, setVaultQuery] = useState("")
  const [factCategory, setFactCategory] = useState<PersonalFactCategory>("preference")
  const [factKey, setFactKey] = useState("")
  const [factValue, setFactValue] = useState("")
  const [factPinned, setFactPinned] = useState(true)

  // Config / Integration drafts
  const [openClawUrl, setOpenClawUrl] = useState("")
  const [openClawToken, setOpenClawToken] = useState("")
  const [emailRelayUrl, setEmailRelayUrl] = useState("")
  const [emailDefaultFrom, setEmailDefaultFrom] = useState("")
  const [agentEmails, setAgentEmails] = useState<Partial<Record<ExternalAgentId, string>>>({})
  const [agentWebhooks, setAgentWebhooks] = useState<Partial<Record<ExternalAgentId, string>>>({})

  const load = useCallback(async () => {
    try {
      const [ov, srv] = await Promise.all([
        call("assistant_overview"),
        call("remote_server", "status").catch(() => undefined),
      ])
      setData(ov)
      if (srv) setRemoteState(srv)
      setOpenClawUrl(ov.config.openClawUrl ?? "")
      setOpenClawToken(ov.config.openClawToken ?? "")
      setEmailRelayUrl(ov.config.emailRelayUrl ?? "")
      setEmailDefaultFrom(ov.config.emailDefaultFrom ?? "")
      setAgentEmails({ ...(ov.config.agentEmails ?? {}) })
      setAgentWebhooks({ ...(ov.config.agentWebhooks ?? {}) })
    } catch (e) {
      setError(message(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const runAction = async (work: () => Promise<void>, okMsg?: string) => {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await work()
      await load()
      await onRefreshApp()
      if (okMsg) setNotice(okMsg)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  const saveConfigPatch = (patch: Partial<AssistantConfig>, okMsg = "24시 비서 설정을 저장했습니다.") =>
    void runAction(async () => {
      await call("assistant_config_save", patch)
    }, okMsg)

  const copyText = (value: string, label: string) => {
    void navigator.clipboard?.writeText(value)
    setNotice(`${label}을(를) 복사했습니다.`)
  }

  const pendingList = (data?.delegations ?? []).filter((d) => d.status === "pending_approval")
  const activeList = (data?.delegations ?? []).filter((d) =>
    ["queued", "in_progress", "awaiting_user"].includes(d.status),
  )
  const historyList = (data?.delegations ?? []).filter((d) =>
    ["completed", "failed", "rejected"].includes(d.status),
  )

  const filteredFacts = (data?.facts ?? []).filter((f) => {
    if (vaultFilter !== "all" && f.category !== vaultFilter) return false
    if (vaultQuery.trim()) {
      const q = vaultQuery.trim().toLowerCase()
      return f.key.toLowerCase().includes(q) || f.value.toLowerCase().includes(q)
    }
    return true
  })

  const renderDelegationCard = (item: DelegationItem) => {
    const agent = item.targetAgent ? EXTERNAL_AGENTS[item.targetAgent] : undefined
    const isStale =
      typeof item.payload?.followUpAt === "number" &&
      item.payload.followUpAt <= Math.floor(Date.now() / 1000) &&
      ["queued", "in_progress", "awaiting_user"].includes(item.status)

    return (
      <div key={item.id} className={"pool-card assistant-card status-" + item.status}>
        <div className="pool-card-head">
          <div className="pool-meta">
            <strong className="assistant-card-title">
              <span>{item.title}</span>
              <span className={"assistant-pill " + item.status}>{STATUS_LABELS[item.status] ?? item.status}</span>
              {agent && <span className="assistant-pill agent">{agent.name}</span>}
              {!agent && <span className="assistant-pill">{CHANNEL_LABELS[item.channel] ?? item.channel}</span>}
              {item.payload?.chainAfterAi && <span className="assistant-pill chain">AI 결과 자동 연계</span>}
              {item.approvalLevel === "L3_handoff" && <span className="assistant-pill warn">L3 공식 앱 확인</span>}
              {isStale && <span className="assistant-pill warn">후속 확인 필요</span>}
            </strong>
            <span className="assistant-instruction">{item.instruction}</span>
            {item.dispatchNote && <small className="assistant-note">{item.dispatchNote}</small>}
            {item.resultSummary && (
              <div className="assistant-result-box">
                <CheckCircle2 size={13} />
                <span>{item.resultSummary}</span>
              </div>
            )}
          </div>
        </div>

        <div className="inline assistant-card-actions">
          {item.status === "pending_approval" && (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    async () => {
                      await call("assistant_delegation_approve", item.id)
                    },
                    `"${item.title}" 작업을 승인하고 실행했습니다.`,
                  )
                }
              >
                <Check size={14} /> 승인 · 실행
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    async () => {
                      await call("assistant_delegation_reject", item.id)
                    },
                    "위임 작업을 거절했습니다.",
                  )
                }
              >
                <XCircle size={14} /> 거절
              </button>
            </>
          )}

          {["queued", "in_progress", "awaiting_user"].includes(item.status) && (
            <>
              <button
                type="button"
                className="secondary"
                onClick={() => copyText(item.instruction, "위임 지시서")}
              >
                <Copy size={13} /> 지시서 복사
              </button>
              {agent && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await call("assistant_open_agent", agent.id)
                    }, `${agent.name} 공식 창을 열었습니다.`)
                  }
                >
                  <ExternalLink size={13} /> {agent.name} 열기
                </button>
              )}
              <input
                className="assistant-done-input"
                placeholder="처리 결과 기록 (예: 오후 7시 예약 확정)"
                value={completionNotes[item.id] ?? ""}
                onChange={(e) =>
                  setCompletionNotes((old) => ({ ...old, [item.id]: e.target.value }))
                }
              />
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    async () => {
                      await call(
                        "assistant_delegation_complete",
                        item.id,
                        (completionNotes[item.id] ?? "").trim() || "완료 확인됨",
                      )
                      setCompletionNotes((old) => {
                        const next = { ...old }
                        delete next[item.id]
                        return next
                      })
                    },
                    "완료 결과를 기록하고 개인 정리함에 저장했습니다.",
                  )
                }
              >
                완료 기록
              </button>
            </>
          )}

          {item.status === "failed" && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() =>
                void runAction(
                  async () => {
                    await call("assistant_delegation_approve", item.id)
                  },
                  "실패한 위임 작업을 다시 실행했습니다.",
                )
              }
            >
              <RefreshCw size={13} /> 다시 시도
            </button>
          )}

          <span className="spacer" />
          <small className="assistant-time">{fmtDateTime(item.updatedAt)}</small>
          <IconButton
            icon={Trash2}
            title="위임 기록 삭제"
            disabled={busy}
            click={() =>
              void runAction(async () => {
                await call("assistant_delegation_delete", item.id)
              }, "위임 기록을 삭제했습니다.")
            }
          />
        </div>
      </div>
    )
  }

  return (
    <Modal title="24시 개인 비서 허브 · 자동 분류 · 캘린더 · 16종 AI 연동" wide onClose={close}>
      <div className="account-grid">
        <div className="account-nav">
          <button className={tab === "briefing" ? "chosen" : ""} onClick={() => setTab("briefing")}>
            <Inbox size={16} />
            <span>
              브리핑 · 승인함 {pendingList.length > 0 ? `(${pendingList.length})` : ""}
              <small>오늘 요약 · 1클릭 승인 · 후속 추적</small>
            </span>
          </button>
          <button className={tab === "calendar" ? "chosen" : ""} onClick={() => setTab("calendar")}>
            <Calendar size={16} />
            <span>
              캘린더 · 알림 ({data?.events.filter((e) => e.status === "scheduled").length ?? 0})
              <small>자연어 일정 · 알림 · .ics 내보내기</small>
            </span>
          </button>
          <button className={tab === "vault" ? "chosen" : ""} onClick={() => setTab("vault")}>
            <BookMarked size={16} />
            <span>
              개인 정리함 ({data?.facts.length ?? 0})
              <small>선호 · 연락처 · 할 일 · 자동 요약</small>
            </span>
          </button>
          <button className={tab === "agents" ? "chosen" : ""} onClick={() => setTab("agents")}>
            <Bot size={16} />
            <span>
              24시간 AI 연동 (16종)
              <small>MCP 허브 · OpenClaw · BYOK · 국내/글로벌</small>
            </span>
          </button>
        </div>

        <div className="account-detail">
          <ErrorLine text={error} />
          {notice && <div className="account-feedback">{notice}</div>}

          {!data ? (
            <p>24시 비서 데이터를 불러오는 중…</p>
          ) : tab === "briefing" ? (
            <>
              <div className="briefing-card">
                <div className="briefing-head">
                  <div>
                    <span className="assistant-pill ok">0토큰 실시간 브리핑</span>
                    <h3>{data.briefing.headline}</h3>
                  </div>
                  <div className="inline">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await call("assistant_briefing_ai", sessionId)
                          close()
                        })
                      }
                    >
                      <Sparkles size={14} /> AI 심층 브리핑
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void runAction(
                          async () => {
                            await call(
                              "assistant_briefing_schedule",
                              data.config.briefingHour,
                              data.config.briefingMinute,
                            )
                          },
                          `매일 ${String(data.config.briefingHour).padStart(2, "0")}:${String(
                            data.config.briefingMinute,
                          ).padStart(2, "0")} 데일리 AI 브리핑을 예약했습니다.`,
                        )
                      }
                    >
                      <Bell size={14} /> 매일{" "}
                      {String(data.config.briefingHour).padStart(2, "0")}:
                      {String(data.config.briefingMinute).padStart(2, "0")} 자동 예약
                    </button>
                  </div>
                </div>
                <pre className="briefing-summary">{data.briefing.summaryText}</pre>
              </div>

              <div className="panel-section">
                <h4>승인 대기 작업 ({pendingList.length}건 · 스마트 2단계)</h4>
                {pendingList.length === 0 ? (
                  <p>
                    승인 대기 중인 작업이 없습니다. 메인 채팅창에 일정·이메일·예약·심부름을 입력하면 자동으로 여기에
                    분류됩니다.
                  </p>
                ) : (
                  <div className="failover-list">{pendingList.map(renderDelegationCard)}</div>
                )}
              </div>

              {activeList.length > 0 && (
                <div className="panel-section">
                  <h4>진행 중 · 후속 확인 레이더 ({activeList.length}건)</h4>
                  <div className="failover-list">{activeList.map(renderDelegationCard)}</div>
                </div>
              )}

              <div className="panel-section">
                <h4>외부 24시간 AI에 직접 작업 위임</h4>
                <div className="split">
                  <label>
                    대상 24시간 에이전트
                    <select
                      value={manualAgent}
                      onChange={(e) => setManualAgent(e.target.value as ExternalAgentId)}
                    >
                      {EXTERNAL_AGENT_LIST.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.name} · {CHANNEL_LABELS[ag.channel]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    작업 제목
                    <input
                      placeholder="예: 내일 저녁 7시 강남역 2명 예약"
                      value={manualTitle}
                      onChange={(e) => setManualTitle(e.target.value)}
                    />
                  </label>
                </div>
                <label>
                  위임 지시 내용
                  <textarea
                    rows={2}
                    placeholder="외부 24시간 에이전트에게 전달할 구체적 지시를 입력하세요."
                    value={manualInstruction}
                    onChange={(e) => setManualInstruction(e.target.value)}
                  />
                </label>
                <div className="inline">
                  <span className="spacer" />
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !manualTitle.trim() || !manualInstruction.trim()}
                    onClick={() =>
                      void runAction(
                        async () => {
                          const profile = EXTERNAL_AGENTS[manualAgent]
                          await call("assistant_delegation_create", {
                            title: manualTitle.trim(),
                            instruction: manualInstruction.trim(),
                            category: "life_errand",
                            targetAgent: manualAgent,
                            channel: profile.channel,
                            approvalLevel: "L2_approve",
                            sessionId,
                          })
                          setManualTitle("")
                          setManualInstruction("")
                        },
                        "승인함에 새 위임 작업을 추가했습니다.",
                      )
                    }
                  >
                    <Send size={14} /> 승인함에 추가
                  </button>
                </div>
              </div>

              {historyList.length > 0 && (
                <div className="panel-section">
                  <h4>최근 완료 · 처리 기록 ({historyList.length}건)</h4>
                  <div className="failover-list">{historyList.slice(0, 12).map(renderDelegationCard)}</div>
                </div>
              )}
            </>
          ) : tab === "calendar" ? (
            <>
              <div className="panel-section">
                <div className="inline" style={{ justifyContent: "space-between" }}>
                  <h4>
                    <CalendarPlus size={14} /> 자연어로 빠른 일정 등록 (0토큰 로컬 파싱)
                  </h4>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || data.events.filter((e) => e.status === "scheduled").length === 0}
                    onClick={() =>
                      void runAction(async () => {
                        const res = await call("assistant_calendar_export_ics")
                        setNotice(`${res.count}개 일정을 .ics 파일로 내보냈습니다 (${res.path}).`)
                      })
                    }
                  >
                    <Download size={13} /> 전체 .ics 내보내기
                  </button>
                </div>
                <div className="split">
                  <label>
                    일정 내용 (날짜·시간 자동 인식)
                    <input
                      placeholder="예: 내일 오후 3시 팀 주간 회의"
                      value={eventNatural}
                      onChange={(e) => setEventNatural(e.target.value)}
                    />
                  </label>
                  <label>
                    장소 (선택)
                    <input
                      placeholder="예: 강남역 / Zoom"
                      value={eventLocation}
                      onChange={(e) => setEventLocation(e.target.value)}
                    />
                  </label>
                </div>
                <div className="inline">
                  <label style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <span>알림</span>
                    <select
                      value={eventReminder}
                      onChange={(e) => setEventReminder(Number(e.target.value))}
                    >
                      <option value={0}>정시 알림</option>
                      <option value={10}>10분 전</option>
                      <option value={30}>30분 전</option>
                      <option value={60}>1시간 전</option>
                    </select>
                  </label>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !eventNatural.trim()}
                    onClick={() =>
                      void runAction(
                        async () => {
                          await call("assistant_calendar_save", {
                            title: eventNatural.trim(),
                            naturalText: eventNatural.trim(),
                            location: eventLocation.trim() || undefined,
                            reminderMinutes: eventReminder,
                          })
                          setEventNatural("")
                          setEventLocation("")
                        },
                        "일정을 캘린더에 등록하고 알림을 예약했습니다.",
                      )
                    }
                  >
                    <Plus size={14} /> 일정 추가
                  </button>
                </div>
              </div>

              <div className="panel-section">
                <h4>예정 및 완료 일정 ({data.events.length}건)</h4>
                {data.events.length === 0 ? (
                  <p>
                    등록된 일정이 없습니다. 채팅창에 "내일 오후 2시 치과 예약 일정 잡아줘"처럼 입력하거나 위에서 바로
                    추가하세요.
                  </p>
                ) : (
                  <div className="failover-list">
                    {data.events.map((ev) => (
                      <div key={ev.id} className="pool-card">
                        <div className="pool-card-head">
                          <Clock size={15} />
                          <div className="pool-meta">
                            <strong className="assistant-card-title">
                              <span>{ev.title}</span>
                              <span className={"assistant-pill " + (ev.status === "done" ? "completed" : "ok")}>
                                {ev.status === "done" ? "완료" : "예정"}
                              </span>
                              <span className="assistant-pill">
                                {ev.source === "auto_chat"
                                  ? "채팅 자동"
                                  : ev.source === "mcp"
                                    ? "MCP 제안"
                                    : "직접 등록"}
                              </span>
                            </strong>
                            <span>
                              {fmtDateTime(ev.startAt)}
                              {ev.location ? ` · ${ev.location}` : ""}
                              {ev.reminderMinutes > 0 ? ` · ${ev.reminderMinutes}분 전 알림` : ""}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                await call("assistant_calendar_save", {
                                  id: ev.id,
                                  title: ev.title,
                                  status: ev.status === "done" ? "scheduled" : "done",
                                })
                              }, "일정 상태를 변경했습니다.")
                            }
                          >
                            {ev.status === "done" ? "되돌리기" : "완료"}
                          </button>
                          <IconButton
                            icon={Download}
                            title=".ics 캘린더 파일 내보내기"
                            disabled={busy}
                            click={() =>
                              void runAction(async () => {
                                const res = await call("assistant_calendar_export_ics", ev.id)
                                setNotice(`.ics 파일 저장 완료 (${res.path})`)
                              })
                            }
                          />
                          <IconButton
                            icon={Trash2}
                            title="일정 삭제"
                            disabled={busy}
                            click={() =>
                              void runAction(async () => {
                                await call("assistant_calendar_delete", ev.id)
                              }, "일정을 삭제했습니다.")
                            }
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : tab === "vault" ? (
            <>
              <div className="account-guide">
                <strong>
                  <Shield size={14} /> 로컬 전용 개인 정리함 (비밀번호·카드·계좌·토큰 자동 차단)
                </strong>
                <span>
                  대화 중 자동으로 추출된 선호·연락처·할 일·작업 요약을 이 PC의 SQLite에만 저장합니다. 고정(Pin)된
                  선호와 연락처는 새 AI 세션에 자동 참고됩니다.
                </span>
              </div>

              <div className="panel-section">
                <h4>개인 정보 · 선호 직접 추가</h4>
                <div className="split">
                  <label>
                    분류
                    <select
                      value={factCategory}
                      onChange={(e) => setFactCategory(e.target.value as PersonalFactCategory)}
                    >
                      <option value="preference">선호·규칙</option>
                      <option value="contact">연락처</option>
                      <option value="todo">할 일</option>
                      <option value="decision">결정 사항</option>
                      <option value="summary">요약 메모</option>
                    </select>
                  </label>
                  <label>
                    항목 이름
                    <input
                      placeholder="예: 김팀장 이메일 / 보고 스타일"
                      value={factKey}
                      onChange={(e) => setFactKey(e.target.value)}
                    />
                  </label>
                </div>
                <label>
                  내용
                  <input
                    placeholder="예: kim@company.com / 항상 핵심 3줄 요약 후 표로 정리"
                    value={factValue}
                    onChange={(e) => setFactValue(e.target.value)}
                  />
                </label>
                <div className="inline">
                  <label style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={factPinned}
                      onChange={(e) => setFactPinned(e.target.checked)}
                    />
                    <span>새 AI 세션에 우선 참고(Pin)</span>
                  </label>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !factKey.trim() || !factValue.trim()}
                    onClick={() =>
                      void runAction(
                        async () => {
                          await call("assistant_vault_save", {
                            category: factCategory,
                            key: factKey.trim(),
                            value: factValue.trim(),
                            pinned: factPinned,
                          })
                          setFactKey("")
                          setFactValue("")
                        },
                        "개인 정리함에 저장했습니다.",
                      )
                    }
                  >
                    <Plus size={14} /> 저장
                  </button>
                </div>
              </div>

              <div className="panel-section">
                <div className="inline" style={{ flexWrap: "wrap", gap: 6 }}>
                  {(["all", "preference", "contact", "todo", "decision", "summary"] as const).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      className={vaultFilter === cat ? "primary" : "secondary"}
                      onClick={() => setVaultFilter(cat)}
                    >
                      {cat === "all" ? "전체" : FACT_CATEGORY_LABELS[cat]}
                    </button>
                  ))}
                  <input
                    style={{ marginLeft: "auto", minWidth: 160 }}
                    placeholder="정리함 검색…"
                    value={vaultQuery}
                    onChange={(e) => setVaultQuery(e.target.value)}
                  />
                </div>
                {filteredFacts.length === 0 ? (
                  <p>저장된 개인 정리 항목이 없습니다.</p>
                ) : (
                  <div className="failover-list">
                    {filteredFacts.map((fact) => (
                      <div key={fact.id} className="pool-card">
                        <div className="pool-card-head">
                          <div className="pool-meta">
                            <strong className="assistant-card-title">
                              <span className="assistant-pill">{FACT_CATEGORY_LABELS[fact.category]}</span>
                              <span>{fact.key}</span>
                              {fact.pinned && <span className="assistant-pill ok">고정됨</span>}
                            </strong>
                            <span>{fact.value}</span>
                          </div>
                          <IconButton
                            icon={Pin}
                            title={fact.pinned ? "고정 해제" : "AI 세션 우선 참고로 고정"}
                            selected={!!fact.pinned}
                            disabled={busy}
                            click={() =>
                              void runAction(async () => {
                                await call("assistant_vault_save", {
                                  id: fact.id,
                                  category: fact.category,
                                  key: fact.key,
                                  value: fact.value,
                                  pinned: !fact.pinned,
                                })
                              })
                            }
                          />
                          <IconButton
                            icon={Trash2}
                            title="항목 삭제"
                            disabled={busy}
                            click={() =>
                              void runAction(async () => {
                                await call("assistant_vault_delete", fact.id)
                              }, "정리함 항목을 삭제했습니다.")
                            }
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="panel-section">
                <h4>자동 분류 · 스마트 승인 정책</h4>
                <ToggleSwitch
                  label="단일 입력창 자동 분류 활성화 (0토큰 로컬 분석)"
                  description="채팅창에 입력한 지시를 AI 작업·일정·이메일·전화/예약·생활 심부름으로 자동 분류합니다."
                  checked={data.config.enabled && data.config.autoTriage}
                  onChange={(checked) => saveConfigPatch({ enabled: checked, autoTriage: checked })}
                />
                <ToggleSwitch
                  label="대화 중 개인 정보·선호·작업 요약 자동 정리"
                  description="민감 정보(비밀번호·카드·계좌)는 자동 차단하고 선호·연락처·요약만 로컬 정리함에 보관합니다."
                  checked={data.config.autoExtractMemory}
                  onChange={(autoExtractMemory) => saveConfigPatch({ autoExtractMemory })}
                />
                <ToggleSwitch
                  label="AI 작업 완료 후 24시간 에이전트 자동 연계"
                  description="예: '코드 분석해서 팀장에게 메일 초안 보내줘'처럼 복합 지시 시 AI 결과를 위임 초안에 자동 반영합니다."
                  checked={data.config.autoChainAfterAi}
                  onChange={(autoChainAfterAi) => saveConfigPatch({ autoChainAfterAi })}
                />
                <div className="split">
                  <label>
                    실행 승인 정책
                    <select
                      value={data.config.approvalPolicy}
                      onChange={(e) =>
                        saveConfigPatch({ approvalPolicy: e.target.value as ApprovalPolicy })
                      }
                    >
                      <option value="smart_two_step">스마트 2단계 (요약·조회 자동 / 발송·예약 1클릭 승인)</option>
                      <option value="max_auto">최대 자동화 (결제·금융 L3 외 즉시 실행)</option>
                      <option value="manual_first">수동 확인 우선 (모든 외부 작업 승인 후 실행)</option>
                    </select>
                  </label>
                  <label>
                    기본 모두의 AI (공공·복지·생활)
                    <select
                      value={data.config.defaultKoreanPublicAgent}
                      onChange={(e) =>
                        saveConfigPatch({
                          defaultKoreanPublicAgent: e.target.value as AssistantConfig["defaultKoreanPublicAgent"],
                        })
                      }
                    >
                      <option value="adot_all">에이닷올 (SKT)</option>
                      <option value="toktok_baksa">톡톡박사 (카카오)</option>
                      <option value="ieum_cube">이음큐브 (KT)</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="panel-section">
                <h4>
                  <Globe size={14} /> 역방향 MCP 허브 (/mcp) · BYOK 프록시 (/v1) · 모바일 릴레이
                </h4>
                <p>
                  허브 서버를 켜면 <strong>OpenAI dots · Claude Duet · Grok Bot · Copilot Autopilot</strong>이
                  Agentrick의 MCP 도구를 호출할 수 있고, <strong>OpenClaw · Twinly</strong>가 Agentrick의 자동 전환
                  AI 풀을 <code>/v1</code>으로 사용할 수 있습니다.
                </p>
                <div className="inline">
                  {remoteState?.running ? (
                    <>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            setRemoteState(await call("remote_server", "rotate"))
                          }, "인증 토큰을 재발급했습니다.")
                        }
                      >
                        <RefreshCw size={13} /> 토큰 재발급
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            setRemoteState(await call("remote_server", "stop"))
                          }, "허브 서버를 중지했습니다.")
                        }
                      >
                        서버 중지
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            setRemoteState(await call("remote_server", "start", { host: "127.0.0.1" }))
                          }, "로컬 MCP 허브 · BYOK 프록시 서버를 시작했습니다.")
                        }
                      >
                        <Play size={13} /> 로컬 허브 시작 (127.0.0.1)
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            setRemoteState(await call("remote_server", "start", { host: "0.0.0.0" }))
                          }, "모바일 LAN 컴패니언 포함 허브 서버를 시작했습니다.")
                        }
                      >
                        모바일 LAN 포함 시작
                      </button>
                    </>
                  )}
                </div>

                {remoteState?.running && (
                  <div className="account-guide">
                    {remoteState.mcpUrl && (
                      <div className="cap-link-row">
                        <span>MCP 허브</span>
                        <code>{remoteState.mcpUrl}</code>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => copyText(remoteState.mcpUrl!, "역방향 MCP URL")}
                        >
                          <Copy size={12} /> 복사
                        </button>
                      </div>
                    )}
                    {remoteState.openaiBaseUrl && (
                      <div className="cap-link-row">
                        <span>BYOK (/v1)</span>
                        <code>{remoteState.openaiBaseUrl}</code>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => copyText(remoteState.openaiBaseUrl!, "BYOK 프록시 URL")}
                        >
                          <Copy size={12} /> 복사
                        </button>
                      </div>
                    )}
                    {remoteState.token && (
                      <div className="cap-link-row">
                        <span>Bearer 토큰</span>
                        <code>{remoteState.token}</code>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => copyText(remoteState.token!, "Bearer 토큰")}
                        >
                          <Copy size={12} /> 복사
                        </button>
                      </div>
                    )}
                    {remoteState.url && (
                      <div className="cap-link-row">
                        <span>모바일 PWA</span>
                        <code>{remoteState.lanUrls?.[0] ?? remoteState.url}</code>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() =>
                            copyText(remoteState.lanUrls?.[0] ?? remoteState.url!, "모바일 PWA 링크")
                          }
                        >
                          <Copy size={12} /> 복사
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="panel-section">
                <h4>
                  <Mail size={14} /> OpenClaw 직결 & 이메일 자동 발송 릴레이
                </h4>
                <div className="split">
                  <label>
                    OpenClaw Gateway URL (로컬 또는 HTTPS)
                    <input
                      placeholder="http://127.0.0.1:18789"
                      value={openClawUrl}
                      onChange={(e) => setOpenClawUrl(e.target.value)}
                    />
                  </label>
                  <label>
                    OpenClaw Bearer 토큰 (선택)
                    <input
                      type="password"
                      placeholder="선택 입력"
                      value={openClawToken}
                      onChange={(e) => setOpenClawToken(e.target.value)}
                    />
                  </label>
                </div>
                <div className="split">
                  <label>
                    이메일 발송 릴레이 HTTPS URL (비워두면 기본 메일 앱 + 복사)
                    <input
                      placeholder="https://hook.example.com/send-email (Resend / n8n / Apps Script)"
                      value={emailRelayUrl}
                      onChange={(e) => setEmailRelayUrl(e.target.value)}
                    />
                  </label>
                  <label>
                    기본 발신자 이름/주소 (선택)
                    <input
                      placeholder="me@example.com"
                      value={emailDefaultFrom}
                      onChange={(e) => setEmailDefaultFrom(e.target.value)}
                    />
                  </label>
                </div>
                <div className="inline">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || !openClawUrl.trim()}
                    onClick={() =>
                      void runAction(async () => {
                        const res = await call(
                          "assistant_openclaw_test",
                          openClawUrl.trim(),
                          openClawToken.trim() || undefined,
                        )
                        if (!res.ok) throw new Error(res.message)
                        setNotice(res.message)
                      })
                    }
                  >
                    OpenClaw 연결 테스트
                  </button>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      saveConfigPatch(
                        {
                          openClawUrl: openClawUrl.trim() || undefined,
                          openClawToken: openClawToken.trim() || undefined,
                          emailRelayUrl: emailRelayUrl.trim() || undefined,
                          emailDefaultFrom: emailDefaultFrom.trim() || undefined,
                          agentEmails,
                          agentWebhooks,
                        },
                        "연동 엔드포인트 설정을 저장했습니다.",
                      )
                    }
                  >
                    연동 설정 저장
                  </button>
                </div>
              </div>

              {(["korean_life", "global_bigtech", "errand_oss"] as ExternalAgentGroup[]).map((group) => {
                const members = EXTERNAL_AGENT_LIST.filter((a) => a.group === group)
                return (
                  <div key={group} className="panel-section">
                    <h4>{GROUP_META[group].title}</h4>
                    <p>{GROUP_META[group].subtitle}</p>
                    <div className="agent-hub-grid">
                      {members.map((ag) => (
                        <div key={ag.id} className="agent-hub-card">
                          <div className="agent-hub-head">
                            <div>
                              <strong>{ag.name}</strong>
                              <small>{ag.vendor}</small>
                            </div>
                            <span className="assistant-pill">{CHANNEL_LABELS[ag.channel]}</span>
                          </div>
                          <p>{ag.summary}</p>
                          <div className="agent-cap-list">
                            {ag.capabilities.map((cap) => (
                              <span key={cap} className="agent-cap-chip">
                                {cap}
                              </span>
                            ))}
                          </div>
                          {ag.supportsEmailInbox && (
                            <input
                              className="agent-mini-input"
                              placeholder={`${ag.name} 전용 수신 이메일 (선택)`}
                              value={agentEmails[ag.id] ?? ""}
                              onChange={(e) =>
                                setAgentEmails((old) => ({ ...old, [ag.id]: e.target.value }))
                              }
                            />
                          )}
                          {ag.channel === "webhook" && (
                            <input
                              className="agent-mini-input"
                              placeholder={`${ag.name} Webhook URL (HTTPS 또는 localhost)`}
                              value={agentWebhooks[ag.id] ?? ""}
                              onChange={(e) =>
                                setAgentWebhooks((old) => ({ ...old, [ag.id]: e.target.value }))
                              }
                            />
                          )}
                          <div className="inline">
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => {
                                setManualAgent(ag.id)
                                setTab("briefing")
                              }}
                            >
                              작업 위임
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                void runAction(async () => {
                                  await call("assistant_open_agent", ag.id)
                                }, `${ag.name} 공식 페이지를 열었습니다.`)
                              }
                            >
                              <ExternalLink size={12} /> 공식 열기
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}
            </>
          )}
        </div>
      </div>
      <footer>
        <span className="spacer" />
        <button className="primary" onClick={close}>
          완료
        </button>
      </footer>
    </Modal>
  )
}

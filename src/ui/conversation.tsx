import { useLayoutEffect, useRef, useState } from "react"
import {
  ArrowRightLeft,
  Bot,
  Box,
  Calendar,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
import {
  EXTERNAL_AGENTS,
  isExternalAgentId,
  type DelegationItem,
} from "../shared/assistant.ts"
import { active, type Action, type Entry, type Run } from "../shared/model.ts"
import { isProvider, providers, type TokenUsage } from "../shared/cloud.ts"
import { catalog } from "../shared/profiles.ts"
import { IconButton, State, stateNames } from "./common.tsx"
import { Markdown } from "./markdown.tsx"

type Control = (id: string, action: Action, key?: string) => void
type Line = {
  entry: Entry
  text: string
  usage?: TokenUsage
  tools?: Entry[]
}

function lines(events: Entry[]) {
  const result: Line[] = []
  const streams = new Map<string, Line>()
  const lastStreamByRun = new Map<string, Line>()
  for (const entry of events) {
    const { kind, body } = entry
    if (kind === "stream") {
      const id = String(body.attempt)
      const previous = streams.get(id)
      if (previous) {
        previous.text += String(body.text)
        continue
      }
      const row: Line = { entry, text: String(body.text) }
      streams.set(id, row)
      lastStreamByRun.set(entry.run, row)
      result.push(row)
      continue
    }
    if (kind === "agent_tool") {
      const prev = result.at(-1)
      if (prev && prev.entry.kind === "agent_tool_group" && prev.entry.run === entry.run) {
        const last = prev.tools!.at(-1)?.body
        if (last?.status === "running" && last.tool === body.tool && last.attempt === body.attempt &&
            body.status !== "running" && (body.tool === "브라우저" || last.summary === body.summary)) {
          prev.tools!.pop()
        }
        prev.tools!.push(entry)
        continue
      }
      result.push({
        entry: { ...entry, kind: "agent_tool_group" },
        text: "",
        tools: [entry],
      })
      continue
    }
    if (kind === "result" && body.node === "message") {
      const target = lastStreamByRun.get(entry.run)
      if (target && body.usage && typeof body.usage === "object") {
        target.usage = body.usage as TokenUsage
      }
      continue
    }
    if (
      kind === "write_start" ||
      (kind === "profile" && ["running", "complete"].includes(String(body.state))) ||
      (kind === "status" && ["running", "queued"].includes(String(body.state))) ||
      (kind === "tool" && body.operation === "chat")
    )
      continue
    result.push({ entry, text: String(body.text ?? "") })
  }
  return result
}

function formatTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function formatUsageLine(usage: TokenUsage) {
  const parts: string[] = []
  if (typeof usage.input === "number") {
    const cacheTotal = usage.input + (usage.cacheRead ?? 0)
    const cachePct =
      usage.cacheRead && cacheTotal > 0 ? Math.round((usage.cacheRead / cacheTotal) * 100) : 0
    parts.push(
      cachePct > 0
        ? `입력 ${formatTokens(usage.input)} (캐시 ${cachePct}%)`
        : `입력 ${formatTokens(usage.input)}`,
    )
  } else if (typeof usage.cacheRead === "number" && usage.cacheRead > 0) {
    parts.push(`캐시 ${formatTokens(usage.cacheRead)}`)
  }
  if (typeof usage.output === "number") parts.push(`출력 ${formatTokens(usage.output)}`)
  if (typeof usage.thinking === "number" && usage.thinking > 0) parts.push(`추론 ${formatTokens(usage.thinking)}`)
  if (typeof usage.overheadChars === "number") {
    parts.push(
      usage.overheadChars === 0
        ? "추가 오버헤드 0 (일반 CLI 동일)"
        : `인계 문맥 +${usage.overheadChars.toLocaleString("ko-KR")}자`,
    )
  }
  return parts.join(" · ")
}

function formatShortReset(epochSec: unknown) {
  if (typeof epochSec !== "number" || !Number.isFinite(epochSec)) return ""
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function diffStats(patch: string) {
  let added = 0
  let removed = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++
    else if (line.startsWith("-") && !line.startsWith("---")) removed++
  }
  return { added, removed }
}

function AssistantMessage({
  profile,
  time,
  text,
  usage,
}: {
  profile: string
  time: string
  text: string
  usage?: TokenUsage
}) {
  const [copied, setCopied] = useState(false)
  const usageText = usage ? formatUsageLine(usage) : ""
  const copyAll = () => {
    void navigator.clipboard?.writeText(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <section className="assistant-line">
      <header>
        <img width={24} src="./icon.png" alt="" />
        <strong>{profile}</strong>
        <time>{time}</time>
        <button type="button" className="copy-msg-btn" title="응답 전체 복사" onClick={copyAll}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "복사됨" : "복사"}
        </button>
      </header>
      <div className="assistant-content">
        <Markdown text={text} />
      </div>
      {usageText && <footer className="usage-meta">{usageText}</footer>}
    </section>
  )
}

function EventLine({
  line,
  busy,
  inspect,
  onRewind,
  delegationMap,
  onApproveDelegation,
  onRejectDelegation,
  onOpenAssistant,
}: {
  line: Line
  busy: boolean
  inspect: () => void
  onRewind?: (checkpointId: string) => void
  delegationMap?: Map<string, DelegationItem>
  onApproveDelegation?: (id: string) => void
  onRejectDelegation?: (id: string) => void
  onOpenAssistant?: (tab?: "briefing" | "calendar" | "vault" | "agents") => void
}) {
  const {
    entry: { kind, body, stamp },
    text,
    usage,
    tools,
  } = line
  const rawProfile = String(body.profile || "")
  const baseProfile = isProvider(rawProfile)
    ? providers[rawProfile].name
    : catalog[rawProfile]?.name || rawProfile
  const accountLabel =
    typeof body.accountName === "string" && body.accountName
      ? `${baseProfile} · ${body.accountName}`
      : baseProfile
  const profile =
    typeof body.model === "string" && body.model
      ? `${accountLabel} · ${body.model}`
      : accountLabel
  const time = new Date(stamp * 1000).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
  if (kind === "assistant_digest") {
    return (
      <section className="assistant-digest-card">
        <header>
          <span className="assistant-card-lead">
            <Calendar size={14} />
            <strong>24시 비서 · 즉시 일정 브리핑</strong>
            <span className="assistant-pill ok">0토큰 로컬</span>
          </span>
          {onOpenAssistant && (
            <button type="button" className="assistant-link-btn" onClick={() => onOpenAssistant("calendar")}>
              캘린더 열기
            </button>
          )}
        </header>
        <div className="assistant-digest-headline">{String(body.headline || "")}</div>
        <pre>{String(body.summaryText || "")}</pre>
      </section>
    )
  }
  if (kind === "assistant_triage") {
    const rawItems = Array.isArray(body.delegations)
      ? (body.delegations as {
          id?: string
          title?: string
          targetAgent?: string
          channel?: string
          approvalLevel?: string
          status?: string
          chainAfterAi?: boolean
        }[])
      : []
    const savedFactCount = Number(body.savedFactCount ?? 0)
    const statusText: Record<string, string> = {
      pending_approval: "승인 대기",
      queued: "대기열",
      in_progress: "진행 중",
      awaiting_user: "확인 대기",
      completed: "완료됨",
      failed: "실패",
      rejected: "거절됨",
    }
    return (
      <section className="assistant-triage-card">
        <header>
          <span className="assistant-card-lead">
            <Bot size={14} />
            <strong>24시 비서 · 자동 분류</strong>
            <span className="assistant-pill">{String(body.summary || "요청 분류 완료")}</span>
            {savedFactCount > 0 && (
              <span className="assistant-pill ok">
                <Sparkles size={11} /> 개인 정리함 +{savedFactCount}
              </span>
            )}
          </span>
          {onOpenAssistant && (
            <button type="button" className="assistant-link-btn" onClick={() => onOpenAssistant("briefing")}>
              24시 비서 열기
            </button>
          )}
        </header>
        {rawItems.length > 0 && (
          <div className="assistant-triage-list">
            {rawItems.map((item, idx) => {
              const id = String(item.id || idx)
              const live = item.id ? delegationMap?.get(item.id) : undefined
              const st = live?.status ?? item.status ?? "pending_approval"
              const agentId = live?.targetAgent ?? item.targetAgent
              const agentName = isExternalAgentId(agentId) ? EXTERNAL_AGENTS[agentId].name : undefined
              const isChain = live?.payload?.chainAfterAi ?? !!item.chainAfterAi
              return (
                <div key={id} className="assistant-triage-row">
                  <div className="assistant-triage-info">
                    <strong>{live?.title ?? item.title ?? "위임 작업"}</strong>
                    <div className="assistant-triage-tags">
                      <span className={"assistant-pill " + st}>{statusText[st] ?? st}</span>
                      {agentName && <span className="assistant-pill agent">{agentName}</span>}
                      {isChain && <span className="assistant-pill chain">AI 결과 연계</span>}
                      {(live?.approvalLevel ?? item.approvalLevel) === "L3_handoff" && (
                        <span className="assistant-pill warn">L3 공식 앱 확인</span>
                      )}
                    </div>
                    {(live?.resultSummary || live?.dispatchNote) && (
                      <small>{live.resultSummary || live.dispatchNote}</small>
                    )}
                  </div>
                  {item.id && st === "pending_approval" && (
                    <div className="assistant-triage-actions">
                      {onApproveDelegation && (
                        <button
                          type="button"
                          className="primary"
                          onClick={() => onApproveDelegation(item.id!)}
                        >
                          <Check size={12} /> 승인 · 실행
                        </button>
                      )}
                      {onRejectDelegation && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => onRejectDelegation(item.id!)}
                        >
                          거절
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>
    )
  }
  if (kind === "cloud_pending")
    return (
      <section className="draft-line">
        <div className="user-line">
          <div>{text}</div>
        </div>
        <span>
          Codex Cloud · {String(body.environment)} / {String(body.branch)} ·{" "}
          {Array.isArray(body.order) ? "자동 인계 제출" : "제출 시도"}
        </span>
      </section>
    )
  if (kind === "cloud_submitted")
    return (
      <section className="draft-line">
        <span>클라우드 작업 접수 · 공식 작업 열기에서 결과와 후속 요청을 확인하세요.</span>
        <code>{String(body.link)}</code>
      </section>
    )
  if (kind === "cloud_unknown")
    return <div className="error">접수 결과 미확인 · 다시 보내기 전에 공식 작업 목록을 확인하세요.</div>
  if (kind === "cloud_draft")
    return (
      <section className="draft-line">
        <div className="user-line">
          <div>{text}</div>
        </div>
        <span>
          {String(body.provider)} · {String(body.alias)}에 붙여 넣을 요청을 복사했습니다. 공식 창에서
          전송하세요.
        </span>
      </section>
    )
  if (kind === "user") {
    const attachments = Array.isArray(body.attachments)
      ? (body.attachments as { id?: string; name?: string; previewDataUrl?: string }[])
      : []
    return (
      <div className="user-line">
        <div>
          {attachments.length > 0 && (
            <div className="user-attachments">
              {attachments.map((att, idx) => (
                <figure key={att.id || idx} className="user-att-chip">
                  {att.previewDataUrl ? (
                    <img src={att.previewDataUrl} alt={att.name || "첨부 이미지"} />
                  ) : (
                    <span>🖼 {att.name || "이미지"}</span>
                  )}
                </figure>
              ))}
            </div>
          )}
          {text}
        </div>
      </div>
    )
  }
  if (kind === "checkpoint") {
    const cpId = String(body.checkpointId || "")
    const count = Number(body.fileCount ?? 0)
    return (
      <div className="checkpoint-line">
        <RotateCcw size={13} />
        <span>체크포인트 저장됨 ({count}개 파일)</span>
        {cpId && onRewind && (
          <button
            type="button"
            className="checkpoint-rewind-btn"
            disabled={busy}
            onClick={() => onRewind(cpId)}
          >
            이 시점으로 되돌리기
          </button>
        )}
      </div>
    )
  }
  if (kind === "rewind") {
    return (
      <div className="checkpoint-line restored">
        <RotateCcw size={13} />
        <span>
          체크포인트 복원 완료 · 복원 {Number(body.restored ?? 0)}개 / 신규 정리 {Number(body.removed ?? 0)}개
        </span>
      </div>
    )
  }
  if (kind === "compact") {
    return (
      <details className="event-line compact">
        <summary>
          <Box size={14} />
          <span>컨텍스트 압축 완료 · 이전 메시지 {Number(body.count ?? 0)}개 요약됨</span>
          <ChevronRight size={13} />
        </summary>
        <pre>{String(body.summary || "")}</pre>
      </details>
    )
  }
  if (kind === "hook") {
    const ok = body.ok === true
    return (
      <details className={"event-line hook " + (ok ? "ok" : "err")}>
        <summary>
          <Terminal size={14} />
          <span>
            훅 · {String(body.name || "Hook")} ({String(body.event || "")}) — {ok ? "통과" : `실패 (${String(body.code ?? "")})`}
          </span>
          <ChevronRight size={13} />
        </summary>
        <pre>{String(body.output || "(출력 없음)")}</pre>
      </details>
    )
  }
  if (kind === "stream") {
    return <AssistantMessage profile={profile} time={time} text={text} usage={usage} />
  }
  if (kind === "agent_tool_group" && tools?.length) {
    const lastTool = tools.at(-1)!
    const anyRunning = busy && lastTool.body.status === "running"
    const failed = tools.filter((t) => t.body.status === "error").length
    const lastSummary =
      typeof lastTool.body.summary === "string" && lastTool.body.summary ? ` ${lastTool.body.summary}` : ""
    return (
      <details className="event-line agent_tool_group" open={anyRunning || failed > 0}>
        <summary>
          {anyRunning ? <Loader2 size={14} className="spin" /> : <Wrench size={13} />}
          <span>
            {anyRunning ? "실행 중" : failed ? `실패·거절 ${failed}건` : "실행됨"} {String(lastTool.body.tool || "도구")}
            {tools.length > 1 ? ` 외 ${tools.length - 1}개` : ""}
            {lastSummary ? ` ·${lastSummary}` : ""}
          </span>
          <ChevronRight size={13} />
        </summary>
        <div className="tool-timeline">
          {tools.map((item) => {
            const st = String(item.body.status ?? "done")
            const summary = typeof item.body.summary === "string" ? item.body.summary : ""
            return (
              <div key={item.seq} className={"tool-step " + st}>
                <span className="tool-icon" aria-hidden="true">
                  {st === "running" ? (
                    <Loader2 size={12} className="spin" />
                  ) : st === "error" ? (
                    <X size={12} />
                  ) : (
                    <Check size={12} />
                  )}
                </span>
                <span className="tool-name">{String(item.body.tool || "도구")}</span>
                {summary && <span className="tool-summary">{summary}</span>}
                <span className="tool-state">
                  {st === "error" ? "오류" : st === "running" ? "실행 중" : "완료"}
                </span>
              </div>
            )
          })}
        </div>
        <BrowserCaptures tools={tools} />
      </details>
    )
  }
  if (kind === "workflow")
    return (
      <button className="workflow-line" onClick={inspect}>
        <GitBranch size={18} />
        <b>{String(body.name)}</b>
        <time>{time}</time>
        <ChevronRight size={15} />
      </button>
    )
  if (kind === "status")
    return (
      <button className="status-line" onClick={inspect}>
        <State value={String(body.state)} />
        {body.state === "waiting" && body.resumeAt
          ? `${formatShortReset(body.resumeAt)} 자동 재개 예정`
          : "실행 기록"}
        <ChevronRight size={14} />
      </button>
    )
  if (kind === "file") {
    const patch = String(body.diff ?? "")
    const { added, removed } = diffStats(patch)
    return (
      <details className="event-line file">
        <summary>
          <FileCode2 size={15} />
          <span>
            {String(body.path)} · {body.change === "created" ? "새 파일" : "수정"}
          </span>
          {(added > 0 || removed > 0) && (
            <span className="diff-count">
              {added > 0 && <b className="plus">+{added}</b>}
              {removed > 0 && <b className="minus">-{removed}</b>}
            </span>
          )}
          <ChevronRight size={13} />
        </summary>
        <pre>
          {patch.split("\n").map((s, i) => (
            <div key={i} className={s.startsWith("+") ? "plus" : s.startsWith("-") ? "minus" : ""}>
              {s || " "}
            </div>
          ))}
        </pre>
      </details>
    )
  }
  const resetText = formatShortReset(body.resetsAt)
  const labels: Record<string, string> = {
    tool: `${body.node} · ${body.operation}`,
    profile: `${profile} · ${stateNames[String(body.state)] || body.state}${resetText ? ` (${resetText} 갱신)` : ""}`,
    profile_skip: resetText
      ? `${profile} · 한도 소진(${resetText} 갱신)으로 건너뜀`
      : `${profile} · 공유 한도 소진으로 건너뜀`,
    node: `${body.node} · ${body.message || stateNames[String(body.state)] || body.state}`,
    result: `${body.node} · ${stateNames[String(body.state)] || "완료"}`,
    handoff:
      typeof body.from === "string" && body.from && typeof body.to === "string" && body.to
        ? `${body.from} → ${body.to}로 작업 자동 인계${body.hasGitState ? " (Git 변경 상태 포함)" : ""}`
        : `${profile}에 작업 인계`,
    auto_resume: `한도 갱신 시각 도달 · 자동 재개`,
    test: String(body.summary),
  }
  const Icon =
    kind === "handoff" ? ArrowRightLeft : kind === "test" ? Terminal : Box
  return (
    <details className={"event-line " + kind}>
      <summary>
        <Icon size={15} />
        {labels[kind] ?? kind}
        <ChevronRight size={13} />
      </summary>
      <pre>{JSON.stringify(body, null, 2)}</pre>
    </details>
  )
}

function BrowserCaptures({ tools }: { tools: Entry[] }) {
  const [selected, select] = useState<number>()
  const captures = tools.filter(({ body }) =>
    typeof body.preview === "string" && body.preview.startsWith("data:image/jpeg;base64,"),
  )
  const current = captures.find((item) => item.seq === selected) ?? captures.at(-1)
  if (!current) return null
  return (
    <figure className="browser-capture">
      <figcaption>{String(current.body.summary)}</figcaption>
      <img src={String(current.body.preview)} alt="AI 브라우저 검사 화면" loading="lazy" />
      {captures.length > 1 && <div>
        {captures.map(({ seq, body }, index) => (
          <button key={seq} type="button" aria-pressed={seq === current.seq} onClick={() => select(seq)}>
            {index + 1}. {String(body.summary).split(" · ")[0]}
          </button>
        ))}
      </div>}
    </figure>
  )
}

export function ConversationLog({
  events,
  busy,
  inspect,
  onRewind,
  delegationMap,
  onApproveDelegation,
  onRejectDelegation,
  onOpenAssistant,
}: {
  events: Entry[]
  busy: boolean
  inspect: (id: string) => void
  onRewind?: (checkpointId: string) => void
  delegationMap?: Map<string, DelegationItem>
  onApproveDelegation?: (id: string) => void
  onRejectDelegation?: (id: string) => void
  onOpenAssistant?: (tab?: "briefing" | "calendar" | "vault" | "agents") => void
}) {
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight
  }, [events.length, busy])
  return (
    <div
      className="scroll-chat"
      ref={log}
      onScroll={({ currentTarget: el }) => {
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
      }}
    >
      <div className="conversation">
        {lines(events).map((line) => (
          <EventLine
            key={line.entry.seq}
            line={line}
            busy={busy}
            inspect={() => inspect(line.entry.run)}
            onRewind={onRewind}
            delegationMap={delegationMap}
            onApproveDelegation={onApproveDelegation}
            onRejectDelegation={onRejectDelegation}
            onOpenAssistant={onOpenAssistant}
          />
        ))}
        {busy && (
          <div className="typing">
            <i />
            <i />
            <i />
          </div>
        )}
      </div>
    </div>
  )
}

export function RunHistory({
  runs,
  selected,
  onSelect,
  control,
  close,
}: {
  runs: Run[]
  selected?: string
  onSelect: (id: string) => void
  control: Control
  close: () => void
}) {
  const run = runs.find((r) => r.id === selected) ?? runs[0]
  const [opened, setOpened] = useState("")
  return (
    <aside className="run-pane">
      <header>
        <h3>실행 기록</h3>
        <IconButton title="기록 닫기" icon={X} click={close} />
      </header>
      {!run ? (
        <p>요청을 보내면 실행 결과가 여기에 표시됩니다.</p>
      ) : (
        <>
          <div className="run-list">
            {runs.map((item) => (
              <button
                key={item.id}
                className={item === run ? "selected" : ""}
                onClick={() => {
                  onSelect(item.id)
                  setOpened("")
                }}
              >
                <span>{item.name}</span>
                <State value={item.state} />
              </button>
            ))}
          </div>
          <div className="run-info">
            <div className="run-controls">
              {run.state === "running" && (
                <button onClick={() => control(run.id, "pause")}>
                  <Pause />
                  일시정지
                </button>
              )}
              {["paused", "waiting"].includes(run.state) && (
                <button onClick={() => control(run.id, "resume")}>
                  <Play />
                  재개
                </button>
              )}
              {(active.has(run.state) || ["paused", "waiting", "failed"].includes(run.state)) && (
                <button onClick={() => control(run.id, "cancel")}>
                  <Square />
                  중지
                </button>
              )}
            </div>
            <details>
              <summary>실행 정보 · {run.id.slice(0, 8)}</summary>
              <pre>
                {JSON.stringify(
                  {
                    id: run.id,
                    revision: run.revision,
                    inputs: run.inputs,
                    profiles: run.profiles,
                    node_profiles: run.node_profiles,
                    resources: run.resources,
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
            <h4>노드와 시도</h4>
            {Object.entries(run.steps).map(([key, step]) => {
              const act = (action: Action) => control(run.id, action, key)
              return (
                <div key={key} className="step">
                  <button onClick={() => setOpened(opened === key ? "" : key)}>
                    <b>{key}</b>
                    <State value={step.state} />
                  </button>
                  <div className="run-controls">
                    {["running", "pending"].includes(step.state) && (
                      <button onClick={() => act("pause_node")}>
                        <Pause />
                        정지
                      </button>
                    )}
                    {step.state === "paused" && (
                      <button onClick={() => act("resume_node")}>
                        <Play />
                        재개
                      </button>
                    )}
                    {["running", "pending", "paused", "waiting"].includes(step.state) && (
                      <button onClick={() => act("cancel_node")}>
                        <Square />
                        취소
                      </button>
                    )}
                    {["failed", "waiting"].includes(step.state) && !active.has(run.state) && (
                      <button onClick={() => act("retry")}>
                        <RotateCcw />
                        재시도 준비
                      </button>
                    )}
                  </div>
                  {step.state === "uncertain" && step.effect && (
                    <>
                      <p>{step.effect.path} 파일을 확인하세요.</p>
                      <pre>{step.effect.change?.diff}</pre>
                      <div className="run-controls">
                        {step.effect.outputs && (
                          <button onClick={() => act("confirm_complete")}>
                            <Check />
                            쓰기 완료
                          </button>
                        )}
                        <button onClick={() => act("confirm_retry")}>재시도 준비</button>
                      </div>
                    </>
                  )}
                  {opened === key && (
                    <pre>{JSON.stringify({ attempts: step.attempts, outputs: step.outputs }, null, 2)}</pre>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}
    </aside>
  )
}

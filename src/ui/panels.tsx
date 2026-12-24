import { useCallback, useEffect, useState } from "react"
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CalendarClock,
  CheckCircle2,
  GitBranch,
  GitFork,
  GitMerge,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react"
import { providers, type Provider } from "../shared/cloud.ts"
import type {
  DoctorCheck,
  DoctorReport,
  ScheduleKind,
  ScheduleTask,
  UsageStats,
  WorktreeInfo,
} from "../shared/features.ts"
import type { Overview, Session } from "../shared/model.ts"
import { call, ErrorLine, IconButton, message, Modal } from "./common.tsx"
import { ServiceMark } from "./cloud.tsx"

const ALL_PROVS: Provider[] = ["claude", "codex", "gemini", "command"]

function fmtTokens(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function fmtClock(epochSec?: number) {
  if (!epochSec) return "—"
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function AgentViewModal({
  overview,
  session,
  busy,
  onSelectSession,
  refresh,
  close,
}: {
  overview: Overview
  session: Session
  busy: boolean
  onSelectSession: (id: string) => void
  refresh: () => Promise<void>
  close: () => void
}) {
  const [fanPrompt, setFanPrompt] = useState("")
  const [picked, setPicked] = useState<Provider[]>(["claude", "codex"])
  const [useWorktrees, setUseWorktrees] = useState(true)
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([])
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  const loadWorktrees = useCallback(async () => {
    if (overview.remote) return
    try {
      setWorktrees(await call("worktree_list", session.id))
    } catch {
      setWorktrees([])
    }
  }, [overview.remote, session.id])

  useEffect(() => {
    void loadWorktrees()
  }, [loadWorktrees])

  const toggleProv = (prov: Provider) => {
    setPicked((old) =>
      old.includes(prov) ? old.filter((p) => p !== prov) : [...old, prov],
    )
  }

  const runFanout = async () => {
    if (!fanPrompt.trim() || picked.length < 2) return
    setRunning(true)
    setError("")
    setNotice("")
    try {
      const res = await call("fanout_run", session.id, fanPrompt.trim(), picked, useWorktrees)
      await refresh()
      await loadWorktrees()
      setFanPrompt("")
      setNotice(`${res.sessions.length}개 병렬 비교 세션을 시작했습니다.`)
    } catch (e) {
      setError(message(e))
    } finally {
      setRunning(false)
    }
  }

  const accountById = new Map(overview.accounts.map((a) => [a.id, a]))
  const resourceById = new Map(overview.resources.map((r) => [r.id, r]))

  return (
    <Modal title="병렬 에이전트 뷰 · 동시 비교 (Fan-out) · Worktree" wide onClose={close}>
      <div className="modal-content">
        <ErrorLine text={error} />
        {notice && <div className="account-feedback">{notice}</div>}

        <div className="panel-section">
          <h4>다중 AI 동시 실행 비교 (Fan-out)</h4>
          <p>
            같은 요청을 2개 이상의 AI에 동시에 실행하고 결과를 비교해 가장 좋은 변경만 채택하세요.
          </p>
          <div className="fanout-providers">
            {ALL_PROVS.map((prov) => {
              const active = picked.includes(prov)
              const hasAcc = overview.accounts.some((a) => a.provider === prov)
              return (
                <button
                  key={prov}
                  type="button"
                  className={"fanout-pill" + (active ? " chosen" : "")}
                  onClick={() => toggleProv(prov)}
                >
                  <ServiceMark provider={prov} />
                  <span>{providers[prov].name}</span>
                  <small>{hasAcc ? "연결됨" : "Mock"}</small>
                </button>
              )
            })}
          </div>
          <textarea
            rows={2}
            aria-label="병렬 비교 프롬프트"
            placeholder="예: 로그인 폼 검증 로직을 리팩터링하고 테스트를 추가해 줘."
            value={fanPrompt}
            onChange={(e) => setFanPrompt(e.target.value)}
          />
          <div className="inline">
            <label className="inline-check">
              <input
                type="checkbox"
                checked={useWorktrees}
                onChange={(e) => setUseWorktrees(e.target.checked)}
              />
              <span>Git 저장소일 때 AI별 독립 Worktree 격리 생성</span>
            </label>
            <span className="spacer" />
            <button
              type="button"
              className="primary"
              disabled={running || picked.length < 2 || !fanPrompt.trim()}
              onClick={() => void runFanout()}
            >
              <Play size={14} />
              {picked.length}개 AI 동시 실행
            </button>
          </div>
        </div>

        <div className="panel-section">
          <div className="inline">
            <h4>활성 · 최근 세션 ({overview.sessions.length})</h4>
            <span className="spacer" />
            <button
              type="button"
              className="secondary"
              disabled={running || busy}
              onClick={() => {
                setRunning(true)
                setError("")
                void call("worktree_create", session.id)
                  .then(async (res) => {
                    await refresh()
                    await loadWorktrees()
                    setNotice(`격리 Worktree 생성: ${res.worktree.branch}`)
                  })
                  .catch((e) => setError(message(e)))
                  .finally(() => setRunning(false))
              }}
            >
              <GitBranch size={14} />
              새 Worktree 세션
            </button>
          </div>

          <div className="agent-board-grid">
            {overview.sessions.slice(0, 12).map((item) => {
              const res = resourceById.get(item.resource)
              const acc = item.cloudAccount ? accountById.get(item.cloudAccount) : undefined
              const isCurrent = item.id === session.id
              return (
                <div key={item.id} className={"agent-card" + (isCurrent ? " current" : "")}>
                  <div className="agent-card-head">
                    <strong>{item.name === "New session" ? "새 세션" : item.name}</strong>
                    {isCurrent && <span className="inline-badge">현재</span>}
                  </div>
                  <div className="agent-card-meta">
                    <span>{res?.id === "demo" ? "예제 프로젝트" : (res?.name ?? "폴더")}</span>
                    <span>·</span>
                    <span>
                      {item.autoSwitch
                        ? "자동 전환"
                        : acc
                          ? `${providers[acc.provider].name}`
                          : "로컬 PC"}
                    </span>
                    {item.worktreeBranch && (
                      <>
                        <span>·</span>
                        <code>{item.worktreeBranch}</code>
                      </>
                    )}
                  </div>
                  <div className="agent-card-actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        onSelectSession(item.id)
                        close()
                      }}
                    >
                      열기
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() =>
                        void call("fork_session", item.id)
                          .then(async () => {
                            await refresh()
                            setNotice("세션을 분기(Fork)했습니다.")
                          })
                          .catch((e) => setError(message(e)))
                      }
                    >
                      <GitFork size={13} />
                      분기
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        {worktrees.length > 0 && (
          <div className="panel-section">
            <h4>Git Worktree 목록 ({worktrees.length})</h4>
            <div className="failover-list">
              {worktrees.map((wt) => (
                <div key={wt.path} className="pool-card">
                  <div className="pool-card-head">
                    <GitBranch size={15} />
                    <div className="pool-meta">
                      <strong>{wt.branch}</strong>
                      <span>
                        {wt.isMain ? "메인 저장소" : wt.path} · {wt.head}
                      </span>
                    </div>
                    {!wt.isMain && (
                      <div className="pool-card-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={running}
                          onClick={() =>
                            void call("worktree_merge", session.id, wt.path)
                              .then(async (r) => {
                                setNotice(r.message)
                                await loadWorktrees()
                              })
                              .catch((e) => setError(message(e)))
                          }
                        >
                          <GitMerge size={13} />
                          메인에 병합
                        </button>
                        <IconButton
                          icon={Trash2}
                          title="Worktree 삭제"
                          disabled={running}
                          click={() =>
                            void call("worktree_remove", session.id, wt.path)
                              .then(async () => {
                                await refresh()
                                await loadWorktrees()
                                setNotice(`삭제 완료: ${wt.branch}`)
                              })
                              .catch((e) => setError(message(e)))
                          }
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      <footer>
        <button className="primary" onClick={close}>
          닫기
        </button>
      </footer>
    </Modal>
  )
}

export function SchedulesModal({
  overview,
  session,
  onSelectSession,
  refresh,
  close,
}: {
  overview: Overview
  session: Session
  onSelectSession: (id: string) => void
  refresh: () => Promise<void>
  close: () => void
}) {
  const [tasks, setTasks] = useState<ScheduleTask[]>([])
  const [name, setName] = useState("")
  const [prompt, setPrompt] = useState("")
  const [resourceId, setResourceId] = useState(session.resource)
  const [provider, setProvider] = useState<Provider | "auto">("auto")
  const [kind, setKind] = useState<ScheduleKind>("interval")
  const [intervalMinutes, setIntervalMinutes] = useState(60)
  const [cron, setCron] = useState("0 9 * * 1-5")
  const [fireAtText, setFireAtText] = useState(() => {
    const d = new Date(Date.now() + 3600_000)
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
  })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    try {
      setTasks(await call("schedules_list"))
    } catch (e) {
      setError(message(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const createTask = async () => {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const fireAt = kind === "one_off" ? Math.floor(new Date(fireAtText).getTime() / 1000) : undefined
      await call("schedule_save", {
        name: name.trim(),
        prompt: prompt.trim(),
        resourceId,
        provider,
        kind,
        intervalMinutes: kind === "interval" ? intervalMinutes : undefined,
        cron: kind === "cron" ? cron.trim() : undefined,
        fireAt,
        enabled: true,
      })
      setName("")
      setPrompt("")
      setNotice("예약 작업을 등록했습니다.")
      await load()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="예약 작업 · 자동화 스케줄러 (Cron / 타이머)" wide onClose={close}>
      <div className="modal-content">
        <ErrorLine text={error} />
        {notice && <div className="account-feedback">{notice}</div>}

        <div className="panel-section">
          <h4>새 예약 작업 추가</h4>
          <div className="split">
            <label>
              작업 이름
              <input
                placeholder="예: 매일 아침 PR 및 테스트 점검"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              대상 프로젝트 폴더
              <select value={resourceId} onChange={(e) => setResourceId(e.target.value)}>
                {overview.resources.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.id === "demo" ? "예제 프로젝트" : r.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="split">
            <label>
              실행 방식
              <select value={kind} onChange={(e) => setKind(e.target.value as ScheduleKind)}>
                <option value="interval">주기 반복 (분 단위)</option>
                <option value="cron">Cron 표현식 (5필드)</option>
                <option value="one_off">1회 예약 시각</option>
              </select>
            </label>
            {kind === "interval" ? (
              <label>
                반복 간격 (분)
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                />
              </label>
            ) : kind === "cron" ? (
              <label>
                Cron 표현식 (분 시 일 월 요일)
                <input
                  placeholder="0 9 * * 1-5"
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                />
              </label>
            ) : (
              <label>
                실행 시각
                <input
                  type="datetime-local"
                  value={fireAtText}
                  onChange={(e) => setFireAtText(e.target.value)}
                />
              </label>
            )}
            <label>
              사용할 AI
              <select value={provider} onChange={(e) => setProvider(e.target.value as Provider | "auto")}>
                <option value="auto">통합 자동 전환</option>
                {ALL_PROVS.map((p) => (
                  <option key={p} value={p}>
                    {providers[p].name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            실행할 프롬프트
            <textarea
              rows={2}
              placeholder="예: 변경 사항과 테스트 상태를 점검하고 요약 리포트를 작성해 줘."
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>
          <div className="inline">
            <span className="spacer" />
            <button
              type="button"
              className="primary"
              disabled={busy || !name.trim() || !prompt.trim()}
              onClick={() => void createTask()}
            >
              <Plus size={14} />
              예약 등록
            </button>
          </div>
        </div>

        <div className="panel-section">
          <h4>등록된 예약 작업 ({tasks.length})</h4>
          {tasks.length === 0 ? (
            <p>아직 등록된 예약 작업이 없습니다. 위에서 정기 점검이나 자동화 작업을 추가하세요.</p>
          ) : (
            <div className="failover-list">
              {tasks.map((task) => (
                <div key={task.id} className="pool-card">
                  <div className="pool-card-head">
                    <CalendarClock size={16} />
                    <div className="pool-meta">
                      <strong>{task.name}</strong>
                      <span>
                        {task.kind === "cron"
                          ? `Cron: ${task.cron}`
                          : task.kind === "interval"
                            ? `${task.intervalMinutes}분마다`
                            : `1회 예약: ${fmtClock(task.fireAt)}`}
                        {" · "}다음 실행: {fmtClock(task.nextRunAt)}
                        {task.lastRunAt ? ` · 최근: ${fmtClock(task.lastRunAt)}` : ""}
                      </span>
                    </div>
                    <span className={"pool-badge " + (task.enabled ? "ready" : "off")}>
                      {task.enabled ? "활성" : "일시정지"}
                    </span>
                  </div>
                  <p className="schedule-prompt-preview">{task.prompt}</p>
                  <div className="pool-card-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void call("schedule_run_now", task.id)
                          .then(async (res) => {
                            await refresh()
                            await load()
                            setNotice(`"${task.name}" 작업을 지금 실행했습니다.`)
                            onSelectSession(res.sessionId)
                          })
                          .catch((e) => setError(message(e)))
                      }
                    >
                      <Play size={13} />
                      지금 실행
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        void call("schedule_save", { ...task, enabled: !task.enabled })
                          .then(load)
                          .catch((e) => setError(message(e)))
                      }
                    >
                      {task.enabled ? "일시정지" : "다시 켜기"}
                    </button>
                    {task.lastSessionId && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          onSelectSession(task.lastSessionId!)
                          close()
                        }}
                      >
                        결과 보기
                      </button>
                    )}
                    <IconButton
                      icon={Trash2}
                      title="예약 삭제"
                      click={() =>
                        void call("schedule_delete", task.id)
                          .then(load)
                          .catch((e) => setError(message(e)))
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <footer>
        <button className="primary" onClick={close}>
          완료
        </button>
      </footer>
    </Modal>
  )
}

export function DoctorUsageModal({
  sessionId,
  refresh,
  close,
}: {
  sessionId: string
  refresh: () => Promise<void>
  close: () => void
}) {
  const [tab, setTab] = useState<"doctor" | "usage">("doctor")
  const [report, setReport] = useState<DoctorReport>()
  const [stats, setStats] = useState<UsageStats>()
  const [loading, setLoading] = useState(false)
  const [fixing, setFixing] = useState<string>("")
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")

  const loadAll = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const [doc, st] = await Promise.all([
        call("run_doctor", sessionId),
        call("usage_stats"),
      ])
      setReport(doc)
      setStats(st)
    } catch (e) {
      setError(message(e))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const runFix = async (action: NonNullable<DoctorCheck["fixAction"]>) => {
    setFixing(action)
    setError("")
    setNotice("")
    try {
      const msg = await call("doctor_fix", action, sessionId)
      setNotice(msg)
      await refresh()
      await loadAll()
    } catch (e) {
      setError(message(e))
    } finally {
      setFixing("")
    }
  }

  return (
    <Modal title="자가 진단 (Doctor) · 사용량 대시보드" wide onClose={close}>
      <div className="account-grid">
        <div className="account-nav">
          <button className={tab === "doctor" ? "chosen" : ""} onClick={() => setTab("doctor")}>
            <Activity size={16} />
            <span>
              자가 진단 (Doctor)
              <small>CLI · 계정 · Git · 자동화</small>
            </span>
          </button>
          <button className={tab === "usage" ? "chosen" : ""} onClick={() => setTab("usage")}>
            <BarChart3 size={16} />
            <span>
              사용량 · 토큰 통계
              <small>캐시 적중률 · 자동 전환</small>
            </span>
          </button>
        </div>

        <div className="account-detail">
          <ErrorLine text={error} />
          {notice && <div className="account-feedback">{notice}</div>}

          {tab === "doctor" && (
            <>
              <div className="inline">
                <div className="settings-head">
                  <h3>시스템 자가 진단 (Doctor)</h3>
                  <p>CLI 설치, 계정 풀, Git, 자동화 상태를 점검하고 원클릭으로 복구합니다.</p>
                </div>
                <span className="spacer" />
                <button className="secondary" disabled={loading} onClick={() => void loadAll()}>
                  <RefreshCw size={14} className={loading ? "spin" : ""} />
                  다시 진단
                </button>
              </div>
              <div className="failover-list">
                {(report?.checks ?? []).map((chk) => (
                  <div key={chk.id} className="pool-card">
                    <div className="pool-card-head">
                      {chk.status === "ok" ? (
                        <CheckCircle2 size={16} color="#1f7a4c" />
                      ) : chk.status === "warn" ? (
                        <AlertTriangle size={16} color="#b47412" />
                      ) : (
                        <XCircle size={16} color="#c23c2a" />
                      )}
                      <div className="pool-meta">
                        <strong>{chk.title}</strong>
                        <span>{chk.detail}</span>
                      </div>
                      {chk.fixAction && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={!!fixing}
                          onClick={() => void runFix(chk.fixAction!)}
                        >
                          <Wrench size={13} />
                          {fixing === chk.fixAction ? "처리 중…" : chk.fixLabel || "복구"}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === "usage" && stats && (
            <>
              <div className="settings-head">
                <h3>통합 사용량 · 토큰 통계</h3>
                <p>모든 세션의 실행 횟수, 캐시 적중률, 자동 전환 및 체크포인트 기록을 집계합니다.</p>
              </div>
              <div className="usage-kpi-grid">
                <div className="usage-kpi">
                  <small>총 실행 / 완료</small>
                  <strong>
                    {stats.totalRuns} / {stats.completedRuns}
                  </strong>
                </div>
                <div className="usage-kpi">
                  <small>자동 인계(전환)</small>
                  <strong>{stats.failoverCount}회</strong>
                </div>
                <div className="usage-kpi">
                  <small>체크포인트</small>
                  <strong>{stats.checkpointCount}개</strong>
                </div>
                <div className="usage-kpi">
                  <small>캐시 적중률</small>
                  <strong>{stats.cacheHitRate}%</strong>
                </div>
                <div className="usage-kpi">
                  <small>입력 / 캐시 토큰</small>
                  <strong>
                    {fmtTokens(stats.totalInputTokens)} / {fmtTokens(stats.totalCacheReadTokens)}
                  </strong>
                </div>
                <div className="usage-kpi">
                  <small>출력 / 추론 토큰</small>
                  <strong>
                    {fmtTokens(stats.totalOutputTokens)} / {fmtTokens(stats.totalThinkingTokens)}
                  </strong>
                </div>
              </div>

              <h4>AI별 실행 및 토큰 분포</h4>
              {stats.byProvider.length === 0 ? (
                <p>아직 기록된 실행 통계가 없습니다.</p>
              ) : (
                <div className="failover-list">
                  {stats.byProvider.map((row) => (
                    <div key={row.provider} className="pool-card">
                      <div className="pool-card-head">
                        <Layers size={15} />
                        <div className="pool-meta">
                          <strong>{row.provider}</strong>
                          <span>
                            실행 {row.runs}회 · 입력 {fmtTokens(row.inputTokens)} · 캐시{" "}
                            {fmtTokens(row.cacheReadTokens)} · 출력 {fmtTokens(row.outputTokens)}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <footer>
        <button className="primary" onClick={close}>
          완료
        </button>
      </footer>
    </Modal>
  )
}

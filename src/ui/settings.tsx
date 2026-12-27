import { useEffect, useState, type ReactNode } from "react"
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Check,
  Cpu,
  Folder,
  FolderOpen,
  FolderPlus,
  Moon,
  Puzzle,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  Zap,
} from "lucide-react"
import {
  MODEL_PRESETS,
  providers,
  type AgentMode,
  type FailoverConfig,
  type ModelOption,
  type Provider,
  type ReasoningEffort,
} from "../shared/cloud.ts"
import type { Overview, Preferences, Session, Update, Values, Workflow } from "../shared/model.ts"
import { catalog } from "../shared/profiles.ts"
import { call, ErrorLine, IconButton, message, Modal, ToggleSwitch, type Panel } from "./common.tsx"
import { CustomizationsTab, SecurityRemoteTab } from "./settings_advanced.tsx"

const available = Object.entries(catalog).filter(([, item]) => !item.reason)

const AGENT_MODE_CARDS: { id: AgentMode; title: string; desc: string }[] = [
  { id: "auto", title: "자동 에이전트", desc: "폴더 안에서 작업하고 Codex 추가 권한은 요청" },
  { id: "accept-edits", title: "편집 허용", desc: "워크스페이스 파일 수정만 자동 허용" },
  { id: "plan", title: "계획·읽기 전용", desc: "파일 수정 없이 코드 분석과 계획 수립" },
  { id: "full-auto", title: "전체 허용", desc: "신뢰 저장소 전용 · 로컬 명령 자동 실행" },
  { id: "chat", title: "텍스트 대화만", desc: "도구·파일 수정 없이 가벼운 텍스트 대화" },
]

const EFFORT_PILLS: { id: ReasoningEffort; label: string }[] = [
  { id: "", label: "CLI 기본값" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
]

export function ProfileOrder({
  settings,
  onChange,
}: {
  settings: Preferences
  onChange: (settings: Preferences) => void
}) {
  const { order } = settings
  function move(index: number, offset: number) {
    const next = [...order]
    next.splice(index + offset, 0, ...next.splice(index, 1))
    onChange({ ...settings, order: next })
  }
  return (
    <>
      <div className="order">
        {order.map((id, i) => (
          <div key={id}>
            <small>{i === 0 ? "기본" : "대체 " + i}</small>
            <select
              aria-label={i === 0 ? "주 프로필" : "대체 프로필 " + i}
              value={id}
              onChange={(event) =>
                onChange({ ...settings, order: order.map((v, n) => (n === i ? event.target.value : v)) })
              }
            >
              {available.map(([name, item]) => (
                <option key={name} disabled={order.includes(name) && name !== id} value={name}>
                  {item.name}
                </option>
              ))}
            </select>
            <IconButton icon={ArrowUp} title="위로" disabled={i === 0} click={() => move(i, -1)} />
            <IconButton
              icon={ArrowDown}
              title="아래로"
              disabled={i === order.length - 1}
              click={() => move(i, 1)}
            />
            <IconButton
              icon={Trash2}
              title="프로필 삭제"
              disabled={order.length === 1}
              click={() => onChange({ ...settings, order: order.filter((value) => value !== id) })}
            />
          </div>
        ))}
      </div>
      <button
        className="text-button"
        disabled={order.length >= available.length}
        onClick={() =>
          onChange({ ...settings, order: [...order, available.find(([id]) => !order.includes(id))![0]] })
        }
      >
        + 대체 프로필 추가
      </button>
      <div className="split">
        <label>
          제한 시 재시도 횟수
          <input
            type="number"
            min="0"
            max="6"
            value={settings.retries}
            onChange={(event) => onChange({ ...settings, retries: Number(event.target.value) })}
          />
        </label>
        <label>
          대기 시간 (ms)
          <input
            type="number"
            min="0"
            max="10000"
            value={settings.delay_ms}
            onChange={(event) => onChange({ ...settings, delay_ms: Number(event.target.value) })}
          />
        </label>
      </div>
    </>
  )
}

type SettingsTab = "automation" | "agent" | "folders" | "customizations" | "security" | "general"

const titles: Record<Panel, string> = {
  profiles: "실행 프로필",
  files: "작업 폴더와 파일",
  accounts: "계정 및 클라우드",
  settings: "환경 설정",
  task: "클라우드 작업 링크",
  submit: "Codex Cloud",
  updates: "앱 업데이트",
  run: "워크플로 실행",
  agents: "병렬 에이전트 뷰",
  schedules: "예약 작업",
  doctor: "자가 진단 · 통계",
  assistant: "24시 개인 비서",
}

interface SettingsProps {
  panel: Panel
  providerModels: Partial<Record<Provider, ModelOption[]>>
  overview: Overview
  session: Session
  version: string
  dark?: boolean
  onThemeChange?: (dark: boolean) => void
  workflow?: Workflow
  close: () => void
  refresh: () => Promise<void>
  accounts: (tab?: "auto") => void
  started: (id: string) => void
}

export function Settings({
  panel,
  providerModels,
  overview,
  session,
  version,
  dark = true,
  onThemeChange,
  workflow,
  close,
  refresh,
  started,
  accounts,
}: SettingsProps) {
  const [prefs, setPrefs] = useState(session.profiles)
  const [files, setFiles] = useState(session.files.join("\n"))
  const [resource, setResource] = useState(session.resource)
  const [folderFiles, setFolderFiles] = useState<string[]>([])
  const [fileFilter, setFileFilter] = useState("")
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [update, setUpdate] = useState<Update>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [savedNotice, setSavedNotice] = useState("")
  const [tab, setTab] = useState<SettingsTab>("automation")
  const [config, setConfig] = useState<FailoverConfig>(overview.failover)
  const [customModels, setCustomModels] = useState<Partial<Record<Provider, boolean>>>({})
  const [flow, setFlow] = useState<Workflow | undefined>(workflow)
  const [values, setValues] = useState<Values>({})

  useEffect(() => setConfig(overview.failover), [overview.failover])

  useEffect(() => {
    if (panel !== "files" || !resource) return
    let active = true
    setLoadingFiles(true)
    void call("list_folder_files", resource)
      .then((list) => {
        if (active) setFolderFiles(list)
      })
      .catch(() => {
        if (active) setFolderFiles([])
      })
      .finally(() => {
        if (active) setLoadingFiles(false)
      })
    return () => {
      active = false
    }
  }, [panel, resource])

  async function perform(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await work()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  async function saveAutoConfig(next: FailoverConfig, notice = "자동 저장됨") {
    setConfig(next)
    setError("")
    try {
      const saved = await call("failover_save", next)
      setConfig(saved)
      await refresh()
      setSavedNotice(notice)
    } catch (e) {
      setError(message(e))
    }
  }

  function submit(text: string, fn: () => Promise<void>, disabled = false) {
    return (
      <button className="primary" disabled={disabled || busy} onClick={() => perform(fn)}>
        {busy ? (
          <>
            <RefreshCw size={15} className="spin" />
            처리 중
          </>
        ) : (
          text
        )}
      </button>
    )
  }

  if (panel === "settings") {
    return (
      <Modal title="환경 설정" wide onClose={close} busy={busy}>
        <div className="account-grid settings-grid">
          <nav className="account-nav">
            <button
              className={tab === "automation" ? "chosen" : ""}
              onClick={() => {
                setTab("automation")
                setError("")
              }}
            >
              <Zap />
              <span>
                자동화
                <small>자동 감지·전환·알림</small>
              </span>
            </button>
            <button
              className={tab === "agent" ? "chosen" : ""}
              onClick={() => {
                setTab("agent")
                setError("")
              }}
            >
              <Cpu />
              <span>
                AI 실행 · 모델
                <small>모드·추론·모델 지정</small>
              </span>
            </button>
            <button
              className={tab === "folders" ? "chosen" : ""}
              onClick={() => {
                setTab("folders")
                setError("")
              }}
            >
              <Folder />
              <span>
                작업 폴더 관리
                <small>승인 폴더 {overview.resources.length}개</small>
              </span>
            </button>
            <button
              className={tab === "customizations" ? "chosen" : ""}
              onClick={() => {
                setTab("customizations")
                setError("")
              }}
            >
              <Puzzle />
              <span>
                확장 · 규칙 · MCP
                <small>스킬·메모리·훅</small>
              </span>
            </button>
            <button
              className={tab === "security" ? "chosen" : ""}
              onClick={() => {
                setTab("security")
                setError("")
              }}
            >
              <Shield />
              <span>
                보안 · 원격 · 알림
                <small>샌드박스·모바일·웹훅</small>
              </span>
            </button>
            <button
              className={tab === "general" ? "chosen" : ""}
              onClick={() => {
                setTab("general")
                setError("")
              }}
            >
              <Sliders />
              <span>
                화면 · 일반
                <small>테마·업데이트·단축키</small>
              </span>
            </button>
            <div className="side-separator" />
            <button onClick={() => accounts("auto")}>
              <ArrowRightLeft />
              <span>
                계정 · 자동 전환 허브
                <small>연동 {overview.failover.order.length}개</small>
              </span>
            </button>
          </nav>
          <div className="account-detail settings-detail">
            {tab === "automation" && (
              <>
                <div className="settings-head">
                  <h3>자동 실행 및 백그라운드 동기화</h3>
                  <p>
                    앱 시작, 계정 연결, 사용량 갱신, 한도 소진 대기와 재개를 가능한 한 자동으로 처리합니다.
                    변경 사항은 즉시 저장됩니다.
                  </p>
                </div>
                <div className="toggle-list">
                  <ToggleSwitch
                    label="앱 시작 시 PC의 AI CLI 자동 감지 및 동기화"
                    description="Claude, Antigravity(agy), Command Code, Codex 로그인 상태와 사용량을 자동으로 불러옵니다."
                    checked={config.autoDetectOnStart !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, autoDetectOnStart: v })}
                  />
                  <ToggleSwitch
                    label="계정 활성화 시 현재 세션에 자동 전환 자동 적용"
                    description="사용 가능한 계정이 준비되면 오프라인 모의 모드 대신 바로 다중 AI 자동 전환으로 전환합니다."
                    checked={config.autoActivateFailover !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, autoActivateFailover: v })}
                  />
                  <ToggleSwitch
                    label="사용량 5분 주기 백그라운드 자동 갱신"
                    description="각 계정의 남은 한도와 쿨다운 해제 상태를 자동으로 최신화해 메인 화면에 표시합니다."
                    checked={config.autoRefreshQuota !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, autoRefreshQuota: v })}
                  />
                  <ToggleSwitch
                    label="모든 계정 한도 소진 시 가장 빠른 갱신 시각에 자동 재개"
                    description="연동된 모든 계정이 소진되어도 갱신 시각이 되면 자동으로 작업을 이어서 진행합니다."
                    checked={config.autoResume}
                    onChange={(v) => void saveAutoConfig({ ...config, autoResume: v })}
                  />
                  <ToggleSwitch
                    label="새 프로젝트 폴더 등록 시 읽기·쓰기 권한 기본 선택"
                    description="프로젝트 폴더를 추가할 때 AI 에이전트가 코드를 바로 수정할 수 있도록 읽기·쓰기를 기본 제안합니다."
                    checked={config.defaultFolderWrite !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, defaultFolderWrite: v })}
                  />
                  <ToggleSwitch
                    label="Windows 데스크톱 알림 받기"
                    description="계정 자동 전환, 한도 소진 대기, 자동 재개 시 시스템 알림으로 알려 줍니다."
                    checked={config.desktopNotifications !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, desktopNotifications: v })}
                  />
                </div>
                <div className="account-actions">
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        const res = await call("auto_sync", session.id)
                        await refresh()
                        const ready = res.pool.filter((p) => p.eligible).length
                        setSavedNotice(
                          res.added.length
                            ? `새 CLI ${res.added.length}개 연동 · 사용 가능 ${ready}개`
                            : `동기화 완료 · 즉시 사용 가능 ${ready}개`,
                        )
                      })
                    }
                  >
                    <Sparkles />
                    지금 전체 자동 동기화 실행
                  </button>
                  <button className="secondary" disabled={busy} onClick={() => accounts("auto")}>
                    <ArrowRightLeft />
                    4대 AI 원클릭 연결 허브 열기
                  </button>
                </div>
              </>
            )}

            {tab === "agent" && (
              <>
                <div className="settings-head">
                  <h3>AI 에이전트 실행 모드 및 서비스별 모델</h3>
                  <p>
                    일반 CLI와 동일한 1:1 토큰 소비(오버헤드 0)를 유지하면서 실행 권한, 추론 강도, 서비스별
                    모델을 GUI로 지정합니다.
                  </p>
                </div>
                <h4>기본 실행 모드</h4>
                <div className="mode-cards">
                  {AGENT_MODE_CARDS.map((card) => (
                    <button
                      key={card.id}
                      className={"mode-card" + ((config.agentMode ?? "auto") === card.id ? " chosen" : "")}
                      onClick={() => void saveAutoConfig({ ...config, agentMode: card.id })}
                    >
                      <strong>
                        {card.title}
                        {(config.agentMode ?? "auto") === card.id && <Check size={14} />}
                      </strong>
                      <small>{card.desc}</small>
                    </button>
                  ))}
                </div>
                <h4>기본 추론 강도 (Effort)</h4>
                <div className="pill-group">
                  {EFFORT_PILLS.map((pill) => (
                    <button
                      key={pill.id || "default"}
                      className={(config.effort ?? "") === pill.id ? "chosen" : ""}
                      onClick={() => void saveAutoConfig({ ...config, effort: pill.id })}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
                <h4>서비스별 사용 모델 (비우면 각 CLI 권장 기본값)</h4>
                <div className="model-grid">
                  {(["claude", "codex", "gemini", "command"] as Provider[]).map((prov) => {
                    const currentModel = config.models?.[prov] ?? ""
                    const presets = providerModels[prov] ?? MODEL_PRESETS[prov]
                    const isCustom =
                      !!customModels[prov] || (!!currentModel && !presets.some((m) => m.id === currentModel))
                    return (
                      <div key={prov} className="model-row">
                        <strong>{providers[prov].name}</strong>
                        <select
                          aria-label={`${providers[prov].name} 모델`}
                          value={isCustom ? "__custom__" : currentModel}
                          onChange={(e) => {
                            const val = e.target.value
                            if (val === "__custom__") {
                              setCustomModels((old) => ({ ...old, [prov]: true }))
                              return
                            }
                            setCustomModels((old) => ({ ...old, [prov]: false }))
                            const nextModels = { ...(config.models ?? {}) }
                            if (val) nextModels[prov] = val
                            else delete nextModels[prov]
                            void saveAutoConfig({ ...config, models: nextModels })
                          }}
                        >
                          <option value="">CLI 기본값 (권장)</option>
                          {presets.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                          <option value="__custom__">직접 입력…</option>
                        </select>
                        {isCustom && (
                          <input
                            placeholder="예: claude-opus-4-6"
                            value={currentModel}
                            onChange={(e) => {
                              const val = e.target.value
                              setConfig((old) => ({
                                ...old,
                                models: { ...(old.models ?? {}), [prov]: val },
                              }))
                            }}
                            onBlur={(e) => {
                              const trimmed = e.target.value.trim()
                              const nextModels = { ...(config.models ?? {}) }
                              if (trimmed) nextModels[prov] = trimmed
                              else delete nextModels[prov]
                              void saveAutoConfig({ ...config, models: nextModels })
                            }}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
                <div className="toggle-list">
                  <ToggleSwitch
                    label="PC 호스트 CLI 설정 자동 상속 (MCP·Skills·Hooks·CLAUDE.md·AGENTS.md·GEMINI.md)"
                    checked={config.inheritHostConfig !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, inheritHostConfig: v })}
                  />
                  <ToggleSwitch
                    label="Codex 실시간 웹 검색 및 네트워크 도구 허용"
                    checked={config.webSearch !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, webSearch: v })}
                  />
                  <ToggleSwitch
                    label="AI가 대화 중 브라우저 사용"
                    description="필요할 때 AI가 직접 화면을 읽고 조작합니다. 페이지 열기와 클릭, 입력은 직접 승인합니다. 끄면 /browser 요청에서만 사용할 수 있습니다."
                    checked={config.browserTools !== false}
                    onChange={(v) => void saveAutoConfig({ ...config, browserTools: v })}
                  />
                  <ToggleSwitch
                    label="텍스트 전용 모드에서 승인 파일 내용 프롬프트에 직접 포함"
                    description="기본 꺼짐(= 추가 토큰 오버헤드 0). 텍스트만 모드에서 파일 참고가 필요할 때만 켜세요."
                    checked={config.includeFiles}
                    onChange={(v) => void saveAutoConfig({ ...config, includeFiles: v })}
                  />
                </div>
              </>
            )}

            {tab === "folders" && (
              <>
                <div className="settings-head">
                  <h3>승인된 프로젝트 폴더 관리</h3>
                  <p>
                    AI 에이전트가 작업할 프로젝트 폴더를 추가하고, 클릭 한 번으로 읽기·쓰기 권한을 전환하거나
                    현재 세션에 바로 적용할 수 있습니다.
                  </p>
                </div>
                {!overview.remote && (
                  <div className="account-actions">
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          const folder = await call("choose_folder")
                          if (!folder) return
                          await call("configure_session", session.id, folder.id, [], session.profiles)
                          await refresh()
                          setSavedNotice(`'${folder.name}' 폴더를 등록하고 현재 세션에 적용했습니다.`)
                        })
                      }
                    >
                      <FolderPlus />
                      프로젝트 폴더 추가 후 바로 적용
                    </button>
                  </div>
                )}
                <div className="folder-list">
                  {overview.resources.map((item) => {
                    const isCurrent = item.id === session.resource
                    return (
                      <div key={item.id} className={"pool-card" + (isCurrent ? " active-card" : "")}>
                        <div className="pool-card-head">
                          <Folder size={17} />
                          <div className="pool-meta">
                            <strong>
                              {item.id === "demo" ? "예제 프로젝트" : item.name}
                              {isCurrent && <span className="inline-badge">현재 세션</span>}
                            </strong>
                            <span>{item.write ? "읽기 및 쓰기 허용 (파일 수정 가능)" : "읽기 전용 (분석·계획 전용)"}</span>
                          </div>
                          <span className="spacer" />
                          {!isCurrent && (
                            <button
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                void perform(async () => {
                                  await call("configure_session", session.id, item.id, [], session.profiles)
                                  await refresh()
                                  setSavedNotice(`현재 세션 폴더를 '${item.name}'으로 변경했습니다.`)
                                })
                              }
                            >
                              이 세션에 적용
                            </button>
                          )}
                          <IconButton
                            icon={FolderOpen}
                            title="탐색기에서 열기"
                            disabled={busy}
                            click={() => void perform(() => call("show_folder", item.id))}
                          />
                          {item.id !== "demo" && (
                            <IconButton
                              icon={Trash2}
                              title="폴더 등록 해제"
                              disabled={busy}
                              click={() =>
                                void perform(async () => {
                                  await call("delete_folder", item.id)
                                  await refresh()
                                  setSavedNotice("폴더 등록을 해제했습니다.")
                                })
                              }
                            />
                          )}
                        </div>
                        <ToggleSwitch
                          label="AI 에이전트 파일 수정(쓰기) 허용"
                          checked={item.write}
                          disabled={busy}
                          onChange={(nextWrite) =>
                            void perform(async () => {
                              await call("set_folder_write", item.id, nextWrite)
                              await refresh()
                              setSavedNotice(
                                nextWrite ? "읽기 및 쓰기로 변경했습니다." : "읽기 전용으로 변경했습니다.",
                              )
                            })
                          }
                        />
                      </div>
                    )
                  })}
                </div>
              </>
            )}

            {tab === "customizations" && (
              <CustomizationsTab
                session={session}
                config={config}
                onSaveConfig={saveAutoConfig}
                onNotice={setSavedNotice}
              />
            )}

            {tab === "security" && (
              <SecurityRemoteTab
                config={config}
                onSaveConfig={saveAutoConfig}
                onNotice={setSavedNotice}
              />
            )}

            {tab === "general" && (
              <>
                <div className="settings-head">
                  <h3>화면 테마 · 앱 정보 · 단축키</h3>
                  <p>Agentrick v{version}</p>
                </div>
                <h4>화면 테마</h4>
                <div className="mode-cards two-col">
                  <button
                    className={"mode-card" + (dark ? " chosen" : "")}
                    onClick={() => onThemeChange?.(true)}
                  >
                    <strong>
                      <Moon size={15} /> 다크 모드 {dark && <Check size={14} />}
                    </strong>
                    <small>장시간 코딩에 편안한 어두운 터미널 화면</small>
                  </button>
                  <button
                    className={"mode-card" + (!dark ? " chosen" : "")}
                    onClick={() => onThemeChange?.(false)}
                  >
                    <strong>
                      <Sun size={15} /> 라이트 모드 {!dark && <Check size={14} />}
                    </strong>
                    <small>밝고 선명한 주간 작업 환경</small>
                  </button>
                </div>
                <div className="account-actions">
                  {!overview.remote && (
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() => void perform(() => call("open_data_folder"))}
                    >
                      <FolderOpen />
                      앱 데이터 폴더 열기
                    </button>
                  )}
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        const res = await call("check_update")
                        setUpdate(res)
                        setSavedNotice(
                          res.available
                            ? `새 버전 v${res.available}을(를) 사용할 수 있습니다.`
                            : "이미 최신 버전을 사용 중입니다.",
                        )
                      })
                    }
                  >
                    <RefreshCw className={busy ? "spin" : ""} />
                    업데이트 확인
                  </button>
                  {update?.available && update.installed && (
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          if (
                            confirm(
                              "앱을 재시작합니다. 저장하지 않은 편집 내용은 사라지고, 로컬 실행은 일시정지됩니다. 계속할까요?",
                            )
                          ) {
                            await call("install_update")
                          }
                        })
                      }
                    >
                      v{update.available} 설치 및 재시작
                    </button>
                  )}
                </div>
                <h4>주요 단축키</h4>
                <div className="shortcut-grid">
                  <div>
                    <kbd>Ctrl + ,</kbd>
                    <span>환경 설정 열기</span>
                  </div>
                  <div>
                    <kbd>Ctrl + N</kbd>
                    <span>새 세션 만들기</span>
                  </div>
                  <div>
                    <kbd>Ctrl + K</kbd>
                    <span>세션 검색</span>
                  </div>
                  <div>
                    <kbd>Enter / Shift+Enter</kbd>
                    <span>전송 / 줄바꿈</span>
                  </div>
                  <div>
                    <kbd>Esc</kbd>
                    <span>실행 중지</span>
                  </div>
                  <div>
                    <kbd>/</kbd>
                    <span>빠른 슬래시 명령</span>
                  </div>
                </div>
              </>
            )}
            <ErrorLine text={error} />
          </div>
        </div>
        <footer>
          {savedNotice && (
            <span className="saved-pill" role="status">
              <Check size={14} />
              {savedNotice}
            </span>
          )}
          <span className="spacer" />
          <button className="primary" disabled={busy} onClick={close}>
            완료
          </button>
        </footer>
      </Modal>
    )
  }

  const selectedFiles = files
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean)
  const selectedFileSet = new Set(selectedFiles)
  const toggleFile = (rel: string) => {
    const next = selectedFileSet.has(rel)
      ? selectedFiles.filter((f) => f !== rel)
      : selectedFiles.length < 16
        ? [...selectedFiles, rel]
        : selectedFiles
    setFiles(next.join("\n"))
  }
  const activeResource = overview.resources.find((r) => r.id === resource)
  const filteredFolderFiles = folderFiles.filter((f) =>
    f.toLowerCase().includes(fileFilter.trim().toLowerCase()),
  )

  let body: ReactNode
  let action: ReactNode
  if (panel === "files" || panel === "profiles") {
    body =
      panel === "files" ? (
        <>
          <label>
            승인한 폴더
            <select
              value={resource}
              onChange={(event) => {
                setResource(event.target.value)
                setFiles("")
                setFileFilter("")
              }}
            >
              {overview.resources.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id === "demo" ? "예제 프로젝트" : item.name} · {item.write ? "읽기 및 쓰기" : "읽기 전용"}
                </option>
              ))}
            </select>
          </label>
          <div className="account-actions">
            {!overview.remote && (
              <button
                className="secondary"
                disabled={busy}
                onClick={() =>
                  perform(async () => {
                    const folder = await call("choose_folder")
                    if (folder) {
                      await refresh()
                      setResource(folder.id)
                      setFiles("")
                    }
                  })
                }
              >
                <FolderPlus size={15} />
                폴더 등록
              </button>
            )}
            {activeResource && !overview.remote && (
              <button
                className="secondary"
                disabled={busy}
                onClick={() =>
                  perform(async () => {
                    await call("set_folder_write", activeResource.id, !activeResource.write)
                    await refresh()
                  })
                }
              >
                {activeResource.write ? "읽기 전용으로 바꾸기" : "읽기·쓰기 허용으로 바꾸기"}
              </button>
            )}
            {activeResource && !overview.remote && (
              <IconButton
                icon={FolderOpen}
                title="탐색기에서 열기"
                disabled={busy}
                click={() => void perform(() => call("show_folder", activeResource.id))}
              />
            )}
          </div>
          <div className="file-picker">
            <div className="file-picker-head">
              <strong>프로젝트 파일 선택 ({selectedFiles.length}/16)</strong>
              {selectedFiles.length > 0 && (
                <button className="text-button" onClick={() => setFiles("")}>
                  전체 해제
                </button>
              )}
            </div>
            <div className="finder file-finder">
              <Search size={14} />
              <input
                value={fileFilter}
                placeholder="파일 이름으로 필터…"
                onChange={(e) => setFileFilter(e.target.value)}
              />
            </div>
            <div className="file-check-list">
              {loadingFiles ? (
                <p className="cap-muted">파일 목록을 불러오는 중…</p>
              ) : filteredFolderFiles.length ? (
                filteredFolderFiles.slice(0, 80).map((rel) => {
                  const checked = selectedFileSet.has(rel)
                  return (
                    <label key={rel} className="file-check-item">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && selectedFiles.length >= 16}
                        onChange={() => toggleFile(rel)}
                      />
                      <span>{rel}</span>
                    </label>
                  )
                })
              ) : (
                <p className="cap-muted">표시할 텍스트 파일이 없습니다.</p>
              )}
            </div>
          </div>
          <details>
            <summary>세션 작업 파일 경로 직접 편집</summary>
            <label>
              세션 작업 파일
              <textarea
                value={files}
                placeholder="src/index.ts"
                rows={4}
                onChange={(event) => setFiles(event.target.value)}
              />
            </label>
            <p>폴더 기준 상대 경로를 한 줄에 하나씩 입력하세요. 최대 16개까지 지정할 수 있습니다.</p>
          </details>
        </>
      ) : (
        <>
          <div className="account-guide">
            <strong>실제 AI(Claude · Codex · Gemini · Command Code)는 계정 허브에서 바로 사용</strong>
            <p>
              아래 프로필은 오프라인 테스트용 모의(Mock) 프로필입니다. 실제 AI 계정으로 앱 안에서 대화하고
              코드를 작업하려면 계정 허브에서 연결하세요.
            </p>
            <div className="account-actions">
              <button className="primary" onClick={() => accounts("auto")}>
                <ArrowRightLeft size={15} />
                4대 AI 계정 허브 열기
              </button>
            </div>
          </div>
          <ProfileOrder settings={prefs} onChange={setPrefs} />
        </>
      )
    action = submit("저장", async () => {
      await call("configure_session", session.id, resource, selectedFiles, prefs)
      await refresh()
      close()
    })
  } else if (panel === "updates") {
    body = (
      <>
        <div className="about">
          <img src="./icon.png" width={42} alt="" />
          <div>
            <strong>Agentrick</strong>
            <p>현재 버전 {version}</p>
          </div>
        </div>
        <p>
          {!update
            ? "GitHub Releases에서 새 Windows 버전을 확인합니다."
            : !update.available
              ? "사용 가능한 새 버전이 없습니다."
              : `새 버전 ${update.available} · ${update.installed ? "설치 파일의 SHA-256을 확인하고 앱을 재시작합니다." : "Windows 설치 버전에서 업데이트할 수 있습니다."}`}
        </p>
      </>
    )
    action =
      update?.available && update.installed
        ? submit("설치 및 재시작", async () => {
            if (
              confirm(
                "앱을 재시작합니다. 저장하지 않은 편집 내용은 사라지고, 로컬 실행은 일시정지됩니다. 계속할까요?",
              )
            ) {
              await call("install_update")
            }
          })
        : submit("업데이트 확인", async () => setUpdate(await call("check_update")))
  } else {
    body = (
      <>
        <label>
          저장한 워크플로
          <select
            value={flow?.id ?? ""}
            disabled={busy}
            onChange={(event) => {
              const id = event.target.value
              void perform(async () => {
                setFlow(await call("workflow", id))
                setValues({})
              })
            }}
          >
            <option value="" disabled>
              워크플로 선택
            </option>
            {overview.workflows.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        {flow &&
          Object.entries(flow.graph.inputs).map(([name, spec]) => (
            <label key={name}>
              {name}
              {spec.type === "bool" ? (
                <select
                  value={String(values[name] ?? spec.default ?? "")}
                  onChange={(event) => setValues({ ...values, [name]: event.target.value === "true" })}
                >
                  <option value="" disabled>
                    선택
                  </option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  type={spec.type === "int" ? "number" : "text"}
                  value={String(values[name] ?? spec.default ?? "")}
                  onChange={(event) =>
                    setValues({
                      ...values,
                      [name]: spec.type === "int" ? event.target.valueAsNumber : event.target.value,
                    })
                  }
                />
              )}
            </label>
          ))}
        {flow &&
          Object.entries(flow.graph.resources).map(([alias, permission]) => (
            <div className="environment" key={alias}>
              {alias} → {overview.resources.find((r) => r.id === flow.links[alias])?.name || "폴더 연결 필요"}{" "}
              · {permission === "write" ? "읽기 및 쓰기" : "읽기 전용"}
            </div>
          ))}
        {flow?.id === "example" && (
          <p>sample.txt에서 expected 값을 찾으면 success.txt에, 찾지 못하면 failure.txt에 결과를 씁니다.</p>
        )}
      </>
    )
    action = submit(
      "실행",
      async () => {
        if (!flow) return
        started(await call("start_workflow", session.id, flow.id, values))
        close()
      },
      !flow,
    )
  }
  return (
    <Modal title={titles[panel]} onClose={close} busy={busy}>
      <div className="modal-content">
        {body}
        <ErrorLine text={error} />
      </div>
      <footer>
        <button disabled={busy} className="secondary" onClick={close}>
          닫기
        </button>
        {action}
      </footer>
    </Modal>
  )
}

import { useState } from "react"
import {
  ArrowRightLeft,
  Check,
  ChevronRight,
  FolderOpen,
  GitFork,
  ImagePlus,
  Minimize2,
  Paperclip,
  Plus,
  Shield,
  Slash,
  Terminal,
  Workflow,
} from "lucide-react"
import {
  MODEL_PRESETS,
  providers,
  type AccountStatus,
  type AgentMode,
  type ModelOption,
  type Provider,
  type ReasoningEffort,
  type WebAccount,
} from "../shared/cloud.ts"
import { ServiceMark } from "./cloud.tsx"

export const ALL_PROVIDERS: Provider[] = ["claude", "codex", "gemini", "command"]

export const EFFORT_OPTIONS: { value: ReasoningEffort; label: string }[] = [
  { value: "", label: "기본" },
  { value: "low", label: "낮음" },
  { value: "medium", label: "보통" },
  { value: "high", label: "높음" },
  { value: "max", label: "최대" },
]

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  "": "기본",
  low: "낮음",
  medium: "보통",
  high: "높음",
  max: "최대",
}

export const AGENT_MODE_LIST: {
  value: AgentMode
  short: string
  label: string
  desc: string
  requiresWrite?: boolean
}[] = [
  { value: "auto", short: "자동", label: "자동 에이전트", desc: "도구·파일 작업을 자동으로 진행", requiresWrite: true },
  { value: "accept-edits", short: "편집 허용", label: "편집 허용", desc: "파일 수정만 자동 승인", requiresWrite: true },
  { value: "plan", short: "계획·읽기", label: "계획 · 읽기 전용", desc: "파일을 수정하지 않고 분석·설계" },
  { value: "full-auto", short: "전체 허용", label: "전체 허용", desc: "모든 도구와 명령을 무확인 실행", requiresWrite: true },
  { value: "chat", short: "텍스트만", label: "텍스트 대화만", desc: "도구 실행 없이 순수 대화만" },
]

export function mergeProviderModels(provider: Provider, discovered?: ModelOption[]): ModelOption[] {
  const presets = MODEL_PRESETS[provider]
  if (!discovered?.length) return presets
  const seen = new Set<string>()
  const merged: ModelOption[] = []
  for (const item of discovered) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  for (const item of presets) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
  }
  return merged
}

export function displayModelLabel(
  provider: Provider | undefined,
  modelId: string,
  discovered?: Partial<Record<Provider, ModelOption[]>>,
): string {
  if (!provider) return "모델 선택"
  if (!modelId) return `${providers[provider].name} · 자동`
  const list = mergeProviderModels(provider, discovered?.[provider])
  const found = list.find((item) => item.id === modelId)
  if (found) return found.label.replace(/\s*\(기본\)$/, "")
  return modelId
}

export function PlusMenuPopover({
  canWrite,
  agentMode,
  busy,
  onSelectMode,
  onAttachImage,
  onOpenFiles,
  onShowFolder,
  onToggleSlash,
  onRunWorkflow,
  onForkSession,
  onCompactSession,
  onClose,
}: {
  canWrite: boolean
  agentMode: AgentMode
  busy: boolean
  onSelectMode: (mode: AgentMode) => void
  onAttachImage: () => void
  onOpenFiles: () => void
  onShowFolder: () => void
  onToggleSlash: () => void
  onRunWorkflow: () => void
  onForkSession: () => void
  onCompactSession: () => void
  onClose: () => void
}) {
  const [modesOpen, setModesOpen] = useState(false)
  const currentMode = AGENT_MODE_LIST.find((m) => m.value === agentMode) ?? AGENT_MODE_LIST[0]

  return (
    <div className="floating-menu plus-menu" role="menu" aria-label="작업 메뉴">
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onAttachImage()
        }}
      >
        <ImagePlus size={15} />
        <span className="menu-label">이미지 · 스크린샷 첨부</span>
        <kbd>Ctrl+V</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onOpenFiles()
        }}
      >
        <Paperclip size={15} />
        <span className="menu-label">파일 선택 · 첨부</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onShowFolder()
        }}
      >
        <FolderOpen size={15} />
        <span className="menu-label">작업 폴더 열기</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onToggleSlash()
        }}
      >
        <Slash size={15} />
        <span className="menu-label">슬래시 명령어 · 스킬</span>
        <kbd>/</kbd>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={busy}
        onClick={() => {
          onClose()
          onRunWorkflow()
        }}
      >
        <Workflow size={15} />
        <span className="menu-label">워크플로 실행</span>
      </button>
      <div className="menu-divider" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onForkSession()
        }}
      >
        <GitFork size={15} />
        <span className="menu-label">현재 세션 분기 (Fork)</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onCompactSession()
        }}
      >
        <Minimize2 size={15} />
        <span className="menu-label">이전 대화 압축 (/compact)</span>
      </button>
      <div className="menu-divider" />
      <button
        type="button"
        role="menuitem"
        className={modesOpen ? "expanded" : ""}
        onClick={() => setModesOpen((v) => !v)}
      >
        <Shield size={15} />
        <span className="menu-label">권한 모드</span>
        <span className="menu-meta">{currentMode.short}</span>
        <ChevronRight size={14} className={"menu-chevron" + (modesOpen ? " open" : "")} />
      </button>
      {modesOpen && (
        <div className="menu-sublist" role="group" aria-label="권한 모드 목록">
          {AGENT_MODE_LIST.map((item) => {
            const disabled = busy || (item.requiresWrite && !canWrite)
            const chosen = item.value === agentMode
            return (
              <button
                key={item.value}
                type="button"
                role="menuitemradio"
                aria-checked={chosen}
                disabled={disabled}
                className={"menu-subitem" + (chosen ? " chosen" : "")}
                onClick={() => {
                  onSelectMode(item.value)
                  onClose()
                }}
              >
                <span className="menu-subcopy">
                  <strong>{item.label}</strong>
                  <small>{item.desc}</small>
                </span>
                {chosen && <Check size={14} className="menu-check" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function AiRoutePopover({
  autoSwitch,
  activeAutoAccount,
  account,
  direct,
  linkedCount,
  directAccounts,
  poolById,
  busy,
  onSelectAuto,
  onSelectDirect,
  onSelectLocal,
  onOpenAccounts,
  onClose,
}: {
  autoSwitch: boolean
  activeAutoAccount?: WebAccount
  account?: WebAccount
  direct?: boolean
  linkedCount: number
  directAccounts: WebAccount[]
  poolById: Map<string, AccountStatus>
  busy: boolean
  onSelectAuto: () => void
  onSelectDirect: (accountId: string) => void
  onSelectLocal: () => void
  onOpenAccounts: () => void
  onClose: () => void
}) {
  const isLocal = !autoSwitch && !account

  return (
    <div className="floating-menu route-menu" role="menu" aria-label="AI 실행 방식 선택">
      <div className="menu-section-title">실행 모드</div>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={autoSwitch}
        disabled={busy || linkedCount === 0}
        className={autoSwitch ? "chosen" : ""}
        onClick={() => {
          onSelectAuto()
          onClose()
        }}
      >
        <ArrowRightLeft size={15} className="accent-icon" />
        <span className="menu-subcopy">
          <strong>자동 전환 ({linkedCount}개 연동)</strong>
          <small>
            {activeAutoAccount
              ? `현재 ${providers[activeAutoAccount.provider].name} · 한도 소진 시 자동 인계`
              : "한도 소진 시 다음 AI로 자동 전환"}
          </small>
        </span>
        {autoSwitch && <Check size={14} className="menu-check" />}
      </button>

      {directAccounts.length > 0 && (
        <>
          <div className="menu-divider" />
          <div className="menu-section-title">특정 AI 직접 사용</div>
          {directAccounts.map((acc) => {
            const accPool = poolById.get(acc.id)
            const rem =
              accPool?.remaining && accPool.remaining.length > 0
                ? Math.min(...accPool.remaining)
                : undefined
            const chosen = !autoSwitch && !!direct && account?.id === acc.id
            return (
              <button
                key={acc.id}
                type="button"
                role="menuitemradio"
                aria-checked={chosen}
                disabled={busy}
                className={chosen ? "chosen" : ""}
                onClick={() => {
                  onSelectDirect(acc.id)
                  onClose()
                }}
              >
                <ServiceMark provider={acc.provider} />
                <span className="menu-label">
                  {providers[acc.provider].name} · {acc.name}
                </span>
                {rem !== undefined && <span className="menu-meta">{rem}%</span>}
                {chosen && <Check size={14} className="menu-check" />}
              </button>
            )
          })}
        </>
      )}

      <div className="menu-divider" />
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onClose()
          onOpenAccounts()
        }}
      >
        <Plus size={15} />
        <span className="menu-label">AI 계정 연결 · 순서 관리…</span>
      </button>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={isLocal}
        disabled={busy}
        className={isLocal ? "chosen" : ""}
        onClick={() => {
          onSelectLocal()
          onClose()
        }}
      >
        <Terminal size={15} />
        <span className="menu-label">오프라인 테스트 (로컬 Mock)</span>
        {isLocal && <Check size={14} className="menu-check" />}
      </button>
    </div>
  )
}

export function ModelEffortPopover({
  activeProvider,
  sessionModels,
  globalModels,
  providerModels,
  accounts,
  poolById,
  effort,
  busy,
  onSelectModel,
  onSelectEffort,
  onOpenAccounts,
  onClose,
}: {
  activeProvider?: Provider
  sessionModels?: Partial<Record<Provider, string>>
  globalModels?: Partial<Record<Provider, string>>
  providerModels: Partial<Record<Provider, ModelOption[]>>
  accounts: WebAccount[]
  poolById: Map<string, AccountStatus>
  effort: ReasoningEffort
  busy: boolean
  onSelectModel: (provider: Provider, modelId: string) => void
  onSelectEffort: (effort: ReasoningEffort) => void
  onOpenAccounts: () => void
  onClose: () => void
}) {
  const [filter, setFilter] = useState<"all" | Provider>("all")
  const [customOpen, setCustomOpen] = useState(false)
  const [customProvider, setCustomProvider] = useState<Provider>(activeProvider ?? "claude")
  const [customText, setCustomText] = useState("")

  const accountsByProvider = new Map<Provider, WebAccount[]>()
  for (const prov of ALL_PROVIDERS) {
    accountsByProvider.set(
      prov,
      accounts.filter((a) => a.provider === prov),
    )
  }

  // Order: active provider first, then other connected providers, then unconnected providers.
  const orderedProviders = [...ALL_PROVIDERS].sort((a, b) => {
    const score = (p: Provider) => {
      if (p === activeProvider) return 0
      const accs = accountsByProvider.get(p) ?? []
      if (accs.some((acc) => poolById.get(acc.id)?.eligible)) return 1
      if (accs.length > 0) return 2
      return 3
    }
    return score(a) - score(b)
  })

  const visibleProviders = filter === "all" ? orderedProviders : [filter]

  const commitCustom = () => {
    const trimmed = customText.trim()
    if (!trimmed) {
      setCustomOpen(false)
      return
    }
    onSelectModel(customProvider, trimmed)
    setCustomOpen(false)
    setCustomText("")
    onClose()
  }

  return (
    <div className="floating-menu model-popover" role="dialog" aria-label="동작 모델 및 추론 강도 선택">
      <div className="model-filter-tabs" role="tablist" aria-label="AI 서비스 필터">
        <button
          type="button"
          role="tab"
          aria-selected={filter === "all"}
          className={filter === "all" ? "active" : ""}
          onClick={() => setFilter("all")}
        >
          전체
        </button>
        {ALL_PROVIDERS.map((prov) => {
          const shortNames: Record<Provider, string> = {
            claude: "Claude",
            codex: "Codex",
            gemini: "Gemini",
            command: "Command",
          }
          const connected = (accountsByProvider.get(prov)?.length ?? 0) > 0
          return (
            <button
              key={prov}
              type="button"
              role="tab"
              aria-selected={filter === prov}
              className={(filter === prov ? "active " : "") + (connected ? "linked" : "")}
              onClick={() => setFilter(prov)}
            >
              {connected && <i className="tab-dot" aria-hidden="true" />}
              {shortNames[prov]}
            </button>
          )
        })}
      </div>

      <div className="model-scroll-list">
        {visibleProviders.map((prov) => {
          const provAccounts = accountsByProvider.get(prov) ?? []
          const connected = provAccounts.length > 0
          const eligibleAcc = provAccounts.find((a) => poolById.get(a.id)?.eligible) ?? provAccounts[0]
          const accPool = eligibleAcc ? poolById.get(eligibleAcc.id) : undefined
          const rem =
            accPool?.remaining && accPool.remaining.length > 0
              ? Math.min(...accPool.remaining)
              : undefined
          const allModels = mergeProviderModels(prov, providerModels[prov])
          const currentSessionModel = sessionModels?.[prov] ?? ""
          const currentGlobalModel = globalModels?.[prov] ?? ""
          const effectiveProvModel = currentSessionModel || currentGlobalModel
          const isCurrentProvider = prov === activeProvider
          const hasCustomModel =
            !!effectiveProvModel && !allModels.some((item) => item.id === effectiveProvModel)
          // In "all" overview, show top 3 models per provider (+ active model if outside top 3) so all 4 AIs are visible immediately.
          const previewLimit = 3
          let displayedModels = filter === "all" ? allModels.slice(0, previewLimit) : allModels
          if (
            filter === "all" &&
            effectiveProvModel &&
            !displayedModels.some((item) => item.id === effectiveProvModel)
          ) {
            const activeItem = allModels.find((item) => item.id === effectiveProvModel)
            if (activeItem) displayedModels = [...displayedModels, activeItem]
          }
          const hiddenCount = filter === "all" ? Math.max(0, allModels.length - displayedModels.length) : 0

          return (
            <div key={prov} className="model-group" data-provider={prov}>
              <div className="model-group-head">
                <ServiceMark provider={prov} />
                <strong>{providers[prov].name}</strong>
                {connected ? (
                  <span className="model-group-badge ready">
                    {rem !== undefined ? `잔여 ${rem}%` : "연결됨"}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="model-group-connect"
                    onClick={() => {
                      onClose()
                      onOpenAccounts()
                    }}
                  >
                    미연결 · 연결하기
                  </button>
                )}
              </div>

              {(filter !== "all" || (isCurrentProvider && !effectiveProvModel)) && (
                <button
                  type="button"
                  disabled={busy}
                  className={
                    "model-item" +
                    (isCurrentProvider && !effectiveProvModel ? " chosen" : "") +
                    (!connected ? " unlinked" : "")
                  }
                  onClick={() => {
                    onSelectModel(prov, "")
                    onClose()
                  }}
                >
                  <span className="model-item-name">
                    {currentGlobalModel ? `전역 기본 (${currentGlobalModel})` : "CLI 기본 (자동)"}
                  </span>
                  {isCurrentProvider && !effectiveProvModel && <Check size={14} className="menu-check" />}
                </button>
              )}

              {displayedModels.map((item) => {
                const chosen = isCurrentProvider && effectiveProvModel === item.id
                return (
                  <button
                    key={`${prov}:${item.id}`}
                    type="button"
                    disabled={busy}
                    className={
                      "model-item" + (chosen ? " chosen" : "") + (!connected ? " unlinked" : "")
                    }
                    onClick={() => {
                      onSelectModel(prov, item.id)
                      onClose()
                    }}
                  >
                    <span className="model-item-name">{item.label}</span>
                    <span className="model-item-id">{item.id}</span>
                    {chosen && <Check size={14} className="menu-check" />}
                  </button>
                )
              })}

              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="model-more-btn"
                  onClick={() => setFilter(prov)}
                >
                  <span>{providers[prov].name} 모델 {hiddenCount}개 더 보기</span>
                  <ChevronRight size={13} />
                </button>
              )}

              {hasCustomModel && (
                <button
                  type="button"
                  disabled={busy}
                  className={"model-item" + (isCurrentProvider ? " chosen" : "")}
                  onClick={() => {
                    onSelectModel(prov, effectiveProvModel)
                    onClose()
                  }}
                >
                  <span className="model-item-name">{effectiveProvModel}</span>
                  <span className="model-item-id">직접 지정</span>
                  {isCurrentProvider && <Check size={14} className="menu-check" />}
                </button>
              )}
            </div>
          )
        })}

        <div className="model-custom-section">
          {customOpen ? (
            <div className="model-custom-form">
              <select
                aria-label="직접 입력 대상 AI"
                value={customProvider}
                onChange={(e) => setCustomProvider(e.target.value as Provider)}
              >
                {ALL_PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {providers[p].name}
                  </option>
                ))}
              </select>
              <input
                aria-label="동작 모델 직접 입력"
                placeholder="모델 ID (예: claude-opus-5-6)"
                autoFocus
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    commitCustom()
                  } else if (e.key === "Escape") {
                    e.preventDefault()
                    setCustomOpen(false)
                  }
                }}
              />
              <button type="button" className="model-custom-apply" onClick={commitCustom}>
                적용
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="model-custom-trigger"
              onClick={() => {
                setCustomProvider(filter === "all" ? (activeProvider ?? "claude") : filter)
                setCustomText("")
                setCustomOpen(true)
              }}
            >
              <Plus size={13} />
              직접 모델 ID 입력…
            </button>
          )}
        </div>
      </div>

      <div className="effort-footer">
        <span className="effort-label">추론 강도</span>
        <div className="effort-pills" role="radiogroup" aria-label="추론 강도">
          {EFFORT_OPTIONS.map((opt) => (
            <button
              key={opt.value || "default"}
              type="button"
              role="radio"
              aria-checked={effort === opt.value}
              disabled={busy}
              className={effort === opt.value ? "active" : ""}
              onClick={() => onSelectEffort(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

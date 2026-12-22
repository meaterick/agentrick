import { createRoot } from "react-dom/client"
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cloud,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  History,
  Layers,
  Link2,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sliders,
  Sparkles,
  Square,
  SquarePen,
  Sun,
  Terminal,
  Trash2,
  Workflow,
  X,
} from "lucide-react"
import {
  active,
  type Action,
  type Conversation,
  type Overview,
  type Session,
  type Workflow as SavedWorkflow,
} from "../shared/model.ts"
import { catalog } from "../shared/profiles.ts"
import { call, IconButton, message, type Panel } from "./common.tsx"
import { Accounts, ServiceMark, SubmitCloud, TaskLink } from "./cloud.tsx"
import {
  providers,
  type AccountStatus,
  type AgentMode,
  type FailoverConfig,
  type ModelOption,
  type Provider,
  type ReasoningEffort,
} from "../shared/cloud.ts"
import {
  AGENT_MODE_LIST,
  ALL_PROVIDERS,
  AiRoutePopover,
  EFFORT_LABELS,
  ModelEffortPopover,
  PlusMenuPopover,
  displayModelLabel,
} from "./composer.tsx"
import { Settings } from "./settings.tsx"
import { ConversationLog, RunHistory } from "./conversation.tsx"
import { WorkspacePane } from "./workspace.tsx"
import { Editor } from "./editor.tsx"
import "@fontsource-variable/pretendard"
import "@xyflow/react/dist/style.css"
import "./styles.css"
import "./session.css"

type OpenMenu = "plus" | "ai" | "model" | null

function formatCountdown(resumeAt: number, nowSec: number) {
  const diff = Math.max(0, Math.ceil(resumeAt - nowSec))
  if (diff <= 0) return "곧 자동 재개"
  const hours = Math.floor(diff / 3600)
  const mins = Math.floor((diff % 3600) / 60)
  const secs = diff % 60
  if (hours > 0) return `${hours}시간 ${mins}분 남음`
  if (mins > 0) return `${mins}분 ${secs}초 남음`
  return `${secs}초 남음`
}

function groupSessionsByDate(sessions: Session[]): { label: string; items: Session[] }[] {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterdayStart = todayStart - 86_400_000
  const recentCutoff = todayStart - 14 * 86_400_000
  const groups = new Map<string, Session[]>()

  for (const item of sessions) {
    let label = "오늘"
    if (typeof item.updatedAt === "number" && item.updatedAt > 0) {
      const ms = item.updatedAt * 1000
      if (ms >= todayStart) label = "오늘"
      else if (ms >= yesterdayStart) label = "어제"
      else if (ms >= recentCutoff) {
        const d = new Date(ms)
        label = `${d.getMonth() + 1}월 ${d.getDate()}일`
      } else {
        label = "이전"
      }
    }
    const bucket = groups.get(label)
    if (bucket) bucket.push(item)
    else groups.set(label, [item])
  }
  return Array.from(groups, ([label, items]) => ({ label, items }))
}

function App() {
  const [overview, setOverview] = useState<Overview>()
  const [conversation, setConversation] = useState<Conversation>()
  const [panel, setPanel] = useState<Panel>()
  const [accountsTab, setAccountsTab] = useState<"auto">()
  const [version, setVersion] = useState("")
  const [editor, setEditor] = useState(false)
  const [dark, setDark] = useState(() => localStorage.getItem("terminal-theme") !== "light")
  const [help, setHelp] = useState(false)
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null)
  const [commandIndex, setCommandIndex] = useState(0)
  const [cloudStatus, setCloudStatus] = useState("")
  const [dirty, setDirty] = useState(false)
  const [flow, setFlow] = useState<SavedWorkflow>()
  const [expanded, setExpanded] = useState(true)
  const [history, setHistory] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [runId, setRunId] = useState<string>()
  const [query, setQuery] = useState("")
  const [error, setError] = useState("")
  const [sending, setSending] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pool, setPool] = useState<AccountStatus[]>([])
  const [providerModels, setProviderModels] = useState<Partial<Record<Provider, ModelOption[]>>>({})
  const [renamingId, setRenamingId] = useState<string>()
  const [renameText, setRenameText] = useState("")
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const search = useRef<HTMLInputElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const composerAreaRef = useRef<HTMLDivElement>(null)
  const syncedOnStart = useRef(false)
  const fetchedProvidersRef = useRef<Set<Provider>>(new Set())
  const [revision, setRevision] = useState(0)
  const sessionId = overview?.selected
  const session = overview?.sessions.find((s) => s.id === sessionId)
  const autoSwitch = !!session?.autoSwitch
  const account = autoSwitch ? undefined : overview?.accounts.find((a) => a.id === session?.cloudAccount)
  const activeAutoAccount = autoSwitch
    ? overview?.accounts.find((a) => a.id === session?.activeAccount)
    : undefined
  const firstLinkedAccount = overview?.failover.order
    .map((id) => overview.accounts.find((a) => a.id === id))
    .find((a): a is NonNullable<typeof a> => !!a)
  const activeProvider: Provider | undefined = autoSwitch
    ? (activeAutoAccount?.provider ?? firstLinkedAccount?.provider)
    : account && session?.direct
      ? account.provider
      : undefined
  const web = !!account && !session?.direct
  const inAppAi = autoSwitch || (!!account && !!session?.direct)
  const link = account && session?.cloudLinks?.[account.id]
  const resource = overview?.resources.find((item) => item.id === session?.resource)
  const loaded = conversation?.session.id === sessionId && conversation !== undefined
  const runs = loaded ? conversation.runs : []
  const events = loaded ? conversation.events : []
  const running = runs.find((r) => active.has(r.state))
  const confirmWrite = runs.find((r) => r.state === "attention")
  const paused = runs.find((r) => r.state === "paused" || r.state === "waiting")
  const busy = !!running || sending
  const text = sessionId ? (drafts[sessionId] ?? "") : ""
  const cursor = useRef(0)
  const recall = useRef(0)

  const applyTheme = useCallback((nextDark: boolean) => {
    localStorage.setItem("terminal-theme", nextDark ? "dark" : "light")
    setDark(nextDark)
  }, [])
  const openAccounts = useCallback((tab?: "auto") => {
    setOpenMenu(null)
    setAccountsTab(tab)
    setPanel("accounts")
  }, [])
  const refresh = useCallback(async () => {
    const next = await call("overview")
    setOverview(next)
    setRevision((value) => value + 1)
    if (!next.remote) {
      void call("pool_status", false)
        .then(setPool)
        .catch(() => {})
    }
  }, [])
  const attempt = useCallback(async (work: () => Promise<void>) => {
    try {
      setError("")
      await work()
    } catch (e) {
      setError(message(e))
    }
  }, [])

  const patchFailover = useCallback(
    (patch: Partial<FailoverConfig>) => {
      if (!overview) return
      void attempt(async () => {
        await call("failover_save", { ...overview.failover, ...patch })
        await refresh()
      })
    },
    [overview, attempt, refresh],
  )

  useEffect(() => {
    void attempt(async () => {
      await refresh()
      setVersion(await call("version"))
    })
  }, [refresh, attempt])

  // Background startup auto-detect & sync (non-blocking, skips offline remote mode and respects setting).
  useEffect(() => {
    if (!overview || overview.remote || syncedOnStart.current) return
    syncedOnStart.current = true
    if (overview.failover.autoDetectOnStart === false) return
    void call("auto_sync", overview.selected)
      .then(async (res) => {
        setPool(res.pool)
        if (res.added.length || res.activatedSession) {
          await refresh()
        }
      })
      .catch(() => {})
  }, [overview, refresh])

  // Periodic background quota & cooldown refresh every 5 minutes when idle.
  useEffect(() => {
    if (
      !overview ||
      overview.remote ||
      overview.failover.autoRefreshQuota === false ||
      !overview.failover.order.length
    ) {
      return
    }
    const timer = window.setInterval(() => {
      if (busy) return
      void call("pool_status", true)
        .then(setPool)
        .catch(() => {})
    }, 300_000)
    return () => window.clearInterval(timer)
  }, [overview?.remote, overview?.failover.autoRefreshQuota, overview?.failover.order.length, busy])

  useEffect(() => {
    if (!paused?.resumeAt) return
    setNowSec(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [paused?.resumeAt])

  // Pre-fetch live models for ALL connected providers (never locked to a single active provider).
  const connectedProviderKey = overview
    ? [...new Set(overview.accounts.map((a) => a.provider))].sort().join(",")
    : ""
  useEffect(() => {
    if (!overview || overview.remote) return
    const providersToFetch: Provider[] =
      openMenu === "model"
        ? ALL_PROVIDERS
        : [...new Set(overview.accounts.map((a) => a.provider))]
    let cancelled = false
    for (const prov of providersToFetch) {
      if (fetchedProvidersRef.current.has(prov)) continue
      fetchedProvidersRef.current.add(prov)
      void call("list_models", prov)
        .then((list) => {
          if (!cancelled && list.length) {
            setProviderModels((old) => ({ ...old, [prov]: list }))
          }
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
    }
  }, [overview?.remote, connectedProviderKey, openMenu])

  // Close floating composer menus when clicking outside or pressing Escape.
  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (event: PointerEvent) => {
      if (composerAreaRef.current && !composerAreaRef.current.contains(event.target as Node)) {
        setOpenMenu(null)
      }
    }
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenMenu(null)
        prompt.current?.focus()
      }
    }
    document.addEventListener("pointerdown", onPointerDown)
    window.addEventListener("keydown", onEscape)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("keydown", onEscape)
    }
  }, [openMenu])

  useEffect(() => {
    if (!sessionId) return
    cursor.current = 0
    recall.current = 0
    setConversation(undefined)
    setRunId(undefined)
    setOpenMenu(null)
    prompt.current?.focus()
    setHelp(false)
  }, [sessionId])
  useEffect(() => setCloudStatus(""), [sessionId, account?.id, link])
  useEffect(() => {
    if (!sessionId) return
    let stopped = false
    let timer: number
    const poll = async () => {
      let wait = 3500
      try {
        const next = await call("session", sessionId, cursor.current)
        if (stopped) return
        if (next.events.length) cursor.current = next.events.at(-1)!.seq
        setConversation((old) => ({
          ...next,
          events: old?.session.id === sessionId ? old.events.concat(next.events) : next.events,
        }))
        if (next.events.length === 500) wait = 5
        else if (next.runs.some((r) => active.has(r.state))) wait = 85
        else if (next.runs.some((r) => r.state === "waiting" && r.resumeAt)) wait = 1000
        else return
      } catch (e) {
        if (!stopped) {
          setError(message(e))
        }
      }
      if (!stopped) timer = window.setTimeout(poll, wait)
    }
    void poll()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [sessionId, revision])

  function showSession(id: string) {
    setEditor(false)
    setQuery("")
    setHistory(false)
    setOpenMenu(null)
    void attempt(async () => {
      await call("select_session", id)
      await refresh()
      prompt.current?.focus()
    })
  }
  const newSession = useCallback(
    () =>
      attempt(async () => {
        await call("new_session")
        await refresh()
        setQuery("")
        setEditor(false)
        setHistory(false)
        setOpenMenu(null)
      }),
    [refresh, attempt],
  )
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (document.querySelector("dialog[open]") || !event.ctrlKey) return
      if (event.key.toLowerCase() === "n") {
        event.preventDefault()
        void newSession()
      }
      if (event.key.toLowerCase() === "k") {
        event.preventDefault()
        setExpanded(true)
        requestAnimationFrame(() => search.current?.focus())
      }
      if (event.key === ",") {
        event.preventDefault()
        setPanel("settings")
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [newSession])
  function updateText(value: string, historyPosition = 0) {
    recall.current = historyPosition
    setCommandIndex(0)
    if (sessionId) setDrafts((old) => ({ ...old, [sessionId]: value }))
  }
  function started(id: string) {
    setRunId(id)
    setEditor(false)
    setRevision((v) => v + 1)
    void attempt(refresh)
  }
  const commands: Record<string, [string, () => void]> = {
    "/login": ["계정 연결", () => openAccounts()],
    "/auto": ["통합 자동 전환 및 4대 AI 원클릭 허브", () => openAccounts("auto")],
    "/settings": ["환경 설정 (자동화·실행 모드·모델·폴더)", () => setPanel("settings")],
    "/mode": ["에이전트 실행 모드 · 권한 설정", () => setOpenMenu("plus")],
    "/connect": ["Claude / Antigravity 원격 제어(Connect) · MCP", () => openAccounts("auto")],
    "/terminal": [
      "현재 프로젝트에서 네이티브 CLI 터미널 열기",
      () => {
        if (!sessionId) return
        void attempt(async () => {
          await call("open_cli_terminal", sessionId)
        })
      },
    ],
    "/model": [
      "현재 세션 동작 모델 · 추론 강도 선택",
      () => {
        if (!web && (inAppAi || (overview?.accounts.length ?? 0) > 0)) {
          setOpenMenu("model")
          return
        }
        setPanel(account || autoSwitch ? "settings" : "profiles")
      },
    ],
    "/usage": ["사용량과 구독 정보", () => openAccounts(autoSwitch ? "auto" : undefined)],
    "/new": ["새 세션", () => void newSession()],
    "/clear": ["새 세션에서 시작", () => void newSession()],
    "/resume": [
      "저장된 세션 찾기",
      () => {
        setExpanded(true)
        requestAnimationFrame(() => search.current?.focus())
      },
    ],
    "/help": ["사용 가능한 명령어", () => setHelp(true)],
    "/workspace": [
      "작업 공간 (파일 탐색·변경 Diff·AI 전환)",
      () => {
        setWorkspaceOpen((old) => {
          const next = !old
          if (next) setHistory(false)
          return next
        })
      },
    ],
    "/workflow": ["로컬 워크플로 편집기", () => setEditor(true)],
  }
  const options =
    help || /^\/[a-z]*$/.test(text) ? Object.keys(commands).filter((cmd) => help || cmd.startsWith(text)) : []
  function executeCommand(value: string) {
    updateText("")
    setHelp(false)
    prompt.current?.focus()
    commands[value][1]()
  }
  function send() {
    if (!text.trim() || !sessionId || busy || !loaded || confirmWrite) return
    if (Object.hasOwn(commands, text.trim())) {
      executeCommand(text.trim())
      return
    }
    setSending(true)
    setHelp(false)
    setOpenMenu(null)
    void attempt(async () => {
      try {
        if (web && account) {
          await call("cloud_prepare", sessionId, account.id, text)
          updateText("")
          await refresh()
        } else {
          const id = await call("send", sessionId, text)
          updateText("")
          started(id)
        }
      } finally {
        setSending(false)
      }
    })
  }
  function onInput(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (options.length && !event.shiftKey) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const index = (commandIndex + options.length + (event.key === "ArrowDown" ? 1 : -1)) % options.length
        setCommandIndex(index)
        document.querySelectorAll(".slash-list button")[index]?.scrollIntoView({ block: "nearest" })
        return
      }
      if (event.key === "Tab" || event.key === "Enter") {
        event.preventDefault()
        const cmd = options[commandIndex] ?? options[0]
        if (event.key === "Tab") {
          setHelp(false)
          updateText(cmd)
        } else executeCommand(cmd)
        return
      }
    }
    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey &&
      !event.ctrlKey &&
      (!text || recall.current > 0)
    ) {
      const history = events.filter(
        (e) => e.kind === "user" || e.kind === "cloud_draft" || e.kind === "cloud_pending",
      )
      const index = Math.max(0, Math.min(history.length, recall.current + (event.key === "ArrowUp" ? 1 : -1)))
      event.preventDefault()
      updateText(index ? String(history.at(-index)!.body.text) : "", index)
      return
    }
    if (event.key === "Escape") {
      if (openMenu) setOpenMenu(null)
      else if (running) control(running.id, "cancel")
      else {
        setHelp(false)
        if (text.startsWith("/")) updateText("")
      }
      return
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      send()
    }
  }
  function control(id: string, action: Action, node?: string) {
    void attempt(async () => {
      await call("control", id, action, node)
      setRevision((v) => v + 1)
    })
  }
  function inspect(id: string) {
    setWorkspaceOpen(false)
    setHistory(true)
    setRunId(id)
  }
  function runWorkflow(document?: SavedWorkflow) {
    void attempt(async () => {
      const key = overview?.workflows.find((item) => item.id === "example")?.id || overview?.workflows[0]?.id
      setFlow(document ?? (key ? await call("workflow", key) : undefined))
      setPanel("run")
    })
  }

  if (!overview || !session)
    return (
      <main className="boot">
        <img width={48} src="./icon.png" alt="Agentrick" />
        {error || "세션을 여는 중…"}
        {error && (
          <button className="secondary" onClick={() => attempt(refresh)}>
            다시 시도
          </button>
        )}
      </main>
    )

  const empty = loaded && !events.length && !busy
  const sessionName = session.name === "New session" ? "새 세션" : session.name
  const folderName = resource?.id === "demo" ? "예제 프로젝트" : resource?.name
  const localProfileName = catalog[session.profiles.order[0]]?.name ?? session.profiles.order[0]
  const accountById = new Map(overview.accounts.map((item) => [item.id, item]))
  const poolById = new Map(pool.map((item) => [item.accountId, item]))
  const linkedAccounts = overview.failover.order
    .map((id) => accountById.get(id))
    .filter((item): item is NonNullable<typeof item> => !!item)
  const readyPoolCount = overview.failover.order.filter((id) => poolById.get(id)?.eligible).length
  const readyAccounts = overview.accounts.filter((a) => poolById.get(a.id)?.eligible)
  const directAccounts =
    account && session.direct && !readyAccounts.some((a) => a.id === account.id)
      ? [account, ...readyAccounts]
      : readyAccounts.length
        ? readyAccounts
        : overview.accounts
  const activePool = autoSwitch
    ? activeAutoAccount
      ? poolById.get(activeAutoAccount.id)
      : linkedAccounts.length
        ? poolById.get(linkedAccounts[0].id)
        : undefined
    : account && session.direct
      ? poolById.get(account.id)
      : undefined
  const activeQuotaPct =
    activePool?.remaining && activePool.remaining.length > 0
      ? Math.min(...activePool.remaining)
      : undefined
  const webHandoffAccount = overview.accounts.find((a) => providers[a.provider].cloud)
  const filtered = overview.sessions.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()))
  const sessionGroups = groupSessionsByDate(filtered)

  const effectiveAgentMode: AgentMode =
    !resource?.write && ["auto", "accept-edits", "full-auto"].includes(overview.failover.agentMode ?? "auto")
      ? "plan"
      : (overview.failover.agentMode ?? "auto")
  const activeModeInfo = AGENT_MODE_LIST.find((m) => m.value === effectiveAgentMode) ?? AGENT_MODE_LIST[0]
  const currentEffort: ReasoningEffort = overview.failover.effort ?? ""

  const sessionModel = activeProvider ? (session.models?.[activeProvider] ?? "") : ""
  const globalModel = activeProvider ? (overview.failover.models?.[activeProvider] ?? "") : ""
  const effectiveModel = sessionModel || globalModel
  const currentModelDisplay = displayModelLabel(activeProvider, effectiveModel, providerModels)

  // Cross-provider model selection: always works for Claude, Codex, Gemini, and Command Code.
  const applyCrossProviderModel = (targetProvider: Provider, modelId: string) => {
    void attempt(async () => {
      await call("set_session_model", session.id, targetProvider, modelId)

      const matchingOrder = overview.failover.order
        .map((id) => accountById.get(id))
        .filter((a): a is NonNullable<typeof a> => !!a && a.provider === targetProvider)
      const matchingAll = overview.accounts.filter((a) => a.provider === targetProvider)
      const targetAccount =
        matchingOrder.find((a) => poolById.get(a.id)?.eligible) ??
        matchingOrder[0] ??
        matchingAll.find((a) => poolById.get(a.id)?.eligible) ??
        matchingAll[0]

      if (!targetAccount) {
        await refresh()
        openAccounts("auto")
        return
      }

      if (autoSwitch || !inAppAi) {
        const nextOrder = [
          targetAccount.id,
          ...overview.failover.order.filter((id) => id !== targetAccount.id),
        ]
        if (overview.failover.order[0] !== targetAccount.id || !overview.failover.enabled) {
          await call("failover_save", {
            ...overview.failover,
            enabled: true,
            order: nextOrder,
          })
        }
        if (!autoSwitch) {
          await call("failover_select", session.id, true)
        }
      } else if (session.direct && account?.provider !== targetProvider) {
        await call("cloud_select", session.id, targetAccount.id, true)
      }
      await refresh()
    })
  }

  const insertMention = (relPath: string) => {
    const token = `@${relPath}`
    const prefix = text && !/\s$/.test(text) ? `${text} ` : text
    updateText(`${prefix}${token} `)
    prompt.current?.focus()
  }
  const selectExample = async () => {
    const nextProfile = { ...session.profiles, order: ["mock-a", "mock-shared", "mock-b"] }
    const filename = `note-${crypto.randomUUID().slice(0, 6)}.txt`
    await call("configure_session", session.id, "demo", ["sample.txt", filename], nextProfile)
    await refresh()
    updateText(`sample.txt를 수정하고 ${filename} 파일을 만든 뒤, 다음 모델에 작업을 인계해 줘.`)
    prompt.current?.focus()
  }
  const commitRename = (id: string) => {
    const trimmed = renameText.trim()
    setRenamingId(undefined)
    if (!trimmed) return
    void attempt(async () => {
      await call("rename_session", id, trimmed)
      await refresh()
    })
  }

  const footerPrimaryName = autoSwitch
    ? activeAutoAccount
      ? providers[activeAutoAccount.provider].name
      : "자동 전환"
    : account
      ? session.direct
        ? providers[account.provider].name
        : account.name
      : "로컬 PC"

  const footerSubText = autoSwitch
    ? activeQuotaPct !== undefined
      ? `${activeQuotaPct}% · ${linkedAccounts.length}개`
      : `연동 ${linkedAccounts.length}개`
    : web
      ? "공식 웹"
      : session.direct
        ? activeQuotaPct !== undefined
          ? `${activeQuotaPct}% · 직접`
          : "앱 내 직접"
        : "오프라인"

  const canShowModelButton = !web && (inAppAi || overview.accounts.length > 0)

  return (
    <div
      className={
        "app" +
        (expanded ? "" : " compact") +
        (editor ? "" : " terminal-view") +
        (dark && !editor ? " night" : "")
      }
    >
      <div className="titlebar">
        <div className="titlebar-left">
          <IconButton icon={PanelLeft} title="사이드바 전환" click={() => setExpanded(!expanded)} />
          <div className="mode-switch-pill" role="tablist" aria-label="작업 뷰 전환">
            <button
              type="button"
              role="tab"
              aria-selected={!editor}
              title="대화 세션"
              className={!editor ? "active" : ""}
              onClick={() => setEditor(false)}
            >
              <MessageSquare size={15} />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editor}
              title="워크플로 편집기"
              className={"side-link" + (editor ? " active chosen" : "")}
              onClick={() => setEditor(true)}
            >
              <Code2 size={15} />
            </button>
          </div>
        </div>
        <div className="crumb">
          {editor ? (
            <>
              <Workflow size={15} />
              <b>워크플로 편집기</b>
            </>
          ) : (
            <>
              <b>{sessionName}</b>
              {!busy && (
                <IconButton
                  icon={Pencil}
                  title="세션 이름 바꾸기"
                  click={() => {
                    setExpanded(true)
                    setRenamingId(session.id)
                    setRenameText(sessionName)
                  }}
                />
              )}
            </>
          )}
        </div>
        <div className="bar-actions">
          {!editor && (
            <button
              className={workspaceOpen ? "selected" : ""}
              onClick={() => {
                const next = !workspaceOpen
                setWorkspaceOpen(next)
                if (next) setHistory(false)
              }}
            >
              <PanelRight size={15} />
              작업 공간
            </button>
          )}
          {!editor && (
            <button
              className={history ? "selected" : ""}
              onClick={() => {
                const next = !history
                setHistory(next)
                if (next) setWorkspaceOpen(false)
              }}
            >
              <History size={15} />
              실행 기록
            </button>
          )}
          {!editor && (
            <IconButton
              icon={dark ? Sun : Moon}
              title="화면 테마 바꾸기"
              click={() => applyTheme(!dark)}
            />
          )}
          <IconButton icon={Sliders} title="환경 설정 (Ctrl + ,)" click={() => setPanel("settings")} />
        </div>
      </div>

      {expanded && (
        <aside className="side">
          <button className="create" onClick={newSession}>
            <SquarePen size={15} />
            <span>새 세션</span>
            <kbd>Ctrl N</kbd>
          </button>

          <div className="finder">
            <Search size={14} />
            <input
              ref={search}
              value={query}
              placeholder="세션 검색"
              onChange={(e) => setQuery(e.target.value)}
            />
            {query ? (
              <IconButton title="검색 지우기" icon={X} click={() => setQuery("")} />
            ) : (
              <kbd>Ctrl K</kbd>
            )}
          </div>

          <nav className="session-nav">
            {sessionGroups.map((group) => {
              const collapsed = !!collapsedGroups[group.label]
              return (
                <div key={group.label} className="session-group">
                  <button
                    type="button"
                    className="session-group-head"
                    onClick={() =>
                      setCollapsedGroups((old) => ({ ...old, [group.label]: !old[group.label] }))
                    }
                  >
                    <span>{group.label}</span>
                    {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  </button>
                  {!collapsed &&
                    group.items.map((item) => {
                      const display = item.name === "New session" ? "새 세션" : item.name
                      if (renamingId === item.id) {
                        return (
                          <div key={item.id} className="session-rename">
                            <input
                              autoFocus
                              value={renameText}
                              maxLength={60}
                              onChange={(e) => setRenameText(e.target.value)}
                              onBlur={() => commitRename(item.id)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") commitRename(item.id)
                                if (e.key === "Escape") setRenamingId(undefined)
                              }}
                            />
                          </div>
                        )
                      }
                      const isCurrent = !editor && item.id === sessionId
                      const isRunningThis = item.id === sessionId && busy
                      const itemAccount =
                        !item.autoSwitch && item.cloudAccount
                          ? accountById.get(item.cloudAccount)
                          : undefined
                      return (
                        <div key={item.id} className="session-row">
                          <button
                            className={isCurrent ? "chosen" : ""}
                            onClick={() => showSession(item.id)}
                          >
                            <span className="session-row-title">{display}</span>
                            <span className="session-row-meta" aria-hidden="true">
                              {isRunningThis ? (
                                <i className="pulse" />
                              ) : item.autoSwitch ? (
                                <Cloud size={13} />
                              ) : itemAccount ? (
                                <ServiceMark provider={itemAccount.provider} />
                              ) : null}
                            </span>
                          </button>
                          {!isRunningThis && (
                            <span className="session-row-actions">
                              <IconButton
                                icon={Pencil}
                                title="세션 이름 바꾸기"
                                click={() => {
                                  setRenamingId(item.id)
                                  setRenameText(display)
                                }}
                              />
                              <IconButton
                                icon={Trash2}
                                title="세션 삭제"
                                click={() =>
                                  void attempt(async () => {
                                    await call("delete_session", item.id)
                                    await refresh()
                                  })
                                }
                              />
                            </span>
                          )}
                        </div>
                      )
                    })}
                </div>
              )
            })}
            {!filtered.length && <p className="empty-search">일치하는 세션이 없습니다.</p>}
          </nav>

          <div className="side-footer">
            <button
              className="account-footer-btn"
              aria-label="AI 계정"
              title="AI 계정 연결 · 자동 전환 관리"
              onClick={() => openAccounts("auto")}
            >
              {autoSwitch ? (
                <span className="service-mark auto">A</span>
              ) : account ? (
                <ServiceMark provider={account.provider} />
              ) : (
                <span className="service-mark local">L</span>
              )}
              <span className="footer-account-copy">
                <strong>{footerPrimaryName}</strong>
                <small>· {footerSubText}</small>
              </span>
              <ChevronDown size={14} className="footer-chevron" />
            </button>
            <div className="side-footer-meta">
              <button className="footer-util-btn" onClick={() => setPanel("updates")}>
                <RefreshCw size={13} />
                <span>업데이트</span>
                <span className="version">v{version}</span>
              </button>
              <IconButton icon={Sliders} title="환경 설정" click={() => setPanel("settings")} />
            </div>
          </div>
        </aside>
      )}

      <main className={"content" + (editor ? " editing" : "")}>
        <section className="session-page" hidden={editor}>
          <div className="chat">
            {!empty && loaded && (
              <ConversationLog key={session.id} events={events} busy={busy} inspect={inspect} />
            )}
            <div className={empty ? "welcome" : "composer-zone"}>
              {empty && (
                <div className="greeting">
                  <div className="terminal-mark" aria-hidden="true">
                    <Sparkles size={22} />
                  </div>
                  <h1>무엇을 도와드릴까요?</h1>
                  <p>
                    {autoSwitch
                      ? `자동 전환 (${linkedAccounts.length}개 연동) · ${currentModelDisplay} · ${folderName}`
                      : account
                        ? session.direct
                          ? `${providers[account.provider].name} · ${currentModelDisplay} · ${folderName}`
                          : `${providers[account.provider].service} · ${account.name}`
                        : readyPoolCount > 0
                          ? `연동된 AI ${readyPoolCount}개 준비됨 · ${folderName}`
                          : "Claude · Codex · Gemini · Command Code를 한 곳에서 자동 전환하며 작업하세요"}
                  </p>
                </div>
              )}

              {confirmWrite && (
                <button className="notice" onClick={() => inspect(confirmWrite.id)}>
                  중단된 쓰기를 확인하세요
                  <ChevronRight />
                </button>
              )}

              {!busy && !confirmWrite && paused && (
                <div className="notice-row">
                  <button className="notice" onClick={() => control(paused.id, "resume")}>
                    {paused.state === "waiting" && paused.resumeAt
                      ? `한도 대기 · ${
                          overview.failover.autoResume ? "자동 재개" : "갱신 예정"
                        } (${formatCountdown(paused.resumeAt, nowSec)})`
                      : `${paused.state === "waiting" ? "한도 대기" : "일시정지"} · ${paused.name.slice(0, 26)}`}{" "}
                    <b>지금 재개</b>
                  </button>
                  {paused.state === "waiting" && inAppAi && webHandoffAccount && (
                    <button
                      className="secondary web-handoff-btn"
                      onClick={() =>
                        void attempt(async () => {
                          await call("handoff_web", session.id, webHandoffAccount.id)
                          await refresh()
                        })
                      }
                    >
                      <ExternalLink />
                      {providers[webHandoffAccount.provider].name} 웹으로 이어가기
                    </button>
                  )}
                </div>
              )}

              {web && account && (
                <div className="web-guide">
                  <strong>
                    {providers[account.provider].name} · {account.name}
                  </strong>
                  <span>복사한 요청은 공식 창에 붙여 넣은 뒤 직접 전송하세요.</span>
                  {link?.includes("/codex/tasks/task_") && (
                    <button
                      className="secondary"
                      onClick={() =>
                        attempt(async () =>
                          setCloudStatus(await call("codex_status", session.id, account.id)),
                        )
                      }
                    >
                      작업 상태 확인
                    </button>
                  )}
                  {cloudStatus && <pre>{cloudStatus}</pre>}
                </div>
              )}

              <div className="composer-shell" ref={composerAreaRef}>
                {!!options.length && (
                  <div className="slash-list">
                    {options.map((cmd, i) => (
                      <button key={cmd} aria-current={commandIndex === i} onClick={() => executeCommand(cmd)}>
                        <b>{cmd}</b>
                        <span>{commands[cmd][0]}</span>
                      </button>
                    ))}
                  </div>
                )}

                {openMenu === "plus" && (
                  <PlusMenuPopover
                    canWrite={!!resource?.write}
                    agentMode={effectiveAgentMode}
                    busy={busy}
                    onSelectMode={(nextMode) => patchFailover({ agentMode: nextMode })}
                    onOpenFiles={() => setPanel("files")}
                    onShowFolder={() => void attempt(() => call("show_folder", session.resource))}
                    onToggleSlash={() => {
                      setHelp((h) => !h)
                      prompt.current?.focus()
                    }}
                    onRunWorkflow={() => runWorkflow()}
                    onClose={() => setOpenMenu(null)}
                  />
                )}

                {openMenu === "ai" && (
                  <AiRoutePopover
                    autoSwitch={autoSwitch}
                    activeAutoAccount={activeAutoAccount}
                    account={account}
                    direct={session.direct}
                    linkedCount={linkedAccounts.length}
                    directAccounts={directAccounts}
                    poolById={poolById}
                    busy={busy}
                    onSelectAuto={() =>
                      void attempt(async () => {
                        await call("failover_select", session.id, true)
                        await refresh()
                      })
                    }
                    onSelectDirect={(accountId) =>
                      void attempt(async () => {
                        await call("cloud_select", session.id, accountId, true)
                        await refresh()
                      })
                    }
                    onSelectLocal={() =>
                      void attempt(async () => {
                        await call("cloud_select", session.id, null)
                        await refresh()
                      })
                    }
                    onOpenAccounts={() => openAccounts("auto")}
                    onClose={() => setOpenMenu(null)}
                  />
                )}

                {openMenu === "model" && (
                  <ModelEffortPopover
                    activeProvider={activeProvider}
                    sessionModels={session.models}
                    globalModels={overview.failover.models}
                    providerModels={providerModels}
                    accounts={overview.accounts}
                    poolById={poolById}
                    effort={currentEffort}
                    busy={busy}
                    onSelectModel={applyCrossProviderModel}
                    onSelectEffort={(nextEffort) => patchFailover({ effort: nextEffort })}
                    onOpenAccounts={() => openAccounts("auto")}
                    onClose={() => setOpenMenu(null)}
                  />
                )}

                <div className="composer">
                  <button
                    type="button"
                    className={"composer-plus-btn" + (openMenu === "plus" ? " active" : "")}
                    aria-label="작업 메뉴 열기"
                    title="파일·권한 모드·명령어"
                    onClick={() => setOpenMenu((m) => (m === "plus" ? null : "plus"))}
                  >
                    <Plus size={17} />
                  </button>
                  <textarea
                    ref={prompt}
                    rows={1}
                    aria-label="프롬프트"
                    maxLength={16000}
                    value={text}
                    placeholder={
                      autoSwitch
                        ? "무엇이든 요청하세요 (한도 소진 시 다음 AI로 자동 전환)"
                        : web
                          ? "공식 서비스에서 보낼 요청을 입력하세요…"
                          : session.direct && account
                            ? `${providers[account.provider].name}에게 요청하세요…`
                            : empty
                              ? "작업을 입력하거나 / 를 눌러 명령어를 확인하세요"
                              : "이어서 작업을 요청하세요…"
                    }
                    onChange={(e) => {
                      setHelp(false)
                      updateText(e.target.value)
                    }}
                    onKeyDown={onInput}
                  />
                  <div className="composer-send-slot">
                    {running ? (
                      <button
                        className="submit stop"
                        aria-label="실행 중지"
                        title="실행 중지 (Esc)"
                        onClick={() => control(running.id, "cancel")}
                      >
                        <Square size={12} fill="currentColor" />
                      </button>
                    ) : web ? (
                      <button
                        className="copy-open"
                        title="요청만 클립보드에 복사하고 공식 창 열기"
                        disabled={busy || !text.trim() || !loaded || !!confirmWrite}
                        onClick={send}
                      >
                        <Copy size={14} />
                        복사하고 열기
                      </button>
                    ) : (
                      <button
                        className="submit"
                        aria-label="보내기"
                        title="보내기 (Enter)"
                        onClick={send}
                        disabled={!text.trim() || busy || !!confirmWrite || !loaded}
                      >
                        <ArrowUp size={16} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="composer-meta-bar">
                  <div className="meta-left">
                    <button
                      type="button"
                      className="meta-btn"
                      title="작업 폴더와 파일"
                      onClick={() => setPanel("files")}
                    >
                      <Folder size={13} />
                      <span>
                        {folderName}
                        {!resource?.write ? " (읽기 전용)" : ""}
                      </span>
                    </button>

                    {web && account ? (
                      <>
                        <button
                          type="button"
                          className="meta-btn"
                          onClick={() => openAccounts()}
                        >
                          <ServiceMark provider={account.provider} />
                          <span>
                            {providers[account.provider].name} · {account.name}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="meta-btn"
                          title="클라우드 작업 링크"
                          onClick={() => setPanel("task")}
                        >
                          <Link2 size={13} />
                          <span>{link ? "작업 연결됨" : "작업 링크 연결"}</span>
                        </button>
                        <button
                          type="button"
                          className="meta-btn"
                          title="공식 작업 열기"
                          onClick={() => attempt(() => call("cloud_open", session.id, account.id))}
                        >
                          <ExternalLink size={13} />
                          <span>공식 창</span>
                        </button>
                        <button
                          type="button"
                          className="meta-btn"
                          onClick={() =>
                            attempt(async () => {
                              await call("cloud_select", session.id, null)
                              await refresh()
                            })
                          }
                        >
                          <ArrowRight size={13} />
                          <span>로컬 PC로 전환</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={"meta-btn" + (openMenu === "ai" ? " active" : "")}
                          title="사용할 AI 또는 자동 전환 선택"
                          disabled={busy}
                          onClick={() => setOpenMenu((m) => (m === "ai" ? null : "ai"))}
                        >
                          {autoSwitch ? (
                            <ArrowRightLeft size={13} className="accent-icon" />
                          ) : account && session.direct ? (
                            <ServiceMark provider={account.provider} />
                          ) : (
                            <Terminal size={13} />
                          )}
                          <span>
                            {autoSwitch
                              ? activeAutoAccount
                                ? `자동 전환 · ${providers[activeAutoAccount.provider].name}`
                                : `자동 전환 (${linkedAccounts.length}개)`
                              : account && session.direct
                                ? `${providers[account.provider].name} · ${account.name}`
                                : "로컬 PC"}
                          </span>
                        </button>

                        {inAppAi && effectiveAgentMode !== "auto" && (
                          <button
                            type="button"
                            className="meta-btn mode-pill"
                            title="실행 권한 모드 변경"
                            onClick={() => setOpenMenu("plus")}
                          >
                            <span>{activeModeInfo.short}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>

                  <div className="meta-right">
                    {canShowModelButton ? (
                      <>
                        <button
                          type="button"
                          className={"meta-btn meta-model-btn" + (openMenu === "model" ? " active" : "")}
                          aria-label="동작 모델 선택"
                          title="모델 및 추론 강도 변경 (Claude · Codex · Gemini · Command Code)"
                          disabled={busy}
                          onClick={() => setOpenMenu((m) => (m === "model" ? null : "model"))}
                        >
                          <span className="meta-model-name">{currentModelDisplay}</span>
                          {currentEffort && (
                            <span className="meta-effort">{EFFORT_LABELS[currentEffort]}</span>
                          )}
                          <ChevronDown size={13} />
                        </button>
                        {activeQuotaPct !== undefined && (
                          <button
                            type="button"
                            className="quota-pill-btn"
                            title={`잔여 사용량 ${activeQuotaPct}% · 클릭하여 계정별 한도 확인`}
                            onClick={() => openAccounts("auto")}
                          >
                            <span className="quota-track">
                              <span
                                className={"quota-fill" + (activeQuotaPct <= 35 ? " low" : "")}
                                style={{ width: `${Math.max(8, Math.min(100, activeQuotaPct))}%` }}
                              />
                            </span>
                          </button>
                        )}
                      </>
                    ) : !web ? (
                      <>
                        <button
                          type="button"
                          className="meta-btn"
                          title="프로필 선택"
                          onClick={() => setPanel("profiles")}
                        >
                          <Layers size={13} />
                          <span>{localProfileName}</span>
                          <ChevronDown size={13} />
                        </button>
                        <button
                          type="button"
                          className="meta-btn accent-link"
                          title="AI 계정 연결"
                          onClick={() => openAccounts("auto")}
                        >
                          <ArrowRightLeft size={13} />
                          <span>AI 연결</span>
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>

              {empty && inAppAi && (
                <div className="quick">
                  <button
                    onClick={() => {
                      updateText("이 프로젝트의 구조와 핵심 파일 역할을 요약해 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <Sparkles size={14} />
                    프로젝트 구조 요약
                  </button>
                  <button
                    onClick={() => {
                      updateText("현재 프로젝트의 최근 변경 사항이나 잠재적 버그를 점검해 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <FileText size={14} />
                    코드·변경 사항 리뷰
                  </button>
                  <button onClick={() => runWorkflow()}>
                    <Workflow size={14} />
                    워크플로 실행
                  </button>
                </div>
              )}

              {empty && !account && !autoSwitch && readyPoolCount === 0 && (
                <div className="home-connect-strip">
                  {ALL_PROVIDERS.map((prov) => (
                    <button key={prov} className="home-ai-pill" onClick={() => openAccounts("auto")}>
                      <ServiceMark provider={prov} />
                      <span>{providers[prov].name} 연결</span>
                    </button>
                  ))}
                </div>
              )}

              {empty && !account && !autoSwitch && (
                <div className="quick">
                  {readyPoolCount > 0 && (
                    <button
                      className="primary-quick"
                      onClick={() =>
                        void attempt(async () => {
                          await call("failover_select", session.id, true)
                          await refresh()
                        })
                      }
                    >
                      <ArrowRightLeft size={14} />
                      연동된 AI {readyPoolCount}개로 바로 시작
                    </button>
                  )}
                  <button
                    onClick={() => {
                      updateText("현재 작업 파일의 내용을 읽어 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <FileText size={14} />
                    작업 파일 읽기
                  </button>
                  <button onClick={() => attempt(selectExample)}>
                    <ArrowRightLeft size={14} />
                    모델 인계 예제
                  </button>
                </div>
              )}
            </div>
          </div>

          {workspaceOpen && (
            <WorkspacePane
              session={session}
              resource={resource}
              accounts={overview.accounts}
              pool={pool}
              failover={overview.failover}
              revision={revision}
              busy={busy}
              remote={overview.remote}
              onInsertMention={insertMention}
              onOpenFiles={() => setPanel("files")}
              onOpenAccounts={openAccounts}
              onSelectAuto={async () => {
                await attempt(async () => {
                  await call("failover_select", session.id, true)
                  await refresh()
                })
              }}
              onSelectDirect={async (accountId) => {
                await attempt(async () => {
                  await call("cloud_select", session.id, accountId, true)
                  await refresh()
                })
              }}
              onRefreshPool={async () => {
                await attempt(async () => {
                  setPool(await call("pool_status", true))
                })
              }}
              close={() => setWorkspaceOpen(false)}
            />
          )}
          {history && (
            <RunHistory
              runs={runs}
              selected={runId}
              onSelect={setRunId}
              control={control}
              close={() => setHistory(false)}
            />
          )}
        </section>

        {(editor || dirty) && (
          <div className="editor-page" hidden={!editor}>
            <Editor
              overview={overview}
              dirty={dirty}
              setDirty={setDirty}
              refresh={refresh}
              run={runWorkflow}
              back={() => setEditor(false)}
              busy={busy || !!confirmWrite}
            />
          </div>
        )}
      </main>

      {panel === "accounts" ? (
        <Accounts
          accounts={overview.accounts}
          failover={overview.failover}
          session={session}
          initialTab={accountsTab}
          busy={busy || !!confirmWrite}
          close={() => {
            setAccountsTab(undefined)
            setPanel(undefined)
          }}
          refresh={refresh}
        />
      ) : panel === "submit" ? (
        account && (
          <SubmitCloud
            session={session}
            account={account}
            prompt={text}
            close={() => setPanel(undefined)}
            done={async () => {
              setPanel(undefined)
              updateText("")
              await refresh()
            }}
          />
        )
      ) : panel === "task" ? (
        account && (
          <TaskLink session={session} account={account} close={() => setPanel(undefined)} refresh={refresh} />
        )
      ) : (
        panel && (
          <Settings
            panel={panel}
            overview={overview}
            session={session}
            version={version}
            dark={dark}
            onThemeChange={applyTheme}
            workflow={flow}
            close={() => setPanel(undefined)}
            accounts={(tab) => openAccounts(tab)}
            refresh={refresh}
            started={started}
          />
        )
      )}
      {error && (
        <div role="alert" className="toast">
          {error}
          <IconButton title="닫기" icon={X} click={() => setError("")} />
        </div>
      )}
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<App />)

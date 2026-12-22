import { createRoot } from "react-dom/client"
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cloud,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  History,
  MessageSquare,
  ExternalLink,
  Link2,
  Copy,
  Terminal,
  ArrowRight,
  Sun,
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
  Trash2,
  Workflow,
  X,
  ArrowRightLeft,
  Layers,
} from "lucide-react"
import {
  active,
  type Action,
  type Conversation,
  type Overview,
  type Workflow as SavedWorkflow,
} from "../shared/model.ts"
import { catalog } from "../shared/profiles.ts"
import { call, IconButton, message, type Panel } from "./common.tsx"
import { Accounts, TaskLink, ServiceMark, SubmitCloud } from "./cloud.tsx"
import {
  MODEL_PRESETS,
  providers,
  type AccountStatus,
  type AgentMode,
  type FailoverConfig,
  type ModelOption,
  type Provider,
  type ReasoningEffort,
} from "../shared/cloud.ts"
import { Settings } from "./settings.tsx"
import { ConversationLog, RunHistory } from "./conversation.tsx"
import { WorkspacePane } from "./workspace.tsx"
import { Editor } from "./editor.tsx"
import "@fontsource-variable/pretendard"
import "@xyflow/react/dist/style.css"
import "./styles.css"
import "./session.css"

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

function App() {
  const [overview, setOverview] = useState<Overview>()
  const [conversation, setConversation] = useState<Conversation>()
  const [panel, setPanel] = useState<Panel>()
  const [accountsTab, setAccountsTab] = useState<"auto">()
  const [version, setVersion] = useState("")
  const [editor, setEditor] = useState(false)
  const [dark, setDark] = useState(() => localStorage.getItem("terminal-theme") !== "light")
  const [help, setHelp] = useState(false)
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
  const [customModelOpen, setCustomModelOpen] = useState(false)
  const [customModelText, setCustomModelText] = useState("")
  const [renamingId, setRenamingId] = useState<string>()
  const [renameText, setRenameText] = useState("")
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const search = useRef<HTMLInputElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const modelSelectRef = useRef<HTMLSelectElement>(null)
  const syncedOnStart = useRef(false)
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

  useEffect(() => {
    setCustomModelOpen(false)
    setCustomModelText("")
  }, [sessionId, activeProvider])

  useEffect(() => {
    if (!overview || overview.remote || !activeProvider || providerModels[activeProvider]) return
    let cancelled = false
    void call("list_models", activeProvider)
      .then((list) => {
        if (!cancelled && list.length) {
          setProviderModels((old) => ({ ...old, [activeProvider]: list }))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [overview?.remote, activeProvider, providerModels])

  useEffect(() => {
    if (!sessionId) return
    cursor.current = 0
    recall.current = 0
    setConversation(undefined)
    setRunId(undefined)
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
    "/mode": ["에이전트 실행 모드 · 모델 설정", () => setPanel("settings")],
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
      "현재 세션 동작 모델 선택",
      () => {
        if (inAppAi && activeProvider && modelSelectRef.current) {
          modelSelectRef.current.focus()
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
      if (running) control(running.id, "cancel")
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
  const model = catalog[session.profiles.order[0]]?.name ?? session.profiles.order[0]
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
      : readyAccounts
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
  const selectAiMode = (val: string) => {
    if (val === "__connect__") {
      openAccounts("auto")
      return
    }
    if (val === "__auto__") {
      void attempt(async () => {
        await call("failover_select", session.id, true)
        await refresh()
      })
      return
    }
    if (val === "__local__") {
      void attempt(async () => {
        await call("cloud_select", session.id, null)
        await refresh()
      })
      return
    }
    if (val.startsWith("direct:")) {
      const targetId = val.slice("direct:".length)
      void attempt(async () => {
        await call("cloud_select", session.id, targetId, true)
        await refresh()
      })
    }
  }
  const activeModelOptions = activeProvider
    ? (providerModels[activeProvider] ?? MODEL_PRESETS[activeProvider])
    : []
  const sessionModel = activeProvider ? (session.models?.[activeProvider] ?? "") : ""
  const globalModel = activeProvider ? (overview.failover.models?.[activeProvider] ?? "") : ""
  const effectiveModel = sessionModel || globalModel
  const applySessionModel = (val: string) => {
    if (!activeProvider) return
    if (val === "__custom__") {
      setCustomModelText(sessionModel || globalModel)
      setCustomModelOpen(true)
      return
    }
    setCustomModelOpen(false)
    void attempt(async () => {
      await call("set_session_model", session.id, activeProvider, val)
      await refresh()
    })
  }
  const commitCustomModel = () => {
    if (!activeProvider) return
    const trimmed = customModelText.trim()
    setCustomModelOpen(false)
    void attempt(async () => {
      await call("set_session_model", session.id, activeProvider, trimmed)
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
        <div className="brand">
          <img src="./icon.png" alt="" />
          Agentrick
        </div>
        <IconButton icon={PanelLeft} title="사이드바 전환" click={() => setExpanded(!expanded)} />
        <div className="crumb">
          {editor ? (
            <>
              <GitBranch />
              워크플로 편집기
            </>
          ) : (
            <>
              <MessageSquare />
              세션
              <ChevronRight />
              <b>{sessionName}</b>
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
              <PanelRight />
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
              <History />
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
            <SquarePen />새 세션<kbd>Ctrl N</kbd>
          </button>
          <button className={"side-link" + (editor ? " chosen" : "")} onClick={() => setEditor(true)}>
            <Workflow />
            워크플로
            <ChevronRight />
          </button>
          <button className="provider-button" onClick={() => openAccounts("auto")}>
            <Cloud />
            AI 계정
            <ChevronRight />
          </button>
          <button className="provider-button" onClick={() => setPanel("settings")}>
            <Sliders />
            환경 설정
            <kbd>Ctrl ,</kbd>
          </button>
          <div className="side-separator" />
          <div className="finder">
            <Search />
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
          <h4>최근 세션</h4>
          <nav>
            {filtered.map((item) => {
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
              return (
                <div key={item.id} className="session-row">
                  <button
                    className={!editor && item.id === sessionId ? "chosen" : ""}
                    onClick={() => showSession(item.id)}
                  >
                    {item.autoSwitch ? (
                      <ArrowRightLeft />
                    ) : item.cloudAccount && accountById.has(item.cloudAccount) ? (
                      <ServiceMark provider={accountById.get(item.cloudAccount)!.provider} />
                    ) : (
                      <MessageSquare />
                    )}
                    <span>{display}</span>
                    {item.id === sessionId && busy && <i className="pulse" />}
                  </button>
                  {!(item.id === sessionId && busy) && (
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
            {!filtered.length && <p>일치하는 세션이 없습니다.</p>}
          </nav>
          <div className="side-footer">
            <button onClick={() => openAccounts(autoSwitch ? "auto" : undefined)}>
              {autoSwitch ? (
                <ArrowRightLeft />
              ) : account ? (
                <ServiceMark provider={account.provider} />
              ) : (
                <Terminal />
              )}
              <span>
                {autoSwitch
                  ? activeAutoAccount
                    ? `${providers[activeAutoAccount.provider].name} · ${activeAutoAccount.name}`
                    : "자동 전환 연동"
                  : account
                    ? session.direct
                      ? `${providers[account.provider].name} · ${account.name}`
                      : account.name
                    : "로컬 PC"}
              </span>
              <small>
                {autoSwitch
                  ? activeQuotaPct !== undefined
                    ? `${activeQuotaPct}% · ${linkedAccounts.length}개`
                    : `연동 ${linkedAccounts.length}개`
                  : web
                    ? "공식 웹"
                    : session.direct
                      ? activeQuotaPct !== undefined
                        ? `${activeQuotaPct}% · 앱 내`
                        : "앱 내 직접"
                      : "오프라인"}
              </small>
            </button>
            <button onClick={() => setPanel("updates")}>
              <RefreshCw />
              업데이트<span className="version">v{version}</span>
            </button>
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
                    ❯<span>_</span>
                  </div>
                  <div>
                    <h1>
                      Agentrick <small>v{version}</small>
                    </h1>
                    <p>
                      {autoSwitch
                        ? `자동 전환 (${linkedAccounts.length}개 연동)` +
                          (effectiveModel ? ` · ${effectiveModel}` : "") +
                          ` · ${folderName}`
                        : account
                          ? session.direct
                            ? `${providers[account.provider].name} · ${account.name}` +
                              (effectiveModel ? ` · ${effectiveModel}` : "") +
                              ` · ${folderName}`
                            : `${providers[account.provider].service} · ${account.name}`
                          : readyPoolCount > 0
                            ? `연동된 AI ${readyPoolCount}개 준비됨 · ${folderName}`
                            : "AI 계정을 연결하면 한도 소진 시 자동 전환하며 앱 안에서 바로 작업합니다"}
                    </p>
                  </div>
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
              {!!options.length && (
                <div className="slash-list">
                  {options.map((cmd, i) => (
                    <button key={cmd} aria-current={commandIndex === i} onClick={() => executeCommand(cmd)}>
                      <b>{cmd}</b>
                      {commands[cmd][0]}
                    </button>
                  ))}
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
              <div className="composer">
                <span className="terminal-caret" aria-hidden="true">
                  ❯
                </span>
                <textarea
                  ref={prompt}
                  rows={2}
                  aria-label="프롬프트"
                  maxLength={16000}
                  value={text}
                  placeholder={
                    autoSwitch
                      ? "무엇을 도와드릴까요? (한도 소진 시 다음 AI로 자동 전환)"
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
                <div className="composer-tools">
                  {inAppAi ? (
                    <>
                      <div className="ai-picker-wrap">
                        {autoSwitch ? (
                          <ArrowRightLeft size={14} className="ai-picker-icon" />
                        ) : (
                          account && <ServiceMark provider={account.provider} />
                        )}
                        <select
                          className="composer-select ai-picker"
                          aria-label="사용할 AI 선택"
                          title="사용할 AI 또는 자동 전환 선택"
                          disabled={busy}
                          value={autoSwitch ? "__auto__" : account ? `direct:${account.id}` : "__auto__"}
                          onChange={(e) => selectAiMode(e.target.value)}
                        >
                          <option value="__auto__">
                            {autoSwitch && activeAutoAccount
                              ? `자동 전환 · ${providers[activeAutoAccount.provider].name}${activeQuotaPct !== undefined ? ` (${activeQuotaPct}%)` : ""}`
                              : `자동 전환 (${linkedAccounts.length}개)`}
                          </option>
                          {directAccounts.length > 0 && (
                            <optgroup label="특정 AI 직접 사용">
                              {directAccounts.map((acc) => {
                                const accPool = poolById.get(acc.id)
                                const rem =
                                  accPool?.remaining && accPool.remaining.length > 0
                                    ? Math.min(...accPool.remaining)
                                    : undefined
                                return (
                                  <option key={acc.id} value={`direct:${acc.id}`}>
                                    {providers[acc.provider].name} · {acc.name}
                                    {rem !== undefined ? ` (${rem}%)` : ""}
                                  </option>
                                )
                              })}
                            </optgroup>
                          )}
                          <optgroup label="관리 및 전환">
                            <option value="__connect__">+ AI 계정 연결·관리…</option>
                            <option value="__local__">오프라인 테스트 (로컬 Mock)</option>
                          </optgroup>
                        </select>
                      </div>
                      {activeProvider && (
                        <>
                          <span className="divider" />
                          {customModelOpen ? (
                            <input
                              className="model-custom-input"
                              aria-label="동작 모델 직접 입력"
                              placeholder="모델 ID 입력 후 Enter"
                              autoFocus
                              value={customModelText}
                              onChange={(e) => setCustomModelText(e.target.value)}
                              onBlur={commitCustomModel}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault()
                                  commitCustomModel()
                                } else if (e.key === "Escape") {
                                  e.preventDefault()
                                  setCustomModelOpen(false)
                                }
                              }}
                            />
                          ) : (
                            <select
                              ref={modelSelectRef}
                              className="composer-select model-picker"
                              aria-label="동작 모델 선택"
                              title={`${providers[activeProvider].name} 동작 모델 (현재 세션)`}
                              disabled={busy}
                              value={sessionModel}
                              onChange={(e) => applySessionModel(e.target.value)}
                            >
                              <option value="">
                                {globalModel ? `기본 (${globalModel})` : "모델: 자동"}
                              </option>
                              {activeModelOptions.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.label}
                                </option>
                              ))}
                              {sessionModel && !activeModelOptions.some((item) => item.id === sessionModel) && (
                                <option value={sessionModel}>{sessionModel}</option>
                              )}
                              <option value="__custom__">직접 입력…</option>
                            </select>
                          )}
                        </>
                      )}
                      <span className="divider" />
                      <button title="작업 폴더와 파일" onClick={() => setPanel("files")}>
                        <Folder />
                        {folderName}
                        {!resource?.write ? " (읽기 전용)" : ""}
                        <ChevronDown />
                      </button>
                      <span className="divider" />
                      <select
                        className="composer-select"
                        aria-label="실행 모드"
                        title="실행 모드"
                        disabled={busy}
                        value={
                          !resource?.write &&
                          ["auto", "accept-edits", "full-auto"].includes(overview.failover.agentMode ?? "auto")
                            ? "plan"
                            : (overview.failover.agentMode ?? "auto")
                        }
                        onChange={(e) => patchFailover({ agentMode: e.target.value as AgentMode })}
                      >
                        <option value="auto" disabled={!resource?.write}>
                          자동 에이전트
                        </option>
                        <option value="accept-edits" disabled={!resource?.write}>
                          편집 허용
                        </option>
                        <option value="plan">계획·읽기</option>
                        <option value="full-auto" disabled={!resource?.write}>
                          전체 허용
                        </option>
                        <option value="chat">텍스트만</option>
                      </select>
                      <select
                        className="composer-select"
                        aria-label="추론 강도"
                        title="추론 강도 (Effort)"
                        disabled={busy}
                        value={overview.failover.effort ?? ""}
                        onChange={(e) => patchFailover({ effort: e.target.value as ReasoningEffort })}
                      >
                        <option value="">추론: 기본</option>
                        <option value="low">추론: Low</option>
                        <option value="medium">추론: Medium</option>
                        <option value="high">추론: High</option>
                        <option value="max">추론: Max</option>
                      </select>
                      <span className="spacer" />
                      <IconButton
                        icon={GitBranch}
                        title="워크플로 실행"
                        disabled={busy || !!confirmWrite}
                        click={() => runWorkflow()}
                      />
                    </>
                  ) : web && account ? (
                    <>
                      <button className="account-choice" onClick={() => openAccounts()}>
                        <ServiceMark provider={account.provider} />
                        {providers[account.provider].name} · {account.name}
                        <ChevronDown />
                      </button>
                      <button title="클라우드 작업 링크" onClick={() => setPanel("task")}>
                        <Link2 />
                        {link ? "작업 연결됨" : "작업 링크 연결"}
                      </button>
                      <IconButton
                        icon={ExternalLink}
                        title="공식 작업 열기"
                        click={() => attempt(() => call("cloud_open", session.id, account.id))}
                      />
                      <span className="spacer" />
                    </>
                  ) : (
                    <>
                      <button title="작업 폴더와 파일" onClick={() => setPanel("files")}>
                        <Folder />
                        {folderName}
                        <ChevronDown />
                      </button>
                      <span className="divider" />
                      <button title="프로필 선택" onClick={() => setPanel("profiles")}>
                        <Layers />
                        {model}
                        <ChevronDown />
                      </button>
                      <span className="divider" />
                      <button
                        title="연결된 AI로 전환하거나 새 AI 계정 연결"
                        onClick={() =>
                          readyPoolCount > 0 ? selectAiMode("__auto__") : openAccounts("auto")
                        }
                      >
                        <ArrowRightLeft />
                        {readyPoolCount > 0 ? `AI 전환 (${readyPoolCount})` : "AI 연결"}
                      </button>
                      <div className="spacer" />
                      <IconButton
                        icon={GitBranch}
                        title="워크플로 실행"
                        disabled={busy || !!confirmWrite}
                        click={() => runWorkflow()}
                      />
                    </>
                  )}
                  {running ? (
                    <button
                      className="submit stop"
                      aria-label="실행 중지"
                      onClick={() => control(running.id, "cancel")}
                    >
                      <Square fill="currentColor" />
                    </button>
                  ) : web ? (
                    <button
                      className="copy-open"
                      title="요청만 클립보드에 복사하고 공식 창 열기"
                      disabled={busy || !text.trim() || !loaded || !!confirmWrite}
                      onClick={send}
                    >
                      <Copy />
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
                      <ArrowUp />
                    </button>
                  )}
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
                    <Sparkles />
                    프로젝트 구조 요약
                  </button>
                  <button
                    onClick={() => {
                      updateText("현재 프로젝트의 최근 변경 사항이나 잠재적 버그를 점검해 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <FileText />
                    코드·변경 사항 리뷰
                  </button>
                  <button onClick={() => runWorkflow()}>
                    <Workflow />
                    워크플로 실행
                  </button>
                </div>
              )}
              {empty && !account && !autoSwitch && readyPoolCount === 0 && (
                <div className="home-connect-strip">
                  {(["claude", "codex", "gemini", "command"] as Provider[]).map((prov) => (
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
                      <ArrowRightLeft />
                      연동된 AI {readyPoolCount}개로 바로 시작
                    </button>
                  )}
                  <button
                    onClick={() => {
                      updateText("현재 작업 파일의 내용을 읽어 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <FileText />
                    작업 파일 읽기
                  </button>
                  <button onClick={() => attempt(selectExample)}>
                    <ArrowRightLeft />
                    모델 인계 예제
                  </button>
                </div>
              )}
            </div>
            <footer className="context">
              {inAppAi ? (
                <button onClick={() => attempt(() => call("show_folder", session.resource))}>
                  <FolderOpen />
                  폴더 열기
                </button>
              ) : web ? (
                <button
                  onClick={() =>
                    attempt(async () => {
                      await call("cloud_select", session.id, null)
                      await refresh()
                    })
                  }
                >
                  <ArrowRight />
                  로컬 PC로 전환
                </button>
              ) : (
                <>
                  <button onClick={() => setPanel("files")}>
                    <Plus />
                    작업 파일 {session.files.length}개
                  </button>
                  <button onClick={() => attempt(() => call("show_folder", session.resource))}>
                    <FolderOpen />
                    폴더 열기
                  </button>
                </>
              )}
              <span className="spacer" />
              <button
                onClick={() => {
                  setHelp(!help)
                  prompt.current?.focus()
                }}
              >
                / 명령어
              </button>
              <span>
                {busy ? "Esc 중지" : web ? "Enter 복사 및 열기" : "Enter 전송 · Shift + Enter 줄바꿈"}
              </span>
            </footer>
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

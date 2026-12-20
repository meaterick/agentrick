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
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Square,
  SquarePen,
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
import { providers } from "../shared/cloud.ts"
import { Settings } from "./settings.tsx"
import { ConversationLog, RunHistory } from "./conversation.tsx"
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
  const [runId, setRunId] = useState<string>()
  const [query, setQuery] = useState("")
  const [error, setError] = useState("")
  const [sending, setSending] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const search = useRef<HTMLInputElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [revision, setRevision] = useState(0)
  const sessionId = overview?.selected
  const session = overview?.sessions.find((s) => s.id === sessionId)
  const autoSwitch = !!session?.autoSwitch
  const account = autoSwitch ? undefined : overview?.accounts.find((a) => a.id === session?.cloudAccount)
  const activeAutoAccount = autoSwitch
    ? overview?.accounts.find((a) => a.id === session?.activeAccount)
    : undefined
  const web = account && !session?.direct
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
  const openAccounts = useCallback((tab?: "auto") => {
    setAccountsTab(tab)
    setPanel("accounts")
  }, [])
  const refresh = useCallback(async () => {
    const next = await call("overview")
    setOverview(next)
    setRevision((value) => value + 1)
  }, [])
  const attempt = useCallback(async (work: () => Promise<void>) => {
    try {
      setError("")
      await work()
    } catch (e) {
      setError(message(e))
    }
  }, [])

  useEffect(() => {
    void attempt(async () => {
      await refresh()
      setVersion(await call("version"))
    })
  }, [refresh, attempt])

  useEffect(() => {
    if (!paused?.resumeAt) return
    setNowSec(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [paused?.resumeAt])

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
    "/auto": ["통합 자동 전환 및 에이전트 설정", () => openAccounts("auto")],
    "/mode": ["에이전트 실행 모드 (자동·편집·계획·전체·대화)", () => openAccounts("auto")],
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
    "/model": ["실행 프로필 선택", () => (account || autoSwitch ? openAccounts(autoSwitch ? "auto" : undefined) : setPanel("profiles"))],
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
        if (web) {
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
  const linkedAccounts = overview.failover.order
    .map((id) => accountById.get(id))
    .filter((item): item is NonNullable<typeof item> => !!item)
  const webHandoffAccount = overview.accounts.find((a) => providers[a.provider].cloud)
  const filtered = overview.sessions.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()))
  const selectExample = async () => {
    const nextProfile = { ...session.profiles, order: ["mock-a", "mock-shared", "mock-b"] }
    const filename = `note-${crypto.randomUUID().slice(0, 6)}.txt`
    await call("configure_session", session.id, "demo", ["sample.txt", filename], nextProfile)
    await refresh()
    updateText(`sample.txt를 수정하고 ${filename} 파일을 만든 뒤, 다음 모델에 작업을 인계해 줘.`)
    prompt.current?.focus()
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
            <button className={history ? "selected" : ""} onClick={() => setHistory(!history)}>
              <History />
              실행 기록
            </button>
          )}
          {!editor && (
            <IconButton
              icon={dark ? Sun : Moon}
              title="화면 테마 바꾸기"
              click={() => {
                localStorage.setItem("terminal-theme", dark ? "light" : "dark")
                setDark(!dark)
              }}
            />
          )}
          <IconButton
            icon={Settings2}
            title="실행 프로필"
            click={() => (account || autoSwitch ? openAccounts(autoSwitch ? "auto" : undefined) : setPanel("profiles"))}
          />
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
          <button className="provider-button" onClick={() => openAccounts()}>
            <Cloud />
            계정 및 클라우드
            <ChevronRight />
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
            {filtered.map((item) => (
              <button
                key={item.id}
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
                <span>{item.name === "New session" ? "새 세션" : item.name}</span>
                {item.id === sessionId && busy && <i className="pulse" />}
              </button>
            ))}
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
                    ? account.name
                    : "로컬 PC"}
              </span>
              <small>
                {autoSwitch
                  ? `연동 ${linkedAccounts.length}개`
                  : web
                    ? "공식 웹"
                    : session.direct
                      ? "Codex"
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
                        ? "통합 자동 전환 · " +
                          (linkedAccounts.length
                            ? linkedAccounts
                                .map((a) => `${providers[a.provider].name}(${a.name})`)
                                .join(" → ")
                            : "연동 계정 없음")
                        : account
                          ? (session.direct ? "Codex" : providers[account.provider].service) +
                            " · " +
                            account.name
                          : "로컬 PC · " + model}{" "}
                    </p>
                    <p>
                      {autoSwitch
                        ? "한 계정의 사용량이 다 되면 다음 AI 계정으로 문맥을 자동 인계해 작업을 계속합니다."
                        : web
                          ? "공식 클라우드 환경에서 작업합니다."
                          : session.direct
                            ? "구독 한도를 확인한 후 대화를 시작합니다."
                            : folderName + "  /  " + session.files.join(", ")}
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
                  {paused.state === "waiting" && autoSwitch && webHandoffAccount && (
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
              {web && (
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
                      ? "요청을 입력하세요. 사용량이 다 되면 연동된 다음 AI 계정으로 자동 전환합니다."
                      : web
                        ? "공식 서비스에서 보낼 요청을 입력하세요…"
                        : session.direct
                          ? "Codex에 요청하세요. 선택한 계정의 구독 한도를 사용합니다."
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
                  {autoSwitch ? (
                    <>
                      <button className="account-choice chain-pills" onClick={() => openAccounts("auto")}>
                        <ArrowRightLeft />
                        {linkedAccounts.length ? (
                          <>
                            {linkedAccounts.slice(0, 4).map((item) => (
                              <ServiceMark key={item.id} provider={item.provider} />
                            ))}
                            <span>
                              {activeAutoAccount
                                ? `${providers[activeAutoAccount.provider].name} 사용 중`
                                : `자동 전환 (${linkedAccounts.length})`}
                            </span>
                          </>
                        ) : (
                          <span>연동 계정 설정</span>
                        )}
                        <ChevronDown />
                      </button>
                      <span className="divider" />
                      <button title="에이전트 작업 폴더 및 읽기/쓰기 권한" onClick={() => setPanel("files")}>
                        <Folder />
                        {folderName}
                        {!resource?.write ? " (읽기 전용)" : ""}
                        <ChevronDown />
                      </button>
                      <span className="divider" />
                      <button
                        title="실행 모드 · MCP · 원격 제어(Connect) 설정"
                        onClick={() => openAccounts("auto")}
                      >
                        <Settings2 />
                        {(() => {
                          const mode = overview.failover.agentMode ?? "auto"
                          if (!resource?.write && ["auto", "accept-edits", "full-auto"].includes(mode)) {
                            return "계획 (읽기 전용)"
                          }
                          return (
                            {
                              auto: "자동 에이전트",
                              "accept-edits": "편집 허용",
                              plan: "계획·읽기",
                              "full-auto": "전체 허용",
                              chat: "텍스트만",
                            }[mode] ?? "자동 에이전트"
                          )
                        })()}
                      </button>
                      <span className="spacer" />
                      {linkedAccounts.length > 0 && (
                        <IconButton
                          icon={Terminal}
                          title="현재 프로젝트에서 네이티브 CLI 터미널 열기"
                          disabled={busy}
                          click={() =>
                            void attempt(async () => {
                              await call("open_cli_terminal", session.id)
                            })
                          }
                        />
                      )}
                    </>
                  ) : account ? (
                    <>
                      <button className="account-choice" onClick={() => openAccounts()}>
                        <ServiceMark provider={account.provider} />
                        {providers[account.provider].name} · {account.name}
                        <ChevronDown />
                      </button>
                      {session.direct && (
                        <button
                          disabled={busy || !text.trim()}
                          onClick={() => setPanel("submit")}
                          title="입력한 요청으로 Codex Cloud에서 새 작업 시작"
                        >
                          <Cloud />
                          클라우드 실행
                        </button>
                      )}
                      {web && (
                        <>
                          <button title="클라우드 작업 링크" onClick={() => setPanel("task")}>
                            <Link2 />
                            {link ? "작업 연결됨" : "작업 링크 연결"}
                          </button>
                          <IconButton
                            icon={ExternalLink}
                            title="공식 작업 열기"
                            click={() => attempt(() => call("cloud_open", session.id, account.id))}
                          />
                        </>
                      )}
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
              {empty && !account && !autoSwitch && (
                <div className="quick">
                  <button onClick={() => openAccounts("auto")}>
                    <ArrowRightLeft />
                    AI 자동 전환 연동
                  </button>
                  <button onClick={() => openAccounts()}>
                    <Cloud />
                    계정 연결
                  </button>
                  <button
                    onClick={() => {
                      updateText("현재 작업 파일의 내용을 읽어 줘.")
                      prompt.current?.focus()
                    }}
                  >
                    <FileText />
                    작업 파일 읽기
                  </button>
                  <button onClick={() => runWorkflow()}>
                    <Workflow />
                    워크플로 실행
                  </button>
                  <button onClick={() => attempt(selectExample)}>
                    <ArrowRightLeft />
                    모델 인계 예제
                  </button>
                </div>
              )}
            </div>
            <footer className="context">
              {account || autoSwitch ? (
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
            workflow={flow}
            close={() => setPanel(undefined)}
            accounts={() => openAccounts()}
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

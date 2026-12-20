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
  Monitor,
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
import { Settings } from "./settings.tsx"
import { ConversationLog, RunHistory } from "./conversation.tsx"
import { Editor } from "./editor.tsx"
import "@fontsource-variable/pretendard"
import "@xyflow/react/dist/style.css"
import "./styles.css"

function App() {
  const [overview, setOverview] = useState<Overview>()
  const [conversation, setConversation] = useState<Conversation>()
  const [panel, setPanel] = useState<Panel>()
  const [version, setVersion] = useState("")
  const [editor, setEditor] = useState(false)
  const [editorKey, setEditorKey] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [flow, setFlow] = useState<SavedWorkflow>()
  const [expanded, setExpanded] = useState(true)
  const [history, setHistory] = useState(false)
  const [runId, setRunId] = useState<string>()
  const [query, setQuery] = useState("")
  const [error, setError] = useState("")
  const [disconnected, setDisconnected] = useState(false)
  const [sending, setSending] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const search = useRef<HTMLInputElement>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [revision, setRevision] = useState(0)
  const sessionId = overview?.selected
  const session = overview?.sessions.find((s) => s.id === sessionId)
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
    if (!sessionId) return
    cursor.current = 0
    setConversation(undefined)
    setRunId(undefined)
    prompt.current?.focus()
  }, [sessionId, editorKey])
  useEffect(() => {
    if (!sessionId) return
    let stopped = false
    let timer: number
    const poll = async () => {
      let wait = overview?.remote ? 1300 : 3500
      try {
        const next = await call("session", sessionId, cursor.current)
        if (stopped) return
        setDisconnected(false)
        if (next.events.length) cursor.current = next.events.at(-1)!.seq
        setConversation((old) => ({
          ...next,
          events: old?.session.id === sessionId ? old.events.concat(next.events) : next.events,
        }))
        if (next.events.length === 500) wait = 5
        else if (next.runs.some((r) => active.has(r.state))) wait = 85
        else if (!overview?.remote) return
      } catch (e) {
        if (!stopped) {
          setDisconnected(true)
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
  }, [sessionId, overview?.remote, revision, editorKey])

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
  function updateText(value: string) {
    if (sessionId) setDrafts((old) => ({ ...old, [sessionId]: value }))
  }
  function started(id: string) {
    setRunId(id)
    setEditor(false)
    setRevision((v) => v + 1)
    void attempt(refresh)
  }
  function send() {
    if (!text.trim() || !sessionId || busy || !loaded || confirmWrite) return
    setSending(true)
    void attempt(async () => {
      try {
        const id = await call("send", sessionId, text)
        updateText("")
        started(id)
      } finally {
        setSending(false)
      }
    })
  }
  function onInput(event: KeyboardEvent<HTMLTextAreaElement>) {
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
    <div className={expanded ? "app" : "app compact"}>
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
          <IconButton icon={Settings2} title="실행 프로필" click={() => setPanel("profiles")} />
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
                <MessageSquare />
                <span>{item.name === "New session" ? "새 세션" : item.name}</span>
                {item.id === sessionId && busy && <i className="pulse" />}
              </button>
            ))}
            {!filtered.length && <p>일치하는 세션이 없습니다.</p>}
          </nav>
          <div className="side-footer">
            <button onClick={() => setPanel("worker")}>
              {overview.remote ? <Cloud /> : <Monitor />}
              <span>{overview.remote ? "클라우드 워커" : "로컬 PC"}</span>
              <i className={disconnected ? "offline" : ""} />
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
                  <div className="emblem">
                    <img src="./icon.png" alt="" />
                  </div>
                  <h1>어떤 작업을 시작할까요?</h1>
                </div>
              )}
              {confirmWrite && (
                <button className="notice" onClick={() => inspect(confirmWrite.id)}>
                  중단된 쓰기를 확인하세요
                  <ChevronRight />
                </button>
              )}
              {!busy && !confirmWrite && paused && (
                <button className="notice" onClick={() => control(paused.id, "resume")}>
                  {paused.state === "waiting" ? "한도 대기" : "일시정지"} · {paused.name.slice(0, 26)}{" "}
                  <b>재개</b>
                </button>
              )}
              <div className="composer">
                <textarea
                  ref={prompt}
                  rows={empty ? 3 : 2}
                  aria-label="프롬프트"
                  maxLength={16000}
                  value={text}
                  placeholder={empty ? "작업을 요청하거나 질문을 입력하세요…" : "이어서 작업을 요청하세요…"}
                  onChange={(e) => updateText(e.target.value)}
                  onKeyDown={onInput}
                />
                <div className="composer-tools">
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
                  {running ? (
                    <button
                      className="submit stop"
                      aria-label="실행 중지"
                      onClick={() => control(running.id, "cancel")}
                    >
                      <Square fill="currentColor" />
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
              {empty && (
                <div className="quick">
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
              <button onClick={() => setPanel("files")}>
                <Plus />
                작업 파일 {session.files.length}개
              </button>
              {!overview.remote && (
                <button onClick={() => attempt(() => call("show_folder", session.resource))}>
                  <FolderOpen />
                  폴더 열기
                </button>
              )}
              <span className="spacer" />
              <span>Enter 전송 · Shift + Enter 줄바꿈</span>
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
              key={editorKey}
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
      {panel && (
        <Settings
          panel={panel}
          overview={overview}
          session={session}
          version={version}
          workflow={flow}
          close={() => setPanel(undefined)}
          refresh={refresh}
          started={started}
          dirty={dirty}
          switchHost={(next) => {
            setEditorKey((n) => n + 1)
            setOverview(next)
            setEditor(false)
            setDirty(false)
            setHistory(false)
            setError("")
          }}
        />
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

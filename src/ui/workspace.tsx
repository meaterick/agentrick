import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  AtSign,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Globe,
  MessageSquarePlus,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Smartphone,
  Terminal,
  Trash2,
  X,
} from "lucide-react"
import {
  providers,
  type AccountStatus,
  type FailoverConfig,
  type WebAccount,
  type WorkspaceChanges,
} from "../shared/cloud.ts"
import type { TerminalResult, WorktreeInfo } from "../shared/features.ts"
import type { Resource, Session } from "../shared/model.ts"
import { call, IconButton, message } from "./common.tsx"
import { ServiceMark } from "./cloud.tsx"

type WorkspaceTab = "files" | "changes" | "terminal" | "preview" | "ais"

type Props = {
  session: Session
  resource?: Resource
  accounts: WebAccount[]
  pool: AccountStatus[]
  failover: FailoverConfig
  revision: number
  busy: boolean
  remote?: boolean
  onInsertMention: (relPath: string) => void
  onInsertPrompt: (snippet: string) => void
  onRefreshApp: () => Promise<void>
  onOpenFiles: () => void
  onOpenAccounts: (tab?: "auto") => void
  onSelectAuto: () => Promise<void>
  onSelectDirect: (accountId: string) => Promise<void>
  onRefreshPool: () => Promise<void>
  close: () => void
}

function countDiff(patch: string) {
  let added = 0
  let removed = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++
    else if (line.startsWith("-") && !line.startsWith("---")) removed++
  }
  return { added, removed }
}

function isLocalhostUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim())
    return (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    )
  } catch {
    return false
  }
}

export function WorkspacePane({
  session,
  resource,
  accounts,
  pool,
  failover,
  revision,
  busy,
  remote,
  onInsertMention,
  onInsertPrompt,
  onRefreshApp,
  onOpenFiles,
  onOpenAccounts,
  onSelectAuto,
  onSelectDirect,
  onRefreshPool,
  close,
}: Props) {
  const [tab, setTab] = useState<WorkspaceTab>("files")
  const [files, setFiles] = useState<string[]>([])
  const [filter, setFilter] = useState("")
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [preview, setPreview] = useState<{ path: string; content: string; truncated: boolean }>()
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [copiedFile, setCopiedFile] = useState(false)
  const [changes, setChanges] = useState<WorkspaceChanges>()
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([])
  const [loadingChanges, setLoadingChanges] = useState(false)
  const [commitMsg, setCommitMsg] = useState("")
  const [gitBusy, setGitBusy] = useState(false)
  const [gitNotice, setGitNotice] = useState("")

  // In-app Terminal state
  const [termCmd, setTermCmd] = useState("")
  const [termRunning, setTermRunning] = useState(false)
  const [termLog, setTermLog] = useState<TerminalResult[]>([])
  const [termHistIdx, setTermHistIdx] = useState(-1)

  // Localhost Web Preview state
  const [previewUrlInput, setPreviewUrlInput] = useState("http://localhost:3000")
  const [activePreviewUrl, setActivePreviewUrl] = useState("")
  const [previewMobile, setPreviewMobile] = useState(false)
  const [previewKey, setPreviewKey] = useState(0)

  const [error, setError] = useState("")
  const prevBusy = useRef(busy)

  const loadFiles = useCallback(async () => {
    if (!session.resource) return
    setLoadingFiles(true)
    setError("")
    try {
      const list = await call("list_folder_files", session.resource)
      setFiles(list)
    } catch (e) {
      setError(message(e))
    } finally {
      setLoadingFiles(false)
    }
  }, [session.resource])

  const loadChanges = useCallback(async () => {
    if (remote) {
      setChanges({ isGit: false, files: [] })
      setWorktrees([])
      return
    }
    setLoadingChanges(true)
    setError("")
    try {
      const [next, wts] = await Promise.all([
        call("workspace_changes", session.id),
        call("worktree_list", session.id).catch(() => []),
      ])
      setChanges(next)
      setWorktrees(wts)
    } catch (e) {
      setError(message(e))
    } finally {
      setLoadingChanges(false)
    }
  }, [session.id, remote])

  const openPreview = useCallback(
    async (relPath: string) => {
      if (!session.resource) return
      setLoadingPreview(true)
      setError("")
      try {
        const result = await call("read_folder_file", session.resource, relPath)
        setPreview(result)
      } catch (e) {
        setError(message(e))
      } finally {
        setLoadingPreview(false)
      }
    },
    [session.resource],
  )

  useEffect(() => {
    setPreview(undefined)
    setGitNotice("")
    void loadFiles()
    void loadChanges()
  }, [session.id, session.resource, loadFiles, loadChanges])

  // Auto-refresh file list, changes, and preview after AI finishes a turn or revision bumps.
  useEffect(() => {
    const justFinished = prevBusy.current && !busy
    prevBusy.current = busy
    if (justFinished || revision > 0) {
      void loadChanges()
      if (justFinished) {
        void loadFiles()
        if (preview) void openPreview(preview.path)
      }
    }
  }, [busy, revision])

  const runGitAction = async (work: () => Promise<void>) => {
    setGitBusy(true)
    setError("")
    setGitNotice("")
    try {
      await work()
      await loadChanges()
      await loadFiles()
    } catch (e) {
      setError(message(e))
    } finally {
      setGitBusy(false)
    }
  }

  const runTerminal = async () => {
    const cmd = termCmd.trim()
    if (!cmd || termRunning) return
    setTermRunning(true)
    setError("")
    try {
      const res = await call("terminal_run", session.id, cmd)
      setTermLog((old) => [...old.slice(-30), res])
      setTermCmd("")
      setTermHistIdx(-1)
      void loadChanges()
    } catch (e) {
      setError(message(e))
    } finally {
      setTermRunning(false)
    }
  }

  const folderLabel = resource?.id === "demo" ? "예제 프로젝트" : (resource?.name ?? "프로젝트 폴더")
  const filteredFiles = files.filter((item) => item.toLowerCase().includes(filter.trim().toLowerCase()))
  const poolById = new Map(pool.map((item) => [item.accountId, item]))
  const orderedAccounts: AccountStatus[] = [
    ...failover.order
      .map((id) => poolById.get(id))
      .filter((item): item is AccountStatus => !!item),
    ...pool.filter((item) => !failover.order.includes(item.accountId)),
  ]
  const displayAccounts =
    orderedAccounts.length > 0
      ? orderedAccounts
      : accounts.map(
          (a): AccountStatus => ({
            accountId: a.id,
            provider: a.provider,
            name: a.name,
            signedIn: false,
            confirmed: false,
            reason: "상태 확인 필요",
            eligible: false,
          }),
        )
  const readyCount = displayAccounts.filter((item) => item.eligible).length
  const changedCount = changes?.files.length ?? 0

  return (
    <aside className="workspace-pane" aria-label="작업 공간">
      <header className="workspace-head">
        <h3>작업 공간</h3>
        <IconButton title="작업 공간 닫기" icon={X} click={close} />
      </header>
      <div className="workspace-tabs five-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === "files"}
          className={tab === "files" ? "active" : ""}
          onClick={() => setTab("files")}
        >
          <Folder size={13} />
          파일
        </button>
        <button
          role="tab"
          aria-selected={tab === "changes"}
          className={tab === "changes" ? "active" : ""}
          onClick={() => {
            setTab("changes")
            void loadChanges()
          }}
        >
          <FileDiff size={13} />
          변경
          {changedCount > 0 && <span className="ws-badge">{changedCount}</span>}
        </button>
        <button
          role="tab"
          aria-selected={tab === "terminal"}
          className={tab === "terminal" ? "active" : ""}
          onClick={() => setTab("terminal")}
        >
          <Terminal size={13} />
          터미널
        </button>
        <button
          role="tab"
          aria-selected={tab === "preview"}
          className={tab === "preview" ? "active" : ""}
          onClick={() => setTab("preview")}
        >
          <Globe size={13} />
          프리뷰
        </button>
        <button
          role="tab"
          aria-selected={tab === "ais"}
          className={tab === "ais" ? "active" : ""}
          onClick={() => setTab("ais")}
        >
          <Cpu size={13} />
          AI
          {readyCount > 0 && <span className="ws-badge ready">{readyCount}</span>}
        </button>
      </div>

      {error && <div className="ws-error">{error}</div>}
      {gitNotice && <div className="ws-note ok">{gitNotice}</div>}

      <div className="workspace-body">
        {tab === "files" && (
          <>
            <div className="ws-toolbar">
              <div className="ws-folder-meta">
                <strong title={folderLabel}>{folderLabel}</strong>
                <small>{resource?.write ? "읽기·쓰기" : "읽기 전용"}</small>
              </div>
              <button className="ws-mini-btn" title="작업 폴더 변경" onClick={onOpenFiles}>
                <FolderOpen size={13} />
                변경
              </button>
              <IconButton
                icon={RefreshCw}
                title="파일 목록 새로고침"
                disabled={loadingFiles}
                click={() => void loadFiles()}
              />
            </div>

            {preview ? (
              <div className="code-preview">
                <div className="code-preview-head">
                  <button className="ws-mini-btn" onClick={() => setPreview(undefined)}>
                    <ArrowLeft size={13} />
                    목록
                  </button>
                  <span className="code-preview-path" title={preview.path}>
                    {preview.path}
                  </span>
                  <button
                    className="ws-mini-btn"
                    title="프롬프트에 파일 경로 넣기"
                    onClick={() => onInsertMention(preview.path)}
                  >
                    <AtSign size={13} />
                    언급
                  </button>
                  <button
                    className="ws-mini-btn"
                    title="파일 내용 복사"
                    onClick={() => {
                      void navigator.clipboard?.writeText(preview.content)
                      setCopiedFile(true)
                      window.setTimeout(() => setCopiedFile(false), 1400)
                    }}
                  >
                    {copiedFile ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
                {preview.truncated && (
                  <div className="ws-note">큰 파일의 앞부분(48KB)만 표시합니다.</div>
                )}
                <div className="code-preview-scroll">
                  <table>
                    <tbody>
                      {preview.content.split("\n").map((line, idx) => (
                        <tr key={idx}>
                          <td className="ln">{idx + 1}</td>
                          <td className="code">{line || " "}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <>
                <div className="ws-search">
                  <Search size={13} />
                  <input
                    value={filter}
                    placeholder="파일 검색…"
                    onChange={(e) => setFilter(e.target.value)}
                  />
                  {filter && <IconButton icon={X} title="지우기" click={() => setFilter("")} />}
                </div>
                <div className="workspace-file-list">
                  {loadingFiles || loadingPreview ? (
                    <p className="ws-empty">불러오는 중…</p>
                  ) : filteredFiles.length ? (
                    filteredFiles.slice(0, 200).map((rel) => (
                      <div key={rel} className="ws-file-row">
                        <button
                          className="ws-file-open"
                          title={rel}
                          onClick={() => void openPreview(rel)}
                        >
                          <FileCode2 size={14} />
                          <span>{rel}</span>
                        </button>
                        <button
                          className="ws-mention-btn"
                          title={`프롬프트에 @${rel} 추가`}
                          onClick={() => onInsertMention(rel)}
                        >
                          @
                        </button>
                      </div>
                    ))
                  ) : (
                    <p className="ws-empty">표시할 텍스트 파일이 없습니다.</p>
                  )}
                </div>
              </>
            )}
          </>
        )}

        {tab === "changes" && (
          <>
            <div className="ws-toolbar">
              <div className="ws-folder-meta">
                <strong>
                  <GitBranch size={13} />
                  {changes?.isGit ? changes.branch || "HEAD" : "일반 폴더"}
                </strong>
                <small>
                  {changes?.isGit ? `변경 파일 ${changedCount}개` : "Git 저장소가 아님"}
                </small>
              </div>
              {changes?.isGit && resource?.write && (
                <>
                  <button
                    className="ws-mini-btn"
                    title="독립 Git Worktree 격리 세션 생성"
                    disabled={gitBusy || busy}
                    onClick={() =>
                      void runGitAction(async () => {
                        const res = await call("worktree_create", session.id)
                        await onRefreshApp()
                        setGitNotice(`Worktree 세션 생성: ${res.worktree.branch}`)
                      })
                    }
                  >
                    <GitBranch size={12} />
                    Worktree
                  </button>
                  <button
                    className="ws-mini-btn"
                    title="GitHub PR 비교 페이지 열기"
                    disabled={gitBusy}
                    onClick={() =>
                      void runGitAction(async () => {
                        const res = await call("git_open_pr", session.id)
                        setGitNotice(res.message)
                      })
                    }
                  >
                    <ExternalLink size={12} />
                    PR
                  </button>
                </>
              )}
              <IconButton
                icon={RefreshCw}
                title="변경 사항 새로고침"
                disabled={loadingChanges}
                click={() => void loadChanges()}
              />
            </div>

            {changes?.isGit && resource?.write && changedCount > 0 && (
              <div className="ws-commit-bar">
                <input
                  value={commitMsg}
                  placeholder="커밋 메시지 입력…"
                  aria-label="Git 커밋 메시지"
                  disabled={gitBusy}
                  onChange={(e) => setCommitMsg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && commitMsg.trim()) {
                      void runGitAction(async () => {
                        const res = await call("git_commit", session.id, commitMsg.trim())
                        setCommitMsg("")
                        setGitNotice(`커밋 완료: ${res.hash}`)
                      })
                    }
                  }}
                />
                <button
                  className="ws-mini-btn primary"
                  disabled={gitBusy || !commitMsg.trim()}
                  onClick={() =>
                    void runGitAction(async () => {
                      const res = await call("git_commit", session.id, commitMsg.trim())
                      setCommitMsg("")
                      setGitNotice(`커밋 완료: ${res.hash}`)
                    })
                  }
                >
                  <GitCommitHorizontal size={13} />
                  커밋
                </button>
              </div>
            )}

            <div className="ws-changes-list">
              {loadingChanges && !changes ? (
                <p className="ws-empty">변경 사항 확인 중…</p>
              ) : changes?.files.length ? (
                changes.files.map((item) => {
                  const { added, removed } = countDiff(item.diff)
                  const statusLabel =
                    item.status === "added" ? "새 파일" : item.status === "deleted" ? "삭제" : "수정"
                  return (
                    <details key={item.path} className="ws-diff-card">
                      <summary>
                        <span className={"ws-diff-tag " + item.status}>{statusLabel}</span>
                        <span className="ws-diff-path" title={item.path}>
                          {item.path}
                        </span>
                        {(added > 0 || removed > 0) && (
                          <span className="diff-count">
                            {added > 0 && <b className="plus">+{added}</b>}
                            {removed > 0 && <b className="minus">-{removed}</b>}
                          </span>
                        )}
                        <ChevronRight size={13} />
                      </summary>
                      <div className="ws-diff-actions">
                        <button
                          type="button"
                          className="ws-mini-btn"
                          title="이 파일 변경에 대한 리뷰·수정 지시"
                          onClick={() =>
                            onInsertPrompt(`@${item.path} 변경 사항을 검토하고 수정해 줘: `)
                          }
                        >
                          <MessageSquarePlus size={12} />
                          리뷰 지시
                        </button>
                        {resource?.write && (
                          <button
                            type="button"
                            className="ws-mini-btn"
                            disabled={gitBusy || busy}
                            title="이 파일 변경 되돌리기 (Revert)"
                            onClick={() =>
                              void runGitAction(async () => {
                                await call("git_revert_file", session.id, item.path)
                                setGitNotice(`되돌림: ${item.path}`)
                              })
                            }
                          >
                            <RotateCcw size={12} />
                            되돌리기
                          </button>
                        )}
                      </div>
                      <pre className="ws-diff-pre">
                        {item.diff.split("\n").map((s, idx) => (
                          <div
                            key={idx}
                            title="클릭하여 이 줄에 대한 수정 코멘트 추가"
                            className={
                              "ws-diff-line " +
                              (s.startsWith("+") && !s.startsWith("+++")
                                ? "plus"
                                : s.startsWith("-") && !s.startsWith("---")
                                  ? "minus"
                                  : "")
                            }
                            onClick={() => {
                              if (s.trim()) {
                                onInsertPrompt(`@${item.path} 변경 라인(\`${s.trim().slice(0, 70)}\`) 검토/수정: `)
                              }
                            }}
                          >
                            {s || " "}
                          </div>
                        ))}
                      </pre>
                    </details>
                  )
                })
              ) : (
                <p className="ws-empty">
                  {changes?.isGit
                    ? "수정된 파일이 없습니다. AI에게 코드 작업을 요청하면 변경 내역이 실시간으로 표시됩니다."
                    : "Git 저장소가 아닌 폴더입니다. AI가 파일을 수정하면 채팅창에 변경 diff 카드가 바로 표시됩니다."}
                </p>
              )}

              {worktrees.length > 1 && (
                <div className="ws-worktrees">
                  <div className="ws-subhead">Git Worktree ({worktrees.length})</div>
                  {worktrees.map((wt) => (
                    <div key={wt.path} className="ws-wt-row">
                      <div className="ws-folder-meta">
                        <strong>{wt.branch}</strong>
                        <small>{wt.isMain ? "메인 저장소" : `격리 워크트리 · ${wt.head}`}</small>
                      </div>
                      {!wt.isMain && resource?.write && (
                        <>
                          <button
                            type="button"
                            className="ws-mini-btn"
                            disabled={gitBusy}
                            title="메인 브랜치에 병합"
                            onClick={() =>
                              void runGitAction(async () => {
                                const res = await call("worktree_merge", session.id, wt.path)
                                setGitNotice(res.message)
                              })
                            }
                          >
                            <GitMerge size={12} />
                            병합
                          </button>
                          <IconButton
                            icon={Trash2}
                            title="Worktree 삭제"
                            disabled={gitBusy}
                            click={() =>
                              void runGitAction(async () => {
                                await call("worktree_remove", session.id, wt.path)
                                await onRefreshApp()
                                setGitNotice(`Worktree 정리 완료: ${wt.branch}`)
                              })
                            }
                          />
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {tab === "terminal" && (
          <div className="ws-terminal">
            <div className="ws-terminal-output">
              {termLog.length === 0 ? (
                <p className="ws-empty">
                  작업 폴더(<code>{folderLabel}</code>)에서 안전하게 명령을 실행합니다.
                  (보안 차단 목록 적용 · 예: <code>git status</code>, <code>npm test</code>)
                </p>
              ) : (
                termLog.map((entry, idx) => (
                  <div key={idx} className={"ws-term-entry" + (entry.code !== 0 ? " fail" : "")}>
                    <div className="ws-term-head">
                      <code>$ {entry.command}</code>
                      <span className={"ws-term-code" + (entry.blocked ? " blocked" : entry.code === 0 ? " ok" : " err")}>
                        {entry.blocked ? "차단됨" : `종료 ${entry.code ?? "타임아웃"} · ${entry.durationMs}ms`}
                      </span>
                    </div>
                    {entry.stdout && <pre>{entry.stdout}</pre>}
                    {entry.stderr && <pre className="err">{entry.stderr}</pre>}
                    {entry.code !== 0 && !entry.blocked && (
                      <button
                        type="button"
                        className="ws-mini-btn"
                        onClick={() =>
                          onInsertPrompt(
                            `터미널 명령(\`${entry.command}\`) 실행 중 오류가 발생했습니다. 원인을 분석하고 수정해 줘:\n\`\`\`\n${(entry.stderr || entry.stdout).slice(0, 1400)}\n\`\`\``,
                          )
                        }
                      >
                        오류를 AI에게 보내기
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
            <div className="ws-term-input-row">
              <input
                aria-label="내장 터미널 명령어"
                placeholder="명령 입력 후 Enter (예: git status)"
                value={termCmd}
                disabled={termRunning}
                onChange={(e) => setTermCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    void runTerminal()
                  } else if (e.key === "ArrowUp" && termLog.length > 0) {
                    e.preventDefault()
                    const nextIdx = Math.min(termLog.length - 1, termHistIdx + 1)
                    setTermHistIdx(nextIdx)
                    setTermCmd(termLog[termLog.length - 1 - nextIdx].command)
                  } else if (e.key === "ArrowDown" && termHistIdx >= 0) {
                    e.preventDefault()
                    const nextIdx = termHistIdx - 1
                    setTermHistIdx(nextIdx)
                    setTermCmd(nextIdx >= 0 ? termLog[termLog.length - 1 - nextIdx].command : "")
                  }
                }}
              />
              <button
                type="button"
                className="ws-mini-btn primary"
                disabled={termRunning || !termCmd.trim()}
                onClick={() => void runTerminal()}
              >
                <Play size={12} />
                실행
              </button>
            </div>
          </div>
        )}

        {tab === "preview" && (
          <div className="ws-preview-pane">
            <div className="ws-preview-bar">
              <input
                aria-label="로컬 웹 프리뷰 주소"
                placeholder="http://localhost:3000"
                value={previewUrlInput}
                onChange={(e) => setPreviewUrlInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    if (isLocalhostUrl(previewUrlInput)) {
                      setError("")
                      setActivePreviewUrl(previewUrlInput.trim())
                      setPreviewKey((k) => k + 1)
                    } else {
                      setError("보안을 위해 http://localhost 또는 http://127.0.0.1 주소만 미리 볼 수 있습니다.")
                    }
                  }
                }}
              />
              <button
                type="button"
                className="ws-mini-btn primary"
                onClick={() => {
                  if (isLocalhostUrl(previewUrlInput)) {
                    setError("")
                    setActivePreviewUrl(previewUrlInput.trim())
                    setPreviewKey((k) => k + 1)
                  } else {
                    setError("보안을 위해 http://localhost 또는 http://127.0.0.1 주소만 미리 볼 수 있습니다.")
                  }
                }}
              >
                열기
              </button>
              <IconButton
                icon={previewMobile ? Monitor : Smartphone}
                title={previewMobile ? "데스크톱 뷰" : "모바일 뷰"}
                click={() => setPreviewMobile((v) => !v)}
              />
              <IconButton
                icon={RefreshCw}
                title="프리뷰 새로고침"
                disabled={!activePreviewUrl}
                click={() => setPreviewKey((k) => k + 1)}
              />
            </div>
            {activePreviewUrl ? (
              <>
                <div className={"ws-preview-frame-wrap" + (previewMobile ? " mobile" : "")}>
                  <iframe
                    key={`${activePreviewUrl}:${previewKey}`}
                    src={activePreviewUrl}
                    title="로컬 개발 서버 프리뷰"
                    sandbox="allow-scripts allow-forms allow-same-origin"
                  />
                </div>
                <button
                  type="button"
                  className="ws-mini-btn"
                  onClick={() =>
                    onInsertPrompt(`로컬 프리뷰(${activePreviewUrl}, ${previewMobile ? "모바일" : "데스크톱"} 뷰)의 UI/동작을 개선해 줘: `)
                  }
                >
                  현재 프리뷰 컨텍스트를 프롬프트에 넣기
                </button>
              </>
            ) : (
              <p className="ws-empty">
                로컬 개발 서버 주소(예: <code>http://localhost:3000</code>, <code>http://localhost:5173</code>)를 입력하고
                <b> 열기</b>를 누르면 앱 안에서 실시간으로 화면을 확인하며 작업할 수 있습니다.
              </p>
            )}
          </div>
        )}

        {tab === "ais" && (
          <div className="ws-ai-list">
            <div className={"ws-ai-card" + (session.autoSwitch ? " active" : "")}>
              <div className="ws-ai-head">
                <span className="service-mark auto">⇄</span>
                <div className="ws-ai-meta">
                  <strong>통합 자동 전환</strong>
                  <small>사용 가능 {readyCount}개 · 한도 소진 시 자동 인계</small>
                </div>
                {session.autoSwitch ? (
                  <span className="ws-active-pill">사용 중</span>
                ) : (
                  <button
                    className="ws-mini-btn primary"
                    disabled={busy || !failover.order.length}
                    onClick={() => void onSelectAuto()}
                  >
                    켜기
                  </button>
                )}
              </div>
            </div>

            {displayAccounts.length === 0 ? (
              <p className="ws-empty">
                연결된 AI 계정이 없습니다. Claude, Codex, Gemini, Command Code를 연결하면 앱 안에서 바로
                사용할 수 있습니다.
              </p>
            ) : (
              displayAccounts.map((item) => {
                const isPinned = !session.autoSwitch && session.direct && session.cloudAccount === item.accountId
                const isAutoCurrent = session.autoSwitch && session.activeAccount === item.accountId
                const minRem =
                  item.remaining && item.remaining.length > 0
                    ? Math.min(...item.remaining)
                    : undefined
                return (
                  <div
                    key={item.accountId}
                    className={"ws-ai-card" + (isPinned || isAutoCurrent ? " active" : "")}
                  >
                    <div className="ws-ai-head">
                      <ServiceMark provider={item.provider} />
                      <div className="ws-ai-meta">
                        <strong>{item.name}</strong>
                        <small>
                          {providers[item.provider].name}
                          {minRem !== undefined ? ` · ${minRem}% 남음` : ""}
                        </small>
                      </div>
                      {isPinned ? (
                        <span className="ws-active-pill">직접 사용 중</span>
                      ) : isAutoCurrent ? (
                        <span className="ws-active-pill">자동 선택됨</span>
                      ) : item.eligible ? (
                        <button
                          className="ws-mini-btn"
                          disabled={busy}
                          onClick={() => void onSelectDirect(item.accountId)}
                        >
                          선택
                        </button>
                      ) : (
                        <button className="ws-mini-btn" onClick={() => onOpenAccounts()}>
                          설정
                        </button>
                      )}
                    </div>
                    {minRem !== undefined && (
                      <progress className="ws-quota-bar" max={100} value={minRem} />
                    )}
                    {!item.eligible && item.reason && (
                      <small className="ws-ai-reason">{item.reason}</small>
                    )}
                  </div>
                )
              })
            )}

            <div className="ws-ai-footer">
              <button className="ws-mini-btn primary" onClick={() => onOpenAccounts("auto")}>
                <Plus size={13} />
                AI 계정 연결·관리
              </button>
              <IconButton
                icon={RefreshCw}
                title="AI 잔여량 새로고침"
                disabled={busy}
                click={() => void onRefreshPool()}
              />
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}

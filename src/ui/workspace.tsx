import { useCallback, useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  AtSign,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import {
  providers,
  type AccountStatus,
  type FailoverConfig,
  type WebAccount,
  type WorkspaceChanges,
} from "../shared/cloud.ts"
import type { Resource, Session } from "../shared/model.ts"
import { call, IconButton, message } from "./common.tsx"
import { ServiceMark } from "./cloud.tsx"

type WorkspaceTab = "files" | "changes" | "ais"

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
  const [loadingChanges, setLoadingChanges] = useState(false)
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
      return
    }
    setLoadingChanges(true)
    setError("")
    try {
      const next = await call("workspace_changes", session.id)
      setChanges(next)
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
      <div className="workspace-tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === "files"}
          className={tab === "files" ? "active" : ""}
          onClick={() => setTab("files")}
        >
          <Folder size={14} />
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
          <FileDiff size={14} />
          변경
          {changedCount > 0 && <span className="ws-badge">{changedCount}</span>}
        </button>
        <button
          role="tab"
          aria-selected={tab === "ais"}
          className={tab === "ais" ? "active" : ""}
          onClick={() => setTab("ais")}
        >
          <Cpu size={14} />
          AI
          {readyCount > 0 && <span className="ws-badge ready">{readyCount}</span>}
        </button>
      </div>

      {error && <div className="ws-error">{error}</div>}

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
              <IconButton
                icon={RefreshCw}
                title="변경 사항 새로고침"
                disabled={loadingChanges}
                click={() => void loadChanges()}
              />
            </div>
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
                      <pre className="ws-diff-pre">
                        {item.diff.split("\n").map((s, idx) => (
                          <div
                            key={idx}
                            className={
                              s.startsWith("+") && !s.startsWith("+++")
                                ? "plus"
                                : s.startsWith("-") && !s.startsWith("---")
                                  ? "minus"
                                  : ""
                            }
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
            </div>
          </>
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

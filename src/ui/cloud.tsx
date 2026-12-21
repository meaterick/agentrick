import { useEffect, useRef, useState } from "react"
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Globe,
  GripVertical,
  Link2,
  Monitor,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react"
import {
  browserNames,
  providers,
  type AccountAction,
  type AccountPage,
  type AccountStatus,
  type AgentMode,
  type Browser,
  type FailoverConfig,
  type InstallableProvider,
  type Provider,
  type ReasoningEffort,
  type RemoteProvider,
  type Subscription,
  type WebAccount,
  type WorkspaceCapabilities,
} from "../shared/cloud.ts"
import type { Session } from "../shared/model.ts"
import { call, ErrorLine, IconButton, message, Modal } from "./common.tsx"

type Props = {
  accounts: WebAccount[]
  failover: FailoverConfig
  session: Session
  initialTab?: "auto"
  close(): void
  refresh(): Promise<void>
  busy: boolean
}

const AUTO_TAB = "__auto__"

function usageRange(minutes: number | null | undefined, index: number) {
  if (!minutes) return "한도 " + (index + 1)
  return minutes % 1440 === 0
    ? minutes / 1440 + "일"
    : minutes % 60 === 0
      ? minutes / 60 + "시간"
      : minutes + "분"
}

function formatTime(epochSec: number) {
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function Accounts({ accounts, failover, session, initialTab, close, refresh, busy }: Props) {
  const [selected, setSelected] = useState(
    initialTab === "auto" || session.autoSwitch
      ? AUTO_TAB
      : (session.cloudAccount ?? accounts[0]?.id ?? ""),
  )
  const [service, setService] = useState<Provider>("claude")
  const [alias, setAlias] = useState("")
  const [browser, setBrowser] = useState<Browser>()
  const [isolatedBrowser, setIsolatedBrowser] = useState(false)
  const [choices, setChoices] = useState<Browser[]>()
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [probing, setProbing] = useState(false)
  const [status, setStatus] = useState("")
  const [usage, setUsage] = useState<Subscription>()
  const [authorizing, setAuthorizing] = useState(false)
  const [installingCli, setInstallingCli] = useState<InstallableProvider | null>(null)
  const [connectingProvider, setConnectingProvider] = useState<Provider | null>(null)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [pool, setPool] = useState<AccountStatus[]>([])
  const [poolBusy, setPoolBusy] = useState(false)
  const [config, setConfig] = useState<FailoverConfig>(failover)
  const [caps, setCaps] = useState<WorkspaceCapabilities>()
  const selectedRef = useRef(selected)
  const lastFocusRefreshRef = useRef(0)
  const probePromiseRef = useRef<Promise<void> | null>(null)

  const isAuto = selected === AUTO_TAB
  const current = isAuto ? undefined : accounts.find((item) => item.id === selected)
  const provider = current?.provider ?? service
  const info = providers[provider]

  useEffect(() => {
    selectedRef.current = selected
  }, [selected])

  useEffect(() => setConfig(failover), [failover])

  useEffect(() => {
    void call("browsers")
      .then((list) => {
        setChoices(list)
        setBrowser(list[0])
      })
      .catch((e) => setError(message(e)))
  }, [])

  async function loadPool(live = false) {
    setPoolBusy(true)
    try {
      const [latestConfig, list, capabilities] = await Promise.all([
        call("failover_get"),
        call("pool_status", live),
        call("workspace_capabilities", session.id),
      ])
      setConfig(latestConfig)
      setPool(list)
      setCaps(capabilities)
    } catch (e) {
      setError(message(e))
    } finally {
      setPoolBusy(false)
    }
  }

  useEffect(() => {
    void loadPool(false)
  }, [accounts.length, session.resource])

  async function probeAccount(targetId: string) {
    if (probePromiseRef.current) return
    setProbing(true)
    const task = (async () => {
      try {
        const result = await call("cli_account", targetId, "status")
        if (selectedRef.current === targetId) setUsage(result)
        await loadPool(false)
      } catch {
        // Background status check should not interrupt interactive actions.
      } finally {
        setProbing(false)
        probePromiseRef.current = null
      }
    })()
    probePromiseRef.current = task
    await task
  }

  async function doWork(work: () => Promise<void>) {
    if (waiting) return
    setWaiting(true)
    setError("")
    setStatus("")
    try {
      if (probePromiseRef.current) {
        await probePromiseRef.current.catch(() => {})
      }
      await work()
    } catch (e) {
      setError(message(e))
    } finally {
      setWaiting(false)
    }
  }

  function choose(id: string) {
    setUsage(undefined)
    setSelected(id)
    setError("")
    setStatus("")
    setAlias("")
    setIsolatedBrowser(false)
  }

  const select = (id: string | null, direct = false) =>
    doWork(async () => {
      await call("cloud_select", session.id, id, direct)
      await refresh()
      close()
    })

  const selectAuto = () =>
    doWork(async () => {
      await call("failover_select", session.id, true)
      await refresh()
      close()
    })

  const confirmAndUse = (targetId: string) =>
    doWork(async () => {
      const result = await call("cli_account", targetId, "confirm")
      if (selectedRef.current === targetId) setUsage(result)
      if (result.confirmed && !result.reason) {
        await call("cloud_select", session.id, targetId, true)
        await refresh()
        await loadPool(false)
        close()
        return
      }
      await refresh()
      await loadPool(false)
      setStatus(result.reason || "계정 상태를 다시 확인한 뒤 시도하세요.")
    })

  const confirmAllAndStart = () =>
    doWork(async () => {
      const res = await call("confirm_all_ready", session.id)
      const latestPool = await call("pool_status", false)
      const hasReady = latestPool.some((item) => item.eligible)
      if (hasReady && !session.autoSwitch && !(session.cloudAccount && session.direct)) {
        await call("failover_select", session.id, true).catch(() => {})
      }
      await refresh()
      if (hasReady) {
        close()
        return
      }
      await loadPool(false)
      setStatus(
        res.confirmed > 0
          ? `${res.confirmed}개 계정을 일괄 활성화했습니다.`
          : "활성화 가능한 계정을 먼저 로그인하세요.",
      )
    })

  const page = (account: WebAccount, which: AccountPage) =>
    doWork(async () => {
      await call("account_page", account.id, which)
      setStatus(
        which === "login" && providers[account.provider].cloud
          ? "공식 웹 페이지를 열었습니다. 앱 안에서 직접 대화하려면 위 CLI 로그인 버튼을 사용하세요."
          : account.isolatedBrowser
            ? "분리된 전용 브라우저 창에서 확인하세요."
            : "현재 사용 중인 브라우저 새 탭에서 확인하세요.",
      )
    })

  const inspect = (action: Exclude<AccountAction, "cancel">, targetId = selected) =>
    doWork(async () => {
      if (targetId === selected) setUsage(undefined)
      if (action === "login") setAuthorizing(true)
      try {
        const result = await call("cli_account", targetId, action)
        if (selectedRef.current === targetId) setUsage(result)
        if (action === "login" && result.signedIn && !result.reason && !result.confirmed) {
          setStatus("로그인을 확인했습니다! 위 '활성화하고 앱에서 바로 시작' 버튼을 누르면 즉시 대화를 시작합니다.")
        } else if (action === "login" && result.signedIn && result.confirmed && !result.reason) {
          setStatus("로그인과 활성화가 완료되었습니다. '이 계정으로 앱에서 사용'을 눌러 대화를 시작하세요.")
        } else if (
          action === "confirm" &&
          result.confirmed &&
          config.autoActivateFailover !== false &&
          !session.autoSwitch &&
          !(session.cloudAccount && session.direct)
        ) {
          await call("failover_select", session.id, true).catch(() => {})
          setStatus("활성화를 완료하고 현재 세션에 통합 자동 전환을 자동 적용했습니다.")
        } else if (action === "confirm" && result.confirmed) {
          setStatus("활성화를 완료했습니다. '이 계정으로 앱에서 사용'을 눌러 바로 대화를 시작하세요.")
        }
        await refresh()
        await loadPool(false)
        if (
          (action === "logout" || action === "revoke") &&
          session.direct &&
          session.cloudAccount === targetId
        ) {
          await call("cloud_select", session.id, null)
          await refresh()
        }
      } finally {
        setAuthorizing(false)
      }
    })

  useEffect(() => {
    if (
      current &&
      (current.provider === "codex" ||
        current.provider === "claude" ||
        current.provider === "gemini" ||
        current.provider === "command") &&
      !busy
    ) {
      void probeAccount(current.id)
    }
  }, [selected])

  useEffect(() => {
    const onFocus = () => {
      if (waiting || authorizing || busy || poolBusy) return
      const now = Date.now()
      if (now - lastFocusRefreshRef.current < 2500) return
      lastFocusRefreshRef.current = now
      if (isAuto) {
        void loadPool(true)
      } else if (current) {
        void probeAccount(current.id)
      }
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [isAuto, current?.id, waiting, authorizing, busy, poolBusy])

  useEffect(() => {
    if (
      current &&
      (current.provider === "claude" || current.provider === "gemini" || current.provider === "command") &&
      !usage
    ) {
      const cached = pool.find((p) => p.accountId === current.id)
      if (cached) setUsage(cached)
    }
  }, [selected, pool])

  const toggleRemote = (target: RemoteProvider) =>
    doWork(async () => {
      const active = caps?.remoteControl[target]?.running
      const next = await call("remote_control", target, active ? "stop" : "start", session.id)
      await loadPool(false)
      if (next.url) {
        void navigator.clipboard?.writeText(next.url).catch(() => {})
        setStatus(`원격 제어 연결 주소(클립보드 복사됨): ${next.url}`)
      } else {
        setStatus(next.message || "원격 제어 상태를 갱신했습니다.")
      }
    })

  const openTerminal = (accountId?: string) =>
    doWork(async () => {
      const launched = await call("open_cli_terminal", session.id, accountId)
      setStatus(`네이티브 CLI 터미널을 열었습니다: ${launched}`)
    })

  const installCli = (target: InstallableProvider) =>
    doWork(async () => {
      setInstallingCli(target)
      try {
        const result = await call("install_cli", target)
        if (result.canceled) {
          setStatus(result.message)
          return
        }
        await refresh()
        await loadPool(false)
        if (current && current.provider === target) {
          const next = await call("cli_account", current.id, "status")
          setUsage(next)
        }
        setStatus(result.message)
      } finally {
        setInstallingCli(null)
      }
    })

  const quickConnect = (target: Provider) =>
    doWork(async () => {
      setConnectingProvider(target)
      try {
        const res = await call("quick_connect", target, session.id)
        await refresh()
        await loadPool(false)
        if (res.status.signedIn && !res.status.reason && !res.status.confirmed) {
          setStatus(
            `${providers[target].name}(${res.account.name}) 로그인을 완료했습니다. 아래 활성화 버튼을 눌러 자동 전환을 켜세요.`,
          )
        } else if (res.activatedSession) {
          setStatus(
            `${providers[target].name}(${res.account.name}) 연결을 완료하고 현재 세션에 자동 전환을 적용했습니다.`,
          )
        } else if (res.status.signedIn) {
          setStatus(`${providers[target].name}(${res.account.name}) 계정을 연동했습니다.`)
        } else {
          setStatus(res.status.reason || "브라우저에서 로그인을 완료한 뒤 다시 확인하세요.")
        }
      } finally {
        setConnectingProvider(null)
      }
    })

  const confirmAll = () =>
    doWork(async () => {
      const res = await call("confirm_all_ready", session.id)
      await refresh()
      await loadPool(false)
      setStatus(
        res.confirmed > 0
          ? `${res.confirmed}개 계정을 일괄 활성화했습니다.${res.activatedSession ? " 현재 세션에 자동 전환을 적용했습니다." : ""}`
          : "추가로 활성화할 계정이 없습니다.",
      )
    })

  const saveConfig = (next: FailoverConfig) =>
    doWork(async () => {
      const saved = await call("failover_save", next)
      setConfig(saved)
      await refresh()
      await loadPool(false)
    })

  const moveOrder = (index: number, offset: number) => {
    const nextOrder = [...config.order]
    nextOrder.splice(index + offset, 0, ...nextOrder.splice(index, 1))
    void saveConfig({ ...config, order: nextOrder })
  }

  const dropOrder = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return
    const nextOrder = [...config.order]
    const [moved] = nextOrder.splice(fromIndex, 1)
    if (!moved) return
    nextOrder.splice(toIndex, 0, moved)
    void saveConfig({ ...config, order: nextOrder })
  }

  const toggleInOrder = (id: string, include: boolean) => {
    const nextOrder = include
      ? config.order.includes(id)
        ? config.order
        : [...config.order, id]
      : config.order.filter((item) => item !== id)
    void saveConfig({ ...config, order: nextOrder })
  }

  const detectClis = () =>
    doWork(async () => {
      const res = await call("auto_sync", session.id)
      await refresh()
      await loadPool(false)
      setStatus(
        res.added.length
          ? `${res.added.map((a) => a.name).join(", ")} 계정을 자동으로 연동했습니다.${res.activatedSession ? " 현재 세션에 자동 전환을 적용했습니다." : ""}`
          : `기존 계정과 로컬 CLI 사용량을 최신화했습니다.${res.activatedSession ? " 현재 세션에 자동 전환을 적용했습니다." : ""}`,
      )
    })

  const suggestion = info.name + " " + (accounts.filter((a) => a.provider === service).length + 1)
  const add = () =>
    doWork(async () => {
      if (!browser) return
      const account = await call(
        "new_account",
        service,
        alias.trim() || suggestion,
        browser,
        isolatedBrowser,
      )
      await refresh()
      choose(account.id)
      setStatus("프로필을 만들었습니다. 사용할 서비스에 로그인하세요.")
    })

  const disabled = waiting || busy
  const poolById = new Map(pool.map((item) => [item.accountId, item]))
  const linkedItems = config.order
    .map((id) => poolById.get(id))
    .filter((item): item is AccountStatus => !!item)
  const unlinkedItems = pool.filter((item) => !config.order.includes(item.accountId))
  const readyCount = linkedItems.filter((item) => item.eligible).length
  const pendingItems = pool.filter((item) => item.signedIn && !item.reason && !item.confirmed)
  const isLinked = current ? config.order.includes(current.id) : false
  const currentPool = current ? poolById.get(current.id) : undefined
  const currentReadyDirect = Boolean(
    current && ((usage?.confirmed && !usage.reason) || currentPool?.eligible),
  )
  const currentPendingConfirm = Boolean(
    current &&
      ((usage?.signedIn && !usage.reason && !usage.confirmed) ||
        (currentPool?.signedIn && !currentPool.reason && !currentPool.confirmed)),
  )

  return (
    <Modal title="계정 및 클라우드" wide busy={waiting} onClose={close}>
      <div className="account-grid">
        <nav className="account-nav">
          <button className="local-choice" disabled={disabled} onClick={() => select(null)}>
            <Monitor />
            <span>로컬 PC</span>
            {!session.cloudAccount && !session.autoSwitch && <Check />}
          </button>
          <button
            className={"auto-choice" + (isAuto ? " chosen" : "")}
            disabled={waiting}
            onClick={() => choose(AUTO_TAB)}
          >
            <ArrowRightLeft />
            <span>
              자동 전환 연동
              <small>다중 AI 계정</small>
            </span>
            {session.autoSwitch && <Check />}
          </button>
          <h4>저장된 계정</h4>
          {accounts.map((item) => (
            <button
              key={item.id}
              disabled={waiting}
              onClick={() => {
                if (item.id !== selected) choose(item.id)
              }}
              className={item.id === selected ? "chosen" : ""}
            >
              <ServiceMark provider={item.provider} />
              <span>
                {item.name}
                <small>
                  {providers[item.provider].name}
                  {config.order.includes(item.id) ? " · 연동" : ""}
                </small>
              </span>
              {session.cloudAccount === item.id && <Check />}
            </button>
          ))}
          <button
            className={!isAuto && !current ? "chosen" : ""}
            disabled={waiting}
            onClick={() => choose("")}
          >
            <Plus />
            <span>계정 추가</span>
          </button>
        </nav>
        <div className="account-detail">
          {(error || status) && (
            <div className="top-feedback">
              {error && <ErrorLine text={error} />}
              {status && (
                <div role="status" className="account-feedback">
                  {status}
                </div>
              )}
            </div>
          )}
          {isAuto ? (
            <>
              <div className="account-title">
                <span className="service-mark auto">⇄</span>
                <div>
                  <h3>통합 자동 전환 연동</h3>
                  <p>
                    연동 {linkedItems.length}개 · 즉시 사용 가능 {readyCount}개
                  </p>
                </div>
                <span className="spacer" />
              </div>
              {pendingItems.length > 0 && (
                <div className="login-ready-banner">
                  <div>
                    <strong>{pendingItems.map((item) => item.name).join(", ")} 로그인 완료!</strong>
                    <p>아래 버튼을 누르면 활성화하고 즉시 앱 안에서 대화를 시작합니다.</p>
                  </div>
                  <button
                    className="primary"
                    disabled={disabled || poolBusy}
                    onClick={confirmAllAndStart}
                  >
                    <Check size={15} />
                    활성화하고 앱에서 바로 시작
                  </button>
                </div>
              )}
              <p>
                Claude, Codex(GPT), Antigravity(Gemini), Command Code를 원클릭으로 설치·로그인하고 연동합니다.
                한 계정의 사용량이 다 되면 문맥을 다음 계정으로 자동 인계하며, 모두 소진되면 가장 빠른 갱신
                시각에 자동 재개합니다.
              </p>
              <div className="quick-connect-grid">
                {(["claude", "codex", "gemini", "command"] as Provider[]).map((prov) => {
                  const provItems = pool.filter((item) => item.provider === prov)
                  const readyItem = provItems.find((item) => item.eligible)
                  const pendingItem = provItems.find(
                    (item) => item.signedIn && !item.reason && !item.confirmed,
                  )
                  const blockedItem = provItems.find((item) => item.signedIn && !!item.reason)
                  const cliReady =
                    prov === "codex"
                      ? true
                      : prov === "gemini"
                        ? !!caps?.clis.gemini.installed
                        : !!caps?.clis[prov].installed
                  const isInstalling = installingCli === prov
                  const isConnecting = connectingProvider === prov
                  const minRem =
                    readyItem?.remaining && readyItem.remaining.length > 0
                      ? Math.min(...readyItem.remaining)
                      : undefined
                  return (
                    <div
                      key={prov}
                      className={
                        "qc-card" + (readyItem ? " ready" : pendingItem || blockedItem ? " warn" : "")
                      }
                    >
                      <div className="qc-head">
                        <ServiceMark provider={prov} />
                        <div className="qc-meta">
                          <strong>{providers[prov].name}</strong>
                          <small>
                            {readyItem
                              ? minRem !== undefined
                                ? `연동됨 · ${minRem}% 남음`
                                : "연동됨 · 사용 가능"
                              : pendingItem
                                ? "로그인 완료 · 활성화 대기"
                                : blockedItem
                                  ? "로그인됨 · 확인 필요"
                                  : cliReady
                                    ? prov === "codex"
                                      ? "CLI 내장됨 · 로그인 필요"
                                      : "CLI 설치됨 · 로그인 필요"
                                    : "공식 CLI 미설치"}
                          </small>
                        </div>
                      </div>
                      <div className="qc-actions">
                        {!cliReady && prov !== "codex" ? (
                          <button
                            className="primary"
                            disabled={disabled}
                            onClick={() => installCli(prov)}
                          >
                            <Download size={14} />
                            {isInstalling ? "설치 중…" : "1클릭 설치"}
                          </button>
                        ) : pendingItem ? (
                          <button
                            className="primary"
                            disabled={disabled}
                            onClick={() => inspect("confirm", pendingItem.accountId)}
                          >
                            <Check size={14} />
                            활성화
                          </button>
                        ) : readyItem ? (
                          <>
                            <button
                              className="primary"
                              disabled={disabled}
                              onClick={() => select(readyItem.accountId, true)}
                            >
                              앱에서 사용
                            </button>
                            <button
                              className="secondary"
                              disabled={disabled}
                              title="같은 서비스의 다른 계정 추가"
                              onClick={() => quickConnect(prov)}
                            >
                              <Plus size={14} />
                              {isConnecting ? "연결 중…" : "추가"}
                            </button>
                          </>
                        ) : blockedItem ? (
                          <button
                            className="secondary"
                            disabled={waiting}
                            onClick={() => choose(blockedItem.accountId)}
                          >
                            상세 보기
                          </button>
                        ) : (
                          <button
                            className="primary"
                            disabled={disabled}
                            onClick={() => quickConnect(prov)}
                          >
                            <Sparkles size={14} />
                            {isConnecting ? "브라우저 로그인 중…" : "원클릭 로그인"}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="account-actions">
                <button className="secondary" disabled={disabled || poolBusy} onClick={detectClis}>
                  <Sparkles />
                  PC CLI 자동 감지·동기화
                </button>
                {pendingItems.length > 0 && (
                  <button className="primary" disabled={disabled || poolBusy} onClick={confirmAll}>
                    <Check />
                    대기 계정 모두 활성화
                  </button>
                )}
                <button
                  className="secondary"
                  disabled={waiting || poolBusy}
                  onClick={() => void loadPool(true)}
                >
                  <RefreshCw className={poolBusy ? "spin" : ""} />
                  전체 사용량 확인
                </button>
                <button className="secondary" disabled={waiting} onClick={() => choose("")}>
                  <Plus />
                  직접 계정 추가
                </button>
              </div>
              <div className="failover-list">
                <h4>전환 우선순위 (드래그 또는 ↑/↓로 순서 변경)</h4>
                {!linkedItems.length ? (
                  <p className="empty-pool">
                    아직 연동된 계정이 없습니다. 위 4대 AI 카드에서 원클릭 설치·로그인을 누르면 자동으로
                    여기에 연동됩니다.
                  </p>
                ) : (
                  linkedItems.map((item, idx) => {
                    const inCooldown = !!item.cooldownUntil && item.cooldownUntil > Date.now() / 1000
                    const badgeText = inCooldown
                      ? `한도 소진 · ${formatTime(item.cooldownUntil!)} 갱신`
                      : item.eligible
                        ? "사용 가능"
                        : item.signedIn && !item.reason && !item.confirmed
                          ? "확인 필요"
                          : item.cliInstalled === false
                            ? "CLI 미설치"
                            : "로그인 필요"
                    const badgeClass = inCooldown
                      ? "cooldown"
                      : item.eligible
                        ? "ready"
                        : item.signedIn && !item.reason
                          ? "warn"
                          : "off"
                    return (
                      <div
                        key={item.accountId}
                        className={"pool-card" + (dragIndex === idx ? " dragging" : "")}
                        draggable={!waiting && linkedItems.length > 1}
                        onDragStart={() => setDragIndex(idx)}
                        onDragOver={(e) => {
                          if (dragIndex !== null && dragIndex !== idx) e.preventDefault()
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (dragIndex !== null) dropOrder(dragIndex, idx)
                          setDragIndex(null)
                        }}
                        onDragEnd={() => setDragIndex(null)}
                      >
                        <div className="pool-card-head">
                          {linkedItems.length > 1 && (
                            <GripVertical size={15} className="drag-handle" aria-hidden="true" />
                          )}
                          <small className="pool-rank">{idx + 1}순위</small>
                          <ServiceMark provider={item.provider} />
                          <div className="pool-meta">
                            <strong>{item.name}</strong>
                            <span>
                              {providers[item.provider].name}
                              {item.label ? ` · ${item.label}` : ""}
                              {item.plan ? ` (${item.plan})` : ""}
                            </span>
                          </div>
                          <span className={"pool-badge " + badgeClass}>{badgeText}</span>
                        </div>
                        {item.remaining && item.remaining.length > 0 && (
                          <div className="usage-row compact">
                            {item.remaining.map((n, i) => (
                              <div key={i}>
                                {usageRange(item.durations?.[i], i)} · {n}% 남음
                                {item.resets?.[i] && " · " + formatTime(item.resets[i]) + " 갱신"}
                                <progress max={100} value={n} />
                              </div>
                            ))}
                          </div>
                        )}
                        {item.reason && !inCooldown && <p className="pool-reason">{item.reason}</p>}
                        <div className="pool-card-actions">
                          {item.eligible && (
                            <button
                              className="secondary"
                              disabled={disabled}
                              onClick={() => select(item.accountId, true)}
                            >
                              {session.direct && session.cloudAccount === item.accountId
                                ? "직접 사용 중"
                                : "이 AI만 바로 사용"}
                            </button>
                          )}
                          {item.signedIn && !item.reason && !item.confirmed && (
                            <button
                              className="secondary"
                              disabled={disabled}
                              onClick={() => inspect("confirm", item.accountId)}
                            >
                              <Check />
                              과금 해제 확인·활성화
                            </button>
                          )}
                          {!item.signedIn && (
                            <button
                              className="secondary"
                              disabled={waiting}
                              onClick={() => choose(item.accountId)}
                            >
                              로그인 설정
                            </button>
                          )}
                          {inCooldown && (
                            <button
                              className="secondary"
                              disabled={waiting}
                              onClick={() =>
                                void doWork(async () => {
                                  await call("clear_cooldown", item.accountId)
                                  await loadPool(false)
                                })
                              }
                            >
                              <RotateCcw />
                              쿨다운 해제
                            </button>
                          )}
                          <span className="spacer" />
                          <IconButton
                            icon={ArrowUp}
                            title="위로"
                            disabled={waiting || idx === 0}
                            click={() => moveOrder(idx, -1)}
                          />
                          <IconButton
                            icon={ArrowDown}
                            title="아래로"
                            disabled={waiting || idx === linkedItems.length - 1}
                            click={() => moveOrder(idx, 1)}
                          />
                          <IconButton
                            icon={X}
                            title="연동에서 제외"
                            disabled={waiting}
                            click={() => toggleInOrder(item.accountId, false)}
                          />
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
              {unlinkedItems.length > 0 && (
                <div className="failover-list">
                  <h4>미연동 계정</h4>
                  {unlinkedItems.map((item) => (
                    <div key={item.accountId} className="pool-card unlinked">
                      <div className="pool-card-head">
                        <ServiceMark provider={item.provider} />
                        <div className="pool-meta">
                          <strong>{item.name}</strong>
                          <span>{providers[item.provider].name}</span>
                        </div>
                        <button
                          className="secondary"
                          disabled={waiting}
                          onClick={() => toggleInOrder(item.accountId, true)}
                        >
                          <Plus />
                          순서에 추가
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="failover-options">
                <h4>네이티브 에이전트 실행 및 기능 연동 (일반 CLI와 동일한 사용량)</h4>
                <div className="split">
                  <label>
                    실행 모드
                    <select
                      value={config.agentMode ?? "auto"}
                      disabled={waiting}
                      onChange={(e) =>
                        void saveConfig({ ...config, agentMode: e.target.value as AgentMode })
                      }
                    >
                      <option value="auto">자동 에이전트 (파일 편집·안전 명령·MCP)</option>
                      <option value="accept-edits">편집 허용 (워크스페이스 수정 자동 허용)</option>
                      <option value="plan">계획·읽기 전용 (수정 없이 분석)</option>
                      <option value="full-auto">전체 허용 (신뢰 저장소 전용)</option>
                      <option value="chat">텍스트 대화만 (도구 끄기)</option>
                    </select>
                  </label>
                  <label>
                    추론 강도 (Effort)
                    <select
                      value={config.effort ?? ""}
                      disabled={waiting}
                      onChange={(e) =>
                        void saveConfig({ ...config, effort: e.target.value as ReasoningEffort })
                      }
                    >
                      <option value="">CLI 기본값 (추가 토큰 없음)</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="max">Max</option>
                    </select>
                  </label>
                </div>
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={config.inheritHostConfig !== false}
                    disabled={waiting}
                    onChange={(e) =>
                      void saveConfig({ ...config, inheritHostConfig: e.target.checked })
                    }
                  />
                  PC 호스트 CLI 설정(MCP·Skills·Hooks·CLAUDE.md·AGENTS.md·GEMINI.md) 그대로 연동
                </label>
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={config.webSearch !== false}
                    disabled={waiting}
                    onChange={(e) => void saveConfig({ ...config, webSearch: e.target.checked })}
                  />
                  Codex 실시간 웹 검색 및 네트워크 도구 허용
                </label>
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={config.autoResume}
                    disabled={waiting}
                    onChange={(e) => void saveConfig({ ...config, autoResume: e.target.checked })}
                  />
                  모든 계정 한도 소진 시 가장 빠른 갱신 시각까지 대기 후 자동 재개
                </label>
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={config.includeFiles}
                    disabled={waiting}
                    onChange={(e) => void saveConfig({ ...config, includeFiles: e.target.checked })}
                  />
                  텍스트 전용 모드 등에서 승인된 작업 파일 내용을 프롬프트에 직접 포함 (기본 해제 = 0 오버헤드)
                </label>
              </div>
              {caps && (
                <div className="capabilities-panel">
                  <h4>공식 CLI 설치 상태 · 원클릭 설치</h4>
                  <div className="cap-tags">
                    <span className="cap-tag ready">Codex CLI · 내장됨</span>
                    {caps.clis.claude.installed ? (
                      <span className="cap-tag ready">Claude CLI · 설치됨</span>
                    ) : (
                      <button
                        className="secondary cli-install-btn"
                        disabled={waiting}
                        onClick={() => installCli("claude")}
                      >
                        <Download />
                        {installingCli === "claude" ? "Claude CLI 설치 중…" : "Claude CLI 공식 설치"}
                      </button>
                    )}
                    {caps.clis.gemini.flavor === "agy" ? (
                      <span className="cap-tag ready">Antigravity(agy) · 설치됨</span>
                    ) : (
                      <button
                        className="secondary cli-install-btn"
                        disabled={waiting}
                        onClick={() => installCli("gemini")}
                      >
                        <Download />
                        {installingCli === "gemini"
                          ? "Antigravity CLI 설치 중…"
                          : "Antigravity CLI(agy) 공식 설치"}
                      </button>
                    )}
                    {caps.clis.command.installed ? (
                      <span className="cap-tag ready">Command Code CLI · 설치됨</span>
                    ) : (
                      <button
                        className="secondary cli-install-btn"
                        disabled={waiting}
                        onClick={() => installCli("command")}
                      >
                        <Download />
                        {installingCli === "command"
                          ? "Command Code CLI 설치 중…"
                          : "Command Code CLI 공식 설치"}
                      </button>
                    )}
                  </div>
                  {installingCli && (
                    <p role="status" className="cap-muted">
                      공식 CLI를 설치하는 중입니다… (네트워크 속도에 따라 1~2분 걸릴 수 있습니다)
                    </p>
                  )}
                  <h4>감지된 워크스페이스 기능 · MCP · 원격 제어 (Connect)</h4>
                  <div className="cap-tags">
                    {caps.instructions.length > 0 ? (
                      caps.instructions.map((file) => (
                        <span key={file} className="cap-tag">
                          {file}
                        </span>
                      ))
                    ) : (
                      <span className="cap-muted">프로젝트 지침 파일(CLAUDE.md / AGENTS.md / GEMINI.md) 없음</span>
                    )}
                  </div>
                  <div className="cap-tags">
                    {caps.mcpServers.length > 0 ? (
                      caps.mcpServers.map((s) => (
                        <span key={`${s.source}:${s.name}`} className="cap-tag mcp">
                          MCP · {s.name} ({s.source})
                        </span>
                      ))
                    ) : (
                      <span className="cap-muted">설정된 MCP 서버 없음</span>
                    )}
                  </div>
                  <div className="account-actions">
                    <button
                      className="secondary"
                      disabled={waiting || !caps.clis.claude.installed}
                      onClick={() => toggleRemote("claude")}
                    >
                      <Radio />
                      {caps.remoteControl.claude.running
                        ? "Claude Connect 중지"
                        : "Claude Remote Control (Connect)"}
                    </button>
                    <button
                      className="secondary"
                      disabled={waiting || caps.clis.gemini.flavor !== "agy"}
                      onClick={() => toggleRemote("gemini")}
                    >
                      <Radio />
                      {caps.remoteControl.gemini.running
                        ? "Antigravity Connect 중지"
                        : "Antigravity Remote Control"}
                    </button>
                    <button
                      className="secondary"
                      disabled={waiting || !linkedItems.length}
                      onClick={() => openTerminal()}
                    >
                      <Terminal />
                      네이티브 CLI 터미널 열기
                    </button>
                  </div>
                  {(caps.remoteControl.claude.url || caps.remoteControl.gemini.url) && (
                    <div className="cap-links">
                      {caps.remoteControl.claude.url && (
                        <div className="cap-link-row">
                          <code>Claude Connect: {caps.remoteControl.claude.url}</code>
                          <IconButton
                            icon={Copy}
                            title="연결 주소 복사"
                            click={() => {
                              void navigator.clipboard?.writeText(caps.remoteControl.claude.url!)
                              setStatus("Claude Connect 주소를 클립보드에 복사했습니다.")
                            }}
                          />
                        </div>
                      )}
                      {caps.remoteControl.gemini.url && (
                        <div className="cap-link-row">
                          <code>Antigravity Connect: {caps.remoteControl.gemini.url}</code>
                          <IconButton
                            icon={Copy}
                            title="연결 주소 복사"
                            click={() => {
                              void navigator.clipboard?.writeText(caps.remoteControl.gemini.url!)
                              setStatus("Antigravity Connect 주소를 클립보드에 복사했습니다.")
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : !current ? (
            <>
              <h3>어느 서비스를 사용하시나요?</h3>
              <div className="service-grid">
                {(Object.keys(providers) as Provider[]).map((id) => (
                  <button
                    key={id}
                    onClick={() => {
                      setService(id)
                      setError("")
                    }}
                    aria-pressed={id === service}
                  >
                    <ServiceMark provider={id} />
                    {providers[id].name}
                    {id === service && <Check />}
                  </button>
                ))}
              </div>
              <div className="split">
                <label>
                  계정 별칭
                  <input
                    placeholder={suggestion}
                    value={alias}
                    maxLength={30}
                    onChange={(e) => setAlias(e.target.value)}
                  />
                </label>
                <label>
                  브라우저
                  <select
                    value={browser ?? ""}
                    disabled={!choices?.length}
                    onChange={(e) => {
                      const next = e.target.value as Browser
                      setBrowser(next)
                      if (next === "default") setIsolatedBrowser(false)
                    }}
                  >
                    {choices?.map((item) => (
                      <option key={item} value={item}>
                        {browserNames[item]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {browser && browser !== "default" && (
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={isolatedBrowser}
                    disabled={waiting}
                    onChange={(e) => setIsolatedBrowser(e.target.checked)}
                  />
                  이 계정만 분리된 새 브라우저 창으로 열기 (같은 서비스의 여러 계정 분리용)
                </label>
              )}
              {choices && !choices.length && (
                <ErrorLine text="Edge 또는 Chrome을 설치한 뒤 앱을 다시 여세요." />
              )}
              <p className="account-hint">
                <Users />
                Claude, Codex(GPT), Antigravity/Gemini, Command Code 로컬 CLI를 연동하면 일반 CLI와 동일한
                사용량으로 작업하다가 한도 소진 시 다음 계정으로 자동 인계됩니다.
              </p>
            </>
          ) : (
            <>
              <div className="account-title">
                <ServiceMark provider={provider} />
                <div>
                  <h3>{current.name}</h3>
                  <p>
                    {info.name} · {browserNames[current.browser]}
                    {current.isolatedBrowser ? " (분리 창)" : ""}
                    {isLinked ? " · 자동 전환 연동됨" : ""}
                  </p>
                </div>
                <span className="spacer" />
                <IconButton
                  icon={Trash2}
                  title="계정 삭제"
                  disabled={disabled}
                  click={() =>
                    void doWork(async () => {
                      if (await call("delete_account", current.id)) {
                        choose("")
                        await refresh()
                      }
                    })
                  }
                />
              </div>
              {currentPendingConfirm && (
                <div className="login-ready-banner">
                  <div>
                    <strong>{current.name} 로그인 완료!</strong>
                    <p>활성화하면 즉시 이 앱 안에서 대화를 시작합니다.</p>
                  </div>
                  <button
                    className="primary"
                    disabled={disabled}
                    onClick={() => confirmAndUse(current.id)}
                  >
                    <Check size={15} />
                    활성화하고 앱에서 바로 시작
                  </button>
                </div>
              )}
              {provider === "codex" && (
                <div className="codex-subscription">
                  <h4>앱에서 직접 대화 및 자동 전환 연동</h4>
                  <p>
                    공식 Codex CLI로 로그인합니다. 개인 Plus·Pro 구독의 크레딧 잔액이 0일 때만 요청하며,
                    확인 완료 시 통합 자동 전환 풀에 자동으로 연동됩니다.
                  </p>
                  {usage?.signedIn && (
                    <div className="usage-row">
                      <b>
                        {usage.label} · {usage.plan}
                      </b>
                      {usage.remaining?.map((n, i) => (
                        <div key={i}>
                          {usageRange(usage.durations?.[i], i)} · {n}% 남음
                          {usage.resets?.[i] && " · " + formatTime(usage.resets[i]) + " 갱신"}
                          <progress max={100} value={n} />
                        </div>
                      ))}
                    </div>
                  )}
                  {(waiting || probing) && !authorizing && <p role="status">계정 확인 중…</p>}
                  {usage?.reason && <p role="status">{usage.reason}</p>}
                  <div className="account-actions">
                    {authorizing ? (
                      <button
                        className="secondary"
                        onClick={() => void call("cli_account", selected, "cancel")}
                      >
                        로그인 취소
                      </button>
                    ) : (
                      <button
                        className={usage?.signedIn ? "secondary" : "primary"}
                        disabled={disabled}
                        onClick={() => inspect(usage?.signedIn ? "logout" : "login")}
                      >
                        {usage?.signedIn ? "CLI 로그아웃" : "ChatGPT 연결"}
                      </button>
                    )}
                    <button className="secondary" disabled={disabled} onClick={() => inspect("status")}>
                      연결·잔여량 확인
                    </button>
                  </div>
                  {usage?.signedIn && !usage.reason && (
                    <label className="inline">
                      <input
                        type="checkbox"
                        checked={usage.confirmed}
                        disabled={disabled}
                        onChange={(e) => inspect(e.target.checked ? "confirm" : "revoke")}
                      />
                      ChatGPT 사용량 설정에서 자동 충전을 껐습니다. 설정을 변경하면 직접 연결을
                      해제하겠습니다.
                    </label>
                  )}
                  {usage?.confirmed && !usage.reason && (
                    <div className="account-actions">
                      <button className="primary" disabled={disabled} onClick={() => select(selected, true)}>
                        구독으로 직접 대화
                      </button>
                      <button className="secondary" disabled={disabled} onClick={() => choose(AUTO_TAB)}>
                        <ArrowRightLeft />
                        자동 전환 순서 보기
                      </button>
                    </div>
                  )}
                </div>
              )}
              {(provider === "claude" || provider === "gemini" || provider === "command") && (() => {
                const needsInstall =
                  usage?.cliInstalled === false ||
                  Boolean(
                    caps &&
                      (provider === "gemini"
                        ? caps.clis.gemini.flavor !== "agy"
                        : !caps.clis[provider].installed),
                  )
                const canCliLogin =
                  provider === "claude" ||
                  provider === "command" ||
                  usage?.cliFlavor === "agy" ||
                  caps?.clis.gemini.flavor === "agy"
                return (
                  <div className="codex-subscription">
                    <h4>앱에서 직접 대화 및 자동 전환 연동 (공식 로컬 CLI)</h4>
                    <p>
                      {provider === "claude"
                        ? "PC의 공식 Claude Code CLI(claude)를 연결하면 채팅·파일 편집·도구·MCP·Skills가 모두 Agentrick 안에서 실행됩니다. Agentrick은 토큰을 읽거나 저장하지 않습니다."
                        : provider === "gemini"
                          ? "PC의 공식 Antigravity CLI(agy) 또는 Gemini CLI(gemini)를 연결하면 채팅·코드 작업·변경 Diff가 모두 Agentrick 안에서 실행됩니다."
                          : "PC의 공식 Command Code 로컬 CLI(cmd / Windows는 cmdc)를 시간당 클라우드 과금 없이 Agentrick 안에서 바로 실행합니다."}
                    </p>
                    {usage?.signedIn && (
                      <div className="usage-row">
                        <b>
                          {usage.label}
                          {usage.plan ? ` · ${usage.plan}` : ""}
                          {usage.cliFlavor ? ` (${usage.cliFlavor})` : ""}
                        </b>
                        {usage.remaining?.map((n, i) => (
                          <div key={i}>
                            {usageRange(usage.durations?.[i], i)} · {n}% 남음
                            {usage.resets?.[i] ? " · " + formatTime(usage.resets[i]) + " 갱신" : ""}
                            <progress max={100} value={n} />
                          </div>
                        ))}
                        {usage.cooldownUntil && usage.cooldownUntil > Date.now() / 1000 && (
                          <div>한도 소진 · {formatTime(usage.cooldownUntil)} 갱신 예정</div>
                        )}
                      </div>
                    )}
                    {(waiting || probing) && !authorizing && (
                      <p role="status">
                        {installingCli === provider
                          ? "공식 CLI를 설치하는 중입니다… (네트워크 속도에 따라 1~2분 걸릴 수 있습니다)"
                          : "CLI 상태 확인 중…"}
                      </p>
                    )}
                    {usage?.reason && <p role="status">{usage.reason}</p>}
                    <div className="account-actions">
                      {needsInstall && (
                        <button
                          className={
                            provider === "gemini" && caps?.clis.gemini.installed ? "secondary" : "primary"
                          }
                          disabled={disabled}
                          onClick={() => installCli(provider)}
                        >
                          <Download />
                          {installingCli === provider
                            ? "공식 CLI 설치 중…"
                            : provider === "claude"
                              ? "Claude CLI 공식 설치"
                              : provider === "command"
                                ? "Command Code CLI 공식 설치"
                                : "Antigravity CLI(agy) 공식 설치"}
                        </button>
                      )}
                      {canCliLogin &&
                        (authorizing ? (
                          <button
                            className="secondary"
                            onClick={() => void call("cli_account", selected, "cancel")}
                          >
                            로그인 취소
                          </button>
                        ) : (
                          <button
                            className={!usage?.signedIn && !needsInstall ? "primary" : "secondary"}
                            disabled={disabled}
                            onClick={() => inspect(usage?.signedIn ? "logout" : "login")}
                          >
                            {usage?.signedIn
                              ? "CLI 로그아웃"
                              : provider === "claude"
                                ? "Claude CLI 로그인"
                                : provider === "command"
                                  ? "로컬 CLI 로그인"
                                  : "Antigravity CLI 로그인"}
                          </button>
                        ))}
                      <button className="secondary" disabled={disabled} onClick={() => inspect("status")}>
                        CLI 연결 확인
                      </button>
                    </div>
                    {usage?.signedIn && !usage.reason && (
                      <label className="inline">
                        <input
                          type="checkbox"
                          checked={usage.confirmed}
                          disabled={disabled}
                          onChange={(e) => inspect(e.target.checked ? "confirm" : "revoke")}
                        />
                        {provider === "claude"
                          ? "Claude Settings → Usage에서 추가 사용량(Usage credits)을 껐습니다. 앱 내 사용 및 자동 전환에 포함합니다."
                          : provider === "command"
                            ? "Command Code 로컬 CLI(무료·구독 티어)로만 실행하며 시간당 Cloud 과금은 사용하지 않습니다."
                            : "Antigravity / Gemini CLI의 인증 및 과금·한도 설정을 확인했습니다. 앱 내 사용 및 자동 전환에 포함합니다."}
                      </label>
                    )}
                    {currentReadyDirect && (
                      <div className="account-actions">
                        <button className="primary" disabled={disabled} onClick={() => select(selected, true)}>
                          이 계정으로 앱에서 바로 대화
                        </button>
                        <button className="secondary" disabled={disabled} onClick={() => choose(AUTO_TAB)}>
                          <ArrowRightLeft />
                          자동 전환 순서 보기
                        </button>
                      </div>
                    )}
                  </div>
                )
              })()}
              <details className="external-ref-details">
                <summary>참고 · 공식 웹사이트 및 과금·사용량 설정 페이지 (앱 연결용 아님)</summary>
                <div className="account-actions">
                  <button className="secondary" disabled={waiting} onClick={() => page(current, "login")}>
                    <Globe />
                    공식 웹 페이지 열기 <ArrowUpRight />
                  </button>
                  <button className="secondary" disabled={waiting} onClick={() => page(current, "usage")}>
                    {provider === "gemini" ? "요금 안내" : "사용량 설정"}
                    <ExternalLink />
                  </button>
                  <button
                    className="icon-button"
                    title="공식 도움말"
                    aria-label="공식 도움말"
                    disabled={waiting}
                    onClick={() => page(current, "docs")}
                  >
                    <BookOpen />
                  </button>
                </div>
              </details>
              <p>
                로그인 상태와 로그아웃은 공식 CLI 또는 공식 사이트에서 관리하세요. Agentrick은 비밀번호나
                로그인 토큰을 읽지 않습니다.
              </p>
            </>
          )}
          {!isAuto && (
            <div className={"account-guide" + (info.cloud ? "" : " unavailable")}>
              <strong>
                <Cloud />
                {info.service} · 과금 및 요금제 안내
              </strong>
              <p>{info.billing}</p>
            </div>
          )}
          {busy && <p>실행이 끝나면 계정을 전환할 수 있습니다.</p>}
        </div>
      </div>
      <footer>
        <button className="secondary" disabled={waiting} onClick={close}>
          닫기
        </button>
        {isAuto ? (
          <button
            className="primary"
            disabled={disabled || !linkedItems.length}
            onClick={selectAuto}
          >
            {session.autoSwitch ? "현재 세션으로 돌아가기" : "통합 자동 전환으로 사용"}
          </button>
        ) : !current ? (
          <button className="primary" disabled={!browser || waiting} onClick={add}>
            프로필 만들기
          </button>
        ) : (
          <>
            {info.cloud && (
              <button
                className="secondary"
                disabled={disabled}
                title="로컬 CLI 없이 공식 웹 창에 요청을 복사·연결하는 보조 모드"
                onClick={() => select(current.id, false)}
              >
                {session.cloudAccount === current.id && !session.direct
                  ? "외부 웹 보조 모드 유지"
                  : "공식 클라우드 선택"}
              </button>
            )}
            {currentReadyDirect ? (
              <button
                className="primary"
                disabled={disabled}
                onClick={() => select(current.id, true)}
              >
                {session.cloudAccount === current.id && session.direct
                  ? "현재 세션으로 돌아가기"
                  : "이 계정으로 앱에서 사용"}
              </button>
            ) : currentPendingConfirm ? (
              <button
                className="primary"
                disabled={disabled}
                onClick={() => confirmAndUse(current.id)}
              >
                활성화하고 앱에서 사용
              </button>
            ) : (
              <button className="primary" disabled>
                {provider === "command"
                  ? "로컬 CLI 로그인 후 앱에서 사용"
                  : "위 CLI 로그인·활성화 후 앱에서 사용"}
              </button>
            )}
          </>
        )}
      </footer>
    </Modal>
  )
}

export function ServiceMark({ provider }: { provider: Provider }) {
  return (
    <i className={"service-mark " + provider} aria-hidden="true">
      {{ codex: "O", claude: "C", gemini: "G", command: "⌘" }[provider]}
    </i>
  )
}

export function SubmitCloud({
  session,
  account,
  prompt,
  done,
  close,
}: {
  session: Session
  account: WebAccount
  prompt: string
  done: () => Promise<void>
  close: () => void
}) {
  const [environment, setEnvironment] = useState("")
  const [branch, setBranch] = useState("main")
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState("")
  async function submit() {
    setWaiting(true)
    try {
      await call("codex_submit", session.id, account.id, environment.trim(), branch.trim(), prompt)
      await done()
    } catch (e) {
      setError(message(e))
    } finally {
      setWaiting(false)
    }
  }
  return (
    <Modal title="Codex Cloud에서 새 작업" busy={waiting} onClose={close}>
      <div className="modal-content">
        <strong>{account.name} · 개인 구독</strong>
        <p>
          공식 Codex Cloud에서 등록한 환경과 원격 브랜치를 입력하세요. 요청 내용만 보내며, 작업이 접수되면
          PC를 꺼도 계속 실행됩니다.
        </p>
        <label>
          Codex 환경 이름 또는 ID
          <input
            value={environment}
            onChange={(e) => setEnvironment(e.target.value)}
            placeholder="예: my-project"
          />
        </label>
        <label>
          브랜치
          <input value={branch} onChange={(e) => setBranch(e.target.value)} />
        </label>
        <label>
          전송할 요청
          <textarea rows={4} value={prompt} readOnly />
        </label>
        <p>구독 한도와 추가 크레딧을 다시 확인합니다. 후속 요청은 저장된 작업 링크에서 보내세요.</p>
        <ErrorLine text={error} />
      </div>
      <footer>
        <button className="secondary" disabled={waiting} onClick={close}>
          취소
        </button>
        <button
          className="primary"
          disabled={waiting || !environment.trim() || !branch.trim() || !prompt.trim()}
          onClick={submit}
        >
          <Cloud />
          {waiting ? "제출 중…" : "클라우드 실행"}
        </button>
      </footer>
    </Modal>
  )
}

export function TaskLink({
  session,
  account,
  close,
  refresh,
}: Omit<Props, "accounts" | "failover" | "busy" | "initialTab"> & { account: WebAccount }) {
  const saved = session.cloudLinks?.[account.id]
  const [link, setLink] = useState(saved ?? "")
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const info = providers[account.provider]
  async function save(value: string) {
    setWaiting(true)
    try {
      await call("cloud_link", session.id, account.id, value)
      await refresh()
      close()
    } catch (e) {
      setError(message(e))
    } finally {
      setWaiting(false)
    }
  }
  return (
    <Modal title="클라우드 작업 링크" busy={waiting} onClose={close}>
      <div className="modal-content">
        <div className="inline">
          <ServiceMark provider={account.provider} />
          <strong>
            {info.name} · {account.name}
          </strong>
        </div>
        <p>
          공식 사이트에서 작업을 시작한 뒤 주소 표시줄의 작업 링크를 붙여 넣으세요. 다음 요청부터 이 계정으로
          같은 작업을 엽니다.
        </p>
        <label>
          작업 주소
          <input
            type="url"
            autoComplete="off"
            maxLength={2048}
            placeholder={info.login}
            value={link}
            onChange={(e) => setLink(e.target.value)}
          />
        </label>
        <p>링크의 쿼리와 로그인 정보는 저장하지 않습니다. 응답과 진행 상태는 공식 사이트에서 확인하세요.</p>
        <ErrorLine text={error} />
      </div>
      <footer>
        {saved && (
          <button className="secondary" disabled={waiting} onClick={() => save("")}>
            연결 해제
          </button>
        )}
        <span className="spacer" />
        <button className="secondary" disabled={waiting} onClick={close}>
          취소
        </button>
        <button className="primary" disabled={waiting || !link.trim()} onClick={() => save(link.trim())}>
          <Link2 />
          링크 저장
        </button>
      </footer>
    </Modal>
  )
}

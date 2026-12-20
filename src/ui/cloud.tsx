import { useEffect, useState } from "react"
import {
  ArrowUpRight,
  BookOpen,
  Check,
  Cloud,
  ExternalLink,
  Globe,
  Link2,
  Monitor,
  Plus,
  Trash2,
  Users,
} from "lucide-react"
import {
  browserNames,
  providers,
  type AccountPage,
  type Browser,
  type Provider,
  type WebAccount,
  type Subscription,
} from "../shared/cloud.ts"
import type { Session } from "../shared/model.ts"
import { call, message, Modal, ErrorLine, IconButton } from "./common.tsx"

type Props = {
  accounts: WebAccount[]
  session: Session
  close(): void
  refresh(): Promise<void>
  busy: boolean
}

function usageRange(minutes: number | null | undefined, index: number) {
  if (!minutes) return "한도 " + (index + 1)
  return minutes % 1440 === 0
    ? minutes / 1440 + "일"
    : minutes % 60 === 0
      ? minutes / 60 + "시간"
      : minutes + "분"
}

export function Accounts({ accounts, session, close, refresh, busy }: Props) {
  const [selected, setSelected] = useState(session.cloudAccount ?? accounts[0]?.id ?? "")
  const [service, setService] = useState<Provider>("claude")
  const [alias, setAlias] = useState("")
  const [browser, setBrowser] = useState<Browser>()
  const [choices, setChoices] = useState<Browser[]>()
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [status, setStatus] = useState("")
  const [usage, setUsage] = useState<Subscription>()
  const [authorizing, setAuthorizing] = useState(false)
  const current = accounts.find((item) => item.id === selected)
  const provider = current?.provider ?? service
  const info = providers[provider]
  useEffect(() => {
    void call("browsers")
      .then((list) => {
        setChoices(list)
        setBrowser(list[0])
      })
      .catch((e) => setError(message(e)))
  }, [])
  async function doWork(work: () => Promise<void>) {
    if (waiting) return
    setWaiting(true)
    setError("")
    setStatus("")
    try {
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
  }
  const select = (id: string | null, direct = false) =>
    doWork(async () => {
      await call("cloud_select", session.id, id, direct)
      await refresh()
      close()
    })
  const page = (account: WebAccount, which: AccountPage) =>
    doWork(async () => {
      await call("account_page", account.id, which)
      setStatus(
        which === "login" && providers[account.provider].cloud
          ? "브라우저에서 로그인한 계정을 확인한 뒤 아래 버튼으로 이 세션에 연결하세요."
          : "전용 브라우저 창에서 확인하세요.",
      )
    })
  const inspect = (action: "status" | "login" | "logout" | "confirm" | "revoke") =>
    doWork(async () => {
      setUsage(undefined)
      if (action === "login") setAuthorizing(true)
      try {
        const result = await call("subscription", selected, action)
        setUsage(result)
        if (
          (action === "logout" || action === "revoke") &&
          session.direct &&
          session.cloudAccount === selected
        ) {
          await call("cloud_select", session.id, null)
          await refresh()
        }
      } finally {
        setAuthorizing(false)
      }
    })
  useEffect(() => {
    if (current?.provider === "codex" && !busy) void inspect("status")
  }, [selected])
  const suggestion = info.name + " " + (accounts.filter((a) => a.provider === service).length + 1)
  const add = () =>
    doWork(async () => {
      if (!browser) return
      const account = await call("new_account", service, alias.trim() || suggestion, browser)
      await refresh()
      choose(account.id)
      setStatus("프로필을 만들었습니다. 사용할 서비스에 로그인하세요.")
    })
  const disabled = waiting || busy
  return (
    <Modal title="계정 및 클라우드" wide busy={waiting} onClose={close}>
      <div className="account-grid">
        <nav className="account-nav">
          <button className="local-choice" disabled={disabled} onClick={() => select(null)}>
            <Monitor />
            <span>로컬 PC</span>
            {!session.cloudAccount && <Check />}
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
                <small>{providers[item.provider].name}</small>
              </span>
              {session.cloudAccount === item.id && <Check />}
            </button>
          ))}
          <button className={current ? "" : "chosen"} disabled={waiting} onClick={() => choose("")}>
            <Plus />
            <span>계정 추가</span>
          </button>
        </nav>
        <div className="account-detail">
          {!current ? (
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
                    onChange={(e) => setBrowser(e.target.value as Browser)}
                  >
                    {choices?.map((item) => (
                      <option key={item} value={item}>
                        {browserNames[item]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {choices && !choices.length && (
                <ErrorLine text="Edge 또는 Chrome을 설치한 뒤 앱을 다시 여세요." />
              )}
              <p className="account-hint">
                <Users />
                같은 서비스도 별칭을 달리해 여러 계정을 추가할 수 있습니다. 로그인은 계정마다 분리된 브라우저
                창에서 진행합니다.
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
              {provider === "codex" && (
                <div className="codex-subscription">
                  <h4>앱에서 직접 대화</h4>
                  <p>
                    공식 Codex CLI로 로그인합니다. 개인 Plus·Pro 구독의 크레딧 잔액이 0일 때만 요청합니다.
                    로컬 파일은 전송하지 않습니다.
                  </p>
                  {usage?.signedIn && (
                    <div className="usage-row">
                      <b>
                        {usage.label} · {usage.plan}
                      </b>
                      {usage.remaining?.map((n, i) => (
                        <div key={i}>
                          {usageRange(usage.durations?.[i], i)} · {n}% 남음
                          {usage.resets?.[i] &&
                            " · " +
                              new Date(usage.resets[i] * 1000).toLocaleString("ko-KR", {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              }) +
                              " 갱신"}
                          <progress max={100} value={n} />
                        </div>
                      ))}
                    </div>
                  )}
                  {waiting && !authorizing && <p role="status">계정 확인 중…</p>}
                  {usage?.reason && <p role="status">{usage.reason}</p>}
                  <div className="account-actions">
                    {authorizing ? (
                      <button
                        className="secondary"
                        onClick={() => void call("subscription", selected, "cancel")}
                      >
                        로그인 취소
                      </button>
                    ) : (
                      <button
                        className="secondary"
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
                    <button className="primary" disabled={disabled} onClick={() => select(selected, true)}>
                      구독으로 직접 대화
                    </button>
                  )}
                </div>
              )}
              <div className="account-actions">
                <button className="secondary" disabled={waiting} onClick={() => page(current, "login")}>
                  <Globe />
                  공식 로그인 <ArrowUpRight />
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
              <p>
                로그인 상태와 로그아웃은 공식 사이트에서 관리하세요. Agentrick은 비밀번호나 로그인 토큰을 읽지
                않습니다.
              </p>
            </>
          )}
          <div className={"account-guide" + (info.cloud ? "" : " unavailable")}>
            <strong>
              <Cloud />
              {info.service}
            </strong>
            <p>{info.steps}</p>
            <p>{info.billing}</p>
          </div>
          {current && info.cloud && (
            <p>
              이 세션을 선택하면 요청을 복사해 공식 창에서 보낼 수 있습니다. 로컬 파일과 대화 내역은 자동
              전송되지 않습니다.
            </p>
          )}
          {busy && <p>실행이 끝나면 계정을 전환할 수 있습니다.</p>}
          {status && (
            <div role="status" className="account-feedback">
              {status}
            </div>
          )}
          <ErrorLine text={error} />
        </div>
      </div>
      <footer>
        <button className="secondary" disabled={waiting} onClick={close}>
          닫기
        </button>
        {!current ? (
          <button className="primary" disabled={!browser || waiting} onClick={add}>
            프로필 만들기
          </button>
        ) : (
          <button className="primary" disabled={disabled || !info.cloud} onClick={() => select(current.id)}>
            {info.cloud
              ? session.cloudAccount === current.id && !session.direct
                ? "현재 세션으로 돌아가기"
                : "공식 클라우드 선택"
              : "시간 요금으로 실행 불가"}
          </button>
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
}: Omit<Props, "accounts" | "busy"> & { account: WebAccount }) {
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

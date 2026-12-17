import { useState, type ReactNode } from "react"
import { ArrowDown, ArrowUp, Check, Cloud, FolderPlus, Monitor, RefreshCw, Trash2 } from "lucide-react"
import type { Overview, Preferences, Session, Update, Values, Workflow } from "../shared/model.ts"
import { catalog } from "../shared/profiles.ts"
import { call, ErrorLine, IconButton, message, Modal, type Panel } from "./common.tsx"

const available = Object.entries(catalog).filter(([, item]) => !item.reason)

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

const titles: Record<Panel, string> = {
  profiles: "실행 프로필",
  files: "작업 폴더와 파일",
  worker: "실행 환경",
  updates: "앱 업데이트",
  run: "워크플로 실행",
}
interface SettingsProps {
  panel: Panel
  overview: Overview
  session: Session
  version: string
  dirty: boolean
  workflow?: Workflow
  close: () => void
  refresh: () => Promise<void>
  switchHost: (info: Overview) => void
  started: (id: string) => void
}
export function Settings({
  panel,
  overview,
  session,
  version,
  dirty,
  workflow,
  close,
  refresh,
  switchHost,
  started,
}: SettingsProps) {
  const [prefs, setPrefs] = useState(session.profiles)
  const [files, setFiles] = useState(session.files.join("\n"))
  const [resource, setResource] = useState(session.resource)
  const [port, setPort] = useState(8765)
  const [token, setToken] = useState("")
  const [update, setUpdate] = useState<Update>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [flow, setFlow] = useState<Workflow | undefined>(workflow)
  const [values, setValues] = useState<Values>({})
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
              }}
            >
              {overview.resources.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.write ? "읽기 및 쓰기" : "읽기 전용"}
                </option>
              ))}
            </select>
          </label>
          {!overview.remote && (
            <button
              className="text-button"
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
              <FolderPlus size={16} />
              폴더 등록
            </button>
          )}
          <label>
            세션 작업 파일
            <textarea
              value={files}
              placeholder="src/index.ts"
              rows={5}
              onChange={(event) => setFiles(event.target.value)}
            />
          </label>
          <p>
            폴더 기준 상대 경로를 한 줄에 하나씩 입력하세요. 지정한 파일이 모델 인계용 스냅샷에 포함됩니다.
          </p>
        </>
      ) : (
        <>
          <ProfileOrder settings={prefs} onChange={setPrefs} />
          <details>
            <summary>구독 CLI 연결 상태</summary>
            {Object.entries(catalog)
              .filter(([, p]) => p.reason)
              .map(([key, profile]) => (
                <div className="provider" key={key}>
                  <strong>{profile.name} · 사용 중지</strong>
                  <p>{profile.reason}</p>
                </div>
              ))}
          </details>
        </>
      )
    action = submit("저장", async () => {
      await call(
        "configure_session",
        session.id,
        resource,
        files
          .split(/\r?\n/)
          .map((f) => f.trim())
          .filter(Boolean),
        prefs,
      )
      await refresh()
      close()
    })
  } else if (panel === "worker") {
    body = (
      <>
        <div className="environment">
          <Monitor size={18} />
          로컬 PC{!overview.remote && <Check size={16} />}
        </div>
        <div className="environment">
          <Cloud size={18} />
          클라우드 워커{overview.remote && <Check size={16} />}
        </div>
        <p>
          SSH 터널을 연 뒤 워커에 연결하세요. 워커로 보낸 작업은 PC를 꺼도 원격 호스트에서 계속 실행됩니다.
        </p>
        <label>
          로컬 포트
          <input
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(event) => setPort(Number(event.target.value))}
          />
        </label>
        <label>
          워커 토큰
          <input
            type="password"
            autoComplete="off"
            placeholder="비워 두면 저장된 토큰 사용"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
      </>
    )
    const switchTo = async (local: boolean) => {
      if (dirty && !confirm("환경을 전환하면 저장하지 않은 워크플로 편집 내용이 사라집니다. 전환할까요?"))
        return
      switchHost(local ? await call("local") : await call("connect", port, token))
      close()
    }
    action = (
      <>
        {overview.remote && (
          <button className="secondary" disabled={busy} onClick={() => perform(() => switchTo(true))}>
            로컬로 전환
          </button>
        )}
        {submit("워커 연결", () => switchTo(false))}
      </>
    )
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

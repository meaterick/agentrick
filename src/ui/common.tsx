import { useEffect, useRef, type ReactNode } from "react"
import { X, type LucideIcon } from "lucide-react"
import type { Call } from "../shared/model.ts"

declare global {
  interface Window {
    agentrick: { call: Call }
  }
}
export const call = window.agentrick.call
export const stateNames: Record<string, string> = {
  running: "실행 중",
  queued: "대기열",
  pending: "예정",
  pausing: "일시정지 중",
  paused: "일시정지",
  complete: "완료",
  skipped: "건너뜀",
  cancelled: "중지됨",
  cancelling: "중지 중",
  failure: "실패",
  failed: "실패",
  delegated: "위임 중",
  authentication: "인증 실패",
  unclassified: "분류 불가",
  policy: "정책 중단",
  attention: "확인 필요",
  uncertain: "쓰기 확인",
  waiting: "한도 대기",
  quota: "한도 소진",
  temporary: "일시적 제한",
  interrupted: "중단",
}
export function State({ value }: { value: string }) {
  return <span className={"state " + value}>{stateNames[value] ?? value}</span>
}
export function IconButton({
  icon: Icon,
  title,
  click,
  disabled = false,
  selected = false,
}: {
  icon: LucideIcon
  title: string
  click: () => void
  disabled?: boolean
  selected?: boolean
}) {
  return (
    <button
      className={"icon-button" + (selected ? " selected" : "")}
      title={title}
      disabled={disabled}
      aria-label={title}
      onClick={click}
    >
      <Icon size={17} />
    </button>
  )
}
export function Modal({
  title,
  onClose,
  children,
  wide = false,
  busy = false,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  wide?: boolean
  busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={wide ? "wide" : ""}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header>
        <h2>{title}</h2>
        <IconButton title="닫기" icon={X} click={onClose} disabled={busy} />
      </header>
      {children}
    </dialog>
  )
}
export function ToggleSwitch({
  checked,
  disabled = false,
  label,
  description,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  description?: string
  onChange: (next: boolean) => void
}) {
  return (
    <label className={"toggle-row" + (disabled ? " is-disabled" : "")}>
      <span className="toggle-copy">
        <strong>{label}</strong>
        {description && <small>{description}</small>}
      </span>
      <span className={"toggle-switch" + (checked ? " on" : "")}>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <i aria-hidden="true" />
      </span>
    </label>
  )
}
export function ErrorLine({ text }: { text?: string }) {
  return text ? (
    <div role="alert" className="error">
      {text}
    </div>
  ) : null
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
export type Panel =
  | "files"
  | "profiles"
  | "accounts"
  | "settings"
  | "task"
  | "submit"
  | "updates"
  | "run"
  | "agents"
  | "schedules"
  | "doctor"
  | "assistant"

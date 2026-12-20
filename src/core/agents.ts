import { setTimeout as sleep } from "node:timers/promises"
import type { Change, Entry, Folder, Preferences } from "../shared/model.ts"
import { catalog, verifyProfiles } from "../shared/profiles.ts"
import { check, errorText } from "../shared/safety.ts"
import { readFile } from "./files.ts"
import { uid } from "./store.ts"

export type Snapshot = Record<string, string | null>
export interface NativeSession {
  id: string
  identity?: string
  lastSeq?: number
}
export interface Cursor {
  thread?: string
  identity?: string
  sessions?: Record<string, NativeSession>
  activeAccount?: string
  partial?: string
  baseline?: Snapshot
  changes?: Change[]
  groups?: string[]
  resume_count?: number
}
interface Context {
  goal: string
  previous: string[]
  assistant: string[]
  tests: Entry["body"][]
  remaining: string[]
  baseline: Snapshot
  workspace: Snapshot
  changes: Change[]
}
export interface AgentTask {
  goal: string
  previous: string[]
  assistant: string[]
  tests: Entry["body"][]
  files: string[]
  resource: Folder
  cursor: Cursor
  settings: Preferences
  signal: AbortSignal
  save(): void
  event(kind: string, data: Entry["body"]): void
  write(path: string, text: string): void
}

export class Stop extends Error {
  state: string
  resumeAt?: number
  constructor(state: string, message: string, resumeAt?: number) {
    super(message)
    this.state = state
    this.resumeAt = resumeAt
  }
}
const failures: Record<string, [string, string]> = {
  "mock-auth": ["authentication", "인증 실패"],
  "mock-failure": ["failure", "일반 오류"],
  "mock-unknown": ["unclassified", "분류할 수 없는 오류"],
  "mock-policy": ["policy", "정책에 따른 중단"],
}

async function delay(ms: number, signal: AbortSignal) {
  await sleep(ms, undefined, { signal }).catch((error) => {
    throw signal.reason ?? error
  })
}

async function mock(id: string, retry: number, context: Context, task: AgentTask, attempt: string) {
  const stream = async (text: string) => {
    await delay(48, task.signal)
    task.event("stream", { profile: id, attempt, text })
  }
  if (failures[id]) throw new Stop(...failures[id])
  if (id === "mock-empty" || (id === "mock-renew" && !task.cursor.resume_count)) {
    throw new Stop("quota", "구독 한도를 모두 사용했습니다.")
  }
  if (id === "mock-rate" && retry === 0) throw new Stop("temporary", "일시적 요청 제한")
  const { baseline, workspace, changes, previous, goal } = context
  if (id === "mock-a") {
    const existing = task.files.find((path) => baseline[path] !== null)
    const added = task.files.find((path) => baseline[path] === null)
    check(existing && added, "Mock A에는 기존 파일과 새 파일 경로가 각각 하나씩 필요합니다.")
    task.write(existing, baseline[existing]!.trimEnd() + "\nA prepared the edit.\n")
    task.write(added, "A created this file.\n")
    await stream("기존 파일을 수정하고 새 파일을 만들었습니다.")
    throw new Stop("quota", "구독 한도를 모두 사용했습니다.")
  }
  let response = `요청을 받았습니다. “${goal.slice(0, 1600)}”`
  if (previous.length) response += `\n이전 요청은 “${previous.at(-1)!.slice(0, 240)}”입니다.`
  if (task.files.length) {
    response += `\n\n작업 파일  ·  ${task.files.join(", ")}`
    if (/내용|읽어|보여|read|show/i.test(goal)) {
      for (const name of task.files) {
        if (workspace[name] !== null) response += `\n\n${name}\n${workspace[name]!.slice(0, 360)}`
      }
    }
  }
  if (id === "mock-b" && changes.length) {
    const file = changes.at(-1)!.path
    const before = workspace[file]
    if (before != null && !before.includes("B continued")) {
      task.write(file, before + "B continued from A's snapshot.\n")
    }
    response = `기록된 변경 ${changes.length}건과 테스트 결과 ${context.tests.length}건을 이어받았습니다.\n${file}에 후속 작업을 저장했습니다.`
  }
  const chars = [...response]
  for (let i = 0; i < chars.length; i += 6) await stream(chars.slice(i, i + 6).join(""))
  return response
}

export async function runAgent(task: AgentTask) {
  const { cursor, goal, previous, assistant, tests, signal } = task
  const settings = verifyProfiles(task.settings)
  const snapshot = (): Snapshot =>
    Object.fromEntries(task.files.map((name) => [name, readFile(task.resource, name, true)]))
  cursor.baseline ??= snapshot()
  task.save()
  const groups = new Set(cursor.groups)
  for (const profile of settings.order) {
    const group = catalog[profile].group
    if (groups.has(group)) {
      task.event("profile_skip", { profile, group })
      continue
    }
    for (let retry = 0; retry <= settings.retries; retry++) {
      signal.throwIfAborted()
      const attempt = uid()
      const log = (state: string, message = "") =>
        task.event("profile", { attempt, profile, retry, state, message })
      log("running")
      try {
        const context: Context = {
          goal,
          previous,
          assistant,
          tests,
          remaining: [goal],
          baseline: cursor.baseline,
          workspace: snapshot(),
          changes: [...(cursor.changes ?? [])],
        }
        if (context.changes.length) {
          task.event("handoff", {
            profile,
            goal,
            baseline: Object.keys(context.baseline),
            changes: context.changes,
            new_files: task.files.filter(
              (name) => context.baseline[name] === null && context.workspace[name] != null,
            ),
            remaining: context.remaining,
            tests,
          })
        }
        const text = await mock(profile, retry, context, task, attempt)
        log("complete")
        return { text }
      } catch (error) {
        const status = error instanceof Stop ? error.state : "failure"
        log(status, errorText(error))
        if (status === "quota") {
          groups.add(group)
          cursor.groups = [...groups]
          task.save()
          break
        }
        if (status === "temporary" && retry < settings.retries) {
          await delay(settings.delay_ms, signal)
          continue
        }
        throw error
      }
    }
  }
  throw new Stop("waiting", "사용 가능한 구독 한도가 없습니다. 갱신 후 재개하세요.")
}

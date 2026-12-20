import { setImmediate as yieldTurn } from "node:timers/promises"
import {
  active,
  actions,
  type Action,
  type Entry,
  type Folder,
  type Graph,
  type Run,
  type Step,
  type Values,
} from "../shared/model.ts"
import { validate } from "../shared/graph.ts"
import { check, clean, errorText } from "../shared/safety.ts"
import { diff, readFile, writeFile } from "./files.ts"
import { runAgent, Stop, type Cursor } from "./agents.ts"
import { Store, uid } from "./store.ts"

type ExecutionStep = Step & { cursor: Cursor; request?: string }
export type Job = Omit<Run, "resources" | "steps"> & {
  subscription?: string
  session: string
  resources: Record<string, Folder>
  files: string[]
  graph?: Graph
  prompt?: string
  previous?: string[]
  steps: Record<string, ExecutionStep>
}

export function initialStep(): ExecutionStep {
  return { state: "pending", outputs: {}, attempts: [], effect: null, cursor: {} }
}

export function publicRun(job: Job): Run {
  const { id, state, name, type, profiles, revision, node_profiles, inputs } = job
  const resources = Object.fromEntries(
    Object.entries(job.resources).map(([key, resource]) => [key, resource.id]),
  )
  const steps = Object.fromEntries(
    Object.entries(job.steps).map(([key, step]) => {
      const { state, outputs, effect, attempts } = step
      return [key, { state, outputs, effect, attempts }]
    }),
  )
  return { id, state, name, type, profiles, revision, node_profiles, inputs, resources, steps }
}

interface Scheduled {
  job: Job
  plan?: ReturnType<typeof validate>
  running: Map<string, AbortController>
}
const settled = new Set(["complete", "skipped", "cancelled"])
const cancellable = new Set(["pending", "running", "paused", "waiting"])

function cancelRemaining(job: Job) {
  for (const step of Object.values(job.steps)) {
    if (!settled.has(step.state) && !["failed", "uncertain"].includes(step.state)) step.state = "cancelled"
  }
}

export class Engine {
  readonly store: Store
  direct?: (
    job: Job,
    signal: AbortSignal,
    save: () => void,
    event: (kind: string, body: Entry["body"]) => void,
  ) => Promise<string>
  private jobs = new Map<string, Scheduled>()
  private busy = new Set<Promise<void>>()
  private writers = new Set<string>()
  private slots: number
  private closing = false

  constructor(store: Store, slots: number) {
    this.store = store
    this.slots = slots
    for (const job of store.interrupted()) {
      for (const step of Object.values(job.steps)) {
        if (step.state !== "running") continue
        step.state = step.effect ? "uncertain" : step.request || "pending"
        delete step.request
        const last = step.attempts.at(-1)
        if (last) last.state = "interrupted"
      }
      if (job.state === "cancelling") cancelRemaining(job)
      const attention = Object.values(job.steps).some((step) => step.effect || step.state === "uncertain")
      job.state = attention ? "attention" : job.state === "cancelling" ? "cancelled" : "paused"
      this.save(job, "status", { state: job.state, message: "워커 재시작 후 복구" })
    }
  }

  private save(job: Job, kind?: string, body: Entry["body"] = {}) {
    this.store.transaction(() => {
      this.store.put("runs", job)
      if (kind) this.store.append(job, kind, body)
    })
  }

  private checkSession(job: Job) {
    check(
      !this.closing &&
        !this.store
          .runs(job.session)
          .some((r) => r.id !== job.id && (active.has(r.state) || r.state === "attention")),
      "같은 세션의 실행을 마치거나 쓰기 결과를 확인하세요.",
    )
  }

  start(job: Job, event: string, data: Entry["body"], updateSession?: () => void) {
    this.checkSession(job)
    this.store.transaction(() => {
      updateSession?.()
      this.store.put("runs", job)
      this.store.append(job, event, data)
    })
    this.launch(job)
    return job.id
  }

  private launch(job: Job) {
    const plan = job.graph ? validate(job.graph) : undefined
    job.state = "running"
    this.save(job, "status", { state: "running" })
    this.jobs.set(job.id, { job, plan, running: new Map() })
    queueMicrotask(() => this.schedule())
  }

  control(id: string, action: Action, key?: string) {
    const running = this.jobs.get(id)
    const job = running?.job ?? this.store.get("runs", id)
    const { state } = job
    check(!this.closing && actions.includes(action), "지원하지 않는 실행 요청입니다.")
    let launch = false
    if (action === "pause") {
      check(state === "running", "진행 중인 작업만 정지할 수 있습니다.")
      job.state = "pausing"
    } else if (action === "cancel") {
      check(active.has(state) || ["paused", "waiting", "failed"].includes(state), "취소할 실행이 없습니다.")
      if (running) {
        job.state = "cancelling"
        for (const controller of running.running.values())
          controller.abort(new Stop("cancelled", "실행 중지"))
      } else {
        cancelRemaining(job)
        job.state = "cancelled"
      }
    } else if (action === "resume") {
      check(["paused", "waiting"].includes(state), "대기 중인 실행만 재개할 수 있습니다.")
      this.checkSession(job)
      for (const step of Object.values(job.steps)) {
        if (step.state !== "waiting" && step.state !== "paused") continue
        if (step.state === "waiting") this.renew(step)
        step.state = "pending"
      }
      launch = true
    } else {
      check(key && Object.hasOwn(job.steps, key), "노드를 선택하세요.")
      const step = job.steps[key]
      if (action === "retry" || action === "confirm_complete" || action === "confirm_retry") {
        check(
          !running &&
            state !== "cancelled" &&
            (action === "retry" ? ["waiting", "failed"].includes(step.state) : step.state === "uncertain"),
          "재시도할 노드 상태를 확인하세요.",
        )
        if (action === "confirm_complete") {
          const effect = step.effect
          check(effect?.outputs, "에이전트 파일을 검토한 후 재시도를 선택하세요.")
          const resource = Object.values(job.resources).find((r) => r.id === effect.resource)
          check(
            resource && readFile(resource, effect.path, true) === effect.outputs.text,
            "예상한 쓰기 결과와 다릅니다.",
          )
          step.state = "complete"
          step.outputs = effect.outputs
        } else {
          if (step.state === "waiting") this.renew(step)
          step.state = "pending"
        }
        step.effect = null
        job.state = Object.values(job.steps).some((item) => item.state === "uncertain")
          ? "attention"
          : "paused"
      } else {
        check(["running", "paused", "waiting", "failed"].includes(state), "노드 상태를 변경할 수 없습니다.")
        if (action === "resume_node") {
          check(step.state === "paused", "일시정지한 노드만 재개할 수 있습니다.")
          this.checkSession(job)
          step.state = "pending"
          launch = !running
        } else {
          check(
            cancellable.has(step.state) &&
              (action === "cancel_node" || ["running", "pending"].includes(step.state)),
            "현재 노드에 적용할 수 없습니다.",
          )
          const desired = action === "pause_node" ? "paused" : "cancelled"
          const controller = running?.running.get(key)
          if (controller) {
            step.request = desired
            controller.abort(new Stop(desired, "노드 실행 중단"))
          } else {
            step.state = desired
            if (!running && desired === "cancelled") {
              this.checkSession(job)
              launch = true
            }
          }
        }
      }
    }
    this.save(job, "status", { state: job.state, message: action, node: key })
    if (launch) this.launch(job)
    else if (running) this.schedule()
    return job.state
  }

  private renew(step: ExecutionStep) {
    step.cursor.groups = []
    step.cursor.resume_count = (step.cursor.resume_count ?? 0) + 1
  }

  private ready({ job, plan }: Scheduled, key: string): "ready" | "wait" | "skip" {
    if (!plan) return "ready"
    const parent = plan.delegates[key]
    if (parent) {
      const state = job.steps[parent].state
      if (state === "delegated") return "ready"
      return settled.has(state) ? "skip" : "wait"
    }
    const links = plan.incoming[key]
    if (links.some((edge) => !settled.has(job.steps[edge.from].state))) return "wait"
    if (
      !links.length ||
      links.some(({ from, when }) => {
        const step = job.steps[from]
        return step.state === "complete" && (when === "always" || step.outputs.passed === (when === "pass"))
      })
    )
      return "ready"
    return "skip"
  }

  private settleDelegation(job: Job, key: string, child: string) {
    const step = job.steps[key]
    const result = job.steps[child]
    if (!settled.has(result.state)) return
    if (result.state === "complete") {
      step.outputs.text = `${step.outputs.text}\n${result.outputs.text}`
      step.state = "complete"
    } else step.state = "cancelled"
    step.attempts.at(-1)!.state = step.state
    this.save(job, "result", { node: key, state: step.state, ...step.outputs })
  }

  private schedule() {
    for (const task of this.jobs.values()) {
      const { job, plan, running } = task
      if (job.state === "running") {
        // A delegated child is visited in the same pass as its parent. Neither
        // a waiting parent nor a blocked writer occupies an execution slot.
        for (const key of plan?.order ?? ["message"]) {
          const child = plan?.byId[key].delegate
          if (child && job.steps[key].state === "delegated") this.settleDelegation(job, key, child)
          this.dispatch(task, key)
          if (child) this.dispatch(task, child)
        }
      }
      if (running.size) continue
      const states = Object.values(job.steps).map((step) => step.state)
      if (states.includes("uncertain")) job.state = "attention"
      else if (job.state === "cancelling") {
        cancelRemaining(job)
        job.state = "cancelled"
      } else if (job.state === "pausing") job.state = "paused"
      else if (states.every((s) => settled.has(s)))
        job.state = states.includes("cancelled") ? "cancelled" : "complete"
      else if (
        this.busy.size &&
        Object.keys(job.steps).some(
          (key) => job.steps[key].state === "pending" && this.ready(task, key) === "ready",
        )
      )
        continue
      else if (states.includes("failed")) job.state = "failed"
      else if (states.includes("waiting")) job.state = "waiting"
      else job.state = "paused"
      this.jobs.delete(job.id)
      this.save(job, "status", { state: job.state })
    }
  }

  private dispatch(task: Scheduled, key: string) {
    const { job, plan, running } = task
    const step = job.steps[key]
    if (step.state !== "pending" || running.has(key)) return
    const ready = this.ready(task, key)
    if (ready === "wait") return
    if (ready === "skip") {
      step.state = "skipped"
      this.save(job, "node", { node: key, state: step.state })
      return
    }
    if (this.busy.size >= this.slots) return
    const node = plan?.byId[key]
    const settings = job.node_profiles?.[key] ?? job.profiles
    const profiles = node?.profile ? [node.profile] : settings.order
    let writer: string | undefined
    if (node?.type === "write" || node?.type === "save") writer = job.resources[node.resource!].root
    if ((!node || node.type === "agent") && profiles.some((id) => id === "mock-a" || id === "mock-b")) {
      writer = job.resources[node ? "$session" : "session"].root
    }
    if (writer && this.writers.has(writer)) return
    if (writer) this.writers.add(writer)
    const controller = new AbortController()
    running.set(key, controller)
    const promise = this.execute(task, key, controller.signal).finally(() => {
      if (writer) this.writers.delete(writer)
      running.delete(key)
      this.busy.delete(promise)
      this.schedule()
    })
    this.busy.add(promise)
  }

  private async execute(task: Scheduled, key: string, signal: AbortSignal) {
    const { job, plan } = task
    const step = job.steps[key]
    const attempt = { id: uid(), state: "running" }
    step.attempts.push(attempt)
    step.state = "running"
    const node = plan?.byId[key]
    this.save(job, "tool", { node: key, attempt: attempt.id, operation: node?.type ?? "chat" })
    try {
      await yieldTurn()
      signal.throwIfAborted()
      const values = { ...node?.params }
      for (const binding of job.graph?.bindings ?? []) {
        if (binding.to !== key) continue
        const source = binding.from === "$input" ? job.inputs! : job.steps[binding.from].outputs
        if (Object.hasOwn(source, binding.out)) values[binding.in] = source[binding.out]
        else check(Object.hasOwn(values, binding.in), "입력값을 제공할 노드가 취소되었습니다.")
      }
      const resource = node?.resource && job.resources[node.resource]
      const file = String(values.path)
      if (job.subscription) {
        check(!node && this.direct, "구독 프로필을 사용할 수 없습니다.")
        step.outputs = {
          text: await this.direct(
            job,
            signal,
            () => this.save(job),
            (kind, body) => this.store.append(job, kind, { node: key, ...body }),
          ),
        }
      } else
        switch (node?.type) {
          case "read":
            check(resource, "폴더가 연결되지 않았습니다.")
            step.outputs = { text: readFile(resource, file)! }
            break
          case "write":
          case "save":
            check(resource, "폴더가 연결되지 않았습니다.")
            this.write(job, key, resource, file, String(values.text), values)
            step.outputs = values
            break
          case "test": {
            const passed = String(values.text).includes(String(values.contains))
            step.outputs = {
              passed,
              summary: passed ? "PASS: 예상한 문자열을 찾았습니다." : "FAIL: 예상한 문자열이 없습니다.",
            }
            this.store.append(job, "test", { node: key, ...step.outputs })
            break
          }
          case "condition":
            step.outputs = { passed: values.value }
            break
          case "join":
          case "parallel":
            step.outputs = { done: true }
            break
          default: {
            const folder = job.resources[node ? "$session" : "session"]
            const settings = job.node_profiles?.[key] ?? job.profiles
            const previous =
              job.previous ?? this.store.history(job.session, "user").map((e) => String(e.text))
            const assistant = this.store
              .history(job.session, "result")
              .filter((e) => e.node === "message")
              .map((e) => String(e.text))
            step.outputs = await runAgent({
              goal: clean(job.prompt ?? String(values.prompt)),
              previous,
              assistant,
              tests: this.store.history(job.session, "test"),
              settings: node?.profile ? { ...settings, order: [node.profile] } : settings,
              resource: folder,
              files: job.files,
              cursor: step.cursor,
              signal,
              save: () => this.save(job),
              event: (kind, body) => this.store.append(job, kind, { node: key, ...body }),
              write: (name, text) => {
                check(job.files.includes(name), "승인 범위 밖의 파일입니다.")
                this.write(job, key, folder, name, text, null)
              },
            })
          }
        }
      step.state = node?.delegate ? "delegated" : "complete"
      step.effect = null
      attempt.state = step.state
      this.save(job, "result", { node: key, state: step.state, ...step.outputs })
    } catch (err) {
      delete step.request
      const status = err instanceof Stop ? err.state : "failure"
      attempt.state = status
      step.state = step.effect
        ? "uncertain"
        : ["waiting", "paused", "cancelled"].includes(status)
          ? status
          : "failed"
      this.save(job, "node", { node: key, state: status, message: errorText(err), attempt: attempt.id })
    }
  }

  private write(job: Job, key: string, resource: Folder, file: string, text: string, outputs: Values | null) {
    check(resource.write, "읽기 전용 폴더입니다.")
    const before = readFile(resource, file, true)
    if (before === clean(text)) return
    const step = job.steps[key]
    const patch = diff(file, before, text)
    step.effect = { change: patch, resource: resource.id, path: file, outputs }
    this.save(job, "write_start", { node: key, path: file, attempt: step.attempts.at(-1)!.id })
    writeFile(resource, file, text)
    if (outputs === null) {
      step.cursor.changes ??= []
      step.cursor.changes.push(patch)
      step.effect = null
    }
    this.save(job, "file", { node: key, ...patch })
  }

  async close() {
    this.closing = true
    for (const { job, running } of this.jobs.values()) {
      if (job.state === "running") job.state = "pausing"
      for (const controller of running.values()) controller.abort(new Stop("paused", "앱 종료"))
    }
    this.schedule()
    await Promise.allSettled([...this.busy])
  }
}

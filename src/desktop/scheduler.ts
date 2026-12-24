import type { Runtime } from "../core/runtime.ts"
import { uid } from "../core/store.ts"
import type { ScheduleTask } from "../shared/features.ts"
import { check, clean, redact } from "../shared/safety.ts"

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  for (const part of field.split(",")) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [rangePart, stepPart] = trimmed.split("/")
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) return false
    if (rangePart === "*") {
      if ((value - min) % step === 0) return true
      continue
    }
    const [startStr, endStr] = rangePart.split("-")
    const start = Number(startStr)
    const end = endStr !== undefined ? Number(endStr) : start
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      return false
    }
    if (value >= start && value <= end && (value - start) % step === 0) return true
  }
  return false
}

export function validateCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ]
  return parts.every((field, idx) => {
    const [min, max] = ranges[idx]
    if (!/^[0-9*,/-]+$/.test(field)) return false
    for (let v = min; v <= max; v++) {
      if (matchCronField(field, v, min, max)) return true
    }
    return false
  })
}

export function computeNextRun(task: Pick<ScheduleTask, "kind" | "intervalMinutes" | "cron" | "fireAt">, nowSec: number): number | undefined {
  if (task.kind === "one_off") {
    return typeof task.fireAt === "number" && task.fireAt > nowSec ? task.fireAt : undefined
  }
  if (task.kind === "interval") {
    const mins = Math.max(1, Math.min(10_080, Number(task.intervalMinutes) || 60))
    return nowSec + mins * 60
  }
  if (task.kind === "cron" && task.cron && validateCron(task.cron)) {
    const parts = task.cron.trim().split(/\s+/)
    // Scan up to 14 days minute-by-minute from next minute boundary.
    const start = Math.floor(nowSec / 60) * 60 + 60
    const limit = start + 14 * 24 * 60 * 60
    for (let ts = start; ts <= limit; ts += 60) {
      const d = new Date(ts * 1000)
      if (
        matchCronField(parts[0], d.getMinutes(), 0, 59) &&
        matchCronField(parts[1], d.getHours(), 0, 23) &&
        matchCronField(parts[2], d.getDate(), 1, 31) &&
        matchCronField(parts[3], d.getMonth() + 1, 1, 12) &&
        matchCronField(parts[4], d.getDay(), 0, 6)
      ) {
        return ts
      }
    }
  }
  return undefined
}

export class SchedulerManager {
  private runtime: Runtime
  private timer?: ReturnType<typeof setInterval>
  private onNotify?: (title: string, body: string, kind: "schedule") => void

  constructor(
    runtime: Runtime,
    onNotify?: (title: string, body: string, kind: "schedule") => void,
  ) {
    this.runtime = runtime
    this.onNotify = onNotify
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, 30_000)
    this.timer.unref?.()
  }

  close() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  list(): ScheduleTask[] {
    return this.runtime.store.list("schedules").sort((a, b) => b.createdAt - a.createdAt)
  }

  save(input: Omit<ScheduleTask, "id" | "createdAt"> & { id?: string }): ScheduleTask {
    const name = clean(String(input.name || "").trim()).slice(0, 60)
    const prompt = clean(redact(String(input.prompt || "").trim()))
    check(name.length > 0, "예약 작업 이름을 입력하세요.")
    check(prompt.length > 0 && prompt.length <= 8000, "실행할 프롬프트를 입력하세요.")
    const resource = this.runtime.store.get("resources", input.resourceId || "demo")
    check(["interval", "cron", "one_off"].includes(input.kind), "지원하지 않는 예약 유형입니다.")

    const nowSec = Math.floor(Date.now() / 1000)
    if (input.kind === "cron") {
      check(input.cron && validateCron(input.cron), "올바른 5필드 Cron 표현식을 입력하세요 (예: 0 9 * * 1-5).")
    }
    if (input.kind === "interval") {
      const mins = Number(input.intervalMinutes)
      check(Number.isFinite(mins) && mins >= 1 && mins <= 10_080, "반복 간격은 1분~7일(10080분) 사이로 입력하세요.")
    }
    if (input.kind === "one_off") {
      check(typeof input.fireAt === "number" && input.fireAt > nowSec - 60, "예약 시각을 확인하세요.")
    }

    const existing = input.id ? this.runtime.store.find("schedules", input.id) : undefined
    const enabled = input.enabled !== false
    const task: ScheduleTask = {
      id: existing?.id ?? uid(),
      name,
      prompt,
      resourceId: resource.id,
      provider: input.provider ?? "auto",
      kind: input.kind,
      intervalMinutes: input.kind === "interval" ? Math.round(Number(input.intervalMinutes)) : undefined,
      cron: input.kind === "cron" ? input.cron?.trim() : undefined,
      fireAt: input.kind === "one_off" ? Math.floor(Number(input.fireAt)) : undefined,
      enabled,
      lastRunAt: existing?.lastRunAt,
      lastStatus: existing?.lastStatus,
      lastSessionId: existing?.lastSessionId,
      lastSummary: existing?.lastSummary,
      nextRunAt: enabled ? computeNextRun(input, nowSec) : undefined,
      createdAt: existing?.createdAt ?? nowSec,
    }
    this.runtime.store.put("schedules", task)
    return task
  }

  delete(id: string): boolean {
    this.runtime.store.remove("schedules", id)
    return true
  }

  runNow(id: string): { sessionId: string; runId: string } {
    const task = this.runtime.store.get("schedules", id)
    const nowSec = Math.floor(Date.now() / 1000)
    const resource = this.runtime.store.find("resources", task.resourceId) ?? this.runtime.store.get("resources", "demo")
    const session = this.runtime.new_session()
    const accounts = this.runtime.store.list("accounts")
    const failover = this.runtime.failoverConfig()

    let routing: Partial<typeof session> = {
      autoSwitch: undefined,
      direct: undefined,
      cloudAccount: undefined,
    }
    if (task.provider && task.provider !== "auto") {
      const targetAcc = accounts.find((a) => a.provider === task.provider)
      if (targetAcc) {
        routing = { direct: true, cloudAccount: targetAcc.id, autoSwitch: undefined }
      }
    } else if (failover.order.length > 0 && !this.runtime.remote) {
      routing = { autoSwitch: true, direct: undefined, cloudAccount: undefined }
    }

    const updatedSession = {
      ...session,
      name: clean(`[예약] ${task.name}`).slice(0, 56),
      resource: resource.id,
      files: [],
      ...routing,
    }
    this.runtime.store.put("sessions", updatedSession)
    const runId = this.runtime.send(updatedSession.id, task.prompt)

    const nextTask: ScheduleTask = {
      ...task,
      lastRunAt: nowSec,
      lastStatus: "running",
      lastSessionId: updatedSession.id,
      enabled: task.kind === "one_off" ? false : task.enabled,
      nextRunAt: task.kind === "one_off" || !task.enabled ? undefined : computeNextRun(task, nowSec),
    }
    this.runtime.store.put("schedules", nextTask)
    this.onNotify?.("Agentrick · 예약 작업 실행", `"${task.name}" 예약 작업이 시작되었습니다.`, "schedule")
    return { sessionId: updatedSession.id, runId }
  }

  tick(nowSec = Math.floor(Date.now() / 1000)): string[] {
    const triggered: string[] = []
    for (const task of this.list()) {
      // Refresh status if a previously started scheduled run finished.
      if (task.lastStatus === "running" && task.lastSessionId) {
        const lastRun = this.runtime.store.runs(task.lastSessionId)[0]
        if (lastRun && (lastRun.state === "complete" || lastRun.state === "failed" || lastRun.state === "cancelled")) {
          const nextStatus = lastRun.state === "complete" ? "complete" : "failed"
          this.runtime.store.put("schedules", {
            ...task,
            lastStatus: nextStatus,
            lastSummary: nextStatus === "complete" ? "정상 완료" : `종료 (${lastRun.state})`,
          })
          this.onNotify?.(
            "Agentrick · 예약 작업 완료",
            `"${task.name}" 작업이 ${nextStatus === "complete" ? "완료" : "종료"}되었습니다.`,
            "schedule",
          )
        }
      }
      if (!task.enabled || typeof task.nextRunAt !== "number" || task.nextRunAt > nowSec) continue
      try {
        this.runNow(task.id)
        triggered.push(task.id)
      } catch {
        this.runtime.store.put("schedules", {
          ...task,
          lastRunAt: nowSec,
          lastStatus: "failed",
          lastSummary: "실행 오류",
          nextRunAt: task.kind === "one_off" ? undefined : computeNextRun(task, nowSec),
        })
      }
    }
    return triggered
  }
}

import { writeFileSync } from "node:fs"
import path from "node:path"
import type { Runtime } from "../core/runtime.ts"
import { uid } from "../core/store.ts"
import {
  DEFAULT_ASSISTANT_CONFIG,
  EXTERNAL_AGENTS,
  isExternalAgentId,
  type ApprovalLevel,
  type AssistantConfig,
  type AssistantOverview,
  type CalendarEvent,
  type DailyBriefing,
  type DelegationChannel,
  type DelegationItem,
  type DelegationPayload,
  type ExternalAgentId,
  type IntentCategory,
  type PersonalFact,
  type PersonalFactCategory,
  type TriageProposal,
} from "../shared/assistant.ts"
import type { ScheduleTask } from "../shared/features.ts"
import { check, clean, redact } from "../shared/safety.ts"
import { sendWebhookNotification } from "./remote_server.ts"
import type { SchedulerManager } from "./scheduler.ts"
import { classifyAndExtract, containsSensitiveSecret, parseNaturalDateTime } from "./triage.ts"

export interface AssistantHostHooks {
  onNotify?: (title: string, body: string) => void
  copy?: (text: string) => void
  openExternal?: (url: string) => Promise<void>
  openPath?: (filePath: string) => Promise<void>
  scheduler?: SchedulerManager
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]"
}

export function validateEndpointUrl(raw: string, allowLoopbackHttp = true): URL {
  const trimmed = String(raw || "").trim()
  check(trimmed.length > 0 && trimmed.length <= 2048, "유효한 URL을 입력하세요.")
  const url = new URL(trimmed)
  check(!url.username && !url.password, "URL에 비밀번호나 인증 정보를 포함할 수 없습니다.")
  const okProto =
    url.protocol === "https:" || (allowLoopbackHttp && url.protocol === "http:" && isLoopbackHost(url.hostname))
  check(okProto, "HTTPS 주소 또는 로컬호스트(127.0.0.1/localhost) 주소만 허용됩니다.")
  return url
}

function formatKoDateTime(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function escapeIcsText(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("\r\n", "\\n")
    .replaceAll("\n", "\\n")
    .replaceAll(",", "\\,")
    .replaceAll(";", "\\;")
}

function formatIcsUtc(epochSec: number): string {
  const d = new Date(epochSec * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  )
}

export class AssistantManager {
  private runtime: Runtime
  private hooks: AssistantHostHooks
  private timer?: ReturnType<typeof setInterval>

  constructor(runtime: Runtime, hooks: AssistantHostHooks = {}) {
    this.runtime = runtime
    this.hooks = hooks
  }

  attachScheduler(scheduler: SchedulerManager) {
    this.hooks.scheduler = scheduler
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

  private notify(title: string, body: string) {
    try {
      this.hooks.onNotify?.(title, body)
    } catch {
      // Never fail execution due to desktop notification issues.
    }
    const wh = this.runtime.failoverConfig().webhook
    if (wh?.enabled) {
      void sendWebhookNotification(wh, title, body).catch(() => {})
    }
  }

  // ── Configuration ────────────────────────────────────────────────────────

  getConfig(): AssistantConfig {
    const saved = this.runtime.store.find("assistant_config", "default")
    if (!saved) return { ...DEFAULT_ASSISTANT_CONFIG }
    return {
      ...DEFAULT_ASSISTANT_CONFIG,
      ...saved,
      agentEmails: { ...(saved.agentEmails ?? {}) },
      agentWebhooks: { ...(saved.agentWebhooks ?? {}) },
    }
  }

  saveConfig(patch: Partial<AssistantConfig>): AssistantConfig {
    const prev = this.getConfig()
    const approvalPolicy = patch.approvalPolicy ?? prev.approvalPolicy
    check(
      ["smart_two_step", "max_auto", "manual_first"].includes(approvalPolicy),
      "지원하지 않는 승인 정책입니다.",
    )
    const defaultKoreanPublicAgent = patch.defaultKoreanPublicAgent ?? prev.defaultKoreanPublicAgent
    check(
      ["adot_all", "toktok_baksa", "ieum_cube"].includes(defaultKoreanPublicAgent),
      "모두의 AI 기본 서비스를 확인하세요.",
    )
    const openClawUrl =
      patch.openClawUrl !== undefined ? String(patch.openClawUrl || "").trim() : (prev.openClawUrl ?? "")
    if (openClawUrl) validateEndpointUrl(openClawUrl, true)

    const emailRelayUrl =
      patch.emailRelayUrl !== undefined ? String(patch.emailRelayUrl || "").trim() : (prev.emailRelayUrl ?? "")
    if (emailRelayUrl) validateEndpointUrl(emailRelayUrl, true)

    const agentWebhooks: Partial<Record<ExternalAgentId, string>> = {}
    const rawHooks = patch.agentWebhooks ?? prev.agentWebhooks ?? {}
    for (const [k, v] of Object.entries(rawHooks)) {
      if (!isExternalAgentId(k)) continue
      const trimmed = String(v || "").trim()
      if (!trimmed) continue
      validateEndpointUrl(trimmed, true)
      agentWebhooks[k] = trimmed
    }

    const agentEmails: Partial<Record<ExternalAgentId, string>> = {}
    const rawEmails = patch.agentEmails ?? prev.agentEmails ?? {}
    for (const [k, v] of Object.entries(rawEmails)) {
      if (!isExternalAgentId(k)) continue
      const trimmed = String(v || "").trim()
      if (!trimmed) continue
      check(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(trimmed), `${EXTERNAL_AGENTS[k].name} 이메일 주소를 확인하세요.`)
      agentEmails[k] = trimmed
    }

    const followUpHours = Math.max(1, Math.min(168, Math.round(Number(patch.followUpHours ?? prev.followUpHours) || 12)))
    const briefingHour = Math.max(0, Math.min(23, Math.round(Number(patch.briefingHour ?? prev.briefingHour) ?? 9)))
    const briefingMinute = Math.max(0, Math.min(59, Math.round(Number(patch.briefingMinute ?? prev.briefingMinute) ?? 0)))

    const next: AssistantConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
      autoTriage: patch.autoTriage !== undefined ? Boolean(patch.autoTriage) : prev.autoTriage,
      autoExtractMemory:
        patch.autoExtractMemory !== undefined ? Boolean(patch.autoExtractMemory) : prev.autoExtractMemory,
      autoChainAfterAi:
        patch.autoChainAfterAi !== undefined ? Boolean(patch.autoChainAfterAi) : prev.autoChainAfterAi,
      approvalPolicy,
      defaultKoreanPublicAgent,
      openClawUrl: openClawUrl || undefined,
      openClawToken:
        patch.openClawToken !== undefined
          ? String(patch.openClawToken || "").trim() || undefined
          : prev.openClawToken,
      emailRelayUrl: emailRelayUrl || undefined,
      emailDefaultFrom:
        patch.emailDefaultFrom !== undefined
          ? clean(String(patch.emailDefaultFrom || "").trim()).slice(0, 120) || undefined
          : prev.emailDefaultFrom,
      agentEmails,
      agentWebhooks,
      followUpHours,
      briefingHour,
      briefingMinute,
    }
    this.runtime.store.put("assistant_config", { id: "default", ...next })
    return next
  }

  // ── 0-Token Auto-Triage & Ambient Extraction ─────────────────────────────

  previewTriage(prompt: string, nowMs = Date.now()): TriageProposal {
    return classifyAndExtract(prompt, this.getConfig(), nowMs)
  }

  async triagePrompt(
    sessionId: string,
    prompt: string,
    runId?: string,
    nowMs = Date.now(),
  ): Promise<{ proposal: TriageProposal; createdDelegations: DelegationItem[]; savedFacts: PersonalFact[] } | null> {
    const config = this.getConfig()
    if (!config.enabled || !config.autoTriage) return null
    const proposal = classifyAndExtract(prompt, config, nowMs, sessionId)
    const savedFacts: PersonalFact[] = []

    if (config.autoExtractMemory && proposal.facts.length > 0) {
      const existing = this.listFacts()
      for (const f of proposal.facts) {
        const dup = existing.some(
          (e) =>
            e.category === f.category &&
            e.key.toLowerCase() === f.key.toLowerCase() &&
            e.value.toLowerCase() === f.value.toLowerCase(),
        )
        if (dup) continue
        try {
          savedFacts.push(
            this.saveFact({
              category: f.category,
              key: f.key,
              value: f.value,
              sourceSessionId: sessionId,
            }),
          )
        } catch {
          // Skip facts rejected by sensitive-data guard.
        }
      }
    }

    const createdDelegations: DelegationItem[] = []
    for (const draft of proposal.delegations) {
      const created = this.createDelegation({
        title: draft.title,
        instruction: draft.instruction,
        category: draft.category,
        targetAgent: draft.targetAgent,
        channel: draft.channel,
        approvalLevel: draft.approvalLevel,
        payload: draft.payload,
        sessionId,
        runId: draft.payload?.chainAfterAi ? runId : undefined,
      })
      if (
        config.approvalPolicy === "max_auto" &&
        created.approvalLevel !== "L3_handoff" &&
        !created.payload?.chainAfterAi
      ) {
        const dispatched = await this.approveDelegation(created.id).catch(() => created)
        createdDelegations.push(dispatched)
      } else {
        createdDelegations.push(created)
      }
    }

    const stampRun = runId || "triage-" + uid().slice(0, 8)
    // L1 Read-only Calendar/Briefing query -> immediate 0-token inline digest card!
    if (proposal.isCalendarReadOnly && config.approvalPolicy !== "manual_first") {
      const briefing = this.buildBriefing(nowMs)
      this.runtime.store.append({ id: stampRun, session: sessionId }, "assistant_digest", {
        headline: briefing.headline,
        summaryText: briefing.summaryText,
        todayCount: briefing.todayEvents.length,
        upcomingCount: briefing.upcomingEvents.length,
        pendingCount: briefing.pendingApprovals.length,
      })
    }

    if (createdDelegations.length > 0 || savedFacts.length > 0) {
      this.runtime.store.append({ id: stampRun, session: sessionId }, "assistant_triage", {
        summary: proposal.summary,
        categories: proposal.categories,
        delegationIds: createdDelegations.map((d) => d.id),
        delegations: createdDelegations.map((d) => ({
          id: d.id,
          title: d.title,
          category: d.category,
          targetAgent: d.targetAgent,
          channel: d.channel,
          approvalLevel: d.approvalLevel,
          status: d.status,
          chainAfterAi: !!d.payload?.chainAfterAi,
          scheduledAt: d.payload?.scheduledAt,
          emailTo: d.payload?.emailTo,
        })),
        savedFactCount: savedFacts.length,
      })
    }

    return { proposal, createdDelegations, savedFacts }
  }

  async onAiTurnComplete(
    sessionId: string,
    runId: string,
    prompt: string,
    responseText: string,
  ): Promise<DelegationItem[]> {
    const config = this.getConfig()
    if (!config.enabled) return []
    const cleanReply = clean(redact(responseText || "").replace(/\s+/g, " ").trim())

    // 1. 0-token concise summary stored locally in Personal Vault
    if (config.autoExtractMemory && cleanReply.length >= 24 && !containsSensitiveSecret(cleanReply)) {
      const title = clean(prompt.replace(/\s+/g, " ").trim()).slice(0, 46) || "AI 작업 요약"
      const snippet = cleanReply.slice(0, 220)
      try {
        this.saveFact({
          category: "summary",
          key: title,
          value: snippet,
          sourceSessionId: sessionId,
        })
      } catch {
        // Ignore if redaction guard rejects.
      }
    }

    // 2. AI Work -> 24/7 Agent Auto-Chaining
    const chained = this.listDelegations().filter(
      (d) =>
        d.runId === runId &&
        d.payload?.chainAfterAi &&
        (d.status === "pending_approval" || d.status === "queued"),
    )
    const updated: DelegationItem[] = []
    for (const item of chained) {
      const hydratedInstruction =
        `[AI 작업 결과 요약]\n${cleanReply.slice(0, 1400)}\n\n[원래 요청]\n${item.instruction}`
      const next: DelegationItem = {
        ...item,
        instruction: hydratedInstruction,
        dispatchNote: "AI 작업 결과를 자동으로 정리해 위임 초안을 완성했습니다.",
        updatedAt: Math.floor(Date.now() / 1000),
      }
      this.runtime.store.put("delegations", next)
      if (config.approvalPolicy === "max_auto" && next.approvalLevel !== "L3_handoff") {
        updated.push(await this.approveDelegation(next.id).catch(() => next))
      } else {
        updated.push(next)
        this.notify(
          "Agentrick · 24시간 연동 준비 완료",
          `"${next.title}" 초안이 AI 결과를 반영해 준비되었습니다. 승인함에서 1클릭 실행하세요.`,
        )
      }
    }
    return updated
  }

  // ── Delegations & Smart 2-Step Approval ──────────────────────────────────

  listDelegations(): DelegationItem[] {
    return this.runtime.store.list("delegations").sort((a, b) => b.updatedAt - a.updatedAt)
  }

  createDelegation(input: {
    title: string
    instruction: string
    category: IntentCategory
    targetAgent?: ExternalAgentId
    channel?: DelegationChannel
    approvalLevel?: ApprovalLevel
    payload?: DelegationPayload
    sessionId?: string
    runId?: string
  }): DelegationItem {
    const title = clean(redact(String(input.title || "").trim())).slice(0, 80)
    const instruction = clean(redact(String(input.instruction || "").trim())).slice(0, 4000)
    check(title.length > 0 && instruction.length > 0, "위임 작업 제목과 내용을 입력하세요.")
    if (input.targetAgent) check(isExternalAgentId(input.targetAgent), "지원하지 않는 외부 AI 에이전트입니다.")
    const nowSec = Math.floor(Date.now() / 1000)
    const channel: DelegationChannel =
      input.channel ?? (input.targetAgent ? EXTERNAL_AGENTS[input.targetAgent].channel : "mcp_hub")
    const approvalLevel: ApprovalLevel = input.approvalLevel ?? "L2_approve"
    const item: DelegationItem = {
      id: uid(),
      sessionId: input.sessionId,
      runId: input.runId,
      title,
      instruction,
      category: input.category,
      targetAgent: input.targetAgent,
      channel,
      approvalLevel,
      status: "pending_approval",
      payload: input.payload,
      createdAt: nowSec,
      updatedAt: nowSec,
    }
    this.runtime.store.put("delegations", item)
    return item
  }

  async approveDelegation(id: string): Promise<DelegationItem> {
    const item = this.runtime.store.get("delegations", id)
    check(
      item.status === "pending_approval" || item.status === "failed" || item.status === "queued",
      "승인 또는 실행할 수 없는 상태입니다.",
    )
    const config = this.getConfig()
    const nowSec = Math.floor(Date.now() / 1000)

    // 1. Built-in Calendar Registration
    if (item.channel === "calendar") {
      const startAt = item.payload?.scheduledAt ?? parseNaturalDateTime(item.instruction)?.timestamp ?? nowSec + 3600
      const ev = this.saveEvent({
        title: item.title.replace(/^일정\s*등록:\s*/, "").trim() || item.title,
        startAt,
        location: item.payload?.location,
        notes: item.instruction,
        reminderMinutes: 10,
        source: "auto_chat",
        sessionId: item.sessionId,
      })
      const done: DelegationItem = {
        ...item,
        status: "completed",
        resultSummary: `캘린더 등록 완료 · ${formatKoDateTime(ev.startAt)} (10분 전 알림 예약됨)`,
        dispatchNote: `일정 ID: ${ev.id}`,
        updatedAt: nowSec,
      }
      this.runtime.store.put("delegations", done)
      this.notify("Agentrick · 일정 등록 완료", `${ev.title} (${formatKoDateTime(ev.startAt)})`)
      return done
    }

    // 2. OpenClaw Direct Gateway Execution
    if (item.channel === "openclaw") {
      const gatewayUrl = config.openClawUrl?.trim()
      if (!gatewayUrl) {
        const queued: DelegationItem = {
          ...item,
          status: "queued",
          dispatchNote: "OpenClaw Gateway URL이 비어 있어 대기열에 보관했습니다. 24시 비서 설정에서 URL을 입력하세요.",
          updatedAt: nowSec,
        }
        this.runtime.store.put("delegations", queued)
        return queued
      }
      const endpoint = new URL("/v1/chat/completions", validateEndpointUrl(gatewayUrl, true))
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (config.openClawToken) headers.Authorization = `Bearer ${config.openClawToken}`
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: "openclaw",
            messages: [
              {
                role: "system",
                content:
                  "You are executing a user-approved 24/7 personal task delegated from Agentrick. Reply concisely in Korean with actions taken and next steps.",
              },
              { role: "user", content: item.instruction },
            ],
          }),
          signal: AbortSignal.timeout(25_000),
        })
        if (!res.ok) {
          throw new Error(`OpenClaw 응답 오류 (HTTP ${res.status})`)
        }
        const json = (await res.json()) as {
          choices?: { message?: { content?: string } }[]
          output_text?: string
        }
        const reply =
          json.choices?.[0]?.message?.content?.trim() ||
          json.output_text?.trim() ||
          "OpenClaw에서 작업을 접수했습니다."
        const done: DelegationItem = {
          ...item,
          status: "completed",
          resultSummary: clean(redact(reply)).slice(0, 1500),
          dispatchNote: `OpenClaw Gateway (${endpoint.origin}) 실행 완료`,
          updatedAt: Math.floor(Date.now() / 1000),
        }
        this.runtime.store.put("delegations", done)
        this.notify("Agentrick · OpenClaw 작업 완료", `${done.title}`)
        return done
      } catch (err) {
        const failed: DelegationItem = {
          ...item,
          status: "failed",
          dispatchNote: redact(err instanceof Error ? err.message : String(err)).slice(0, 300),
          updatedAt: Math.floor(Date.now() / 1000),
        }
        this.runtime.store.put("delegations", failed)
        return failed
      }
    }

    // 3. Reverse MCP Hub Queue (OpenAI dots / Claude Duet / Grok Bot / Copilot Autopilot)
    if (item.channel === "mcp_hub") {
      const agentLabel = item.targetAgent ? EXTERNAL_AGENTS[item.targetAgent].name : "외부 MCP 에이전트"
      const queued: DelegationItem = {
        ...item,
        status: "queued",
        dispatchNote: `역방향 MCP 허브(/mcp) 대기열에 등록됨 · ${agentLabel}가 가져가서 처리 후 결과를 보고합니다.`,
        updatedAt: nowSec,
      }
      this.runtime.store.put("delegations", queued)
      this.hooks.copy?.(item.instruction)
      return queued
    }

    // 4. Outbound Webhook (per-agent or global)
    if (item.channel === "webhook") {
      const targetHook = item.targetAgent ? config.agentWebhooks?.[item.targetAgent] : undefined
      if (targetHook) {
        const url = validateEndpointUrl(targetHook, true)
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            taskId: item.id,
            title: item.title,
            instruction: item.instruction,
            category: item.category,
            targetAgent: item.targetAgent,
            payload: item.payload,
          }),
          signal: AbortSignal.timeout(10_000),
        })
        if (!res.ok) {
          const failed: DelegationItem = {
            ...item,
            status: "failed",
            dispatchNote: `Webhook 응답 오류 (HTTP ${res.status})`,
            updatedAt: Math.floor(Date.now() / 1000),
          }
          this.runtime.store.put("delegations", failed)
          return failed
        }
        const queued: DelegationItem = {
          ...item,
          status: "in_progress",
          dispatchNote: `Webhook(${url.hostname})으로 작업을 전달했습니다.`,
          updatedAt: Math.floor(Date.now() / 1000),
        }
        this.runtime.store.put("delegations", queued)
        return queued
      }
      const globalWh = this.runtime.failoverConfig().webhook
      if (globalWh?.enabled) {
        const res = await sendWebhookNotification(globalWh, `[위임] ${item.title}`, item.instruction)
        const next: DelegationItem = {
          ...item,
          status: res.ok ? "in_progress" : "failed",
          dispatchNote: res.message,
          updatedAt: Math.floor(Date.now() / 1000),
        }
        this.runtime.store.put("delegations", next)
        return next
      }
      // Fall through to clipboard/handoff if no webhook configured
    }

    // 5. Email Dispatch (HTTPS Email Relay OR safe mailto: + clipboard)
    if (item.channel === "email") {
      const to =
        item.payload?.emailTo ||
        (item.targetAgent ? config.agentEmails?.[item.targetAgent] : undefined) ||
        ""
      const subject = item.payload?.emailSubject || item.title
      if (config.emailRelayUrl) {
        const relayUrl = validateEndpointUrl(config.emailRelayUrl, true)
        const res = await fetch(relayUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            taskId: item.id,
            from: config.emailDefaultFrom,
            to,
            subject,
            body: item.instruction,
            targetAgent: item.targetAgent,
          }),
          signal: AbortSignal.timeout(10_000),
        })
        if (!res.ok) {
          const failed: DelegationItem = {
            ...item,
            status: "failed",
            dispatchNote: `이메일 릴레이 오류 (HTTP ${res.status})`,
            updatedAt: Math.floor(Date.now() / 1000),
          }
          this.runtime.store.put("delegations", failed)
          return failed
        }
        const done: DelegationItem = {
          ...item,
          status: "completed",
          resultSummary: `${to || "지정 수신자"}에게 이메일 릴레이 전송 완료`,
          dispatchNote: `릴레이: ${relayUrl.hostname}`,
          updatedAt: Math.floor(Date.now() / 1000),
        }
        this.runtime.store.put("delegations", done)
        this.notify("Agentrick · 이메일 전송 완료", done.resultSummary!)
        return done
      }
      const formatted = `받는 사람: ${to || "(입력 필요)"}\n제목: ${subject}\n\n${item.instruction}`
      this.hooks.copy?.(formatted)
      if (to && this.hooks.openExternal) {
        const mailto = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(item.instruction.slice(0, 1500))}`
        await this.hooks.openExternal(mailto).catch(() => {})
      }
      const waiting: DelegationItem = {
        ...item,
        status: "awaiting_user",
        dispatchNote: to
          ? `메일 초안을 복사하고 기본 메일 앱(${to})을 열었습니다. 발송 후 완료를 눌러 주세요.`
          : "이메일 초안을 클립보드에 복사했습니다. 메일 앱에서 발송하거나 설정에서 이메일 릴레이 URL을 연결하세요.",
        updatedAt: nowSec,
      }
      this.runtime.store.put("delegations", waiting)
      return waiting
    }

    // 6. Desktop Handoff & Mobile Companion Relay (Korean Lifestyle Apps, L3 Payments, Twinly, Pickle, etc.)
    const agent = item.targetAgent ? EXTERNAL_AGENTS[item.targetAgent] : undefined
    this.hooks.copy?.(item.instruction)
    if (item.channel === "desktop_handoff" && agent?.officialUrl && this.hooks.openExternal) {
      await this.hooks.openExternal(agent.officialUrl).catch(() => {})
    }
    const relay: DelegationItem = {
      ...item,
      status: "awaiting_user",
      dispatchNote:
        item.channel === "mobile_relay"
          ? `지시서를 복사하고 모바일 컴패니언 PWA에 올렸습니다. 폰에서 ${agent?.name ?? "공식 앱"}을 1탭 실행한 뒤 결과를 기록하세요.`
          : `지시서를 클립보드에 복사하고 ${agent?.name ?? "공식 서비스"} 창을 열었습니다. 붙여넣기(Ctrl+V)로 실행하세요.`,
      updatedAt: nowSec,
    }
    this.runtime.store.put("delegations", relay)
    return relay
  }

  rejectDelegation(id: string, reason = "사용자가 거절했습니다."): DelegationItem {
    const item = this.runtime.store.get("delegations", id)
    const next: DelegationItem = {
      ...item,
      status: "rejected",
      dispatchNote: clean(redact(reason)).slice(0, 240),
      updatedAt: Math.floor(Date.now() / 1000),
    }
    this.runtime.store.put("delegations", next)
    return next
  }

  completeDelegation(id: string, resultSummary: string): DelegationItem {
    const item = this.runtime.store.get("delegations", id)
    const summary = clean(redact(String(resultSummary || "").trim())).slice(0, 1500) || "완료됨"
    const next: DelegationItem = {
      ...item,
      status: "completed",
      resultSummary: summary,
      updatedAt: Math.floor(Date.now() / 1000),
    }
    this.runtime.store.put("delegations", next)
    if (this.getConfig().autoExtractMemory && !containsSensitiveSecret(summary)) {
      try {
        this.saveFact({
          category: "summary",
          key: item.title,
          value: summary.slice(0, 220),
          sourceSessionId: item.sessionId,
        })
      } catch {
        // Ignore if guarded.
      }
    }
    this.notify("Agentrick · 24시간 위임 완료", `${item.title}: ${summary.slice(0, 80)}`)
    return next
  }

  updateDelegationExternal(
    id: string,
    status: DelegationItem["status"],
    resultSummary?: string,
    dispatchNote?: string,
  ): DelegationItem {
    const item = this.runtime.store.get("delegations", id)
    check(
      ["queued", "in_progress", "awaiting_user", "completed", "failed"].includes(status),
      "허용되지 않는 위임 상태입니다.",
    )
    if (status === "completed") {
      return this.completeDelegation(id, resultSummary || "외부 에이전트가 작업을 완료했습니다.")
    }
    const next: DelegationItem = {
      ...item,
      status,
      ...(resultSummary ? { resultSummary: clean(redact(resultSummary)).slice(0, 1500) } : {}),
      ...(dispatchNote ? { dispatchNote: clean(redact(dispatchNote)).slice(0, 300) } : {}),
      updatedAt: Math.floor(Date.now() / 1000),
    }
    this.runtime.store.put("delegations", next)
    if (status === "awaiting_user" || status === "failed") {
      this.notify(
        status === "failed" ? "Agentrick · 외부 에이전트 오류" : "Agentrick · 외부 에이전트 확인 요청",
        `${item.title}: ${next.resultSummary || next.dispatchNote || status}`,
      )
    }
    return next
  }

  deleteDelegation(id: string): boolean {
    this.runtime.store.remove("delegations", id)
    return true
  }

  // ── Built-in Calendar & Reminders ────────────────────────────────────────

  listEvents(): CalendarEvent[] {
    return this.runtime.store.list("calendar").sort((a, b) => a.startAt - b.startAt)
  }

  saveEvent(input: {
    id?: string
    title: string
    startAt?: number
    naturalText?: string
    location?: string
    notes?: string
    reminderMinutes?: number
    source?: CalendarEvent["source"]
    status?: CalendarEvent["status"]
    sessionId?: string
  }): CalendarEvent {
    const nowSec = Math.floor(Date.now() / 1000)
    const existing = input.id ? this.runtime.store.find("calendar", input.id) : undefined
    const parsed = input.naturalText ? parseNaturalDateTime(input.naturalText) : null
    const startAt =
      typeof input.startAt === "number" && Number.isFinite(input.startAt) && input.startAt > 0
        ? Math.floor(input.startAt)
        : (parsed?.timestamp ?? existing?.startAt ?? nowSec + 3600)
    const rawTitle = input.title?.trim() || input.naturalText?.trim() || existing?.title || ""
    const title = clean(redact(rawTitle)).slice(0, 100)
    check(title.length > 0, "일정 제목을 입력하세요.")

    const event: CalendarEvent = {
      id: existing?.id ?? uid(),
      title,
      startAt,
      endAt: startAt + 3600,
      location: input.location !== undefined ? clean(redact(input.location)).slice(0, 120) || undefined : existing?.location,
      notes: input.notes !== undefined ? clean(redact(input.notes)).slice(0, 1000) || undefined : existing?.notes,
      reminderMinutes: Math.max(0, Math.min(1440, Math.round(Number(input.reminderMinutes ?? existing?.reminderMinutes ?? 10)))),
      reminded: existing?.startAt === startAt ? existing?.reminded : false,
      source: input.source ?? existing?.source ?? "manual",
      status: input.status ?? existing?.status ?? "scheduled",
      sessionId: input.sessionId ?? existing?.sessionId,
      createdAt: existing?.createdAt ?? nowSec,
      updatedAt: nowSec,
    }
    this.runtime.store.put("calendar", event)
    return event
  }

  deleteEvent(id: string): boolean {
    this.runtime.store.remove("calendar", id)
    return true
  }

  exportEventIcs(id?: string): { path: string; count: number } {
    const events = id
      ? [this.runtime.store.get("calendar", id)]
      : this.listEvents().filter((e) => e.status === "scheduled")
    check(events.length > 0, "내보낼 일정이 없습니다.")
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Agentrick//Personal AI OS//KO",
      "CALSCALE:GREGORIAN",
    ]
    for (const ev of events) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:${ev.id}@agentrick.local`,
        `DTSTAMP:${formatIcsUtc(ev.updatedAt)}`,
        `DTSTART:${formatIcsUtc(ev.startAt)}`,
        `DTEND:${formatIcsUtc(ev.endAt ?? ev.startAt + 3600)}`,
        `SUMMARY:${escapeIcsText(ev.title)}`,
        ...(ev.location ? [`LOCATION:${escapeIcsText(ev.location)}`] : []),
        ...(ev.notes ? [`DESCRIPTION:${escapeIcsText(ev.notes)}`] : []),
        "END:VEVENT",
      )
    }
    lines.push("END:VCALENDAR", "")
    const outPath = path.join(this.runtime.data, "agentrick-calendar.ics")
    writeFileSync(outPath, lines.join("\r\n"), { encoding: "utf8", mode: 0o600 })
    void this.hooks.openPath?.(outPath).catch(() => {})
    return { path: outPath, count: events.length }
  }

  // ── Personal Context Vault (Strictly Local & Secret-Free) ────────────────

  listFacts(): PersonalFact[] {
    return this.runtime.store
      .list("vault")
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
  }

  saveFact(input: {
    id?: string
    category: PersonalFactCategory
    key: string
    value: string
    sourceSessionId?: string
    pinned?: boolean
  }): PersonalFact {
    check(
      ["preference", "contact", "decision", "todo", "summary"].includes(input.category),
      "지원하지 않는 정보 분류입니다.",
    )
    const rawKey = String(input.key || "").trim()
    const rawVal = String(input.value || "").trim()
    check(rawKey.length > 0 && rawVal.length > 0, "항목 이름과 내용을 입력하세요.")
    check(
      !containsSensitiveSecret(rawKey) && !containsSensitiveSecret(rawVal),
      "보안 정책상 비밀번호·카드번호·계좌번호·API 토큰 등 민감 정보는 저장할 수 없습니다.",
    )
    const fact: PersonalFact = {
      id: input.id || uid(),
      category: input.category,
      key: clean(rawKey).slice(0, 80),
      value: clean(rawVal).slice(0, 500),
      sourceSessionId: input.sourceSessionId,
      pinned: !!input.pinned,
      updatedAt: Math.floor(Date.now() / 1000),
    }
    this.runtime.store.put("vault", fact)
    return fact
  }

  deleteFact(id: string): boolean {
    this.runtime.store.remove("vault", id)
    return true
  }

  formatVaultContext(): string {
    const config = this.getConfig()
    if (!config.enabled || !config.autoExtractMemory) return ""
    const items = this.listFacts()
      .filter((f) => f.category === "preference" || f.category === "contact" || f.pinned)
      .slice(0, 8)
    if (!items.length) return ""
    return `<personal_context>\n${items.map((f) => `- [${f.category}] ${f.key}: ${f.value}`).join("\n")}\n</personal_context>`
  }

  // ── Daily Briefing & Overview ────────────────────────────────────────────

  buildBriefing(nowMs = Date.now()): DailyBriefing {
    const nowSec = Math.floor(nowMs / 1000)
    const d = new Date(nowMs)
    const todayStart = Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000)
    const todayEnd = todayStart + 86_400
    const weekEnd = todayStart + 7 * 86_400

    const allEvents = this.listEvents().filter((e) => e.status === "scheduled")
    const todayEvents = allEvents.filter((e) => e.startAt >= todayStart && e.startAt < todayEnd)
    const upcomingEvents = allEvents.filter((e) => e.startAt >= todayEnd && e.startAt <= weekEnd).slice(0, 8)

    const allDelegations = this.listDelegations()
    const pendingApprovals = allDelegations.filter((item) => item.status === "pending_approval")
    const activeDelegations = allDelegations.filter(
      (item) => item.status === "queued" || item.status === "in_progress" || item.status === "awaiting_user",
    )
    const staleFollowUps = activeDelegations.filter(
      (item) => typeof item.payload?.followUpAt === "number" && item.payload.followUpAt <= nowSec,
    )
    const recentFacts = this.listFacts().slice(0, 8)

    const dateLabel = d.toLocaleDateString("ko-KR", {
      month: "long",
      day: "numeric",
      weekday: "short",
    })
    const headline = `${dateLabel} · 오늘 일정 ${todayEvents.length}건 · 승인 대기 ${pendingApprovals.length}건 · 진행 위임 ${activeDelegations.length}건`

    const lines: string[] = []
    if (todayEvents.length > 0) {
      lines.push("오늘 일정:")
      for (const ev of todayEvents) {
        lines.push(`- ${formatKoDateTime(ev.startAt)} · ${ev.title}${ev.location ? ` (${ev.location})` : ""}`)
      }
    } else {
      lines.push("오늘 예정된 일정이 없습니다.")
    }
    if (upcomingEvents.length > 0) {
      lines.push("", "다가오는 일정 (7일):")
      for (const ev of upcomingEvents.slice(0, 4)) {
        lines.push(`- ${formatKoDateTime(ev.startAt)} · ${ev.title}`)
      }
    }
    if (pendingApprovals.length > 0) {
      lines.push("", `승인 대기 작업 (${pendingApprovals.length}건):`)
      for (const item of pendingApprovals.slice(0, 5)) {
        lines.push(`- ${item.title}`)
      }
    }
    if (staleFollowUps.length > 0) {
      lines.push("", `후속 확인 필요 (${staleFollowUps.length}건):`)
      for (const item of staleFollowUps.slice(0, 5)) {
        lines.push(`- ${item.title} (응답 대기 시간 초과)`)
      }
    }

    return {
      generatedAt: nowSec,
      dateLabel,
      headline,
      todayEvents,
      upcomingEvents,
      pendingApprovals,
      activeDelegations,
      staleFollowUps,
      recentFacts,
      summaryText: lines.join("\n"),
    }
  }

  overview(): AssistantOverview {
    return {
      config: this.getConfig(),
      briefing: this.buildBriefing(),
      delegations: this.listDelegations(),
      events: this.listEvents(),
      facts: this.listFacts(),
    }
  }

  generateAiBriefing(sessionId: string): { sessionId: string; runId: string } {
    const briefing = this.buildBriefing()
    const factsLines = briefing.recentFacts.map((f) => `- [${f.category}] ${f.key}: ${f.value}`).join("\n")
    const prompt = [
      "아래 내 오늘 일정, 승인 대기 중인 24시간 에이전트 위임 작업, 최근 자동 정리 메모를 바탕으로",
      "1) 오늘 가장 먼저 챙겨야 할 TOP 3 우선순위,",
      "2) 승인·후속 확인이 필요한 항목 제안,",
      "3) 오늘 일정 간 주의할 점",
      "을 간결한 한국어 모닝 브리핑으로 정리해 줘.",
      "",
      `[현재 상태] ${briefing.headline}`,
      briefing.summaryText,
      ...(factsLines ? ["", "[최근 개인 정리함]", factsLines] : []),
    ].join("\n")
    const runId = this.runtime.send(sessionId, prompt)
    return { sessionId, runId }
  }

  enableDailyBriefingSchedule(hour: number, minute: number): ScheduleTask {
    check(this.hooks.scheduler, "스케줄러가 준비되지 않았습니다.")
    const h = Math.max(0, Math.min(23, Math.round(hour)))
    const m = Math.max(0, Math.min(59, Math.round(minute)))
    this.saveConfig({ briefingHour: h, briefingMinute: m })
    const existing = this.hooks.scheduler.list().find((s) => s.name === "데일리 AI 브리핑")
    return this.hooks.scheduler.save({
      id: existing?.id,
      name: "데일리 AI 브리핑",
      prompt:
        "오늘 예정된 일정, 진행 중인 작업, 최근 메모리를 정리해서 오늘의 우선순위 TOP 3와 놓치기 쉬운 후속 작업을 간결하게 브리핑해 줘.",
      resourceId: "demo",
      provider: "auto",
      kind: "cron",
      cron: `${m} ${h} * * *`,
      enabled: true,
    })
  }

  // ── Background Reminder & Follow-up Radar Ticker ─────────────────────────

  tick(nowSec = Math.floor(Date.now() / 1000)): { remindedEvents: string[]; followUpDelegations: string[] } {
    const remindedEvents: string[] = []
    const followUpDelegations: string[] = []
    if (!this.getConfig().enabled) return { remindedEvents, followUpDelegations }

    for (const ev of this.listEvents()) {
      if (ev.status !== "scheduled" || ev.reminded) continue
      const fireAt = ev.startAt - ev.reminderMinutes * 60
      if (fireAt <= nowSec && ev.startAt >= nowSec - 3600) {
        this.runtime.store.put("calendar", { ...ev, reminded: true, updatedAt: nowSec })
        remindedEvents.push(ev.id)
        this.notify(
          "Agentrick · 일정 알림",
          `${ev.title} (${formatKoDateTime(ev.startAt)})${ev.location ? ` · ${ev.location}` : ""}`,
        )
      }
    }

    for (const item of this.listDelegations()) {
      if (
        item.followUpNotified ||
        !["queued", "in_progress", "awaiting_user"].includes(item.status) ||
        typeof item.payload?.followUpAt !== "number"
      ) {
        continue
      }
      if (item.payload.followUpAt <= nowSec) {
        this.runtime.store.put("delegations", { ...item, followUpNotified: true, updatedAt: nowSec })
        followUpDelegations.push(item.id)
        this.notify(
          "Agentrick · 미회신 후속 확인",
          `"${item.title}" 작업이 아직 완료되지 않았습니다. 24시 비서 인박스에서 확인하세요.`,
        )
      }
    }

    return { remindedEvents, followUpDelegations }
  }

  // ── OpenClaw Gateway Connection Test ─────────────────────────────────────

  async testOpenClaw(
    url: string,
    token?: string,
  ): Promise<{ ok: boolean; models: string[]; message: string }> {
    const base = validateEndpointUrl(url, true)
    const headers: Record<string, string> = {}
    if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`
    try {
      const res = await fetch(new URL("/v1/models", base), {
        headers,
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) {
        return { ok: false, models: [], message: `OpenClaw Gateway 응답 오류 (HTTP ${res.status})` }
      }
      const data = (await res.json()) as { data?: { id?: string }[] }
      const models = Array.isArray(data.data)
        ? data.data.map((m) => String(m.id || "")).filter(Boolean).slice(0, 12)
        : []
      return {
        ok: true,
        models,
        message: models.length
          ? `OpenClaw 연결 성공 (사용 가능 모델 ${models.length}개)`
          : "OpenClaw Gateway 연결 성공!",
      }
    } catch (err) {
      return {
        ok: false,
        models: [],
        message: `연결 실패: ${redact(err instanceof Error ? err.message : String(err)).slice(0, 160)}`,
      }
    }
  }
}

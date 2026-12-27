import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Runtime } from "../src/core/runtime.ts"
import { AssistantManager } from "../src/desktop/assistant.ts"
import { RemoteServerManager } from "../src/desktop/remote_server.ts"
import { SchedulerManager } from "../src/desktop/scheduler.ts"
import {
  classifyAndExtract,
  containsSensitiveSecret,
  parseNaturalDateTime,
} from "../src/desktop/triage.ts"
import { DEFAULT_ASSISTANT_CONFIG, EXTERNAL_AGENT_LIST } from "../src/shared/assistant.ts"

function tempRuntime(t: test.TestContext) {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick-assistant-"))
  const runtime = new Runtime(folder, 2)
  t.after(async () => {
    await runtime.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  })
  return { folder, runtime }
}

async function startMockServer(
  t: test.TestContext,
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    handler(req, Buffer.concat(chunks).toString("utf8"), res)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const addr = server.address() as { port: number }
  return `http://127.0.0.1:${addr.port}`
}

test("parseNaturalDateTime parses Korean relative, calendar, and ISO date-times locally", () => {
  // Base: 2026-12-27 09:00 local time
  const base = new Date(2026, 11, 27, 9, 0, 0).getTime()

  const tomorrow = parseNaturalDateTime("내일 오후 3시 강남역 팀 미팅", base)
  assert.ok(tomorrow)
  const d1 = new Date(tomorrow.timestamp * 1000)
  assert.equal(d1.getDate(), 28)
  assert.equal(d1.getHours(), 15)
  assert.equal(d1.getMinutes(), 0)

  const dayAfter = parseNaturalDateTime("모레 오전 10시 30분 치과 예약", base)
  assert.ok(dayAfter)
  const d2 = new Date(dayAfter.timestamp * 1000)
  assert.equal(d2.getDate(), 29)
  assert.equal(d2.getHours(), 10)
  assert.equal(d2.getMinutes(), 30)

  const iso = parseNaturalDateTime("2027-01-05 14:20 프로젝트 발표", base)
  assert.ok(iso)
  const d3 = new Date(iso.timestamp * 1000)
  assert.equal(d3.getFullYear(), 2027)
  assert.equal(d3.getMonth(), 0)
  assert.equal(d3.getDate(), 5)
  assert.equal(d3.getHours(), 14)
  assert.equal(d3.getMinutes(), 20)

  assert.equal(parseNaturalDateTime("단순 일반 질문", base), null)
})

test("classifyAndExtract routes 16 external AI services, compound AI->24/7 chains, and L1/L2/L3 levels with 0 tokens", () => {
  assert.equal(EXTERNAL_AGENT_LIST.length, 16)
  const base = new Date(2026, 11, 27, 9, 0, 0).getTime()

  // Pure coding turn -> zero external delegation noise
  const coding = classifyAndExtract("src/core/runtime.ts 함수 리팩터링하고 테스트 통과시켜줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(coding.hasAiWork, true)
  assert.equal(coding.delegations.length, 0)

  // Read-only calendar query -> L1 auto digest, zero write delegations
  const calRead = classifyAndExtract("오늘 일정 알려줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(calRead.isCalendarReadOnly, true)
  assert.equal(calRead.delegations.length, 0)

  // Calendar write + preference extraction
  const calWrite = classifyAndExtract(
    "내일 오후 3시 강남역 팀 미팅 일정 잡아주고, 앞으로 답변은 핵심 3줄로 정리해줘",
    DEFAULT_ASSISTANT_CONFIG,
    base,
  )
  assert.equal(calWrite.delegations.length, 1)
  assert.equal(calWrite.delegations[0].channel, "calendar")
  assert.equal(calWrite.delegations[0].approvalLevel, "L2_approve")
  assert.ok(calWrite.delegations[0].payload?.scheduledAt)
  assert.ok(calWrite.facts.some((f) => f.category === "preference"))

  // Compound AI coding + email -> chains after AI finishes!
  const compound = classifyAndExtract(
    "현재 코드 변경사항 요약해서 kim@company.com으로 이메일 보내줘",
    DEFAULT_ASSISTANT_CONFIG,
    base,
  )
  assert.equal(compound.hasAiWork, true)
  assert.equal(compound.delegations.length, 1)
  assert.equal(compound.delegations[0].channel, "email")
  assert.equal(compound.delegations[0].payload?.emailTo, "kim@company.com")
  assert.equal(compound.delegations[0].payload?.chainAfterAi, true)

  // Korean domestic services
  const pickle = classifyAndExtract("강남역 오마카세 2명 전화 예약해줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(pickle.delegations[0]?.targetAgent, "pickle")

  const bird = classifyAndExtract("네이버 쇼핑에서 최저가 공기청정기 찾아줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(bird.delegations[0]?.targetAgent, "naver_bird")
  assert.equal(bird.delegations[0]?.channel, "mobile_relay")

  const publicAi = classifyAndExtract("청년 지원금 복지 자격 조건 확인해줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(publicAi.delegations[0]?.targetAgent, "adot_all")

  // Explicit @mentions for global bigtech & OSS/errand agents
  const mentions: [string, string][] = [
    ["@뮤즈 인스타 신상 조사해줘", "meta_muse"],
    ["@톡톡박사 복지 신청 방법 알려줘", "toktok_baksa"],
    ["@이음큐브 행정 민원 확인해줘", "ieum_cube"],
    ["@dots 항공권 가격 24시간 추적해줘", "openai_dots"],
    ["@duet 오늘 슬랙 주요 스레드 브리핑해줘", "claude_duet"],
    ["@제미나이 구글 드라이브 계약서 찾아줘", "gemini_tasks"],
    ["@grok X에서 최신 AI 출시 소식 모니터링해줘", "grok_bot"],
    ["@copilot Teams 회의록 정리해줘", "copilot_autopilot"],
    ["@cue 출장 호텔 예약 진행해줘", "manus_cue"],
    ["@openclaw 텔레그램으로 야간 빌드 결과 보내줘", "openclaw"],
    ["@noa 고객 예약 전화 응대 설정해줘", "noa"],
    ["@sidekick 내일 줌 회의 참석해줘", "sidekick_pro"],
    ["@twinly 내 PC 엑셀 보고서 열어줘", "twinly"],
  ]
  for (const [prompt, expectedAgent] of mentions) {
    const res = classifyAndExtract(prompt, DEFAULT_ASSISTANT_CONFIG, base)
    assert.equal(res.delegations[0]?.targetAgent, expectedAgent, `Failed mention routing for: ${prompt}`)
  }

  // L3 safety gate for financial/payment prompts
  const payment = classifyAndExtract("카드 결제 5만원 송금 진행해줘", DEFAULT_ASSISTANT_CONFIG, base)
  assert.equal(payment.delegations[0]?.approvalLevel, "L3_handoff")
})

test("Personal Context Vault strictly blocks passwords, cards, resident IDs, and API tokens", (t) => {
  const { runtime } = tempRuntime(t)
  const assistant = new AssistantManager(runtime)

  assert.equal(containsSensitiveSecret("내 비밀번호는 Abc12345!"), true)
  assert.equal(containsSensitiveSecret("카드번호 4111-1111-1111-1234"), true)
  assert.equal(containsSensitiveSecret("주민번호 900101-1234567"), true)
  assert.equal(containsSensitiveSecret("토큰 sk-proj-abcdefghijklmnopqrstuvwxyz123456"), true)
  assert.equal(containsSensitiveSecret("선호: 한국어 3줄 요약"), false)

  const ok = assistant.saveFact({
    category: "preference",
    key: "답변 형식",
    value: "항상 핵심 3줄로 먼저 요약",
    pinned: true,
  })
  assert.equal(ok.pinned, true)
  assert.match(assistant.formatVaultContext(), /핵심 3줄/)

  assert.throws(
    () =>
      assistant.saveFact({
        category: "decision",
        key: "계좌",
        value: "비밀번호: supersecret123",
      }),
    /민감 정보/,
  )
  assert.throws(
    () =>
      assistant.saveFact({
        category: "contact",
        key: "API",
        value: "ghp_1234567890abcdefghijklmnopqrstuvwxyz",
      }),
    /민감 정보/,
  )
})

test("AssistantManager executes smart 2-step approvals across calendar/.ics, OpenClaw, email relay, AI chaining, and reminders", async (t) => {
  const { runtime } = tempRuntime(t)
  const notices: { title: string; body: string }[] = []
  const scheduler = new SchedulerManager(runtime)
  t.after(() => scheduler.close())
  const assistant = new AssistantManager(runtime, {
    onNotify: (title, body) => notices.push({ title, body }),
    scheduler,
  })

  // Mock OpenClaw Gateway + Mock Email Relay
  let receivedOpenClawAuth = ""
  let receivedEmailPayload: Record<string, unknown> | null = null
  const mockUrl = await startMockServer(t, (req, body, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "openclaw-24h" }] }))
      return
    }
    if (req.url === "/v1/chat/completions") {
      receivedOpenClawAuth = req.headers.authorization || ""
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "OpenClaw가 24시간 가격 모니터링을 시작했습니다." } }],
        }),
      )
      return
    }
    if (req.url === "/email-relay") {
      receivedEmailPayload = JSON.parse(body) as Record<string, unknown>
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404).end()
  })

  assistant.saveConfig({
    openClawUrl: mockUrl,
    openClawToken: "oc-secret-token",
    emailRelayUrl: `${mockUrl}/email-relay`,
    emailDefaultFrom: "me@agentrick.local",
  })

  // 1. OpenClaw connection test
  const ocTest = await assistant.testOpenClaw(mockUrl, "oc-secret-token")
  assert.equal(ocTest.ok, true)
  assert.deepEqual(ocTest.models, ["openclaw-24h"])

  const sessionId = runtime.overview().selected

  // 2. Calendar triage -> approve -> .ics export
  const baseMs = new Date(2026, 11, 27, 9, 0, 0).getTime()
  const triagedCal = await assistant.triagePrompt(
    sessionId,
    "내일 오후 4시 판교 본사 아키텍처 리뷰 일정 잡아줘",
    "run-cal",
    baseMs,
  )
  assert.ok(triagedCal && triagedCal.createdDelegations.length === 1)
  assert.equal(triagedCal.createdDelegations[0].status, "pending_approval")

  const approvedCal = await assistant.approveDelegation(triagedCal.createdDelegations[0].id)
  assert.equal(approvedCal.status, "completed")
  const events = assistant.listEvents()
  assert.equal(events.length, 1)
  const ics = assistant.exportEventIcs(events[0].id)
  assert.equal(ics.count, 1)
  const icsContent = readFileSync(ics.path, "utf8")
  assert.match(icsContent, /BEGIN:VCALENDAR/)
  assert.match(icsContent, /BEGIN:VEVENT/)

  // 3. OpenClaw direct execution
  const ocDeleg = assistant.createDelegation({
    title: "항공권 특가 24시간 감시",
    instruction: "도쿄행 주말 항공권 30만원 이하 알림 설정",
    category: "research_monitor",
    targetAgent: "openclaw",
    channel: "openclaw",
    approvalLevel: "L2_approve",
  })
  const ocDone = await assistant.approveDelegation(ocDeleg.id)
  assert.equal(ocDone.status, "completed")
  assert.equal(receivedOpenClawAuth, "Bearer oc-secret-token")
  assert.match(ocDone.resultSummary ?? "", /가격 모니터링/)

  // 4. Compound AI -> Email chaining & relay dispatch
  const chainedTriage = await assistant.triagePrompt(
    sessionId,
    "현재 코드 변경사항 요약해서 boss@company.com으로 메일 보내줘",
    "run-chain-1",
    baseMs,
  )
  assert.equal(chainedTriage?.createdDelegations.length, 1)
  const chainItem = chainedTriage!.createdDelegations[0]
  assert.equal(chainItem.payload?.chainAfterAi, true)

  const hydrated = await assistant.onAiTurnComplete(
    sessionId,
    "run-chain-1",
    "현재 코드 변경사항 요약",
    "이번 커밋에서는 24시 개인 비서 허브와 역방향 MCP 서버가 추가되었습니다. 모든 테스트가 통과했습니다.",
  )
  assert.equal(hydrated.length, 1)
  assert.match(hydrated[0].instruction, /\[AI 작업 결과 요약\]/)
  assert.ok(assistant.listFacts().some((f) => f.category === "summary"))

  const sentMail = await assistant.approveDelegation(chainItem.id)
  assert.equal(sentMail.status, "completed")
  assert.equal(receivedEmailPayload?.["to"], "boss@company.com")
  assert.match(String(receivedEmailPayload?.["body"] ?? ""), /역방향 MCP 서버/)

  // 5. Reminder & follow-up radar tick (fires once, idempotent)
  const dueSec = Math.floor(Date.now() / 1000) + 300
  const dueEv = assistant.saveEvent({
    title: "임박 미팅",
    startAt: dueSec,
    reminderMinutes: 10,
  })
  const stale = assistant.createDelegation({
    title: "식당 예약 응답 대기",
    instruction: "오후 7시 2명 예약",
    category: "call_reservation",
    targetAgent: "pickle",
    channel: "desktop_handoff",
    payload: { followUpAt: Math.floor(Date.now() / 1000) - 60 },
  })
  await assistant.approveDelegation(stale.id)
  const tick1 = assistant.tick()
  assert.ok(tick1.remindedEvents.includes(dueEv.id))
  assert.ok(tick1.followUpDelegations.includes(stale.id))
  const tick2 = assistant.tick()
  assert.equal(tick2.remindedEvents.length, 0)
  assert.equal(tick2.followUpDelegations.length, 0)
  assert.ok(notices.some((n) => n.title.includes("일정 알림")))

  // 6. Daily briefing schedule registration
  const sched = assistant.enableDailyBriefingSchedule(8, 30)
  assert.equal(sched.cron, "30 8 * * *")
})

test("RemoteServerManager serves authenticated Reverse MCP Hub (/mcp), BYOK proxy (/v1), and Companion PWA", async (t) => {
  const { runtime } = tempRuntime(t)
  const assistant = new AssistantManager(runtime)
  const remote = new RemoteServerManager(runtime, assistant)
  const state = await remote.start({ host: "127.0.0.1", port: 0 })
  t.after(() => remote.stop())

  assert.equal(state.running, true)
  assert.ok(state.token)
  assert.ok(state.mcpUrl?.endsWith("/mcp"))
  assert.ok(state.openaiBaseUrl?.endsWith("/v1"))
  const baseUrl = `http://127.0.0.1:${state.port}`
  const authHeaders = { Authorization: `Bearer ${state.token}` }

  // 1. Strict 401 auth enforcement on /mcp, /v1/*, /api/assistant/*
  for (const [method, endpoint] of [
    ["POST", "/mcp"],
    ["GET", "/v1/models"],
    ["POST", "/v1/chat/completions"],
    ["GET", "/api/assistant/inbox"],
  ] as const) {
    const unauth = await fetch(`${baseUrl}${endpoint}`, { method })
    assert.equal(unauth.status, 401, `Expected 401 on ${method} ${endpoint}`)
  }

  // 2. Mobile Companion HTML shell includes 24시 비서 tab
  const html = await (await fetch(`${baseUrl}/`)).text()
  assert.match(html, /24시 비서/)
  assert.match(html, /\/api\/assistant\/inbox/)

  // 3. Official MCP Client <-> Reverse MCP Hub (/mcp)
  const client = new Client({ name: "openai-dots-sim", version: "1.0.0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(state.mcpUrl!), {
      requestInit: { headers: authHeaders },
    }),
  )
  t.after(() => client.close())

  const { tools } = await client.listTools()
  const toolNames = tools.map((tool) => tool.name).sort()
  assert.deepEqual(toolNames, [
    "agentrick_calendar_list",
    "agentrick_calendar_propose",
    "agentrick_delegate_coding_task",
    "agentrick_get_briefing",
    "agentrick_list_delegations",
    "agentrick_request_approval",
    "agentrick_update_delegation",
    "agentrick_vault_search",
  ])

  const reqRes = await client.callTool({
    name: "agentrick_request_approval",
    arguments: {
      title: "dots 항공권 최저가 발견",
      instruction: "오사카 왕복 24만원 특가 확인됨. 예약 진행할까요?",
      category: "research_monitor",
      targetAgent: "openai_dots",
    },
  })
  assert.ok(!reqRes.isError)
  const created = JSON.parse((reqRes.content as { text: string }[])[0].text) as { id: string; status: string }
  assert.equal(created.status, "pending_approval")

  const updRes = await client.callTool({
    name: "agentrick_update_delegation",
    arguments: {
      id: created.id,
      status: "in_progress",
      dispatchNote: "dots가 좌석 재고를 모니터링 중입니다.",
    },
  })
  assert.ok(!updRes.isError)
  const updated = JSON.parse((updRes.content as { text: string }[])[0].text) as { status: string }
  assert.equal(updated.status, "in_progress")

  const calProp = await client.callTool({
    name: "agentrick_calendar_propose",
    arguments: {
      title: "클라이언트 데모 미팅",
      naturalText: "내일 오후 2시",
      location: "Zoom",
    },
  })
  const calPropJson = JSON.parse((calProp.content as { text: string }[])[0].text) as { mode: string }
  assert.equal(calPropJson.mode, "pending_approval")

  const briefRes = await client.callTool({ name: "agentrick_get_briefing", arguments: {} })
  const briefJson = JSON.parse((briefRes.content as { text: string }[])[0].text) as { headline: string }
  assert.match(briefJson.headline, /승인 대기/)

  // 4. Local OpenAI-Compatible BYOK Proxy (/v1/models & /v1/chat/completions JSON + SSE)
  const modelsRes = await fetch(`${baseUrl}/v1/models`, { headers: authHeaders })
  assert.equal(modelsRes.status, 200)
  const modelsJson = (await modelsRes.json()) as { data: { id: string }[] }
  assert.ok(modelsJson.data.some((m) => m.id === "agentrick-auto"))
  assert.ok(modelsJson.data.some((m) => m.id === "claude"))

  const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "agentrick-auto",
      messages: [
        { role: "system", content: "간결히 답해줘." },
        { role: "user", content: "OpenClaw 테스트 프롬프트" },
      ],
    }),
  })
  assert.equal(chatRes.status, 200)
  const chatJson = (await chatRes.json()) as {
    object: string
    choices: { message: { role: string; content: string } }[]
  }
  assert.equal(chatJson.object, "chat.completion")
  assert.equal(chatJson.choices[0].message.role, "assistant")
  assert.ok(chatJson.choices[0].message.content.length > 0)

  // Streaming SSE completion
  const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "agentrick-auto",
      stream: true,
      messages: [{ role: "user", content: "Twinly 스트리밍 테스트" }],
    }),
  })
  assert.equal(sseRes.status, 200)
  const sseText = await sseRes.text()
  assert.match(sseText, /"chat\.completion\.chunk"/)
  assert.match(sseText, /data: \[DONE\]/)

  // Ephemeral BYOK proxy sessions must never leak into the user's session list!
  assert.equal(
    runtime.store.list("sessions").some((s) => s.id.startsWith("byok-")),
    false,
  )

  // 5. Companion Mobile Inbox API approve & complete flow
  const inboxRes = await fetch(`${baseUrl}/api/assistant/inbox`, { headers: authHeaders })
  assert.equal(inboxRes.status, 200)
  const inboxJson = (await inboxRes.json()) as {
    available: boolean
    overview: { delegations: { id: string; status: string }[] }
    agents: Record<string, unknown>
  }
  assert.equal(inboxJson.available, true)
  assert.equal(Object.keys(inboxJson.agents).length, 16)
  const pendingCal = inboxJson.overview.delegations.find((d) => d.status === "pending_approval")
  assert.ok(pendingCal)

  const appRes = await fetch(`${baseUrl}/api/assistant/approve`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ id: pendingCal.id }),
  })
  assert.equal(appRes.status, 200)
  assert.equal(assistant.listEvents().length, 1)
})

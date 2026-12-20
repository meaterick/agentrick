import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { Stop } from "../src/core/agents.ts"
import { Runtime } from "../src/core/runtime.ts"
import { CloudProfiles } from "../src/desktop/cloud.ts"
import {
  ClaudeCliAdapter,
  GeminiCliAdapter,
  SessionExpiredError,
  parseClaudeAuthStatus,
  parseClaudeStreamLine,
  parseGeminiStreamLine,
  type ProviderAdapter,
  type ProviderTurnOptions,
  type ProviderTurnResult,
} from "../src/desktop/cli.ts"
import { Subscriptions, type Rpc } from "../src/desktop/codex.ts"
import {
  RESEED_HISTORY_CAP,
  buildHandoffPrompt,
  classifyProviderError,
  parseResetTime,
} from "../src/desktop/failover.ts"
import { ProviderRouter } from "../src/desktop/router.ts"
import type { WebAccount } from "../src/shared/cloud.ts"
import { active } from "../src/shared/model.ts"

async function waitRun(app: Runtime, sessionId: string, runId: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = app.session(sessionId).runs.find((r) => r.id === runId)
    if (run && !active.has(run.state)) return run
    await sleep(25)
  }
  throw new Error(`Timed out waiting for run ${runId}`)
}

async function waitState(app: Runtime, sessionId: string, runId: string, expected: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = app.session(sessionId).runs.find((r) => r.id === runId)
    if (run?.state === expected) return run
    await sleep(25)
  }
  const latest = app.session(sessionId).runs.find((r) => r.id === runId)
  throw new Error(`Expected run ${runId} to reach ${expected}, got ${latest?.state}`)
}

function makeHost() {
  const opened: string[][] = []
  let clipboard = ""
  return {
    host: {
      browsers: { edge: "edge" as const },
      open: async (_exe: string, args: string[]) => {
        opened.push(args)
      },
      copy: (value: string) => {
        clipboard = value
      },
      confirmDelete: async () => true,
    },
    opened,
    clipboard: () => clipboard,
  }
}

function dummyCodex(app: Runtime, folder: string) {
  const factory = async (): Promise<Rpc> => ({
    close: async () => {},
    notice: async () => ({}),
    listen: () => {},
    call: async () => ({}),
  })
  return new Subscriptions(app.store, folder, factory, async () => {})
}

test("classifyProviderError and parseResetTime handle OpenClaw error classes and EN/KR reset formats", () => {
  assert.equal(classifyProviderError("HTTP 429 Too Many Requests"), "quota")
  assert.equal(classifyProviderError("RESOURCE_EXHAUSTED: quota exceeded"), "quota")
  assert.equal(classifyProviderError("You've hit your session limit · resets 3pm"), "quota")
  assert.equal(classifyProviderError("이번 기간 구독 한도가 모두 소진되었습니다."), "quota")
  assert.equal(classifyProviderError("IneligibleTierError: consumer oauth disabled"), "authentication")
  assert.equal(classifyProviderError("401 Unauthorized invalid_api_key"), "authentication")
  assert.equal(classifyProviderError("503 Service Unavailable ECONNRESET"), "temporary")
  assert.equal(classifyProviderError("자동 충전 설정이 켜져 있어 차단했습니다."), "policy")
  assert.equal(classifyProviderError("unexpected parse failure"), "failure")

  const fixedNow = Math.floor(Date.parse("2026-12-20T03:00:00Z") / 1000)
  assert.equal(
    parseResetTime("Quota resets at 2026-12-20T05:30:00Z", fixedNow),
    Math.floor(Date.parse("2026-12-20T05:30:00Z") / 1000),
  )
  assert.equal(parseResetTime("Please retry after 2h 15m", fixedNow), fixedNow + 2 * 3600 + 15 * 60)
  assert.equal(parseResetTime("Try again in 45s", fixedNow), fixedNow + 45)
  assert.equal(parseResetTime("1시간 20분 후 다시 시도하세요", fixedNow), fixedNow + 80 * 60)
  assert.equal(parseResetTime("30분 후 갱신", fixedNow), fixedNow + 30 * 60)
  const clockParsed = parseResetTime("You've hit your limit · resets 3:30pm", fixedNow)
  assert.ok(clockParsed && clockParsed > fixedNow && clockParsed <= fixedNow + 86400)
})

test("buildHandoffPrompt enforces 12,288-char OpenClaw reseed cap, delta mode, partial progress, and secret redaction", () => {
  const secretPrompt = "Continue with token Bearer sk-proj-1234567890abcdefghij and password=supersecret"
  const direct = buildHandoffPrompt({ mode: "direct", prompt: secretPrompt, transcript: [] })
  assert.equal(direct.historyChars, 0)
  assert.ok(!direct.text.includes("sk-proj-1234567890abcdefghij"))
  assert.ok(!direct.text.includes("supersecret"))

  const longTurns = Array.from({ length: 20 }, (_, i) => ({
    seq: i + 1,
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    provider: i % 2 === 0 ? undefined : "codex",
    text: `Turn ${i + 1}: ` + "A".repeat(1200) + " api_key=SECRET_VALUE_999999",
  }))

  const reseed = buildHandoffPrompt({
    mode: "reseed",
    prompt: "Finish the task",
    transcript: longTurns,
    partial: "Partial answer started with password=topsecret",
    fromLabel: "Codex · 메인",
    toLabel: "Claude Code · 로컬 CLI",
    files: [{ path: "sample.txt", content: "hello file bearer abcdef1234567890xyz" }],
  })
  assert.equal(reseed.truncated, true)
  assert.ok(reseed.historyChars <= RESEED_HISTORY_CAP)
  assert.ok(reseed.text.includes("<conversation_history>"))
  assert.ok(reseed.text.includes("Turn 20:"))
  assert.ok(!reseed.text.includes("Turn 1:"))
  assert.ok(reseed.text.includes("<partial_progress>"))
  assert.ok(reseed.text.includes("<workspace_files>"))
  assert.deepEqual(reseed.includedFiles, ["sample.txt"])
  assert.ok(!reseed.text.includes("SECRET_VALUE_999999"))
  assert.ok(!reseed.text.includes("topsecret"))
  assert.ok(!reseed.text.includes("abcdef1234567890xyz"))

  const delta = buildHandoffPrompt({
    mode: "delta",
    prompt: "Next question",
    transcript: [{ seq: 5, role: "assistant", provider: "claude", text: "Claude handled turn 2." }],
    fromLabel: "Claude Code · 로컬 CLI",
    toLabel: "Codex · 메인",
  })
  assert.ok(delta.text.includes("<conversation_updates>"))
  assert.ok(!delta.text.includes("<conversation_history>"))
  assert.ok(delta.text.includes("Claude handled turn 2."))
})

test("Claude and Gemini NDJSON parsers and CLI adapters enforce billing guards and session expiry", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick cli "))
  const app = new Runtime(folder)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // Parser checks
  const validAuth = parseClaudeAuthStatus(
    JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "alice@example.com",
      subscriptionType: "max",
    }),
    "acc1",
  )
  assert.equal(validAuth.status.signedIn, true)
  assert.equal(validAuth.status.reason, "")
  assert.equal(validAuth.status.label, "a•••@example.com")
  assert.ok(validAuth.identity.length === 64)

  const apiKeyAuth = parseClaudeAuthStatus(
    JSON.stringify({ loggedIn: true, authMethod: "api_key", email: "alice@example.com" }),
    "acc1",
  )
  assert.match(apiKeyAuth.status.reason, /Console API/)

  assert.deepEqual(
    parseClaudeStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_1" })),
    { kind: "init", sessionId: "sess_1" },
  )
  assert.deepEqual(
    parseClaudeStreamLine(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "안녕" } },
      }),
    ),
    { kind: "delta", text: "안녕" },
  )
  const rl = parseClaudeStreamLine(
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: 1800000000000,
        rateLimitType: "five_hour",
        isUsingOverage: true,
      },
    }),
  )
  assert.equal(rl.kind, "rate_limit")
  if (rl.kind === "rate_limit") {
    assert.equal(rl.resetsAt, 1800000000)
    assert.equal(rl.durationMins, 300)
    assert.equal(rl.isUsingOverage, true)
    assert.equal(rl.remaining, 0)
  }

  assert.deepEqual(parseGeminiStreamLine(JSON.stringify({ type: "init", session_id: "gem_1" })), {
    kind: "init",
    sessionId: "gem_1",
    model: undefined,
  })
  assert.deepEqual(
    parseGeminiStreamLine(JSON.stringify({ type: "message", role: "assistant", content: "hello" })),
    { kind: "delta", text: "hello" },
  )

  // ClaudeCliAdapter: confirm -> stream -> overage fail-closed -> session expired
  const claudeAccount: WebAccount = {
    id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    provider: "claude",
    name: "Claude 로컬",
    browser: "edge",
    hostCli: true,
  }
  let streamMode: "ok" | "overage" | "expired" = "ok"
  const claudeAdapter = new ClaudeCliAdapter(app.store, folder, {
    findBinary: () => "/usr/bin/claude",
    exec: async (_bin, args) => {
      if (args[0] === "auth" && args[1] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: "claude.ai",
            email: "dev@example.com",
            subscriptionType: "pro",
          }),
          stderr: "",
        }
      }
      return { code: 0, stdout: "", stderr: "" }
    },
    stream: async (_bin, args, opts) => {
      if (streamMode === "ok") {
        opts.onLine(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_s1" }))
        opts.onLine(
          JSON.stringify({
            type: "stream_event",
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Result with password=secretpass123" },
            },
          }),
        )
        opts.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false }))
        return { code: 0, stderr: "" }
      }
      if (streamMode === "overage") {
        opts.onLine(
          JSON.stringify({
            type: "rate_limit_event",
            rate_limit_info: { status: "allowed_warning", resetsAt: 1800001234, isUsingOverage: true },
          }),
        )
        return { code: 0, stderr: "" }
      }
      assert.ok(args.includes("--resume"))
      opts.onLine(JSON.stringify({ type: "result", is_error: true, result: "Error: session_not_found" }))
      return { code: 1, stderr: "" }
    },
  })

  const inspected = await claudeAdapter.inspect(claudeAccount, AbortSignal.timeout(5000))
  assert.equal(inspected.status.signedIn, true)
  assert.equal(inspected.status.confirmed, false)
  app.store.put("approvals", { id: claudeAccount.id, identity: inspected.identity })

  const chunks: string[] = []
  const okTurn = await claudeAdapter.turn({
    account: claudeAccount,
    prompt: "hello",
    signal: AbortSignal.timeout(5000),
    onDelta: (c) => chunks.push(c),
  })
  assert.equal(okTurn.sessionId, "claude_s1")
  assert.ok(!okTurn.text.includes("secretpass123"))

  streamMode = "overage"
  await assert.rejects(
    claudeAdapter.turn({
      account: claudeAccount,
      prompt: "hello",
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    }),
    (err: unknown) => err instanceof Stop && err.state === "quota" && err.resumeAt === 1800001234,
  )

  streamMode = "expired"
  await assert.rejects(
    claudeAdapter.turn({
      account: claudeAccount,
      prompt: "hello",
      sessionId: "stale_sess",
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    }),
    (err: unknown) => err instanceof SessionExpiredError,
  )

  // GeminiCliAdapter: isolated settings detection, streaming, 429 quota, IneligibleTierError
  const geminiAccount: WebAccount = {
    id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    provider: "gemini",
    name: "Gemini Work",
    browser: "edge",
  }
  const isolatedGeminiDir = path.join(folder, "gemini", geminiAccount.id, ".gemini")
  mkdirSync(isolatedGeminiDir, { recursive: true })
  writeFileSync(path.join(isolatedGeminiDir, "settings.json"), JSON.stringify({ selectedAuthType: "vertex-ai" }))

  let geminiMode: "ok" | "quota" | "ineligible" = "ok"
  const geminiAdapter = new GeminiCliAdapter(app.store, folder, {
    findBinary: () => "/usr/bin/gemini",
    exec: async () => ({ code: 0, stdout: "0.9.0", stderr: "" }),
    stream: async (_bin, _args, opts) => {
      if (geminiMode === "ok") {
        opts.onLine(JSON.stringify({ type: "init", session_id: "gem_s1" }))
        opts.onLine(JSON.stringify({ type: "message", role: "assistant", content: "Gemini OK" }))
        opts.onLine(JSON.stringify({ type: "result", status: "success" }))
        return { code: 0, stderr: "" }
      }
      if (geminiMode === "quota") {
        opts.onLine(JSON.stringify({ type: "error", message: "429 RESOURCE_EXHAUSTED retry after 10m" }))
        return { code: 1, stderr: "" }
      }
      opts.onLine(JSON.stringify({ type: "error", message: "IneligibleTierError: consumer login deprecated" }))
      return { code: 1, stderr: "" }
    },
  })

  const gemInspected = await geminiAdapter.inspect(geminiAccount, AbortSignal.timeout(5000))
  assert.equal(gemInspected.status.signedIn, true)
  app.store.put("approvals", { id: geminiAccount.id, identity: gemInspected.identity })

  const gemRes = await geminiAdapter.turn({
    account: geminiAccount,
    prompt: "hi",
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
  })
  assert.equal(gemRes.text, "Gemini OK")
  assert.equal(gemRes.sessionId, "gem_s1")

  geminiMode = "quota"
  await assert.rejects(
    geminiAdapter.turn({
      account: geminiAccount,
      prompt: "hi",
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    }),
    (err: unknown) => err instanceof Stop && err.state === "quota" && typeof err.resumeAt === "number",
  )

  geminiMode = "ineligible"
  await assert.rejects(
    geminiAdapter.turn({
      account: geminiAccount,
      prompt: "hi",
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    }),
    (err: unknown) => err instanceof Stop && err.state === "authentication",
  )
})

test("auto-linking, detectAccounts, priority order, and account deletion stay consistent", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick detect "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const makeHostAdapter = (idSeed: string, label: string): ProviderAdapter => ({
    inspect: async (account) => ({
      identity: idSeed,
      status: {
        signedIn: true,
        label,
        confirmed: app.store.list("approvals").some((a) => a.id === account.id && a.identity === idSeed),
        reason: "",
      },
    }),
    detectHost: async () => ({
      identity: idSeed,
      status: { signedIn: true, label, confirmed: false, reason: "" },
    }),
    login: async () => ({
      identity: idSeed,
      status: { signedIn: true, label, confirmed: false, reason: "" },
    }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "로그아웃했습니다." }),
    turn: async () => ({ text: "ok" }),
  })

  const router = new ProviderRouter(app, dummyCodex(app, folder), {
    claude: makeHostAdapter("claude_id_hash", "c•••@example.com"),
    gemini: makeHostAdapter("gemini_id_hash", "Gemini CLI (vertex)"),
  })

  const detected1 = await router.detectAccounts()
  assert.equal(detected1.length, 2)
  assert.deepEqual(
    detected1.map((a) => a.provider),
    ["claude", "gemini"],
  )
  // Idempotent on second call
  const detected2 = await router.detectAccounts()
  assert.equal(detected2.length, 0)

  const config = router.getFailover()
  assert.equal(config.order.length, 2)
  const [claudeAcc, geminiAcc] = detected1

  // Reorder to [gemini, claude]
  router.saveFailover({ ...config, order: [geminiAcc.id, claudeAcc.id] })
  assert.deepEqual(router.getFailover().order, [geminiAcc.id, claudeAcc.id])

  // Confirm both via accountAction and check poolStatus
  const claudeConfirmed = await router.accountAction(claudeAcc.id, "confirm")
  assert.equal(claudeConfirmed.confirmed, true)
  const geminiConfirmed = await router.accountAction(geminiAcc.id, "confirm")
  assert.equal(geminiConfirmed.confirmed, true)
  const pool = await router.poolStatus(false)
  assert.equal(pool.length, 2)
  assert.equal(pool[0].accountId, geminiAcc.id)
  assert.equal(pool[0].eligible, true)
  assert.equal(pool[1].accountId, claudeAcc.id)
  assert.equal(pool[1].eligible, true)

  // Deleting an account prunes failover order, cooldowns, quotas, and activeAccount
  const session = app.overview().selected
  profiles.selectAutoSwitch(session, true)
  await profiles.remove(geminiAcc.id)
  assert.deepEqual(router.getFailover().order, [claudeAcc.id])
  assert.equal(app.store.find("quotas", geminiAcc.id), undefined)
  assert.equal(app.store.find("cooldowns", geminiAcc.id), undefined)
})

test("Codex -> Claude -> Gemini failover preserves partial output, deduplicates same identity, keeps stickiness, and recovers priority with delta updates", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick failover "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  const sessionId = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const codex1 = profiles.add("codex", "Codex 주계정", "edge")
  const codex2 = profiles.add("codex", "Codex 중복계정", "edge")
  const claude1 = profiles.add("claude", "Claude 개인", "edge")
  const gemini1 = profiles.add("gemini", "Gemini 보조", "edge")

  const calls: Array<{ accountId: string; prompt: string; sessionId?: string }> = []
  let codexTurnCount = 0
  let codexExpireOnce = false
  let claudeQuotaOnTurn = false

  const sharedCodexIdentity = "same_chatgpt_identity_hash"
  const codexAdapter: ProviderAdapter = {
    inspect: async () => ({
      identity: sharedCodexIdentity,
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    login: async () => ({
      identity: sharedCodexIdentity,
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts: ProviderTurnOptions): Promise<ProviderTurnResult> => {
      calls.push({ accountId: opts.account.id, prompt: opts.prompt, sessionId: opts.sessionId })
      if (opts.account.id === codex2.id) {
        throw new Error("codex2 should have been skipped via same-identity dedupe!")
      }
      codexTurnCount++
      if (codexTurnCount === 1) {
        opts.onSession?.("codex_thread_1", sharedCodexIdentity)
        opts.onDelta("Codex turn 0 answer.")
        return { text: "Codex turn 0 answer.", sessionId: "codex_thread_1", identity: sharedCodexIdentity }
      }
      if (codexTurnCount === 2) {
        opts.onDelta("Partial draft from Codex ")
        throw new Stop("quota", "Codex 한도 소진", Math.floor(Date.now() / 1000) + 600)
      }
      if (codexExpireOnce && opts.sessionId) {
        codexExpireOnce = false
        throw new SessionExpiredError("thread expired")
      }
      opts.onDelta("Codex recovered answer.")
      return {
        text: "Codex recovered answer.",
        sessionId: opts.sessionId ?? "codex_thread_2",
        identity: sharedCodexIdentity,
      }
    },
  }

  const claudeAdapter: ProviderAdapter = {
    inspect: async () => ({
      identity: "claude_unique_id",
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    login: async () => ({
      identity: "claude_unique_id",
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      calls.push({ accountId: opts.account.id, prompt: opts.prompt, sessionId: opts.sessionId })
      if (claudeQuotaOnTurn) {
        throw new Stop("quota", "Claude 5시간 한도 소진", Math.floor(Date.now() / 1000) + 600)
      }
      opts.onSession?.("claude_sess_1", "claude_unique_id")
      const reply = opts.sessionId ? "Claude sticky follow-up." : "Claude continued seamlessly."
      opts.onDelta(reply)
      return { text: reply, sessionId: "claude_sess_1", identity: "claude_unique_id" }
    },
  }

  const geminiAdapter: ProviderAdapter = {
    inspect: async () => ({
      identity: "gemini_unique_id",
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    login: async () => ({
      identity: "gemini_unique_id",
      status: { signedIn: true, confirmed: true, reason: "" },
    }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      calls.push({ accountId: opts.account.id, prompt: opts.prompt, sessionId: opts.sessionId })
      opts.onSession?.("gemini_sess_1", "gemini_unique_id")
      opts.onDelta("Gemini took over cleanly.")
      return { text: "Gemini took over cleanly.", sessionId: "gemini_sess_1", identity: "gemini_unique_id" }
    },
  }

  const router = new ProviderRouter(app, dummyCodex(app, folder), {
    codexAdapter,
    claude: claudeAdapter,
    gemini: geminiAdapter,
  })
  app.engine.direct = router.direct

  // Seed codex2 cached identity so same-account deduplication works before calling codex2
  await router.poolStatus(true)
  router.saveFailover({
    enabled: true,
    order: [codex1.id, codex2.id, claude1.id, gemini1.id],
    autoResume: true,
    includeFiles: false,
  })
  profiles.selectAutoSwitch(sessionId, true)

  // Turn 0: Codex1 handles normally and saves native thread codex_thread_1
  const run0 = app.send(sessionId, "First prompt for Codex")
  const res0 = await waitRun(app, sessionId, run0)
  assert.equal(res0.state, "complete")
  assert.equal(res0.activeProvider, "codex")
  assert.equal(res0.activeAccount, codex1.id)

  // Turn 1: Codex1 streams partial then hits quota -> skips codex2 (same identity) -> hands off to Claude1 with partial
  const run1 = app.send(sessionId, "Second prompt hitting Codex limit")
  const res1 = await waitRun(app, sessionId, run1)
  assert.equal(res1.state, "complete")
  assert.equal(res1.activeProvider, "claude")
  assert.equal(res1.activeAccount, claude1.id)

  const eventsAfter1 = app.session(sessionId).events
  assert.ok(eventsAfter1.some((e) => e.kind === "profile_skip" && e.body.accountId === codex2.id))
  assert.ok(eventsAfter1.some((e) => e.kind === "handoff" && e.body.accountId === claude1.id && e.body.hasPartial === true))
  const claudeFirstCall = calls.find((c) => c.accountId === claude1.id)!
  assert.ok(claudeFirstCall.prompt.includes("<conversation_history>"))
  assert.ok(claudeFirstCall.prompt.includes("<partial_progress>"))
  assert.ok(claudeFirstCall.prompt.includes("Partial draft from Codex"))

  // Turn 2: Codex1 still in cooldown -> stays sticky on Claude1 with native --resume and NO redundant history wrapper
  const run2 = app.send(sessionId, "Sticky follow-up on Claude")
  const res2 = await waitRun(app, sessionId, run2)
  assert.equal(res2.state, "complete")
  assert.equal(res2.activeAccount, claude1.id)
  const claudeSecondCall = calls.at(-1)!
  assert.equal(claudeSecondCall.accountId, claude1.id)
  assert.equal(claudeSecondCall.sessionId, "claude_sess_1")
  assert.equal(claudeSecondCall.prompt, "Sticky follow-up on Claude")

  // Turn 3: Claude1 also hits quota -> cascades to Gemini1 with full history reseed
  claudeQuotaOnTurn = true
  const run3 = app.send(sessionId, "Cascade to Gemini")
  const res3 = await waitRun(app, sessionId, run3)
  assert.equal(res3.state, "complete")
  assert.equal(res3.activeProvider, "gemini")
  const geminiCall = calls.at(-1)!
  assert.equal(geminiCall.accountId, gemini1.id)
  assert.ok(geminiCall.prompt.includes("<conversation_history>"))
  assert.ok(geminiCall.prompt.includes("Claude sticky follow-up."))

  // Turn 4: Codex1 cooldown expires -> priority automatically recovers to Codex1 with ONLY delta updates (Turns 1-3, NOT Turn 0)
  router.clearCooldown(codex1.id)
  const run4 = app.send(sessionId, "Back to Codex priority 1")
  const res4 = await waitRun(app, sessionId, run4)
  assert.equal(res4.state, "complete")
  assert.equal(res4.activeAccount, codex1.id)
  const codexRecoveryCall = calls.at(-1)!
  assert.equal(codexRecoveryCall.accountId, codex1.id)
  assert.equal(codexRecoveryCall.sessionId, "codex_thread_1")
  assert.ok(codexRecoveryCall.prompt.includes("<conversation_updates>"))
  assert.ok(!codexRecoveryCall.prompt.includes("Codex turn 0 answer."))
  assert.ok(codexRecoveryCall.prompt.includes("Gemini took over cleanly."))

  // Turn 5: Expired native session on Codex1 automatically retries in reseed mode
  codexExpireOnce = true
  const run5 = app.send(sessionId, "Handle expired native thread")
  const res5 = await waitRun(app, sessionId, run5)
  assert.equal(res5.state, "complete")
  const retryCall = calls.at(-1)!
  assert.equal(retryCall.accountId, codex1.id)
  assert.equal(retryCall.sessionId, undefined)
  assert.ok(retryCall.prompt.includes("<conversation_history>"))

  // New session inherits autoSwitch mode but clears activeAccount and transcript
  const nextSession = app.new_session()
  assert.equal(nextSession.autoSwitch, true)
  assert.equal(nextSession.activeAccount, undefined)
  assert.deepEqual(app.session(nextSession.id).events, [])
})

test("all-exhausted waits for earliest resetsAt and auto-resumes live and across restart, while cancel never fails over", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick autoresume "))
  let app = new Runtime(folder)
  const { host } = makeHost()
  let profiles = new CloudProfiles(app, host)
  const sessionId = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const codexAcc = profiles.add("codex", "Codex 1", "edge")
  const claudeAcc = profiles.add("claude", "Claude 1", "edge")

  let codexResetUntil = 0
  let claudeResetUntil = 0
  let codexBlockForCancel = false
  let claudeCalledOnCancel = false

  const makeAdapters = () => {
    const codexAdapter: ProviderAdapter = {
      inspect: async () => ({ identity: "c1", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "c1", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async (opts) => {
        if (codexBlockForCancel) {
          await sleep(5000, undefined, { signal: opts.signal })
        }
        const now = Math.floor(Date.now() / 1000)
        if (now < codexResetUntil) {
          throw new Stop("quota", "Codex 일시 소진", codexResetUntil)
        }
        opts.onDelta("Recovered after reset!")
        return { text: "Recovered after reset!", sessionId: "codex_ok", identity: "c1" }
      },
    }
    const claudeAdapter: ProviderAdapter = {
      inspect: async () => ({ identity: "cl1", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "cl1", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async () => {
        if (codexBlockForCancel) claudeCalledOnCancel = true
        const now = Math.floor(Date.now() / 1000)
        if (now < claudeResetUntil) {
          throw new Stop("quota", "Claude 장기 소진", claudeResetUntil)
        }
        return { text: "Claude ok", sessionId: "cl_ok", identity: "cl1" }
      },
    }
    return { codexAdapter, claudeAdapter }
  }

  let adapters = makeAdapters()
  let router = new ProviderRouter(app, dummyCodex(app, folder), {
    codexAdapter: adapters.codexAdapter,
    claude: adapters.claudeAdapter,
  })
  app.engine.direct = router.direct
  router.saveFailover({
    enabled: true,
    order: [codexAcc.id, claudeAcc.id],
    autoResume: true,
    includeFiles: false,
  })
  profiles.selectAutoSwitch(sessionId, true)

  // 1. Live auto-resume: both exhausted, Codex resets in 1s, Claude in 600s -> waiting with earliest reset -> auto-resumes!
  const now1 = Math.floor(Date.now() / 1000)
  codexResetUntil = now1 + 1
  claudeResetUntil = now1 + 600
  const run1 = app.send(sessionId, "Wait for earliest reset")
  const waiting1 = await waitState(app, sessionId, run1, "waiting")
  assert.equal(waiting1.resumeAt, codexResetUntil)
  const completed1 = await waitState(app, sessionId, run1, "complete", 5000)
  assert.equal(completed1.activeAccount, codexAcc.id)
  assert.ok(app.session(sessionId).events.some((e) => e.kind === "auto_resume" && e.run === run1))

  // 2. Auto-resume survives app restart!
  const now2 = Math.floor(Date.now() / 1000)
  codexResetUntil = now2 + 2
  claudeResetUntil = now2 + 600
  const run2 = app.send(sessionId, "Resume after restart")
  const waiting2 = await waitState(app, sessionId, run2, "waiting")
  assert.equal(waiting2.resumeAt, codexResetUntil)

  await app.close()
  app = new Runtime(folder)
  profiles = new CloudProfiles(app, host)
  adapters = makeAdapters()
  router = new ProviderRouter(app, dummyCodex(app, folder), {
    codexAdapter: adapters.codexAdapter,
    claude: adapters.claudeAdapter,
  })
  app.engine.direct = router.direct
  app.engine.syncAutoResume()

  const completed2 = await waitState(app, sessionId, run2, "complete", 6000)
  assert.equal(completed2.activeAccount, codexAcc.id)

  // 3. autoResume: false suppresses automatic resume until manual resume
  router.saveFailover({
    enabled: true,
    order: [codexAcc.id, claudeAcc.id],
    autoResume: false,
    includeFiles: false,
  })
  const now3 = Math.floor(Date.now() / 1000)
  codexResetUntil = now3 + 1
  claudeResetUntil = now3 + 600
  const run3 = app.send(sessionId, "Manual resume only")
  await waitState(app, sessionId, run3, "waiting")
  await sleep(1400)
  assert.equal(app.session(sessionId).runs.find((r) => r.id === run3)?.state, "waiting")
  app.control(run3, "resume")
  const completed3 = await waitState(app, sessionId, run3, "complete", 4000)
  assert.equal(completed3.state, "complete")

  // 4. User cancel never triggers failover to next account
  codexResetUntil = 0
  codexBlockForCancel = true
  const run4 = app.send(sessionId, "Cancel me immediately")
  await sleep(80)
  app.control(run4, "cancel")
  const cancelled4 = await waitState(app, sessionId, run4, "cancelled", 4000)
  assert.equal(cancelled4.state, "cancelled")
  assert.equal(claudeCalledOnCancel, false)
})

test("includeFiles respects opt-in setting and buildWebHandoff redacts secrets", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick files "))
  const app = new Runtime(folder)
  const { host, clipboard } = makeHost()
  const profiles = new CloudProfiles(app, host)
  const sessionId = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const overview = app.overview()
  const projectRoot = app.store.get("resources", overview.resources[0].id).root
  writeFileSync(path.join(projectRoot, "notes.txt"), "approved project notes")
  writeFileSync(path.join(projectRoot, ".env"), "API_KEY=do_not_read_me")
  app.configure_session(sessionId, overview.resources[0].id, ["notes.txt"], overview.sessions[0].profiles)

  const claudeAcc = profiles.add("claude", "Claude Web", "edge")
  const seenPrompts: string[] = []
  const claudeAdapter: ProviderAdapter = {
    inspect: async () => ({ identity: "cl", status: { signedIn: true, confirmed: true, reason: "" } }),
    login: async () => ({ identity: "cl", status: { signedIn: true, confirmed: true, reason: "" } }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      seenPrompts.push(opts.prompt)
      opts.onDelta("Done with notes.")
      return { text: "Done with notes.", sessionId: "s1", identity: "cl" }
    },
  }

  const router = new ProviderRouter(app, dummyCodex(app, folder), { claude: claudeAdapter })
  app.engine.direct = router.direct
  router.saveFailover({ enabled: true, order: [claudeAcc.id], autoResume: true, includeFiles: false })
  profiles.selectAutoSwitch(sessionId, true)

  const run1 = app.send(sessionId, "First without files")
  await waitRun(app, sessionId, run1)
  assert.ok(!seenPrompts[0].includes("approved project notes"))

  router.saveFailover({ enabled: true, order: [claudeAcc.id], autoResume: true, includeFiles: true })
  const run2 = app.send(sessionId, "Second with files and password=leakcheck")
  await waitRun(app, sessionId, run2)
  assert.ok(seenPrompts[1].includes("<workspace_files>"))
  assert.ok(seenPrompts[1].includes("approved project notes"))
  assert.ok(!seenPrompts[1].includes("leakcheck"))

  const handoffText = router.buildWebHandoff(sessionId)
  assert.ok(handoffText.includes("Done with notes."))
  assert.ok(!handoffText.includes("leakcheck"))
  await profiles.handoffWeb(sessionId, claudeAcc.id, handoffText)
  assert.equal(clipboard(), handoffText)
})

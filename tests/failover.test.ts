import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { Stop } from "../src/core/agents.ts"
import { directory } from "../src/core/files.ts"
import { Runtime } from "../src/core/runtime.ts"
import { discoverWorkspaceCapabilities } from "../src/desktop/capabilities.ts"
import { CloudProfiles } from "../src/desktop/cloud.ts"
import {
  ClaudeCliAdapter,
  CommandCodeCliAdapter,
  GeminiCliAdapter,
  SessionExpiredError,
  cliInstallSpec,
  extractTrustedAuthUrl,
  installOfficialCli,
  isAntigravityIdeBinary,
  isWindowsSystemCmd,
  parseAgyModelsOutput,
  parseAgyStreamLine,
  parseAgyUsageJson,
  parseClaudeAuthStatus,
  parseClaudeStreamLine,
  parseCommandCodeStatus,
  parseCommandCodeStreamLine,
  parseGeminiStreamLine,
  resolveSpawnTarget,
  type ProviderAdapter,
  type ProviderToolEvent,
  type ProviderTurnOptions,
  type ProviderTurnResult,
} from "../src/desktop/cli.ts"
import { Subscriptions, type Rpc } from "../src/desktop/codex.ts"
import {
  RESEED_HISTORY_CAP,
  buildHandoffPrompt,
  classifyProviderError,
  parseResetTime,
  readGitWorkspaceState,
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
  // The quota clock may be frozen. Keep polling deadlines on real elapsed time.
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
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
  // Advance only after observing "waiting", even when setup spans a second boundary.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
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
  t.mock.timers.tick(1100)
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

  t.mock.timers.tick(2100)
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
  t.mock.timers.tick(1100)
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

test("1:1 zero-overhead parity passes exact prompts on normal turns, enforces real cwd, clamps read-only folders, and tracks token usage", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick zero-overhead "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  const sessionId = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const claudeAcc = profiles.add("claude", "Claude Native", "edge")
  const observed: Array<{
    prompt: string
    cwd?: string
    agentMode?: string
    effort?: string
    model?: string
    sessionId?: string
  }> = []

  const claudeAdapter: ProviderAdapter = {
    inspect: async () => ({ identity: "cl_nat", status: { signedIn: true, confirmed: true, reason: "" } }),
    login: async () => ({ identity: "cl_nat", status: { signedIn: true, confirmed: true, reason: "" } }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      observed.push({
        prompt: opts.prompt,
        cwd: opts.cwd,
        agentMode: opts.agentMode,
        effort: opts.effort,
        model: opts.model,
        sessionId: opts.sessionId,
      })
      opts.onTool?.({ tool: "Read", summary: "sample.txt", status: "done" })
      opts.onDelta("Fixed bug in sample.txt.")
      return {
        text: "Fixed bug in sample.txt.",
        sessionId: "claude_native_1",
        identity: "cl_nat",
        usage: { input: 1200, cacheRead: 9600, output: 320 },
      }
    },
  }

  const router = new ProviderRouter(app, dummyCodex(app, folder), { claude: claudeAdapter })
  app.engine.direct = router.direct
  router.saveFailover({
    enabled: true,
    order: [claudeAcc.id],
    autoResume: true,
    includeFiles: false,
    agentMode: "auto",
    effort: "high",
    webSearch: true,
    inheritHostConfig: true,
    models: { claude: "claude-sonnet-4-6" },
  })
  profiles.selectAutoSwitch(sessionId, true)

  const overview = app.overview()
  const projectRoot = app.store.get("resources", overview.resources[0].id).root

  // Turn 0: exact raw prompt, real workspace cwd, 0 overhead chars
  const run0 = app.send(sessionId, "Fix the parser bug in sample.txt")
  const res0 = await waitRun(app, sessionId, run0)
  assert.equal(res0.state, "complete")
  assert.equal(observed[0].prompt, "Fix the parser bug in sample.txt")
  assert.equal(observed[0].cwd, projectRoot)
  assert.equal(observed[0].agentMode, "auto")
  assert.equal(observed[0].effort, "high")
  assert.equal(observed[0].model, "claude-sonnet-4-6")
  assert.equal(res0.usage?.overheadChars, 0)
  assert.equal(res0.usage?.input, 1200)
  assert.equal(res0.usage?.cacheRead, 9600)
  assert.ok(app.session(sessionId).events.some((e) => e.kind === "agent_tool" && e.body.tool === "Read"))

  // Turn 1 (follow-up on same provider): native --resume, exact raw prompt, 0 overhead chars
  const run1 = app.send(sessionId, "Now run the tests")
  const res1 = await waitRun(app, sessionId, run1)
  assert.equal(res1.state, "complete")
  assert.equal(observed[1].prompt, "Now run the tests")
  assert.equal(observed[1].sessionId, "claude_native_1")
  assert.equal(res1.usage?.overheadChars, 0)

  // Read-only registered folder automatically clamps write modes down to "plan"
  const roDir = mkdtempSync(path.join(tmpdir(), "agentrick ro "))
  t.after(() => rmSync(roDir, { force: true, recursive: true, maxRetries: 5 }))
  const roRes = app.register(roDir, "읽기 전용 저장소", false)
  app.configure_session(sessionId, roRes.id, [], overview.sessions[0].profiles)
  const run2 = app.send(sessionId, "Analyze this repo")
  await waitRun(app, sessionId, run2)
  assert.equal(observed[2].agentMode, "plan")
})

test("native Claude tools, Antigravity (agy) CLI, and Command Code local CLI adapters work end-to-end", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick native-clis "))
  const rawWorkspace = path.join(folder, "repo")
  mkdirSync(rawWorkspace, { recursive: true })
  const workspace = directory(rawWorkspace)
  const app = new Runtime(folder)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // 1. ClaudeCliAdapter in native agent mode: NO --tools "", real cwd, parses tool_use + usage
  const claudeAcc: WebAccount = {
    id: "cccccccccccccccccccccccccccccccc",
    provider: "claude",
    name: "Claude Dev",
    browser: "edge",
    hostCli: true,
  }
  let claudeArgs: string[] = []
  let claudeCwd = ""
  const claudeTools: ProviderToolEvent[] = []
  const claudeAdapter = new ClaudeCliAdapter(app.store, folder, {
    findBinary: () => "/usr/bin/claude",
    exec: async () => ({
      code: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        email: "coder@example.com",
        subscriptionType: "max",
      }),
      stderr: "",
    }),
    stream: async (_bin, args, opts) => {
      claudeArgs = args
      claudeCwd = opts.cwd
      opts.onLine(
        JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "cl_agent_1",
          mcp_servers: [{ name: "github" }],
        }),
      )
      opts.onLine(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/app.ts" } }],
          },
        }),
      )
      opts.onLine(
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", is_error: false, content: "ok" }] },
        }),
      )
      opts.onLine(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Edited src/app.ts." } },
        }),
      )
      opts.onLine(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "cl_agent_1",
          usage: { input_tokens: 500, cache_read_input_tokens: 4500, output_tokens: 150 },
        }),
      )
      return { code: 0, stderr: "" }
    },
  })
  const clInspected = await claudeAdapter.inspect(claudeAcc, AbortSignal.timeout(5000))
  app.store.put("approvals", { id: claudeAcc.id, identity: clInspected.identity })
  const clRes = await claudeAdapter.turn({
    account: claudeAcc,
    prompt: "Edit src/app.ts",
    cwd: workspace,
    agentMode: "auto",
    effort: "high",
    model: "claude-opus-4-6",
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
    onTool: (ev) => claudeTools.push(ev),
  })
  assert.ok(!claudeArgs.includes("--tools"))
  assert.ok(claudeArgs.includes("--permission-mode"))
  assert.ok(claudeArgs.includes("auto"))
  assert.ok(claudeArgs.includes("--effort"))
  assert.ok(claudeArgs.includes("high"))
  assert.ok(claudeArgs.includes("--model"))
  assert.equal(claudeCwd, workspace)
  assert.ok(claudeTools.some((t) => t.tool === "MCP" && t.summary.includes("github")))
  assert.ok(claudeTools.some((t) => t.tool === "Edit" && t.summary.includes("src/app.ts")))
  assert.equal(clRes.usage?.cacheRead, 4500)

  // 2. Antigravity CLI (agy): agy usage --json, --mode auto, --conversation, step_update tools, exit code 3 quota
  const agyUsage = parseAgyUsageJson(
    JSON.stringify({
      email: "user@gmail.com",
      plan: "Google AI Ultra",
      quotas: [{ model: "gemini-4", remainingPercent: 72, resetsAt: "2026-12-21T00:00:00Z" }],
    }),
    "agy_acc",
  )
  assert.ok(agyUsage)
  assert.equal(agyUsage.status.cliFlavor, "agy")
  assert.deepEqual(agyUsage.status.remaining, [72])

  const agyStep = parseAgyStreamLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv_99",
        step_type: "tool",
        state: "DONE",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "npm test" } },
      },
    }),
  )
  assert.equal(agyStep.kind, "tool")
  if (agyStep.kind === "tool") {
    assert.equal(agyStep.event.tool, "run_command")
    assert.equal(agyStep.event.status, "done")
  }

  const geminiAcc: WebAccount = {
    id: "dddddddddddddddddddddddddddddddd",
    provider: "gemini",
    name: "Antigravity CLI",
    browser: "chrome",
    hostCli: true,
  }
  let agyArgs: string[] = []
  let agyQuotaMode = false
  const agyAdapter = new GeminiCliAdapter(app.store, folder, {
    findAgyBinary: () => "/usr/local/bin/agy",
    findBinary: () => undefined,
    exec: async (_bin, args) => {
      if (args[0] === "usage") {
        return {
          code: 0,
          stdout: JSON.stringify({
            email: "pro@gmail.com",
            plan: "Google AI Pro",
            quotas: [{ remainingPercent: 80 }],
          }),
          stderr: "",
        }
      }
      return { code: 0, stdout: "agy 1.5.29", stderr: "" }
    },
    stream: async (_bin, args, opts) => {
      agyArgs = args
      if (agyQuotaMode) return { code: 3, stderr: "quota reached" }
      opts.onLine(JSON.stringify({ event: "init", conversation_id: "agy_conv_1" }))
      opts.onLine(JSON.stringify({ event: "text_delta", delta: "Antigravity fixed it." }))
      opts.onLine(
        JSON.stringify({
          event: "result",
          status: "success",
          conversation_id: "agy_conv_1",
          usage: { input: 300, cache_read: 900, output: 110, thinking: 50 },
        }),
      )
      return { code: 0, stderr: "" }
    },
  })
  const agyInspected = await agyAdapter.inspect(geminiAcc, AbortSignal.timeout(5000))
  assert.equal(agyInspected.status.cliFlavor, "agy")
  app.store.put("approvals", { id: geminiAcc.id, identity: agyInspected.identity })
  const agyRes = await agyAdapter.turn({
    account: geminiAcc,
    prompt: "Run checks",
    cwd: workspace,
    agentMode: "accept-edits",
    effort: "medium",
    sessionId: "agy_conv_0",
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
  })
  assert.ok(agyArgs.includes("--mode") && agyArgs.includes("accept-edits"))
  assert.ok(agyArgs.includes("--conversation") && agyArgs.includes("agy_conv_0"))
  assert.equal(agyRes.usage?.thinking, 50)

  agyQuotaMode = true
  await assert.rejects(
    agyAdapter.turn({
      account: geminiAcc,
      prompt: "Hit quota",
      cwd: workspace,
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    }),
    (err: unknown) => err instanceof Stop && err.state === "quota",
  )

  // 3. Command Code local CLI (cmd / cmdc): Windows system cmd.exe guard, status, NDJSON stream
  assert.equal(isWindowsSystemCmd("C:\\Windows\\System32\\cmd.exe"), true)
  assert.equal(isWindowsSystemCmd("C:\\Users\\dev\\AppData\\Roaming\\npm\\cmdc.cmd"), false)

  const cmdStatus = parseCommandCodeStatus("Authenticated\nUser: dev@example.com\nPlan: goat\nSource: oauth", "c1")
  assert.equal(cmdStatus.status.signedIn, true)
  assert.equal(cmdStatus.status.plan, "goat")

  const cmdTool = parseCommandCodeStreamLine(
    JSON.stringify({
      type: "event",
      event: { type: "tool_running", toolName: "read_file", description: "src/index.ts" },
    }),
  )
  assert.equal(cmdTool.kind, "tool")

  const cmdAcc: WebAccount = {
    id: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    provider: "command",
    name: "Command Code 로컬",
    browser: "edge",
    hostCli: true,
  }
  let cmdArgs: string[] = []
  const cmdTools: ProviderToolEvent[] = []
  const cmdAdapter = new CommandCodeCliAdapter(app.store, folder, {
    findBinary: () => "/usr/local/bin/cmd",
    exec: async () => ({ code: 0, stdout: "User: open@example.com\nPlan: free\nSource: oauth", stderr: "" }),
    stream: async (_bin, args, opts) => {
      cmdArgs = args
      opts.onLine(
        JSON.stringify({
          type: "event",
          event: { type: "tool_running", toolName: "edit_file", description: "README.md" },
        }),
      )
      opts.onLine(
        JSON.stringify({
          type: "result",
          subtype: "success",
          sessionId: "cmd_sess_7",
          usage: { inputTokens: 400, outputTokens: 90 },
          finalText: "DeepSeek updated README.md.",
        }),
      )
      return { code: 0, stderr: "" }
    },
  })
  const cmdInspected = await cmdAdapter.inspect(cmdAcc, AbortSignal.timeout(5000))
  assert.equal(cmdInspected.status.signedIn, true)
  app.store.put("approvals", { id: cmdAcc.id, identity: cmdInspected.identity })
  const cmdRes = await cmdAdapter.turn({
    account: cmdAcc,
    prompt: "Update README",
    cwd: workspace,
    agentMode: "auto",
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
    onTool: (ev) => cmdTools.push(ev),
  })
  assert.ok(cmdArgs.includes("--accept-edits"))
  assert.ok(cmdArgs.includes("--output-format") && cmdArgs.includes("json"))
  assert.equal(cmdRes.sessionId, "cmd_sess_7")
  assert.equal(cmdRes.text, "DeepSeek updated README.md.")
  assert.ok(cmdTools.some((t) => t.tool === "edit_file"))
})

test("Codex workspace-write + web_search + item events, git handoff state, and secret-free MCP discovery", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick caps "))
  const rawWorkspace = path.join(folder, "project")
  const fakeHome = path.join(folder, "home")
  mkdirSync(rawWorkspace, { recursive: true })
  const workspace = directory(rawWorkspace)
  mkdirSync(path.join(fakeHome, ".codex"), { recursive: true })
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // 1. Codex asAdapter() passes workspaceWrite, cwd, web_search, effort, and streams tool items & usage
  const codexAcc = profiles.add("codex", "Codex Agent", "edge")
  let startParams: Record<string, unknown> = {}
  let turnParams: Record<string, unknown> = {}
  const codexTools: ProviderToolEvent[] = []
  const reviews: string[] = []
  const factory = async (): Promise<Rpc> => {
    let listener: Parameters<Rpc["listen"]>[0] = () => {}
    let review: Parameters<Rpc["listen"]>[1]
    return {
      close: async () => {},
      notice: async () => ({ threadId: "thread_ws_1", turn: { status: "completed" } }),
      listen: (cb, request) => {
        listener = cb
        review = request
      },
      call: async (method, params) => {
        if (method === "account/read") return { account: { email: "dev@openai.test", planType: "plus", type: "chatgpt" } }
        if (method === "account/rateLimits/read") {
          return {
            accountId: "acc_1",
            ordinaryUsageAllowed: true,
            rateLimits: {
              limitId: "codex",
              planType: "plus",
              credits: { balance: "0.00", hasCredits: false, unlimited: false },
              primary: { resetsAt: Math.floor(Date.now() / 1000) + 3600, usedPercent: 10 },
              secondary: null,
            },
          }
        }
        if (method === "thread/start" || method === "thread/resume") {
          startParams = params as Record<string, unknown>
          return { thread: { id: "thread_ws_1" } }
        }
        if (method === "turn/start") {
          turnParams = params as Record<string, unknown>
          assert.ok(review)
          const signal = AbortSignal.timeout(1000)
          const mcp = {
            method: "mcpServer/elicitation/request",
            params: {
              threadId: "thread_ws_1",
              serverName: "github",
              mode: "form",
              message: "Create a branch?",
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                tool_name: "create_branch",
                tool_params: { branch: "fix/tree", token: "sensitive" },
                persist: ["session", "always"],
              },
            },
          }
          const canApprove = turnParams.approvalPolicy === "on-request"
          assert.deepEqual(await review(mcp, signal), {
            action: canApprove ? "accept" : "decline", content: canApprove ? {} : null, _meta: null,
          })
          const result = await review({
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thread_ws_1", cwd: workspace, command: "npm run build" },
          }, signal)
          assert.deepEqual(result, { decision: "decline" })
          assert.deepEqual(await review({
            ...mcp, params: { ...mcp.params, mode: "url", url: "https://example.org/" },
          }, signal), { action: "decline", content: null, _meta: null })
          listener({
            method: "item/started",
            params: {
              threadId: "thread_ws_1",
              item: { type: "commandExecution", command: "npm test" },
            },
          })
          listener({
            method: "item/completed",
            params: {
              threadId: "thread_ws_1",
              item: { type: "webSearch", query: "node sqlite docs", status: "completed" },
            },
          })
          listener({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread_ws_1",
              tokenUsage: {
                last: { inputTokens: 800, cachedInputTokens: 600, outputTokens: 200, reasoningOutputTokens: 80 },
              },
            },
          })
          listener({
            method: "item/agentMessage/delta",
            params: { threadId: "thread_ws_1", delta: "Codex workspace reply." },
          })
          return {}
        }
        throw new Error(`unexpected ${method}`)
      },
    }
  }
  const subs = new Subscriptions(app.store, folder, factory, async () => {}, undefined, async ({ detail }) => {
    reviews.push(detail)
    return detail.includes("create_branch")
  })
  await subs.account(codexAcc.id, "confirm")
  const codexRes = await subs.asAdapter().turn({
    account: codexAcc,
    prompt: "Run tests and search docs",
    cwd: workspace,
    agentMode: "auto",
    effort: "high",
    model: "gpt-6.2-sol",
    imagePaths: [path.join(folder, "shot.png")],
    webSearch: true,
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
    onTool: (ev) => codexTools.push(ev),
  })
  assert.equal(startParams.sandbox, "workspace-write")
  assert.equal(startParams.approvalPolicy, "on-request")
  assert.equal(turnParams.approvalPolicy, "on-request")
  assert.equal(turnParams.approvalsReviewer, "user")
  assert.equal(startParams.model, "gpt-6.2-sol")
  assert.equal(turnParams.model, startParams.model)
  assert.deepEqual((turnParams.input as unknown[])[1], { type: "localImage", path: path.join(folder, "shot.png") })
  assert.equal(reviews.length, 2)
  assert.match(reviews[0], /fix\/tree/)
  assert.doesNotMatch(reviews[0], /sensitive/)
  assert.match(reviews[1], /npm run build/)
  assert.equal(startParams.cwd, workspace)
  assert.deepEqual(startParams.config, { web_search: "live" })
  assert.equal(turnParams.effort, "high")
  assert.equal((turnParams.sandboxPolicy as { type: string }).type, "workspaceWrite")
  assert.ok(codexTools.some((t) => t.tool === "Bash" && t.summary.includes("npm test")))
  assert.ok(codexTools.some((t) => t.tool === "WebSearch"))
  assert.equal(codexRes.usage?.input, 800)
  assert.equal(codexRes.usage?.cacheRead, 600)
  for (const agentMode of ["accept-edits", "plan", "chat"] as const) {
    await subs.asAdapter().turn({
      account: codexAcc,
      prompt: "Continue",
      sessionId: codexRes.sessionId,
      cwd: workspace,
      agentMode,
      signal: AbortSignal.timeout(5000),
      onDelta: () => {},
    })
    assert.equal(startParams.threadId, codexRes.sessionId)
    assert.equal(startParams.approvalPolicy, agentMode === "accept-edits" ? "on-request" : "never")
    assert.equal(turnParams.approvalPolicy, startParams.approvalPolicy)
  }
  assert.equal(reviews.length, 4)

  // 2. Workspace capabilities discovers CLAUDE.md, AGENTS.md, and MCP server names WITHOUT leaking secrets
  writeFileSync(path.join(workspace, "CLAUDE.md"), "# Claude instructions\n")
  writeFileSync(path.join(workspace, "AGENTS.md"), "# Shared agent instructions\n")
  writeFileSync(
    path.join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        postgres: { command: "npx", env: { DATABASE_URL: "postgres://user:SUPER_SECRET_PW@host/db" } },
      },
    }),
  )
  writeFileSync(
    path.join(fakeHome, ".codex", "config.toml"),
    '[mcp_servers.github]\ncommand = "gh"\n[mcp_servers.github.env]\nGITHUB_TOKEN = "ghp_DO_NOT_LEAK_12345"\n',
  )
  const caps = discoverWorkspaceCapabilities(
    workspace,
    {
      claude: { provider: "claude", running: false },
      gemini: { provider: "gemini", running: false },
    },
    {
      homeDir: fakeHome,
      findBinary: (name) => (name === "claude" || name === "agy" ? `/usr/bin/${name}` : undefined),
    },
  )
  assert.ok(caps.instructions.includes("CLAUDE.md"))
  assert.ok(caps.instructions.includes("AGENTS.md"))
  assert.ok(caps.mcpServers.some((s) => s.name === "postgres" && s.source === "workspace"))
  assert.ok(caps.mcpServers.some((s) => s.name === "github" && s.source === "codex"))
  assert.equal(caps.clis.gemini.flavor, "agy")
  const serialized = JSON.stringify(caps)
  assert.ok(!serialized.includes("SUPER_SECRET_PW"))
  assert.ok(!serialized.includes("ghp_DO_NOT_LEAK_12345"))

  // 3. readGitWorkspaceState returns "" on clean repo and compact summary on dirty repo
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: workspace, stdio: "ignore" })
  execFileSync("git", ["add", "."], { cwd: workspace, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "init"], { cwd: workspace, stdio: "ignore" })
  assert.equal(await readGitWorkspaceState(workspace), "")

  writeFileSync(path.join(workspace, "CLAUDE.md"), "# Updated Claude instructions\n")
  const dirtyState = await readGitWorkspaceState(workspace)
  assert.ok(dirtyState.includes("CLAUDE.md"))
})

test("one-click official CLI installer uses hardcoded vendor scripts, enforces confirmation, and refreshes account status", async (t) => {
  const winClaude = cliInstallSpec("claude", "win32")
  assert.equal(winClaude.executable, "powershell.exe")
  assert.equal(winClaude.displayCommand, "irm https://claude.ai/install.ps1 | iex")
  assert.ok(winClaude.args.join(" ").includes("https://claude.ai/install.ps1"))

  const winAgy = cliInstallSpec("gemini", "win32")
  assert.equal(winAgy.executable, "powershell.exe")
  assert.equal(winAgy.displayCommand, "irm https://antigravity.google/cli/install.ps1 | iex")
  assert.ok(winAgy.args.join(" ").includes("https://antigravity.google/cli/install.ps1"))

  const winCmd = cliInstallSpec("command", "win32")
  assert.equal(winCmd.displayCommand, "npm install -g command-code@latest")
  assert.equal(winCmd.requiresNode, true)

  const linuxAgy = cliInstallSpec("gemini", "linux")
  assert.equal(linuxAgy.executable, "bash")
  assert.equal(linuxAgy.displayCommand, "curl -fsSL https://antigravity.google/cli/install.sh | bash")

  // 1. Successful Antigravity install detects newly installed agy binary
  let installedAgy = false
  const okRes = await installOfficialCli("gemini", {
    platform: "win32",
    exec: async (bin, args) => {
      assert.equal(bin, "powershell.exe")
      assert.ok(args.join(" ").includes("antigravity.google/cli/install.ps1"))
      installedAgy = true
      return { code: 0, stdout: "Installed agy", stderr: "" }
    },
    findBinary: (name) => (installedAgy && name === "agy" ? "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe" : undefined),
  })
  assert.equal(okRes.installed, true)
  assert.equal(okRes.flavor, "agy")
  assert.match(okRes.message, /완료/)

  // 2. Missing Node.js for Command Code gives friendly Korean guidance
  await assert.rejects(
    installOfficialCli("command", {
      platform: "win32",
      exec: async () => ({ code: 2, stdout: "", stderr: "NODE_MISSING" }),
      findBinary: () => undefined,
    }),
    /Node\.js\(npm\)가 필요합니다/,
  )

  // 3. Installer errors redact sensitive patterns
  await assert.rejects(
    installOfficialCli("claude", {
      platform: "linux",
      exec: async () => ({ code: 1, stdout: "", stderr: "failed bearer secret_token_1234567890" }),
      findBinary: () => undefined,
    }),
    (err: Error) => {
      assert.ok(!err.message.includes("secret_token_1234567890"))
      return true
    },
  )

  // 4. ProviderRouter.installCli respects confirmation cancellation and refreshes status after approval
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick install "))
  const app = new Runtime(folder)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })
  const profiles = new CloudProfiles(app, {
    browsers: { default: "default" },
    open: async () => {},
    openExternal: async () => {},
    copy: () => {},
    confirmDelete: async () => true,
  })
  const claudeAcc = profiles.add("claude", "Claude 1", "default")
  const subs = new Subscriptions(app.store, folder, async () => ({}) as Rpc, async () => {})
  let confirmed = false
  let installCalls = 0
  let inspectCalls = 0
  const router = new ProviderRouter(app, subs, {
    claude: {
      inspect: async () => {
        inspectCalls++
        return {
          identity: "",
          status: {
            signedIn: false,
            cliInstalled: installCalls > 0,
            cliSource: "system",
            reason: installCalls > 0 ? "Claude CLI 로그인이 필요합니다." : "미설치",
            confirmed: false,
          },
        }
      },
      login: async () => {
        throw new Error("unused")
      },
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async () => {
        throw new Error("unused")
      },
    },
    confirmInstall: async () => confirmed,
    installCli: async (provider) => {
      installCalls++
      return {
        provider,
        installed: true,
        binary: "/usr/local/bin/claude",
        flavor: "claude",
        command: "curl -fsSL https://claude.ai/install.sh | bash",
        message: "설치 완료",
      }
    },
  })

  const canceled = await router.installCli("claude")
  assert.equal(canceled.canceled, true)
  assert.equal(canceled.installed, false)
  assert.equal(installCalls, 0)

  confirmed = true
  const installed = await router.installCli("claude")
  assert.equal(installed.installed, true)
  assert.equal(installCalls, 1)
  assert.equal(inspectCalls, 1)
  assert.equal(app.store.find("quotas", claudeAcc.id)?.status.cliInstalled, true)

  await assert.rejects(router.installCli("codex" as "claude"), /지원하지 않는/)
})

test("autopilot autoSync, quickConnect, confirmAllReady, desktop notifications, and folder/session GUI APIs work safely", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick autopilot "))
  const rawProjectDir = path.join(folder, "proj")
  mkdirSync(path.join(rawProjectDir, "src"), { recursive: true })
  const projectDir = directory(rawProjectDir)
  mkdirSync(path.join(projectDir, "node_modules", "pkg"), { recursive: true })
  mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  writeFileSync(path.join(projectDir, "README.md"), "# Project\n")
  writeFileSync(path.join(projectDir, "src", "index.ts"), "export const x = 1\n")
  writeFileSync(path.join(projectDir, ".env"), "API_KEY=do_not_list\n")
  writeFileSync(path.join(projectDir, "node_modules", "pkg", "index.js"), "ignored\n")
  writeFileSync(path.join(projectDir, ".git", "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(path.join(projectDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

  const app = new Runtime(path.join(folder, "data"))
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // 1. Visual file picker & folder permission/deletion APIs
  const registered = app.register(projectDir, "내 프로젝트", false)
  assert.equal(registered.write, false)
  const listed = app.list_folder_files(registered.id)
  assert.deepEqual(listed, ["README.md", "src/index.ts"])
  const toggled = app.set_folder_write(registered.id, true)
  assert.equal(toggled.write, true)
  assert.equal(app.overview().resources.find((r) => r.id === registered.id)?.write, true)

  // 2. Session rename & delete APIs
  const s1 = app.overview().selected
  const renamed = app.rename_session(s1, "백엔드 리팩터링")
  assert.equal(renamed.name, "백엔드 리팩터링")
  const s2 = app.new_session()
  app.configure_session(s2.id, registered.id, ["README.md"], s2.profiles)
  assert.equal(app.delete_folder(registered.id), true)
  assert.equal(app.session(s2.id).session.resource, "demo")
  assert.throws(() => app.delete_folder("demo"), /기본 예제 폴더/)
  assert.equal(app.delete_session(s2.id), true)
  assert.equal(app.delete_session(s1), true)
  // Deleting the final session automatically creates a fresh session so UI never breaks.
  assert.equal(app.overview().sessions.length, 1)

  // 3. Automation config persistence, quickConnect, confirmAllReady, autoSync, and notifications
  const currentSession = app.overview().selected
  const notifications: { title: string; body: string }[] = []
  let claudeSignedIn = false
  let claudeExhausted = false
  const subs = new Subscriptions(app.store, app.data, async () => ({}) as Rpc, async () => {})
  const router = new ProviderRouter(app, subs, {
    defaultBrowser: () => "default",
    onNotify: (title, body) => notifications.push({ title, body }),
    claude: {
      inspect: async (account) => {
        const confirmed = app.store.list("approvals").some((a) => a.id === account.id && a.identity === "id_cl")
        return {
          identity: claudeSignedIn ? "id_cl" : "",
          status: {
            signedIn: claudeSignedIn,
            cliInstalled: true,
            cliSource: "system",
            confirmed,
            reason: claudeSignedIn ? "" : "로그인이 필요합니다.",
          },
        }
      },
      login: async () => {
        claudeSignedIn = true
        return {
          identity: "id_cl",
          status: {
            signedIn: true,
            cliInstalled: true,
            cliSource: "system",
            confirmed: false,
            reason: "",
          },
        }
      },
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async () => {
        if (claudeExhausted) {
          throw new Stop("quota", "Claude limit reached", Math.floor(Date.now() / 1000) + 1800)
        }
        return { text: "claude ok" }
      },
    },
    gemini: {
      inspect: async (account) => {
        const confirmed = app.store.list("approvals").some((a) => a.id === account.id && a.identity === "id_gm")
        return {
          identity: "id_gm",
          status: {
            signedIn: true,
            cliInstalled: true,
            cliSource: "system",
            cliFlavor: "agy",
            confirmed,
            remaining: [88],
            reason: "",
          },
        }
      },
      detectHost: async () => ({
        identity: "id_gm",
        status: {
          signedIn: true,
          cliInstalled: true,
          cliSource: "system",
          cliFlavor: "agy",
          confirmed: false,
          remaining: [88],
          reason: "",
        },
      }),
      login: async () => {
        throw new Error("unused")
      },
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async ({ onDelta }) => {
        onDelta("gemini continued")
        return { text: "gemini continued" }
      },
    },
  })
  app.engine.direct = router.direct

  // quickConnect auto-creates Claude account and signs in without manual profile wizard
  const qc = await router.quickConnect("claude", currentSession)
  assert.equal(qc.created, true)
  assert.equal(qc.status.signedIn, true)
  assert.equal(qc.status.confirmed, false)

  // autoSync detects host Antigravity(agy) CLI automatically
  const synced = await router.autoSync(currentSession)
  assert.equal(synced.added.length, 1)
  assert.equal(synced.added[0].provider, "gemini")
  // Neither account is billing-confirmed yet, so empty session stays untouched.
  assert.equal(synced.activatedSession, false)

  // confirmAllReady activates both accounts in 1 click AND auto-enables autoSwitch on the empty session!
  const confirmed = await router.confirmAllReady(currentSession)
  assert.equal(confirmed.confirmed, 2)
  assert.equal(confirmed.activatedSession, true)
  assert.equal(app.session(currentSession).session.autoSwitch, true)

  // Save automation toggles and verify persistence
  const savedCfg = router.saveFailover({
    ...router.getFailover(),
    models: { claude: "claude-opus-4-6", gemini: "gemini-3.1-pro" },
    defaultFolderWrite: false,
    autoRefreshQuota: false,
    desktopNotifications: true,
  })
  assert.equal(savedCfg.models?.claude, "claude-opus-4-6")
  assert.equal(savedCfg.defaultFolderWrite, false)
  assert.equal(savedCfg.autoRefreshQuota, false)

  // Trigger Claude quota -> Gemini handoff and verify desktop notification fires!
  claudeExhausted = true
  const runId = app.send(currentSession, "작업을 이어서 진행해 줘")
  const finished = await waitRun(app, currentSession, runId)
  assert.equal(finished.state, "complete")
  assert.ok(notifications.some((n) => n.title.includes("자동 전환") && n.body.includes("Gemini")))
})

test("all 4 AIs work directly in-app with workspace file diffs, read_folder_file, git workspaceChanges, and real-AI workflows", async (t: TestContext) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick all-in-app "))
  const repoDir = mkdtempSync(path.join(tmpdir(), "agentrick git-repo "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  const sessionId = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
    rmSync(repoDir, { force: true, recursive: true, maxRetries: 5 })
  })

  // Create a real git repository as the registered workspace folder
  const { execFileSync } = await import("node:child_process")
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir })
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: repoDir })
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: repoDir })
  writeFileSync(path.join(repoDir, "app.ts"), "export const answer = 41\n")
  writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=sk-live-secret-999\n")
  execFileSync("git", ["add", "app.ts"], { cwd: repoDir })
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir })

  const repoRes = app.register(repoDir, "내 프로젝트", true)
  app.configure_session(sessionId, repoRes.id, ["app.ts"], app.overview().sessions[0].profiles)

  // read_folder_file reads normal files with redaction and rejects .env / traversal
  writeFileSync(path.join(repoDir, "notes.txt"), "hello token=sk-secret-1234567890abcdef")
  const preview = app.read_folder_file(repoRes.id, "notes.txt")
  assert.equal(preview.path, "notes.txt")
  assert.ok(preview.content.includes("hello"))
  assert.ok(!preview.content.includes("sk-secret-1234567890abcdef"))
  assert.throws(() => app.read_folder_file(repoRes.id, ".env"))
  assert.throws(() => app.read_folder_file(repoRes.id, "../outside.txt"))

  const claudeAcc = profiles.add("claude", "Claude Direct", "edge")
  const geminiAcc = profiles.add("gemini", "Gemini Direct", "edge")
  const cmdAcc = profiles.add("command", "Command Direct", "edge")

  // Paid Command Code Cloud (direct=false) remains blocked, while direct in-app CLI (direct=true) is allowed!
  assert.throws(() => profiles.select(sessionId, cmdAcc.id, false))
  profiles.select(sessionId, cmdAcc.id, true)
  assert.equal(app.session(sessionId).session.direct, true)
  assert.equal(app.session(sessionId).session.cloudAccount, cmdAcc.id)

  let claudeQuota = false
  const calls: Array<{ provider: string; prompt: string; cwd?: string }> = []
  const router = new ProviderRouter(app, dummyCodex(app, folder), {
    claude: {
      inspect: async () => ({ identity: "id_cl", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_cl", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async (opts) => {
        calls.push({ provider: "claude", prompt: opts.prompt, cwd: opts.cwd })
        if (claudeQuota) {
          throw new Stop("quota", "Claude 한도 소진", Math.floor(Date.now() / 1000) + 600)
        }
        // Simulate Claude editing app.ts and creating helper.ts in the real workspace!
        writeFileSync(path.join(opts.cwd!, "app.ts"), "export const answer = 42\n")
        writeFileSync(path.join(opts.cwd!, "helper.ts"), "export const ok = true\n")
        opts.onDelta("Updated `app.ts` and created `helper.ts`.")
        return { text: "Updated `app.ts` and created `helper.ts`.", sessionId: "cl_s1", identity: "id_cl" }
      },
    },
    gemini: {
      inspect: async () => ({ identity: "id_gm", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_gm", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async (opts) => {
        calls.push({ provider: "gemini", prompt: opts.prompt, cwd: opts.cwd })
        opts.onDelta("Gemini took over directly in-app.")
        return { text: "Gemini took over directly in-app.", sessionId: "gm_s1", identity: "id_gm" }
      },
    },
    command: {
      inspect: async () => ({ identity: "id_cmd", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_cmd", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async (opts) => {
        calls.push({ provider: "command", prompt: opts.prompt, cwd: opts.cwd })
        opts.onDelta("Command Code answered locally.")
        return { text: "Command Code answered locally.", sessionId: "cmd_s1", identity: "id_cmd" }
      },
    },
  })
  app.engine.direct = router.direct
  router.saveFailover({
    enabled: true,
    order: [claudeAcc.id, geminiAcc.id, cmdAcc.id],
    autoResume: true,
    includeFiles: false,
  })

  // 1. Pinned Command Code direct in-app run works in real workspace cwd
  const repoRoot = app.store.get("resources", repoRes.id).root
  const runCmd = app.send(sessionId, "Check project with Command Code")
  const resCmd = await waitRun(app, sessionId, runCmd)
  assert.equal(resCmd.state, "complete")
  assert.equal(calls.at(-1)?.provider, "command")
  assert.equal(calls.at(-1)?.cwd, repoRoot)

  // 2. Switch directly to pinned Claude in-app -> modifies files -> emits real chat `file` diff events!
  profiles.select(sessionId, claudeAcc.id, true)
  const runClaude = app.send(sessionId, "Fix answer in app.ts")
  const resClaude = await waitRun(app, sessionId, runClaude)
  assert.equal(resClaude.state, "complete")
  assert.equal(calls.at(-1)?.provider, "claude")
  const fileEvents = app.session(sessionId).events.filter((e) => e.kind === "file" && e.run === runClaude)
  assert.ok(fileEvents.some((e) => e.body.path === "app.ts" && e.body.change === "modified"))
  assert.ok(fileEvents.some((e) => e.body.path === "helper.ts" && e.body.change === "created"))

  // 3. workspaceChanges reads live git branch and modified/added files (excluding .env)
  const changes = await router.workspaceChanges(sessionId)
  assert.equal(changes.isGit, true)
  assert.equal(changes.branch, "main")
  assert.ok(
    changes.files.some(
      (f) => f.path === "app.ts" && f.status === "modified" && f.diff.includes("+export const answer = 42"),
    ),
  )
  assert.ok(changes.files.some((f) => f.path === "helper.ts" && f.status === "added"))
  assert.ok(!changes.files.some((f) => f.path === ".env"))

  // 4. Pinned Claude hits quota -> automatically falls back to linked Gemini in-app!
  claudeQuota = true
  const runFallback = app.send(sessionId, "Continue with fallback")
  const resFallback = await waitRun(app, sessionId, runFallback)
  assert.equal(resFallback.state, "complete")
  assert.equal(calls.at(-1)?.provider, "gemini")

  // 5. Workflows with unpinned agent nodes run through real connected AI in AI sessions and save output!
  profiles.selectAutoSwitch(sessionId, true)
  const savedWf = app.save_workflow(
    {
      name: "실제 AI 분석 워크플로",
      format: 1,
      entry: "analyze",
      layout: { analyze: [0, 0], out: [260, 0] },
      inputs: { topic: { type: "text", default: "아키텍처" } },
      resources: { project: "write" },
      nodes: [
        {
          id: "analyze",
          type: "agent",
          params: { prompt: "Analyze architecture briefly." },
        },
        {
          id: "out",
          type: "save",
          resource: "project",
          params: { path: "report.txt" },
        },
      ],
      edges: [{ from: "analyze", to: "out", when: "always" }],
      bindings: [
        { from: "$input", out: "topic", to: "analyze", in: "prompt" },
        { from: "analyze", out: "text", to: "out", in: "text" },
      ],
    },
    { project: repoRes.id },
  )
  const wfRunId = app.start_workflow(sessionId, savedWf.id, { topic: "Analyze 모듈 구조 briefly." })
  const wfDone = await waitRun(app, sessionId, wfRunId)
  assert.equal(wfDone.state, "complete")
  assert.equal(calls.at(-1)?.provider, "gemini")
  assert.ok(calls.at(-1)?.prompt.includes("Analyze 모듈 구조 briefly."))
  assert.equal(app.read_folder_file(repoRes.id, "report.txt").content, "Gemini took over directly in-app.")
})

test("Windows .cmd shim resolution prevents spawn EINVAL and validates trusted OAuth URLs", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "agentrick win-shim "))
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 5 }))

  // Tier 1: Scoop / native .exe wrapper inside .cmd shim
  const nativeExe = path.join(dir, "claude-real.exe")
  writeFileSync(nativeExe, "MZ")
  const exeShim = path.join(dir, "claude.cmd")
  writeFileSync(exeShim, `@echo off\r\n"%~dp0\\claude-real.exe" %*\r\n`)
  const t1 = resolveSpawnTarget(exeShim, ["auth", "status"], { platform: "win32" })
  assert.equal(t1.command, nativeExe)
  assert.deepEqual(t1.args, ["auth", "status"])
  assert.equal(t1.verbatim, undefined)

  // Tier 2: npm .js shim with system node AND Electron ELECTRON_RUN_AS_NODE fallback
  const pkgDir = path.join(dir, "node_modules", "@anthropic-ai", "claude-code")
  mkdirSync(pkgDir, { recursive: true })
  const cliJs = path.join(pkgDir, "cli.js")
  writeFileSync(cliJs, "console.log('ok')\n")
  const npmShim = path.join(dir, "claude-npm.cmd")
  writeFileSync(
    npmShim,
    `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`,
  )
  const t2Node = resolveSpawnTarget(npmShim, ["auth", "login", "--claudeai"], {
    platform: "win32",
    nodeBinary: "C:\\Program Files\\nodejs\\node.exe",
  })
  assert.equal(t2Node.command, "C:\\Program Files\\nodejs\\node.exe")
  assert.deepEqual(t2Node.args, [cliJs, "auth", "login", "--claudeai"])
  assert.equal(t2Node.envPatch, undefined)

  const t2Electron = resolveSpawnTarget(npmShim, ["auth", "login"], {
    platform: "win32",
    nodeBinary: null,
    electron: true,
  })
  assert.equal(t2Electron.command, process.execPath)
  assert.deepEqual(t2Electron.args, [cliJs, "auth", "login"])
  assert.deepEqual(t2Electron.envPatch, { ELECTRON_RUN_AS_NODE: "1" })

  // Tier 3: Unrecognized .cmd shim falls back safely to cmd.exe /d /s /c with verbatim args
  const customShim = path.join(dir, "custom.cmd")
  writeFileSync(customShim, "@echo off\r\necho custom\r\n")
  const t3 = resolveSpawnTarget(customShim, ["auth", "status"], { platform: "win32", nodeBinary: null })
  assert.match(t3.command, /cmd\.exe$/i)
  assert.equal(t3.verbatim, true)
  assert.equal(t3.args[0], "/d")
  assert.equal(t3.args[1], "/s")
  assert.equal(t3.args[2], "/c")
  assert.ok(t3.args[3].includes(customShim))

  // Tier 3 rejects shell metacharacters strictly
  assert.throws(
    () => resolveSpawnTarget(customShim, ["auth", "status & calc.exe"], { platform: "win32", nodeBinary: null }),
    /안전하지 않은 문자/,
  )

  // Trusted OAuth URL extraction allows official origins and blocks untrusted/insecure origins
  assert.equal(
    extractTrustedAuthUrl("Open https://claude.ai/oauth/authorize?code=123 to continue."),
    "https://claude.ai/oauth/authorize?code=123",
  )
  assert.equal(
    extractTrustedAuthUrl("Visit https://accounts.google.com/o/oauth2/auth?client=abc"),
    "https://accounts.google.com/o/oauth2/auth?client=abc",
  )
  assert.equal(extractTrustedAuthUrl("Visit https://evil.example.com/oauth"), undefined)
  assert.equal(extractTrustedAuthUrl("Visit http://claude.ai/oauth"), undefined)
  assert.equal(extractTrustedAuthUrl("Visit https://user:pass@claude.ai/oauth"), undefined)
})

test("ClaudeCliAdapter uses --claudeai login with fallback, consistent CLAUDE_CONFIG_DIR, and upgrades legacy web sessions", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick claude-fix "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // First Claude account created via CloudProfiles gets hostCli: true automatically
  const first = profiles.add("claude", "Claude Code 1", "edge")
  assert.equal(first.hostCli, true)

  // Parse Claude auth status even when CLI prints warning lines around JSON
  const parsed = parseClaudeAuthStatus(
    "Warning: experimental flag\n{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"email\":\"dev@example.com\",\"subscriptionType\":\"pro\"}\nDone.",
    first.id,
  )
  assert.equal(parsed.status.signedIn, true)
  assert.equal(parsed.status.plan, "pro")

  // Simulate Claude CLI where --claudeai is unsupported -> adapter falls back cleanly to plain auth login
  // and keeps CLAUDE_CONFIG_DIR undefined consistently across inspect, login, and turn for hostCli accounts.
  const seenCalls: { args: string[]; configDir?: string }[] = []
  let loggedIn = false
  const adapter = new ClaudeCliAdapter(app.store, app.data, {
    findBinary: () => "/fake/claude",
    exec: async (_bin, args, opts) => {
      seenCalls.push({ args: [...args], configDir: opts.env?.CLAUDE_CONFIG_DIR })
      if (args[0] === "auth" && args[1] === "status") {
        return {
          code: 0,
          stdout: JSON.stringify(
            loggedIn
              ? { loggedIn: true, authMethod: "claude.ai", email: "dev@example.com", subscriptionType: "max" }
              : { loggedIn: false },
          ),
          stderr: "",
        }
      }
      if (args[0] === "auth" && args[1] === "login" && args.includes("--claudeai")) {
        return { code: 1, stdout: "", stderr: "error: unknown option '--claudeai'" }
      }
      if (args[0] === "auth" && args[1] === "login") {
        loggedIn = true
        return { code: 0, stdout: "Login successful", stderr: "" }
      }
      return { code: 0, stdout: "", stderr: "" }
    },
    stream: async (_bin, args, opts) => {
      seenCalls.push({ args: [...args], configDir: opts.env?.CLAUDE_CONFIG_DIR })
      opts.onLine(JSON.stringify({ type: "result", result: "hello from claude", session_id: "sess_1" }))
      return { code: 0, stderr: "" }
    },
  })

  const loginRes = await adapter.login(first, AbortSignal.timeout(5000))
  assert.equal(loginRes.status.signedIn, true)
  assert.equal(loginRes.status.plan, "max")
  assert.ok(seenCalls.some((c) => c.args.join(" ") === "auth login --claudeai"))
  assert.ok(seenCalls.some((c) => c.args.join(" ") === "auth login"))

  // Legacy external-web session (cloudAccount && !direct) upgrades cleanly into autoSwitch on confirmAllReady,
  // and quickConnect reuses an already-signed-in host CLI without re-spawning login!
  const sessionId = app.overview().selected
  profiles.select(sessionId, first.id, false)
  assert.equal(app.session(sessionId).session.cloudAccount, first.id)
  assert.equal(app.session(sessionId).session.direct, undefined)

  let loginInvocations = 0
  const subs = new Subscriptions(app.store, app.data, async () => ({}) as Rpc, async () => {})
  const router = new ProviderRouter(app, subs, {
    defaultBrowser: () => "default",
    claude: {
      inspect: (acc, sig) => adapter.inspect(acc, sig),
      login: async (acc, sig) => {
        loginInvocations++
        return adapter.login(acc, sig)
      },
      logout: (acc, sig) => adapter.logout(acc, sig),
      turn: (opts) => adapter.turn(opts),
    },
  })

  // quickConnect sees host CLI is already signed in -> skips interactive login!
  const qc = await router.quickConnect("claude", sessionId)
  assert.equal(qc.status.signedIn, true)
  assert.equal(loginInvocations, 0)

  // confirmAllReady confirms Claude and upgrades the legacy external-web session to autoSwitch!
  const confirmed = await router.confirmAllReady(sessionId)
  assert.equal(confirmed.confirmed, 1)
  assert.equal(confirmed.activatedSession, true)
  const updatedSession = app.session(sessionId).session
  assert.equal(updatedSession.autoSwitch, true)
  assert.equal(updatedSession.cloudAccount, undefined)

  const turnRes = await adapter.turn({
    account: first,
    prompt: "hi",
    agentMode: "auto",
    inheritHostConfig: true,
    signal: AbortSignal.timeout(5000),
    onDelta: () => {},
  })
  assert.equal(turnRes.text, "hello from claude")
  // Every call for first (hostCli) account used host default config (no isolated CLAUDE_CONFIG_DIR split-brain)
  assert.ok(seenCalls.every((c) => c.configDir === undefined))
})

test("Gemini/Antigravity CLI excludes Antigravity IDE binaries, falls back to agy login --status, and parses agy models", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick gemini-fix "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  // 1. Never confuse the Antigravity Desktop IDE with the standalone `agy` CLI
  assert.equal(isAntigravityIdeBinary("C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"), true)
  assert.equal(isAntigravityIdeBinary("C:\\Users\\me\\AppData\\Local\\Programs\\Antigravity\\bin\\antigravity.cmd"), true)
  assert.equal(isAntigravityIdeBinary("/usr/local/bin/antigravity"), true)
  assert.equal(isAntigravityIdeBinary("C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe"), false)
  assert.equal(isAntigravityIdeBinary("/usr/local/bin/agy"), false)

  // 2. Parse both plain-text and JSON `agy models` outputs
  const plainModels = parseAgyModelsOutput(
    "Available Models:\n* gemini-4-neon   Gemini 4 Neon (default)\n  gemini-carbon   Gemini Carbon\n  Orchestrator (Neon)\n",
  )
  assert.equal(plainModels.length, 3)
  assert.equal(plainModels[0].id, "gemini-4-neon")
  assert.equal(plainModels[0].isDefault, true)
  assert.equal(plainModels[2].id, "Orchestrator (Neon)")

  const jsonModels = parseAgyModelsOutput(
    JSON.stringify({ models: [{ id: "gemini-helium", displayName: "Gemini Helium", isDefault: true }] }),
  )
  assert.equal(jsonModels.length, 1)
  assert.equal(jsonModels[0].id, "gemini-helium")
  assert.equal(jsonModels[0].isDefault, true)

  // 3. When `agy usage --json` is unavailable/fails, `inspect()` falls back to `agy login --status`
  const acc = profiles.add("gemini", "Gemini 1", "edge")
  let signedIn = false
  const adapter = new GeminiCliAdapter(app.store, app.data, {
    findAgyBinary: () => "/fake/agy",
    exec: async (_bin, args) => {
      if (args[0] === "usage") {
        return { code: 1, stdout: "", stderr: "usage command unavailable for this plan" }
      }
      if (args[0] === "login" && args[1] === "--status") {
        return signedIn
          ? { code: 0, stdout: "Signed in as user@gmail.com\n", stderr: "" }
          : { code: 1, stdout: "Not signed in\n", stderr: "" }
      }
      if (args[0] === "login") {
        signedIn = true
        return { code: 0, stdout: "Authenticated\n", stderr: "" }
      }
      if (args[0] === "models") {
        return { code: 0, stdout: "gemini-4-neon   Gemini 4 Neon (default)\ngemini-carbon   Gemini Carbon\n", stderr: "" }
      }
      return { code: 0, stdout: "", stderr: "" }
    },
  })

  const before = await adapter.inspect(acc, AbortSignal.timeout(5000))
  assert.equal(before.status.signedIn, false)
  assert.equal(before.status.cliFlavor, "agy")

  const afterLogin = await adapter.login(acc, AbortSignal.timeout(5000))
  assert.equal(afterLogin.status.signedIn, true)
  assert.equal(afterLogin.status.label, "user@gmail.com")
  assert.equal(afterLogin.status.cliFlavor, "agy")

  const models = await adapter.listModels(AbortSignal.timeout(5000))
  assert.ok(models.some((m) => m.id === "gemini-4-neon"))
})

test("per-session model selection overrides global models, inherits to new sessions, and isolates across failover", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick session-model "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const claude = profiles.add("claude", "Claude 1", "edge")
  const gemini = profiles.add("gemini", "Gemini 1", "edge")
  const sessionId = app.overview().selected

  const seenModels: { provider: string; model?: string }[] = []
  let claudeQuota = false
  const subs = new Subscriptions(app.store, app.data, async () => ({}) as Rpc, async () => {})
  const router = new ProviderRouter(app, subs, {
    defaultBrowser: () => "edge",
    claude: {
      inspect: async () => ({ identity: "id_c", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_c", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async ({ model, onDelta }) => {
        seenModels.push({ provider: "claude", model })
        if (claudeQuota) throw new Stop("quota", "quota exhausted", Math.floor(Date.now() / 1000) + 1800)
        onDelta("claude reply")
        return { text: "claude reply" }
      },
    },
    gemini: {
      inspect: async () => ({ identity: "id_g", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_g", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      listModels: async () => [{ id: "gemini-4-neon", label: "Gemini 4 Neon (기본)", isDefault: true }],
      turn: async ({ model, onDelta }) => {
        seenModels.push({ provider: "gemini", model })
        onDelta("gemini reply")
        return { text: "gemini reply" }
      },
    },
  })
  app.engine.direct = router.direct

  // Global defaults vs per-session overrides
  router.saveFailover({
    ...router.getFailover(),
    order: [claude.id, gemini.id],
    models: { claude: "sonnet", gemini: "gemini-carbon" },
  })
  profiles.selectAutoSwitch(sessionId, true)

  // Override Claude model ONLY in this session (and Gemini to Orchestrator (Neon) with spaces/parens)
  app.set_session_model(sessionId, "claude", "opus")
  app.set_session_model(sessionId, "gemini", "Orchestrator (Neon)")
  assert.throws(() => app.set_session_model(sessionId, "claude", "opus; rm -rf /"), /모델 이름/)

  // Run 1: Claude uses per-session override "opus" (not global "sonnet"), and stream event records model!
  const r1 = app.send(sessionId, "first message")
  const d1 = await waitRun(app, sessionId, r1)
  assert.equal(d1.state, "complete")
  assert.deepEqual(seenModels.at(-1), { provider: "claude", model: "opus" })
  const streamEv = app.session(sessionId).events.find((e) => e.kind === "stream")
  assert.equal(streamEv?.body.model, "opus")

  // Run 2: Claude hits quota -> fails over to Gemini with Gemini's OWN model ("Orchestrator (Neon)"), never "opus"!
  claudeQuota = true
  const r2 = app.send(sessionId, "second message")
  const d2 = await waitRun(app, sessionId, r2)
  assert.equal(d2.state, "complete")
  assert.deepEqual(seenModels.at(-1), { provider: "gemini", model: "Orchestrator (Neon)" })

  // New session inherits previous session's models, and clearing session model falls back to global default
  const s2 = app.new_session()
  assert.equal(s2.models?.claude, "opus")
  assert.equal(s2.models?.gemini, "Orchestrator (Neon)")
  const cleared = app.set_session_model(s2.id, "claude", "")
  assert.equal(cleared.models?.claude, undefined)

  // listModels merges discovered + presets cleanly
  const listed = await router.listModels("gemini")
  assert.equal(listed[0].id, "gemini-4-neon")
  assert.ok(listed.some((m) => m.id === "Orchestrator (Neon)"))
})

test("cross-provider model switch in Auto-Switch clears stale activeAccount, preserves handoff context, and exposes session updatedAt", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick cross-provider-model "))
  const app = new Runtime(folder)
  const { host } = makeHost()
  const profiles = new CloudProfiles(app, host)
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })

  const gemini = profiles.add("gemini", "Gemini 1", "edge")
  const claude = profiles.add("claude", "Claude 1", "edge")
  const overview = app.overview()
  const sessionId = overview.selected
  assert.equal(typeof overview.sessions[0].updatedAt, "number")
  assert.ok((overview.sessions[0].updatedAt ?? 0) > 1_700_000_000)

  const seen: { provider: string; model?: string; prompt: string }[] = []
  const router = new ProviderRouter(app, dummyCodex(app, folder), {
    defaultBrowser: () => "edge",
    gemini: {
      inspect: async () => ({ identity: "id_g", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_g", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async ({ model, prompt, onDelta }) => {
        seen.push({ provider: "gemini", model, prompt })
        onDelta("gemini done")
        return { text: "gemini done", sessionId: "gm_1" }
      },
    },
    claude: {
      inspect: async () => ({ identity: "id_c", status: { signedIn: true, confirmed: true, reason: "" } }),
      login: async () => ({ identity: "id_c", status: { signedIn: true, confirmed: true, reason: "" } }),
      logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
      turn: async ({ model, prompt, onDelta }) => {
        seen.push({ provider: "claude", model, prompt })
        onDelta("claude opus done")
        return { text: "claude opus done", sessionId: "cl_1" }
      },
    },
  })
  app.engine.direct = router.direct

  // Start with Gemini #1 in Auto-Switch
  router.saveFailover({
    ...router.getFailover(),
    enabled: true,
    order: [gemini.id, claude.id],
  })
  profiles.selectAutoSwitch(sessionId, true)
  app.set_session_model(sessionId, "gemini", "gemini-4-neon")

  const r1 = app.send(sessionId, "Start on Gemini")
  assert.equal((await waitRun(app, sessionId, r1)).state, "complete")
  assert.equal(seen[0].provider, "gemini")
  assert.equal(seen[0].model, "gemini-4-neon")
  assert.equal(app.store.get("sessions", sessionId).activeAccount, gemini.id)

  // Now switch session model to Claude "opus" and prioritize Claude #1 (mirroring the unified UI model picker)
  const updatedSession = app.set_session_model(sessionId, "claude", "opus")
  assert.equal(updatedSession.activeAccount, undefined)
  router.saveFailover({
    ...router.getFailover(),
    enabled: true,
    order: [claude.id, gemini.id],
  })

  // Next turn runs Claude "opus" immediately AND hands off context from Gemini via pastRuns!
  const r2 = app.send(sessionId, "Continue on Claude Opus")
  assert.equal((await waitRun(app, sessionId, r2)).state, "complete")
  assert.equal(seen[1].provider, "claude")
  assert.equal(seen[1].model, "opus")
  assert.ok(seen[1].prompt.includes("gemini done"))
  assert.equal(app.store.get("sessions", sessionId).activeAccount, claude.id)
  assert.ok(app.session(sessionId).events.some((e) => e.kind === "handoff"))
})

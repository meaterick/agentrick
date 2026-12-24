import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Runtime } from "../src/core/runtime.ts"
import type { ProviderAdapter, ProviderTurnOptions } from "../src/desktop/cli.ts"
import { Subscriptions, type Rpc } from "../src/desktop/codex.ts"
import { FeatureManager, matchDeniedCommand, parseCommandLine, sessionImagePath } from "../src/desktop/features.ts"
import { RemoteServerManager, validateWebhookUrl } from "../src/desktop/remote_server.ts"
import { ProviderRouter } from "../src/desktop/router.ts"
import { SchedulerManager, computeNextRun, validateCron } from "../src/desktop/scheduler.ts"
import { DEFAULT_SECURITY_POLICY } from "../src/shared/features.ts"
import { active } from "../src/shared/model.ts"

function dummyCodex(app: Runtime, folder: string) {
  const factory = async (): Promise<Rpc> => ({
    close: async () => {},
    notice: async () => ({}),
    listen: () => {},
    call: async () => ({}),
  })
  return new Subscriptions(app.store, folder, factory, async () => {})
}

async function waitRun(app: Runtime, sessionId: string, runId: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = app.session(sessionId).runs.find((r) => r.id === runId)
    if (run && !active.has(run.state)) return run
    await sleep(25)
  }
  throw new Error(`Timed out waiting for run ${runId}`)
}

function initGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@agentrick.local"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "Agentrick Test"], { cwd: dir, stdio: "ignore" })
  writeFileSync(path.join(dir, "app.ts"), "export const v = 1\n", "utf8")
  writeFileSync(path.join(dir, ".env"), "API_KEY=keep-me-safe\n", "utf8")
  execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" })
}

test("image attachments, auto checkpoints & rewind, session fork & context compact work end-to-end", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentrick-feat-1-"))
  const dataDir = path.join(root, "data")
  const repoDir = path.join(root, "repo")
  initGitRepo(repoDir)

  const app = new Runtime(dataDir, 2)
  const receivedOpts: ProviderTurnOptions[] = []
  const claudeAdapter: ProviderAdapter = {
    inspect: async () => ({ identity: "c1", status: { signedIn: true, confirmed: true, reason: "" } }),
    login: async () => ({ identity: "c1", status: { signedIn: true, confirmed: true, reason: "" } }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      receivedOpts.push(opts)
      // Simulate AI editing app.ts and creating a new file during turn
      if (opts.cwd && opts.prompt.includes("EDIT_NOW")) {
        writeFileSync(path.join(opts.cwd, "app.ts"), "export const v = 2\n", "utf8")
        writeFileSync(path.join(opts.cwd, "extra.ts"), "export const extra = true\n", "utf8")
      }
      opts.onSession?.("claude_s1", "c1")
      opts.onDelta("완료했습니다.")
      return {
        text: "완료했습니다.",
        sessionId: "claude_s1",
        identity: "c1",
        usage: { input: 1000, cacheRead: 500, output: 200, thinking: 50 },
      }
    },
  }
  const router = new ProviderRouter(app, dummyCodex(app, dataDir), { claude: claudeAdapter })
  const features = new FeatureManager(app, router)
  router.attachFeatures(features)
  app.engine.direct = router.direct

  try {
    const res = app.register(repoDir, "repo", true)
    const session = app.new_session()
    const acc = { id: "acc_claude_1", provider: "claude" as const, name: "Claude", browser: "edge" as const, hostCli: true }
    app.store.put("accounts", acc)
    app.store.put("sessions", { ...session, resource: res.id, direct: true, cloudAccount: acc.id })

    // 1. Image attachment validation & saving
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=",
      "base64",
    ).toString("base64")
    const att = features.saveAttachment(session.id, "ui-bug.png", "image/png", tinyPng)
    assert.ok(existsSync(att.path))
    assert.ok(existsSync(sessionImagePath(app.data, session.id, att)))
    assert.throws(() => sessionImagePath(app.data, session.id, { ...att, path: path.join(repoDir, "app.ts") }))
    assert.throws(() => sessionImagePath(app.data, session.id, { ...att, id: "../other" }))
    assert.ok(att.previewDataUrl?.startsWith("data:image/png;base64,"))
    assert.throws(() => features.saveAttachment(session.id, "bad.svg", "image/svg+xml", tinyPng))

    // 2. Send with attachment -> auto checkpoint captured before edits -> rewind restores files & preserves .env
    const runId = app.send(session.id, "EDIT_NOW 스크린샷 참고", [att])
    const run = await waitRun(app, session.id, runId)
    assert.equal(run.state, "complete")
    assert.ok(receivedOpts[0].prompt.includes(att.path))
    assert.equal(readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 2\n")
    assert.ok(existsSync(path.join(repoDir, "extra.ts")))

    const cps = features.listCheckpoints(session.id)
    assert.equal(cps.length, 1)
    const rewound = features.rewindCheckpoint(session.id, cps[0].id)
    assert.ok(rewound.restored >= 1)
    assert.equal(rewound.removed, 1)
    assert.equal(readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 1\n")
    assert.equal(existsSync(path.join(repoDir, "extra.ts")), false)
    assert.equal(readFileSync(path.join(repoDir, ".env"), "utf8"), "API_KEY=keep-me-safe\n")

    // 3. Fork & Compact session
    const forked = app.fork_session(session.id)
    assert.notEqual(forked.id, session.id)
    assert.ok(forked.name.includes("분기"))
    assert.ok(app.session(forked.id).events.length >= 2)

    // Add more turns so compact summarizes older turns cleanly
    for (let i = 0; i < 4; i++) {
      const r = app.send(session.id, `추가 질문 ${i + 1}`)
      await waitRun(app, session.id, r)
    }
    const compacted = app.compact_session(session.id)
    assert.ok(compacted.compactedEvents > 0)
    assert.ok(compacted.summary.length > 0)
    const updatedSession = app.store.get("sessions", session.id)
    assert.ok(updatedSession.compactedSummary)
    assert.ok((updatedSession.compactedBeforeSeq ?? 0) > 0)

    // 4. Usage analytics check
    const stats = features.getUsageStats()
    assert.equal(stats.totalRuns, 5)
    assert.equal(stats.completedRuns, 5)
    assert.equal(stats.totalInputTokens, 5000)
    assert.equal(stats.totalCacheReadTokens, 2500)
    assert.equal(stats.cacheHitRate, 33)
    assert.ok(stats.checkpointCount >= 1)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
})

test("Git actions, Worktree create/merge/remove, and Multi-AI Fan-out work safely on real Git repo", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentrick-feat-git-"))
  const dataDir = path.join(root, "data")
  const repoDir = path.join(root, "repo")
  initGitRepo(repoDir)

  const app = new Runtime(dataDir, 2)
  const makeAdapter = (tag: string): ProviderAdapter => ({
    inspect: async () => ({ identity: tag, status: { signedIn: true, confirmed: true, reason: "" } }),
    login: async () => ({ identity: tag, status: { signedIn: true, confirmed: true, reason: "" } }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      opts.onDelta(`Reply from ${tag}`)
      return { text: `Reply from ${tag}`, sessionId: `${tag}_s`, identity: tag }
    },
  })
  const router = new ProviderRouter(app, dummyCodex(app, dataDir), {
    claude: makeAdapter("claude"),
    codexAdapter: makeAdapter("codex"),
  })
  const features = new FeatureManager(app, router)
  router.attachFeatures(features)
  app.engine.direct = router.direct

  const createdWorktrees: string[] = []
  try {
    const res = app.register(repoDir, "repo", true)
    const session = app.new_session()
    app.store.put("sessions", { ...session, resource: res.id })
    app.store.put("accounts", { id: "acc_c", provider: "claude", name: "Claude", browser: "edge", hostCli: true })
    app.store.put("accounts", { id: "acc_x", provider: "codex", name: "Codex", browser: "edge", hostCli: true })

    // Git revert tracked & untracked
    writeFileSync(path.join(repoDir, "app.ts"), "export const v = 999\n", "utf8")
    writeFileSync(path.join(repoDir, "scratch.ts"), "temp\n", "utf8")
    await features.gitRevertFile(session.id, "app.ts")
    await features.gitRevertFile(session.id, "scratch.ts")
    assert.equal(readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 1\n")
    assert.equal(existsSync(path.join(repoDir, "scratch.ts")), false)

    // Git commit & branch
    writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2\n", "utf8")
    const commitRes = await features.gitCommit(session.id, "feat: bump v to 2")
    assert.ok(commitRes.hash.length >= 6)
    const branchRes = await features.gitCreateBranch(session.id, "feature/demo")
    assert.equal(branchRes.branch, "feature/demo")
    await features.gitCreateBranch(session.id, "main")

    // Worktree create -> edit & commit -> merge -> remove
    const wtCreated = await features.worktreeCreate(session.id, "wt/test-merge")
    createdWorktrees.push(wtCreated.worktree.path)
    assert.ok(existsSync(wtCreated.worktree.path))
    assert.equal(wtCreated.session.worktreeBranch, "wt/test-merge")

    const wtList = await features.worktreeList(session.id)
    assert.ok(wtList.length >= 2)
    writeFileSync(path.join(wtCreated.worktree.path, "wt-file.txt"), "hello from worktree\n", "utf8")
    await features.gitCommit(wtCreated.session.id, "feat: worktree file")

    const merged = await features.worktreeMerge(session.id, wtCreated.worktree.path)
    assert.equal(merged.mergedBranch, "wt/test-merge")
    assert.equal(readFileSync(path.join(repoDir, "wt-file.txt"), "utf8"), "hello from worktree\n")

    const removed = await features.worktreeRemove(session.id, wtCreated.worktree.path)
    assert.equal(removed.removed, true)
    createdWorktrees.pop()

    // Multi-AI Fan-out with worktree isolation
    const fanout = await features.fanoutRun(session.id, "두 AI의 접근법을 비교해 줘", ["claude", "codex"], true)
    assert.equal(fanout.sessions.length, 2)
    for (const s of fanout.sessions) {
      if (s.worktreePath) createdWorktrees.push(s.worktreePath)
      const r = await waitRun(app, s.sessionId, s.runId)
      assert.equal(r.state, "complete")
    }
    for (const wtPath of [...createdWorktrees]) {
      await features.worktreeRemove(session.id, wtPath).catch(() => {})
    }
  } finally {
    await app.close()
    for (const wtPath of createdWorktrees) {
      rmSync(wtPath, { recursive: true, force: true })
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
})

test("Skills, Unified Rules sync, MCP CRUD, Cross-AI Memory, Hooks, Safe Terminal, and Security Policy enforcement", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentrick-feat-custom-"))
  const dataDir = path.join(root, "data")
  const repoDir = path.join(root, "repo")
  mkdirSync(repoDir, { recursive: true })

  const app = new Runtime(dataDir, 2)
  const captured: ProviderTurnOptions[] = []
  const claudeAdapter: ProviderAdapter = {
    inspect: async () => ({ identity: "c2", status: { signedIn: true, confirmed: true, reason: "" } }),
    login: async () => ({ identity: "c2", status: { signedIn: true, confirmed: true, reason: "" } }),
    logout: async () => ({ signedIn: false, confirmed: false, reason: "" }),
    turn: async (opts) => {
      captured.push(opts)
      opts.onDelta("ok")
      return { text: "ok", sessionId: "cs2", identity: "c2" }
    },
  }
  const router = new ProviderRouter(app, dummyCodex(app, dataDir), { claude: claudeAdapter })
  const features = new FeatureManager(app, router)
  router.attachFeatures(features)
  app.engine.direct = router.direct

  try {
    const res = app.register(repoDir, "repo", true)
    const session = app.new_session()
    const accId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    const acc = { id: accId, provider: "claude" as const, name: "Claude", browser: "edge" as const, hostCli: true }
    app.store.put("accounts", acc)
    app.store.put("sessions", { ...session, resource: res.id, direct: true, cloudAccount: acc.id })

    // Skills CRUD
    const skGlobal = features.saveSkill(session.id, "global", "review-pr", "PR 점검", "변경된 코드를 리뷰하라.")
    const skWs = features.saveSkill(session.id, "workspace", "ship", "릴리스 체크", "테스트 실행 후 배포하라.")
    const listedSkills = features.listSkills(session.id)
    assert.ok(listedSkills.some((s) => s.name === "review-pr" && s.scope === "global"))
    assert.ok(listedSkills.some((s) => s.name === "ship" && s.scope === "workspace"))
    assert.throws(() => features.deleteSkill("bad", "/etc/passwd"))
    assert.equal(features.deleteSkill(skGlobal.id, skGlobal.filePath), true)
    assert.equal(features.deleteSkill(skWs.id, skWs.filePath), true)

    // Unified Rules Sync (CLAUDE.md, AGENTS.md, GEMINI.md)
    const rulesText = "# Project Rules\n- Always run npm test.\n"
    const rulesState = features.saveRules(session.id, rulesText, ["CLAUDE.md", "AGENTS.md", "GEMINI.md"])
    assert.equal(rulesState.files.filter((f) => f.exists).length, 3)
    assert.equal(readFileSync(path.join(repoDir, "CLAUDE.md"), "utf8"), rulesText)
    assert.equal(readFileSync(path.join(repoDir, "AGENTS.md"), "utf8"), rulesText)
    assert.equal(readFileSync(path.join(repoDir, "GEMINI.md"), "utf8"), rulesText)

    // MCP CRUD (.mcp.json)
    const mcps1 = features.saveMcpServer(session.id, {
      name: "fs-tools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    })
    assert.ok(mcps1.some((m) => m.name === "fs-tools" && m.editable))
    const mcps2 = features.saveMcpServer(session.id, {
      name: "remote-mcp",
      transport: "http",
      url: "https://mcp.example.com/sse",
    })
    assert.ok(mcps2.some((m) => m.name === "remote-mcp" && m.transport === "http"))
    const mcps3 = features.deleteMcpServer(session.id, "fs-tools")
    assert.ok(!mcps3.some((m) => m.name === "fs-tools"))

    // Cross-AI Memory & Security Policy enforcement + Hooks execution
    const mem = features.saveMemory({
      scope: "workspace",
      resourceId: res.id,
      title: "응답 언어",
      content: "항상 한국어로 답변하고 테스트 결과를 첨부할 것.",
    })
    assert.ok(features.formatMemoriesContext(res.id).includes("항상 한국어로 답변"))

    const hookOk = features.saveHook({
      name: "echo-hook",
      event: "after_turn",
      command: process.execPath,
      args: ["-e", "console.log('HOOK_RAN_OK')"],
      enabled: true,
    })
    const hookDenied = features.saveHook({
      name: "denied-hook",
      event: "after_turn",
      command: "rm",
      args: ["-rf", "/"],
      enabled: true,
    })

    router.saveFailover({
      ...router.getFailover(),
      agentMode: "full-auto",
      webSearch: true,
      autoMemory: true,
      securityPolicy: {
        ...DEFAULT_SECURITY_POLICY,
        sandboxMode: "strict",
        networkAccess: "deny",
      },
    })

    const runId = app.send(session.id, "보안 정책과 메모리·훅 테스트")
    const run = await waitRun(app, session.id, runId)
    assert.equal(run.state, "complete")
    // Memory injected on first turn, strict sandbox clamped full-auto -> auto, networkAccess deny -> webSearch false
    assert.ok(captured[0].prompt.includes("<agentrick_memory>"))
    assert.equal(captured[0].agentMode, "auto")
    assert.equal(captured[0].webSearch, false)

    const evs = app.session(session.id).events
    const hookEvents = evs.filter((e) => e.kind === "hook")
    assert.ok(hookEvents.some((e) => e.body.name === "echo-hook" && e.body.ok === true && String(e.body.output).includes("HOOK_RAN_OK")))
    assert.ok(hookEvents.some((e) => e.body.name === "denied-hook" && e.body.ok === false))

    features.deleteHook(hookOk.id)
    features.deleteHook(hookDenied.id)
    features.deleteMemory(mem.id)

    // Safe In-App Terminal + parseCommandLine + denylist
    assert.deepEqual(parseCommandLine('node -e "console.log(\'hello world\')"'), [
      "node",
      "-e",
      "console.log('hello world')",
    ])
    assert.ok(matchDeniedCommand("git push --force origin main"))
    const termOk = await features.runTerminalCommand(
      session.id,
      `"${process.execPath}" -e "console.log('TERM_PASS')"`,
    )
    assert.equal(termOk.code, 0)
    assert.equal(termOk.stdout.trim(), "TERM_PASS")
    const termBlocked = await features.runTerminalCommand(session.id, "rm -rf /tmp/never")
    assert.equal(termBlocked.blocked, true)
    assert.equal(termBlocked.code, -1)

    // Doctor diagnostics & cooldown auto-fix
    app.store.put("cooldowns", {
      id: accId,
      provider: "claude",
      until: Math.floor(Date.now() / 1000) + 600,
      reason: "test cooldown",
      updatedAt: Math.floor(Date.now() / 1000),
    })
    const doc = await features.runDoctor(session.id)
    assert.ok(doc.checks.some((c) => c.id === "cli-codex" && c.status === "ok"))
    assert.ok(doc.checks.some((c) => c.id === "account-cooldowns" && c.fixAction === "clear_cooldowns"))
    const fixMsg = await features.doctorFix("clear_cooldowns", session.id)
    assert.ok(fixMsg.includes("초기화"))
    assert.equal(app.store.list("cooldowns").length, 0)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
})

test("SchedulerManager (cron/interval/one-off), RemoteServerManager Bearer auth, and Webhook URL validation", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentrick-feat-remote-"))
  const dataDir = path.join(root, "data")
  const app = new Runtime(dataDir, 2)
  const notifications: string[] = []
  const scheduler = new SchedulerManager(app, (title) => notifications.push(title))
  const remote = new RemoteServerManager(app)

  try {
    // 1. Cron validation & computation
    assert.equal(validateCron("0 9 * * 1-5"), true)
    assert.equal(validateCron("*/15 * * * *"), true)
    assert.equal(validateCron("invalid cron"), false)
    assert.equal(validateCron("99 * * * *"), false)
    const now = Math.floor(Date.now() / 1000)
    const nextCron = computeNextRun({ kind: "cron", cron: "*/15 * * * *" }, now)
    assert.ok(nextCron && nextCron > now && nextCron <= now + 16 * 60)

    // 2. Save, tick due one-off task, and verify run execution + auto-disable
    const task = scheduler.save({
      name: "정기 상태 점검",
      prompt: "현재 프로젝트 상태를 점검해 줘",
      resourceId: "demo",
      kind: "one_off",
      fireAt: now + 30,
      enabled: true,
    })
    assert.equal(scheduler.list().length, 1)
    const triggered = scheduler.tick(now + 60)
    assert.deepEqual(triggered, [task.id])
    const updatedTask = scheduler.list().find((t) => t.id === task.id)!
    assert.equal(updatedTask.enabled, false)
    assert.ok(updatedTask.lastSessionId)
    assert.ok(notifications.length >= 1)
    scheduler.delete(task.id)
    assert.equal(scheduler.list().length, 0)

    // 3. Opt-in Remote Server authentication & API endpoints
    const state = await remote.start({ host: "127.0.0.1", port: 0 })
    assert.equal(state.running, true)
    assert.ok(state.token && state.token.length >= 24)
    const base = `http://127.0.0.1:${state.port}`

    const htmlRes = await fetch(`${base}/`)
    assert.equal(htmlRes.status, 200)
    assert.ok((await htmlRes.text()).includes("Agentrick Remote"))

    const unauth = await fetch(`${base}/api/overview`)
    assert.equal(unauth.status, 401)
    const wrongTok = await fetch(`${base}/api/overview`, {
      headers: { Authorization: "Bearer wrong-token" },
    })
    assert.equal(wrongTok.status, 401)

    const okOv = await fetch(`${base}/api/overview`, {
      headers: { Authorization: `Bearer ${state.token}` },
    })
    assert.equal(okOv.status, 200)
    const ovJson = (await okOv.json()) as { selected: string; sessions: { id: string }[] }
    assert.ok(ovJson.selected)
    assert.ok(ovJson.sessions.length >= 1)

    const sessRes = await fetch(`${base}/api/session/${encodeURIComponent(ovJson.selected)}`, {
      headers: { Authorization: `Bearer ${state.token}` },
    })
    assert.equal(sessRes.status, 200)

    // Token rotation invalidates old token and enables new token
    const oldToken = state.token
    const rotated = remote.rotateToken()
    assert.notEqual(rotated.token, oldToken)
    const staleRes = await fetch(`${base}/api/overview`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    })
    assert.equal(staleRes.status, 401)
    const freshRes = await fetch(`${base}/api/overview`, {
      headers: { Authorization: `Bearer ${rotated.token}` },
    })
    assert.equal(freshRes.status, 200)

    const stopped = await remote.stop()
    assert.equal(stopped.running, false)

    // 4. Webhook URL validation (HTTPS-only + official hosts)
    assert.equal(
      validateWebhookUrl({
        enabled: true,
        platform: "discord",
        url: "https://discord.com/api/webhooks/123/abc",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }).hostname,
      "discord.com",
    )
    assert.equal(
      validateWebhookUrl({
        enabled: true,
        platform: "slack",
        url: "https://hooks.slack.com/services/T0/B0/XYZ",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }).hostname,
      "hooks.slack.com",
    )
    assert.equal(
      validateWebhookUrl({
        enabled: true,
        platform: "telegram",
        url: "https://api.telegram.org/bot123:abc/sendMessage",
        chatId: "99999",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }).hostname,
      "api.telegram.org",
    )
    assert.throws(() =>
      validateWebhookUrl({
        enabled: true,
        platform: "discord",
        url: "http://discord.com/api/webhooks/123/abc",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }),
    )
    assert.throws(() =>
      validateWebhookUrl({
        enabled: true,
        platform: "discord",
        url: "https://evil.example.com/hook",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }),
    )
    assert.throws(() =>
      validateWebhookUrl({
        enabled: true,
        platform: "telegram",
        url: "https://api.telegram.org/bot123:abc/sendMessage",
        chatId: "",
        notifyOnComplete: true,
        notifyOnFailover: true,
        notifyOnSchedule: true,
      }),
    )
  } finally {
    scheduler.close()
    await remote.stop().catch(() => {})
    await app.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }
})

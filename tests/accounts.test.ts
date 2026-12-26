import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { tmpdir } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { CloudProfiles } from "../src/desktop/cloud.ts"
import { ProviderRouter } from "../src/desktop/router.ts"
import { reviewCodexRequest } from "../src/desktop/codex_approvals.ts"
import { DEFAULT_SECURITY_POLICY } from "../src/shared/features.ts"
import {
  Subscriptions,
  codexEnv,
  connectCodex,
  loginDestination,
  quota,
  readUsage,
  type Rpc,
} from "../src/desktop/codex.ts"
import { Runtime, dispatch } from "../src/core/runtime.ts"
import { active } from "../src/shared/model.ts"
import { taskLink } from "../src/shared/cloud.ts"

function setup(t: TestContext) {
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick profiles "))
  const opened: string[][] = []
  const external: string[] = []
  let clipboard = ""
  const host = {
    browsers: { default: "default", edge: "edge" },
    open: async (_exe: string, args: string[]) => {
      opened.push(args)
    },
    openExternal: async (url: string) => {
      external.push(url)
    },
    copy: (value: string) => {
      clipboard = value
    },
    confirmDelete: async () => true,
  }
  let app = new Runtime(folder)
  const session = app.overview().selected
  t.after(async () => {
    await app.close()
    rmSync(folder, { force: true, recursive: true, maxRetries: 5 })
  })
  async function restart() {
    await app.close()
    app = new Runtime(folder)
    return { app, profiles: new CloudProfiles(app, host) }
  }
  return {
    app,
    profiles: new CloudProfiles(app, host),
    session,
    folder,
    opened,
    external,
    clipboard: () => clipboard,
    restart,
  }
}

test("accounts open in the user's existing browser by default, support optional isolated profiles, and never leak drafts", async (t) => {
  const { app, session, profiles, opened, external, clipboard, restart } = setup(t)
  const def = profiles.add("claude", "기본창", "default")
  const existing = profiles.add("claude", "기존엣지", "edge")
  await profiles.page(def.id, "login")
  assert.deepEqual(external, ["https://claude.ai/code"])
  await profiles.page(existing.id, "login")
  // No --user-data-dir or --new-window when isolatedBrowser is not requested.
  assert.deepEqual(opened[0], ["https://claude.ai/code"])

  const a = profiles.add("claude", "회사", "edge", true)
  const b = profiles.add("claude", "개인", "edge", true)
  assert.throws(() => profiles.add("claude", "회사", "edge"))
  assert.throws(() => profiles.add("xyz", "other", "edge"))
  await profiles.page(a.id, "login")
  await profiles.page(b.id, "login")
  assert.match(opened[1][0], /^--user-data-dir=/)
  assert.match(opened[2][0], /^--user-data-dir=/)
  assert.notEqual(opened[1][0], opened[2][0])
  assert.throws(() => dispatch(app, "account_page", [b.id, "login"]))
  assert.throws(() => dispatch(app, "cloud_prepare", [session, b.id, "hello"]))
  profiles.select(session, a.id)
  assert.throws(() => app.send(session, "do not run a mock in a cloud session"))
  profiles.link(session, a.id, "https://claude.ai/code/session_1234567890?from=cli&m=0")
  await profiles.prepare(session, a.id, "다음 요청")
  assert.equal(clipboard(), "다음 요청")
  assert.equal(opened[3].at(-1), "https://claude.ai/code/session_1234567890")
  assert.ok(!JSON.stringify(opened).includes("다음 요청"))
  assert.ok(!JSON.stringify(opened).includes("sample.txt"))
  assert.equal(app.session(session).events[0].kind, "cloud_draft")
  await assert.rejects(profiles.prepare(session, a.id, "password=hunter123"))
  profiles.select(session, b.id)
  await assert.rejects(profiles.prepare(session, a.id, "wrong account"))
  await profiles.openTask(session, b.id)
  assert.equal(opened.at(-1)?.at(-1), "https://claude.ai/code")
  const restored = await restart()
  assert.equal(restored.app.session(session).session.cloudAccount, b.id)
  restored.profiles.select(session, a.id)
  await restored.profiles.openTask(session, a.id)
  assert.deepEqual(opened.at(-1), opened[3])
  await restored.profiles.remove(a.id)
  assert.equal(restored.app.session(session).session.cloudAccount, undefined)
  assert.equal(restored.app.overview().accounts.length, 3)
})

test("a new session keeps its account but never reuses the old task or transcript", (t) => {
  const { app, profiles, session } = setup(t)
  const account = profiles.add("claude", "연구", "edge")
  profiles.select(session, account.id)
  profiles.link(session, account.id, "https://claude.ai/code/session_1234567890")
  const next = app.new_session()
  assert.equal(next.cloudAccount, account.id)
  assert.equal(next.cloudLinks, undefined)
  assert.deepEqual(app.session(next.id).events, [])
  const codex = profiles.add("codex", "개인", "edge")
  profiles.select(next.id, codex.id, true)
  const direct = app.new_session()
  assert.equal(direct.cloudAccount, codex.id)
  assert.equal(direct.direct, true)
  profiles.select(direct.id, null)
  assert.equal(app.new_session().cloudAccount, undefined)
})

test("Gemini cloud and Command Code sign-in are separated from billed execution and untrusted URLs", async (t) => {
  const { profiles, session, opened } = setup(t)
  const g = profiles.add("gemini", "Google", "edge")
  const c = profiles.add("command", "Command", "edge")
  await profiles.page(c.id, "login")
  assert.equal(opened[0].at(-1), "https://commandcode.ai/signin")
  assert.throws(() => profiles.select(session, c.id), /시간당/)
  await assert.rejects(profiles.page(c.id, "url" as "login"))
  await assert.rejects(profiles.prepare(session, c.id, "test"))
  profiles.select(session, g.id)
  await profiles.openTask(session, g.id)
  assert.equal(opened[1].at(-1), "https://antigravity.google.com/")
  for (const url of [
    "file:///a",
    "https://claude.ai/code/session_abcdefghijkl",
    "https://antigravity.google.com.evil.test/x",
    "https://user@antigravity.google.com/abcdefghijkl",
    "https://antigravity.google.com/%2e%2e/123456789012",
    "https://antigravity.google.com/oauth/abcdefghijkl",
    "https://antigravity.google.com/../../path",
  ]) {
    assert.throws(() => profiles.link(session, g.id, url))
  }
  assert.equal(
    taskLink("codex", "https://chatgpt.com/codex/tasks/task_1234567890?key=private"),
    "https://chatgpt.com/codex/tasks/task_1234567890",
  )
  assert.throws(() =>
    loginDestination({
      authUrl: "https://auth.openai.com.example.org/",
      loginId: "ident_123",
      type: "chatgpt",
    }),
  )
})

const snapshot = () => ({
  limitId: "codex",
  planType: "plus",
  credits: { balance: "0.00", hasCredits: false, unlimited: false },
  primary: { resetsAt: Math.floor(Date.now() / 1000) + 300, usedPercent: 68 },
  secondary: null,
})
test("credit guard fails closed for paid balance, unknown or stale quota, exhausted or metered accounts", () => {
  const limits = snapshot()
  assert.equal(quota(limits, "plus").reason, "")
  for (const ordinaryUsageAllowed of [false, null, undefined])
    assert.ok(readUsage({ rateLimits: limits, ordinaryUsageAllowed }, "plus").status.reason)
  assert.ok(
    readUsage(
      {
        rateLimits: limits,
        rateLimitsByLimitId: { codex: { ...limits, credits: null } },
        ordinaryUsageAllowed: true,
      },
      "plus",
    ).status.reason,
  )
  for (const change of [
    { credits: null },
    { credits: { hasCredits: false, unlimited: false } },
    { credits: { ...limits.credits, balance: "1.00" } },
    { credits: { ...limits.credits, hasCredits: true } },
    { credits: { ...limits.credits, unlimited: true } },
    { primary: null },
    { primary: { usedPercent: 0, resetsAt: 1 } },
    { primary: { ...limits.primary, usedPercent: 100 } },
    { secondary: { ...limits.primary, usedPercent: 100 } },
    { planType: "enterprise" },
    { spendControlReached: true },
    { rateLimitReachedType: "rate_limit_reached" },
  ]) {
    assert.ok(quota({ ...limits, ...change }, "plus").reason)
  }
  assert.ok(quota(limits, "team").reason)
  assert.equal(codexEnv("one").CODEX_HOME, "one")
  assert.ok(!Object.keys(codexEnv("two")).some((k) => /TOKEN|KEY|BASE_URL/.test(k)))
})

test("managed ChatGPT login, streaming, resume, account change and cloud submission recheck quota", async (t) => {
  const setupApp = setup(t)
  const { app, session, profiles, folder, restart } = setupApp
  const a = profiles.add("codex", "test", "edge")
  const calls: string[] = []
  const homes = new Set<string>()
  let email = "user@example.com"
  let balance = "0"
  const notifications = async (method: string) =>
    method === "account/login/completed"
      ? { loginId: "login_123456", success: true }
      : { threadId: "thread_123456", turn: { status: "completed" } }
  const factory = async (home: string): Promise<Rpc> => {
    homes.add(home)
    let hook: Parameters<Rpc["listen"]>[0] = () => {}
    return {
      close: async () => {},
      notice: notifications,
      listen: (cb) => {
        hook = cb
      },
      call: async (method, params) => {
        calls.push(method)
        if (method === "account/login/start")
          return {
            type: "chatgpt",
            loginId: "login_123456",
            authUrl: "https://auth.openai.com/oauth/authorize",
          }
        if (method === "account/read") return { account: { email, planType: "plus", type: "chatgpt" } }
        if (method === "account/rateLimits/read") {
          const s = snapshot()
          s.credits.balance = balance
          return { rateLimits: s, ordinaryUsageAllowed: true, accountId: "test-account" }
        }
        if (method === "thread/start" || method === "thread/resume") {
          if (method === "thread/resume")
            assert.equal((params as { threadId: string }).threadId, "thread_123456")
          return { thread: { id: "thread_123456" } }
        }
        if (method === "turn/start") {
          hook({
            method: "account/rateLimits/updated",
            params: { rateLimits: { planType: null, credits: null, primary: snapshot().primary } },
          })
          for (const delta of ["test ", "reply"])
            hook({ method: "item/agentMessage/delta", params: { threadId: "thread_123456", delta } })
          return {}
        }
        throw Error("unexpected request")
      },
    }
  }
  const cloud: string[][] = []
  const connect = (rt: Runtime) => {
    const service = new Subscriptions(
      rt.store,
      folder,
      factory,
      async (_id, url) => {
        assert.match(url, /^https:\/\/auth\.openai\.com\//)
      },
      async (_home, _signal, args, value) => {
        cloud.push(args)
        if (args[0] === "status") return "[READY]"
        assert.equal(value, "cloud request")
        return "https://chatgpt.com/codex/tasks/task_12345678"
      },
    )
    rt.engine.direct = service.direct
    return service
  }
  async function settled(rt: Runtime, id: string, state = "complete") {
    for (let i = 0; i < 100; i++) {
      const job = rt.store.get("runs", id)
      if (!active.has(job.state)) {
        assert.equal(job.state, state)
        return job
      }
      await sleep(10)
    }
    throw new Error("timeout")
  }
  const first = connect(app)
  assert.deepEqual((await first.account(a.id, "login")).remaining, [32])
  profiles.select(session, a.id, true)
  await settled(app, app.send(session, "no consent"), "failed")
  assert.ok(!calls.includes("turn/start"))
  await first.account(a.id, "confirm")
  const status = first.account(a.id, "status")
  await Promise.all([status, settled(app, app.send(session, "first"))])
  assert.equal(app.session(session).events.filter((e) => e.kind === "stream").length, 2)
  const rt = (await restart()).app
  const second = connect(rt)
  assert.equal((await settled(rt, rt.send(session, "follow"))).steps.message.outputs.text, "test reply")
  assert.ok(calls.includes("thread/resume"))
  assert.equal(homes.size, 1)
  email = "different@example.com"
  await settled(rt, rt.send(session, "other"), "failed")
  email = "user@example.com"
  balance = "2"
  await settled(rt, rt.send(session, "credits"), "failed")
  assert.equal(calls.filter((c) => c === "turn/start").length, 2)
  await assert.rejects(second.submit(session, a.id, "Example", "main", "cloud request"))
  assert.equal(cloud.length, 0)
  balance = "0"
  await second.submit(session, a.id, "Example", "main", "cloud request")
  assert.deepEqual(cloud[0], ["exec", "--env", "Example", "--branch", "main", "--attempts", "1", "-"])
  assert.equal(await second.status(session, a.id), "[READY]")
  assert.ok(!JSON.stringify(rt.session(session)).includes(email))
  assert.equal(
    rt.session(session).session.cloudLinks?.[a.id],
    "https://chatgpt.com/codex/tasks/task_12345678",
  )
})

test("Codex model discovery uses each profile, retries failed probes and follows unique cursors", async (t) => {
  const { app, folder, profiles } = setup(t)
  const first = profiles.add("codex", "one", "default")
  const second = profiles.add("codex", "two", "default")
  const probes: string[] = []
  const factory = async (home: string): Promise<Rpc> => ({
    listen() {},
    async close() {},
    async notice() { throw Error("unexpected notice") },
    async call(method, params) {
      assert.equal(method, "model/list")
      probes.push(home)
      if (probes.length === 1) throw Error("offline")
      const cursor = (params as { cursor?: string }).cursor
      if (cursor) {
        assert.equal(cursor, "page-two")
        return { data: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.3-astra" }], nextCursor: cursor }
      }
      return {
        data: [
          { id: "catalog-key", model: "gpt-6.2-sol", isDefault: true },
          { id: "gpt-6.2-astra", hidden: true },
          { id: "invalid;name" },
          { id: 1234, model: null },
        ],
        nextCursor: "page-two",
      }
    },
  })
  const service = new Subscriptions(app.store, folder, factory, async () => {})
  const router = new ProviderRouter(app, service)
  const presets = await router.listModels("codex", first.id)
  assert.ok(presets.some((m) => m.id === "gpt-6.2-astra"))
  const models = await router.listModels("codex", first.id)
  assert.deepEqual(models.map((m) => m.id), ["gpt-6.2-sol", "gpt-6.3-astra"])
  assert.equal(models[0].isDefault, true)
  await router.listModels("codex", first.id)
  await router.listModels("codex", second.id)
  assert.deepEqual(probes.map((home) => path.basename(home)), [first.id, first.id, first.id, second.id, second.id])
  await assert.rejects(service.listModels(AbortSignal.timeout(500), "../other"))
})

test("Codex reviews only the active workspace and never grants persistent or cancelled requests", async (t) => {
  const { folder } = setup(t)
  const controller = new AbortController()
  const shown: string[] = []
  const context = {
    thread: "thread_one",
    workspace: folder,
    account: "one",
    edits: new Map([["patch", ["fix.patch"]], ["outside", ["../other.txt"]]]),
    signal: controller.signal,
    confirm: async ({ detail }: { detail: string }) => {
      shown.push(detail)
      return true
    },
  }
  const request = (method: string, params: Record<string, unknown>) => ({
    method, params: { threadId: context.thread, ...params },
  })
  const file = "item/fileChange/requestApproval"
  const command = request("item/commandExecution/requestApproval", { command: "npm run build" })
  const network = request("item/permissions/requestApproval", { permissions: { network: { enabled: true } } })
  assert.deepEqual(await reviewCodexRequest(request(file, { itemId: "patch" }), context), { decision: "accept" })
  assert.match(shown[0], /fix.patch/)
  assert.deepEqual(await reviewCodexRequest(network, context), {
    permissions: { network: { enabled: true } }, scope: "turn",
  })
  assert.deepEqual(await reviewCodexRequest(network, {
    ...context, policy: { ...DEFAULT_SECURITY_POLICY, networkAccess: "deny" },
  }), { permissions: {}, scope: "turn" })
  for (const invalid of [
    request(file, { itemId: "outside" }),
    request(file, { itemId: "patch", grantRoot: "../outside" }),
    request(file, { threadId: "another", itemId: "patch" }),
    request("item/commandExecution/requestApproval", { command: "git push --force" }),
  ]) assert.deepEqual(await reviewCodexRequest(invalid, context), { decision: "decline" })
  assert.deepEqual(await reviewCodexRequest(command, { ...context, workspace: undefined }), { decision: "decline" })
  assert.equal(shown.length, 2)
  assert.deepEqual(await reviewCodexRequest(command, {
    ...context,
    confirm: async () => {
      controller.abort()
      return true
    },
  }), { decision: "decline" })
})

test(
  "bundled Codex CLI starts with an isolated empty account and needs no credentials",
  { skip: process.arch !== "x64" || !["win32", "linux"].includes(process.platform) },
  async (t) => {
    const { folder } = setup(t)
    const win = process.platform === "win32"
    const file = path.resolve(
      "node_modules/@openai/codex-" + process.platform + "-x64/vendor",
      win ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl",
      "bin",
      win ? "codex.exe" : "codex",
    )
    const rpc = await connectCodex(file, path.join(folder, "profile"), AbortSignal.timeout(20000), true)
    try {
      const raw = (await rpc.call("account/read", { refreshToken: false })) as { account: unknown }
      assert.equal(raw.account, null)
      // Resolve the official OAuth URL locally, then close the loopback listener
      // without opening a browser, sending a prompt or supplying credentials.
      const login = loginDestination(await rpc.call("account/login/start", { type: "chatgpt" }))
      assert.deepEqual(await rpc.call("account/login/cancel", { loginId: login.loginId }), {
        status: "canceled",
      })
      // Regression test: Codex app-server expects string web_search ("live" | "cached" | "disabled"),
      // rejecting boolean web_search: true with -32600 invalid configuration.
      const started = (await rpc.call("thread/start", {
        cwd: folder,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
        model: "gpt-6.3-astra",
        config: { web_search: "live" },
      })) as { thread?: { id?: string }; model: string; approvalPolicy: string; approvalsReviewer: string }
      assert.ok(typeof started.thread?.id === "string" && started.thread.id.length > 0)
      assert.equal(started.model, "gpt-6.3-astra")
      assert.equal(started.approvalPolicy, "on-request")
      assert.equal(started.approvalsReviewer, "user")
      const listed = (await rpc.call("model/list", {})) as { data?: Array<{ id?: string; hidden?: boolean }> }
      for (const id of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"]) {
        assert.ok(listed.data?.some((m) => !m.hidden && m.id === id), id)
      }
    } finally {
      await rpc.close()
    }
  },
)

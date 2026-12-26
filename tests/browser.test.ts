import { test } from "node:test"
import assert from "node:assert/strict"
import { browserUrl, runBrowserTurn, type BrowserAction, type BrowserDriver } from "../src/desktop/browser.ts"
import type { ProviderAdapter, ProviderTurnOptions } from "../src/desktop/cli.ts"
import { DEFAULT_SECURITY_POLICY } from "../src/shared/features.ts"
import type { Provider } from "../src/shared/cloud.ts"

function fixture(provider: Provider, replies: string[]) {
  const actions: BrowserAction[] = []
  const turns: ProviderTurnOptions[] = []
  const controller = new AbortController()
  const output = { closed: 0, streamed: "" }
  const driver: BrowserDriver = {
    close() { output.closed++ },
    async run(action) {
      actions.push(action)
      return { summary: "example", text: "Rendered " + action.action + " token=private", image: "data:image/jpeg;base64,abcd" }
    },
  }
  const adapter: ProviderAdapter = {
    async inspect() { throw Error("unused") },
    async login() { throw Error("unused") },
    async logout() { throw Error("unused") },
    async turn(opts) {
      turns.push(opts)
      const text = replies.shift()!
      assert.ok(text)
      opts.onDelta(text.slice(0, 5))
      opts.onDelta(text.slice(5))
      return { text, sessionId: "sid", identity: "user", usage: { input: 10, output: 3 } }
    },
  }
  const options: ProviderTurnOptions = {
    account: { provider, name: "Example", id: "one", browser: "default" },
    signal: controller.signal,
    prompt: "Check the mobile filter",
    imagePaths: ["screenshot.png"],
    onDelta(text) { output.streamed += text },
  }
  return {
    run: (url?: string) => runBrowserTurn(adapter, options, () => driver, url),
    actions, turns, output, options, driver, controller,
  }
}

test("AI browser accepts HTTPS and explicit localhost ports, not local files or credentials", () => {
  for (const addr of ["http://localhost:3000", "http://127.0.0.1:5173", "https://example.com/"]) {
    assert.ok(browserUrl(addr))
  }
  for (const addr of ["http://example.com", "file:///a", "javascript:alert(1)", "https://user:pass@example.com",
    "http://localhost.example.com:5173", "https://example.com/?token=private"]) {
    assert.throws(() => browserUrl(addr))
  }
})

for (const provider of ["codex", "claude", "gemini", "command"] as const) {
  test(provider + " browser returns snapshots to the same session and totals tool usage", async () => {
    const check = fixture(provider, [
      'AGENTRICK_BROWSER {"action":"viewport","width":390,"height":720}',
      'AGENTRICK_BROWSER {"action":"click","ref":1}',
      "Filter checked.",
    ])
    const result = await check.run("http://localhost:5173/")
    assert.deepEqual(check.actions.map((a) => a.action), ["open", "viewport", "click"])
    assert.match(check.turns[0].prompt, /Rendered open/)
    assert.match(check.turns[1].prompt, /Rendered viewport/)
    assert.match(check.turns[2].prompt, /Rendered click/)
    assert.equal(check.turns[1].sessionId, "sid")
    assert.equal(check.turns[1].expectedIdentity, "user")
    assert.equal(check.turns[1].imagePaths, undefined)
    assert.ok(check.turns.every((turn) => !turn.prompt.includes("private") && !!turn.browserImage === (provider === "codex")))
    assert.deepEqual(result.usage, { input: 30, output: 9 })
    assert.deepEqual(check.output, { streamed: "Filter checked.", closed: 1 })
  })
}

test("browser ignores instructions embedded in prose and unrecognized or oversized actions", async () => {
  for (const text of [
    'Example: AGENTRICK_BROWSER {"action":"open","url":"https://example.com"}',
    'AGENTRICK_BROWSER {"action":"evaluate","code":"arbitrary"}',
    'AGENTRICK_BROWSER {"action":"click","ref":1,"script":"invalid"}',
    'AGENTRICK_BROWSER {"action":"viewport","width":80000,"height":720}',
  ]) {
    const check = fixture("codex", [text])
    await check.run()
    assert.deepEqual(check.actions, [])
    assert.equal(check.output.streamed, text)
  }
})

test("browser blocks chat and denied network, limits read-only actions, and closes on cancellation", async () => {
  for (const mode of ["chat", "network", "plan", "strict"] as const) {
    const check = fixture("gemini", ['AGENTRICK_BROWSER {"action":"click","ref":1}'])
    if (mode === "plan" || mode === "chat") check.options.agentMode = mode
    if (mode === "network") check.options.securityPolicy = { ...DEFAULT_SECURITY_POLICY, networkAccess: "deny" }
    if (mode === "strict") check.options.securityPolicy = { ...DEFAULT_SECURITY_POLICY, sandboxMode: "strict" }
    await assert.rejects(check.run(), /브라우저|차단|읽기 전용/)
    assert.deepEqual(check.actions, [])
  }
  const check = fixture("command", [])
  check.driver.run = async () => {
    check.controller.abort(new Error("stopped"))
    throw Error("closed")
  }
  await assert.rejects(check.run("https://example.com"), /stopped/)
  assert.equal(check.output.closed, 1)
  assert.equal(check.turns.length, 0)
})

test("browser bounds automatic requests and always closes on refusal", async () => {
  const loop = fixture("claude", Array(7).fill('AGENTRICK_BROWSER {"action":"read"}'))
  await assert.rejects(loop.run(), /한도/)
  assert.equal(loop.actions.length, 6)
  assert.equal(loop.output.closed, 1)
  const denied = fixture("codex", ['AGENTRICK_BROWSER {"action":"open","url":"https://example.com"}'])
  denied.driver.run = async () => { throw Error("거절") }
  await assert.rejects(denied.run(), /거절/)
  assert.equal(denied.turns.length, 1)
  assert.equal(denied.output.closed, 1)
})

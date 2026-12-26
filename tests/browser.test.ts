import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { browserUrl, runBrowserTurn, startBrowserMcp, type BrowserAction, type BrowserDriver } from "../src/desktop/browser.ts"
import { claudeBrowserConfig, type BrowserEndpoint } from "../src/desktop/browser_config.ts"
import type { ProviderAdapter, ProviderTurnOptions } from "../src/desktop/cli.ts"
import { acpTurn } from "../src/desktop/acp.ts"
import { connectCodex } from "../src/desktop/codex.ts"
import { DEFAULT_SECURITY_POLICY } from "../src/shared/features.ts"

function fixture() {
  const actions: BrowserAction[] = []
  const controller = new AbortController()
  const output = { closed: 0, created: 0, streamed: "" }
  const driver: BrowserDriver = {
    close() { output.closed++ },
    async run(action) {
      actions.push(action)
      return { summary: "example", text: "Rendered " + action.action + " token=private", image: "data:image/jpeg;base64,abcd" }
    },
  }
  const options: ProviderTurnOptions = {
    account: { provider: "codex", name: "Example", id: "one", browser: "default" },
    signal: controller.signal,
    prompt: "Check the mobile filter",
    onDelta(text) { output.streamed += text },
  }
  function create() {
    output.created++
    return driver
  }
  return { start: () => startBrowserMcp(options, create), create, actions, output, options, driver, controller }
}

async function connect(endpoint: BrowserEndpoint) {
  const client = new Client({ name: "qa", version: "1.0.0" })
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { Authorization: "Bearer " + endpoint.token } },
  }))
  return client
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

test("ordinary turns advertise MCP without changing prompts, parsing assistant text or launching a page", async () => {
  const f = fixture()
  const text = 'AGENTRICK_BROWSER {"action":"open","url":"https://example.com"}'
  let calls = 0
  const adapter: ProviderAdapter = {
    async inspect() { throw Error("unused") },
    async login() { throw Error("unused") },
    async logout() { throw Error("unused") },
    async turn(opts) {
      calls++
      assert.equal(opts.prompt, f.options.prompt)
      assert.ok(opts.browserMcp)
      opts.onDelta(text)
      return { text, sessionId: "sid", usage: { input: 10 } }
    },
  }
  const result = await runBrowserTurn(adapter, f.options, f.create)
  assert.deepEqual(result, { text, sessionId: "sid", usage: { input: 10 } })
  assert.equal(calls, 1)
  assert.deepEqual(f.output, { streamed: text, closed: 0, created: 0 })
})

const tools = ["browser_back", "browser_click", "browser_fill", "browser_links", "browser_markdown", "browser_open", "browser_read", "browser_scroll", "browser_viewport"]
test("MCP lists native tools and returns redacted text and JPEGs in one session", async (t) => {
  const f = fixture()
  const server = await f.start()
  t.after(server.close)
  const client = await connect(server)
  t.after(() => client.close())
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), tools)
  for (const [action, args] of [
    ["open", { url: "https://example.com/" }], ["viewport", { width: 390, height: 760 }],
    ["fill", { ref: 2, text: "TypeScript", submit: true }], ["click", { ref: 1 }],
    ["markdown", { offset: 8000 }], ["links", { internalOnly: true }],
    ["scroll", { direction: "down" }], ["back", {}], ["read", {}],
  ] as const) {
    const result = await client.callTool({ name: "browser_" + action, arguments: args })
    assert.ok(!result.isError)
    assert.match(JSON.stringify(result.content), /Rendered/)
    assert.doesNotMatch(JSON.stringify(result.content), /private/)
    assert.deepEqual((result.content as unknown[])[1], { type: "image", mimeType: "image/jpeg", data: "abcd" })
  }
  assert.equal(f.output.created, 1)
  assert.equal(f.actions.length, 9)
  f.controller.abort(new Error("stopped"))
  server.close()
  assert.equal(f.output.closed, 1)
  await assert.rejects(connect(server))
})

test("browser rejects web origins, other sessions, oversized requests, bad arguments and arbitrary code", async (t) => {
  const f = fixture()
  const server = await f.start()
  t.after(server.close)
  const headers = { Authorization: "Bearer " + server.token }
  for (const bad of [new Headers(), { Authorization: "Bearer wrong" }, { ...headers, Origin: "https://example.com" }]) {
    assert.equal((await fetch(server.url, { method: "POST", headers: bad })).status, 403)
  }
  assert.equal((await fetch(server.url, { method: "POST", headers, body: "x".repeat(35000) })).status, 413)
  const client = await connect(server)
  t.after(() => client.close())
  for (const [name, args] of [
    ["browser_markdown", { url: "file:///x" }], ["browser_links", { offset: -1 }],
    ["browser_open", { url: "file:///x" }], ["browser_click", { ref: 0 }], ["browser_evaluate", { code: "a()" }],
    ["browser_fill", { ref: 1, text: "password=secret" }], ["browser_viewport", { width: 100000, height: 500 }],
  ] as const) {
    assert.ok((await client.callTool({ name, arguments: args })).isError)
  }
  assert.deepEqual(f.actions, [])
})

test("chat and network deny disable MCP. Read-only sessions do not expose clicks or typing", async (t) => {
  for (const mode of ["chat", "network", "plan", "strict"] as const) {
    const f = fixture()
    if (mode === "plan" || mode === "chat") f.options.agentMode = mode
    if (mode === "network") f.options.securityPolicy = { ...DEFAULT_SECURITY_POLICY, networkAccess: "deny" }
    if (mode === "strict") f.options.securityPolicy = { ...DEFAULT_SECURITY_POLICY, sandboxMode: "strict" }
    if (mode === "chat" || mode === "network") {
      await assert.rejects(f.start(), /브라우저|차단/)
      continue
    }
    const server = await f.start()
    t.after(server.close)
    const client = await connect(server)
    t.after(() => client.close())
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(),
      tools.filter((name) => !["browser_click", "browser_fill"].includes(name)))
    assert.ok((await client.callTool({ name: "browser_click", arguments: { ref: 1 } })).isError)
    assert.deepEqual(f.actions, [])
  }
})

test("a declined browser action is a tool error, and retries are bounded", async (t) => {
  const f = fixture()
  const server = await f.start()
  t.after(server.close)
  const client = await connect(server)
  t.after(() => client.close())
  f.driver.run = async (action) => {
    f.actions.push(action)
    throw Error("거절")
  }
  const call = () => client.callTool({ name: "browser_open", arguments: { url: "https://example.com" } })
  assert.match(JSON.stringify((await call()).content), /거절/)
  for (let i = 1; i < 20; i++) assert.equal((await call()).isError, true)
  assert.match(JSON.stringify((await call()).content), /한도/)
  assert.equal(f.actions.length, 20)
})

test("Claude Code gets scoped browser tools without credentials on the command line", () => {
  const args: string[] = []
  const dispose = claudeBrowserConfig(args, { url: "http://127.0.0.1:1234/mcp", token: "secret", readOnly: true })
  const file = args[1]
  try {
    assert.doesNotMatch(args.join(" "), /secret|browser_click|browser_fill|bypassPermissions/)
    assert.match(args.join(" "), /mcp__agentrick__browser_open/)
    const config = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(config.mcpServers.agentrick.headers.Authorization, "Bearer secret")
  } finally {
    dispose()
  }
  assert.equal(existsSync(file), false)
})

test("bundled Codex discovers and invokes Agentrick browser on a real thread without credentials", {
  skip: process.arch !== "x64" || !["win32", "linux"].includes(process.platform),
}, async () => {
  const f = fixture()
  const server = await f.start()
  const folder = mkdtempSync(path.join(tmpdir(), "agentrick-browser-"))
  const win = process.platform === "win32"
  const file = path.resolve("node_modules/@openai/codex-" + process.platform + "-x64/vendor",
    win ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl", "bin", win ? "codex.exe" : "codex")
  try {
    const rpc = await connectCodex(file, folder, AbortSignal.timeout(30000), true, server)
    try {
      const { thread } = await rpc.call("thread/start", {
        cwd: folder, sandbox: "workspace-write", approvalPolicy: "on-request", model: "gpt-6.3-astra",
      }) as { thread: { id: string } }
      const { data } = await rpc.call("mcpServerStatus/list", {
        threadId: thread.id, serverName: "agentrick",
      }) as { data: Array<{ tools: object }> }
      assert.deepEqual(Object.keys(data[0].tools).sort(), tools)
      const reply = await rpc.call("mcpServer/tool/call", {
        threadId: thread.id, server: "agentrick", tool: "browser_open", arguments: { url: "https://example.com" },
      }) as { content: Array<{ type: string }> }
      assert.deepEqual(reply.content.map((c) => c.type), ["text", "image"])
      assert.deepEqual(f.actions, [{ action: "open", url: "https://example.com" }])
    } finally {
      await rpc.close()
    }
  } finally {
    server.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("ACP registers the authenticated browser on new and resumed sessions and forwards one-time review", async (t) => {
  // Node runs the local 'acp' fixture with the same argv as agy and Command Code.
  const cwd = mkdtempSync(path.join(tmpdir(), "agentrick acp "))
  t.after(() => rmSync(cwd, { force: true, recursive: true, maxRetries: 5 }))
  writeFileSync(path.join(cwd, "acp"), `
    const assert = require("node:assert/strict")
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }))
    const update = (text) => send({method:"session/update",params:{sessionId:"test",update:{
      sessionUpdate:"agent_message_chunk",content:{type:"text",text}
    }}})
    let mcp, prompt
    require("node:readline").createInterface({input:process.stdin}).on("line", async (line) => {
      const {id,method,params,result}=JSON.parse(line)
      const reply=(result)=>send({id,result})
      if (method === "initialize") return reply({ protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true}} })
      if (method === "session/new" || method === "session/load") {
        if (method === "session/load") update("history")
        mcp=params.mcpServers[0]
        assert.equal(mcp.type,"http")
        assert.equal(mcp.name,"agentrick")
        assert.ok(!process.argv.join(" ").includes(mcp.headers[0].value))
        return reply(method === "session/new" ? {sessionId:"test"} : {})
      }
      if (method === "session/prompt") {
        assert.equal(params.prompt[0].text,"Check the mobile filter")
        prompt=id
        const res=await fetch(mcp.url,{method:"POST",headers:{
          Authorization:mcp.headers[0].value, Accept:"application/json, text/event-stream", "Content-Type":"application/json"
        },body:JSON.stringify({jsonrpc:"2.0",method:"tools/call",id:1,params:{name:"browser_open",arguments:{url:"https://example.com/"}}})})
        assert.equal((await res.json()).result.content[1].type,"image")
        return send({id:50,method:"session/request_permission",params:{
          sessionId:"test", toolCall:{toolCallId:"t1",title:"Read project"},
          options:[{kind:"allow_always",name:"Always",optionId:"always"},{kind:"allow_once",name:"Once",optionId:"once"}]
        }})
      }
      if (id===50) {
        update(result.outcome.optionId || result.outcome.outcome)
        send({id:prompt,result:{stopReason:"end_turn"}})
      }
    })
  `)
  const f = fixture()
  const server = await f.start()
  t.after(server.close)
  let count = 0
  f.options.confirmAction = async () => ++count === 1
  for (const flavor of ["agy", "command"] as const) {
    const result = await acpTurn(flavor, process.execPath, cwd, {}, f.options, server, "qa")
    assert.equal(result?.text, flavor === "agy" ? "once" : "cancelled")
    assert.equal(result?.sessionId, "test")
    f.options.sessionId = result.sessionId
  }
  assert.equal(count, 2)
  assert.equal(f.output.streamed, "oncecancelled")
  assert.equal(f.actions.length, 2)
})

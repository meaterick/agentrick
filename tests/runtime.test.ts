import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { Runtime, dispatch } from "../src/core/runtime.ts"
import { active, type Graph } from "../src/shared/model.ts"
import { defaults } from "../src/shared/profiles.ts"
import { example } from "../src/shared/example.ts"
import { inputsFor, parseGraph, validate } from "../src/shared/graph.ts"
import { readFile, writeFile } from "../src/core/files.ts"

const prefs = (...order: string[]) => ({ ...defaults, order, delay_ms: 20 })
async function until<T>(fn: () => T) {
  const end = Date.now() + 10000
  for (;;) {
    const value = fn()
    if (value) return value
    assert.ok(Date.now() < end, "Timed out")
    await sleep(10)
  }
}
function setup(t: TestContext, slots = 1) {
  const root = mkdtempSync(join(tmpdir(), "agentrick-test-"))
  const data = join(root, "data")
  let rt = new Runtime(data, slots)
  t.after(async () => {
    await rt.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const session = rt.overview().selected
  const events = (id: string) => rt.session(session).events.filter((e) => e.run === id)
  const settle = async (id: string, state = "complete") => {
    const job = await until(() => {
      const record = rt.store.get("runs", id)
      return active.has(record.state) ? undefined : record
    })
    assert.equal(job.state, state, JSON.stringify(events(id).at(-2)))
    return job
  }
  const file = (name: string) => readFileSync(join(data, "project", name), "utf8")
  const restart = async () => {
    await rt.close()
    rt = new Runtime(data, slots)
    return rt
  }
  return { rt, root, data, session, events, settle, file, restart }
}

test("offline session streams, stops and remembers context across restarts", async (t) => {
  const { rt, session, events, settle, restart } = setup(t)
  assert.equal(rt.overview().sessions.length, 1)
  assert.equal(rt.session(session).events.length, 0)
  const first = rt.send(session, "처음 요청 ".repeat(45))
  await until(() => events(first).some((e) => e.kind === "stream"))
  rt.control(first, "cancel")
  await settle(first, "cancelled")
  const app = await restart()
  assert.equal(app.overview().selected, session)
  const second = app.send(session, "이어가기")
  const job = await settle(second)
  assert.match(String(job.steps.message.outputs.text), /처음 요청/)
  assert.ok(events(second).filter((e) => e.kind === "stream").length > 1)
  assert.equal(app.session(app.new_session().id).events.length, 0)
})

test("uses the original SQLite records, creates a backup, and rejects concurrent owners", async (t) => {
  const { rt, data, session, restart } = setup(t)
  assert.throws(() => new Runtime(data), /프로세스/)
  await rt.close()
  writeFileSync(join(data, ".worker.lock"), "0")
  const db = new DatabaseSync(join(data, "agentrick.sqlite3"))
  db.prepare("UPDATE records SET body=? WHERE kind='sessions' AND id=?").run(
    JSON.stringify({
      id: session,
      name: "New session",
      resource: "demo",
      files: ["sample.txt"],
      profiles: defaults,
    }),
    session,
  )
  db.prepare("INSERT INTO events(session,run,kind,body,stamp) VALUES(?,?,?,?,?)").run(
    session,
    "legacy",
    "user",
    '{"text":"old"}',
    123,
  )
  db.close()
  const app = await restart()
  {
    assert.equal(app.session(session).events[0].body.text, "old")
    assert.equal(app.overview().selected, session)
    assert.ok(readFileSync(join(data, "before-typescript.sqlite3")).length)
  }
})

test("control links and binding edits affect saved files and each run pins its version", async (t) => {
  const { rt, session, settle, events, file, restart } = setup(t)
  const pass = rt.start_workflow(session, "example", {})
  const original = await settle(pass)
  assert.equal(original.steps.failure.state, "skipped")
  assert.match(file("success.txt"), /^PASS/)
  const fail = await settle(rt.start_workflow(session, "example", { expected: "absent" }))
  assert.equal(fail.steps.success.state, "skipped")
  assert.match(file("failure.txt"), /^FAIL/)
  const flow = rt.workflow("example")
  flow.graph.edges[2].when = "fail"
  flow.graph.edges[3].when = "pass"
  Object.assign(flow.graph.bindings[4], { from: "read", out: "text" })
  const copy = rt.save_workflow(flow.graph, flow.links, flow.id)
  const id = rt.start_workflow(session, copy.id, {})
  rt.save_workflow(example, flow.links, flow.id)
  const edited = await settle(id)
  assert.notEqual(original.revision, edited.revision)
  assert.equal(copy.revision, edited.revision)
  assert.equal(edited.steps.success.state, "skipped")
  assert.match(file("failure.txt"), /ready/)
  await restart()
  assert.ok(events(id).some((e) => e.kind === "test"))
  assert.ok(events(id).some((e) => e.kind === "file" && String(e.body.diff).includes("@@")))
})

test("mock A edits, exhausts shared quota, then B uses the baseline and both files", async (t) => {
  const { rt, session, events, settle, file, restart } = setup(t)
  await settle(rt.start_workflow(session, "example", {}))
  const initial = file("sample.txt")
  rt.configure_session(session, "demo", ["sample.txt", "new.txt"], prefs("mock-a", "mock-shared", "mock-b"))
  const id = rt.send(session, "두 파일 준비")
  const { cursor } = (await settle(id)).steps.message
  assert.deepEqual(cursor.baseline, { "sample.txt": initial, "new.txt": null })
  assert.equal(cursor.changes?.length, 3)
  assert.match(file("sample.txt"), /A prepared/)
  assert.match(file("new.txt"), /A created.*B continued/s)
  assert.ok(events(id).some((e) => e.kind === "profile_skip" && e.body.profile === "mock-shared"))
  const transfer = events(id).find((e) => e.kind === "handoff")!.body
  assert.deepEqual(transfer.new_files, ["new.txt"])
  assert.equal((transfer.tests as unknown[]).length, 1)
  assert.equal((transfer.changes as unknown[]).length, 2)
  const restored = await restart()
  assert.match(file("new.txt"), /B continued/)
  assert.ok(events(id).some((e) => e.kind === "handoff"))
  const follow = restored.send(session, "작업 파일 내용을 보여 줘.")
  const result = (await settle(follow)).steps.message
  assert.match(String(result.outputs.text), /A prepared.*B continued/s)
  assert.ok(
    events(follow).some(
      (e) => e.kind === "profile" && e.body.profile === "mock-b" && e.body.state === "complete",
    ),
  )
  assert.ok(!events(follow).some((e) => e.kind === "file"))
  restored.configure_session(
    session,
    "demo",
    ["sample.txt", "other.txt"],
    prefs("mock-a", "mock-shared", "mock-b"),
  )
  await settle(restored.send(session, "새 파일로 작업"))
  assert.match(file("other.txt"), /B continued/)
})

test("quota wait persists, resume renews, temporary limits retry within the configured bound", async (t) => {
  const { rt, session, events, settle, restart } = setup(t)
  rt.configure_session(session, "demo", [], prefs("mock-empty", "mock-renew"))
  const id = rt.send(session, "작업")
  await settle(id, "waiting")
  const app = await restart()
  app.control(id, "resume")
  await settle(id)
  app.configure_session(session, "demo", [], prefs("mock-rate", "mock-b"))
  const temporary = app.send(session, "요청 제한")
  await settle(temporary)
  assert.deepEqual(
    events(temporary)
      .filter((e) => e.kind === "profile")
      .map((e) => e.body.state),
    ["running", "temporary", "running", "complete"],
  )
  app.configure_session(session, "demo", [], { ...prefs("mock-rate"), retries: 0 })
  await settle(app.send(session, "재시도 없음"), "failed")
})

test("auth, failure, policy and unclassified statuses preserve the failing profile", async (t) => {
  const { rt, session, events, settle } = setup(t)
  for (const [profile, status] of [
    ["auth", "authentication"],
    ["failure", "failure"],
    ["policy", "policy"],
    ["unknown", "unclassified"],
  ]) {
    rt.configure_session(session, "demo", [], prefs("mock-" + profile, "mock-b"))
    const id = rt.send(session, "요청")
    await settle(id, "failed")
    const entries = events(id).filter((e) => e.kind === "profile")
    assert.deepEqual(
      entries.map((e) => e.body.state),
      ["running", status],
    )
    assert.ok(entries.every((e) => e.body.profile !== "mock-b"))
  }
})

function delegation(): Graph {
  return {
    format: 1,
    entry: "parent",
    name: "위임",
    layout: {},
    resources: { project: "write" },
    inputs: {},
    nodes: [
      { id: "parent", type: "agent", params: { prompt: "상위 작업" }, delegate: "child" },
      { id: "child", type: "agent", params: { prompt: "하위 작업" } },
      { id: "save", type: "save", resource: "project", params: { path: "delegate.txt" } },
    ],
    edges: [{ from: "parent", to: "save", when: "always" }],
    bindings: [{ from: "parent", to: "save", out: "text", in: "text" }],
  }
}
test("approved delegate returns the only slot and uses the child profile after pause", async (t) => {
  const { rt, session, events, settle, file, restart } = setup(t)
  const flow = rt.save_workflow(delegation(), { project: "demo" }, null, { child: prefs("mock-rate") })
  const id = rt.start_workflow(session, flow.id, {})
  await until(() => events(id).some((e) => e.kind === "stream"))
  rt.control(id, "pause")
  const paused = await settle(id, "paused")
  assert.equal(paused.steps.parent.state, "delegated")
  assert.equal(paused.steps.child.state, "pending")
  const app = await restart()
  app.control(id, "resume")
  await settle(id)
  assert.match(file("delegate.txt"), /하위 작업/)
  assert.ok(events(id).some((e) => e.body.node === "child" && e.body.state === "temporary"))
})

test("individual node pause, resume and cancellation propagate to an unstarted delegate", async (t) => {
  const { rt, session, events, settle } = setup(t)
  const flow = rt.save_workflow(delegation(), { project: "demo" })
  const id = rt.start_workflow(session, flow.id, {})
  await until(() => events(id).some((e) => e.kind === "stream"))
  rt.control(id, "pause_node", "parent")
  await settle(id, "paused")
  rt.control(id, "resume_node", "parent")
  await until(() => events(id).filter((e) => e.kind === "tool").length >= 2)
  rt.control(id, "cancel_node", "parent")
  const job = await settle(id, "cancelled")
  assert.equal(job.steps.child.state, "skipped")
  assert.equal(job.steps.save.state, "skipped")
})

test("parallel reads start before the join and writers in the same folder serialize", async (t) => {
  const { rt, session, events, settle } = setup(t, 2)
  const graph: Graph = {
    format: 1,
    name: "병렬",
    entry: "both",
    layout: {},
    inputs: {},
    resources: { project: "write" },
    nodes: [
      { id: "both", type: "parallel", params: {} },
      { id: "left", type: "read", resource: "project", params: { path: "sample.txt" } },
      { id: "right", type: "read", resource: "project", params: { path: "sample.txt" } },
      { id: "joined", type: "join", params: {} },
      { id: "first", type: "save", params: { path: "left.txt" }, resource: "project" },
      { id: "second", type: "save", params: { path: "right.txt" }, resource: "project" },
    ],
    edges: [
      ["both", "left"],
      ["both", "right"],
      ["left", "joined"],
      ["right", "joined"],
      ["joined", "first"],
      ["joined", "second"],
    ].map(([from, to]) => ({ from, to, when: "always" })),
    bindings: [
      { from: "left", out: "text", to: "first", in: "text" },
      { from: "right", out: "text", to: "second", in: "text" },
    ],
  }
  const flow = rt.save_workflow(graph, { project: "demo" })
  const id = rt.start_workflow(session, flow.id, {})
  await settle(id)
  const log = events(id)
  const index = (node: string, kind: string) => log.findIndex((e) => e.body.node === node && e.kind === kind)
  assert.ok(index("right", "tool") < index("left", "result"))
  assert.ok(index("joined", "tool") > index("right", "result"))
  assert.ok(index("second", "tool") > index("first", "result"))
})

test("node retry restores downstream work and interrupted writes need confirmation", async (t) => {
  const { rt, data, session, settle, restart } = setup(t)
  const graph = structuredClone(example)
  graph.nodes[0].params.path = "missing.txt"
  const id = rt.start_workflow(session, rt.save_workflow(graph, { project: "demo" }).id, {})
  await settle(id, "failed")
  writeFileSync(join(data, "project", "missing.txt"), "ready")
  rt.control(id, "retry", "read")
  rt.control(id, "resume")
  const job = await settle(id)
  assert.equal(job.steps.read.attempts.length, 2)
  job.state = "running"
  job.steps.success.state = "running"
  job.steps.success.effect = {
    resource: "demo",
    path: "success.txt",
    outputs: job.steps.success.outputs,
    change: { path: "success.txt", diff: "", change: "created" },
  }
  rt.store.put("runs", job)
  const app = await restart()
  await settle(id, "attention")
  assert.throws(() => app.control(id, "resume"))
  assert.throws(() => app.send(session, "확인 전"))
  app.control(id, "confirm_complete", "success")
  app.control(id, "resume")
  assert.equal((await settle(id)).steps.test.attempts.length, 1)
})

test("blocks file escapes, junctions, hard links, protected files and credential persistence", async (t) => {
  const { rt, root, session, events, settle } = setup(t)
  const outside = join(root, "outside")
  mkdirSync(outside)
  writeFileSync(join(outside, "private.txt"), "private")
  const readonly = rt.register(outside, "읽기", false)
  assert.throws(() => rt.save_workflow(example, { project: readonly.id }))
  assert.throws(() => writeFile(rt.store.get("resources", readonly.id), "share.txt", "test"))
  assert.throws(() => dispatch(rt, "register", [outside, "test", true]))
  const folder = rt.store.get("resources", "demo")
  symlinkSync(outside, join(folder.root, "outside"), process.platform === "win32" ? "junction" : "dir")
  linkSync(join(outside, "private.txt"), join(folder.root, "hardlink.txt"))
  for (const name of [
    "../private.txt",
    "\\server\\folder",
    "C:/test",
    "file:stream",
    ".env",
    "a/b/../c",
    "a//b",
    "CON",
    "/test",
    "id_rsa",
    "secret.pem",
    "outside/private.txt",
    "hardlink.txt",
    "a.zip/../../private.txt",
  ]) {
    assert.throws(() => readFile(folder, name))
    assert.throws(() => writeFile(folder, name, "changed"))
  }
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz"
  assert.throws(() => writeFile(folder, "a.txt", secret))
  const run = rt.send(session, secret)
  const saved = await settle(run)
  assert.ok(!JSON.stringify([saved, events(run)]).includes(secret))
  assert.equal(readFileSync(join(outside, "private.txt"), "utf8"), "private")
})

test("portable graphs validate links, required inputs, types, credentials and fallback routes", () => {
  assert.deepEqual(parseGraph(JSON.stringify(example)), example)
  assert.throws(() => parseGraph('{"format":1,"format":2}'), /중복/)
  assert.throws(() => inputsFor(example, { expected: 123 }))
  const changes: Array<(g: Graph) => void> = [
    (g) => g.edges.push({ from: "success", to: "test", when: "always" }),
    (g) => g.edges.pop(),
    (g) =>
      g.nodes.push({ id: "orphan", type: "save", resource: "project", params: { text: "x", path: "f" } }),
    (g) => {
      g.bindings[2].out = "summary"
    },
    (g) => {
      g.resources.project = "read"
    },
    (g) => g.bindings.pop(),
    (g) => {
      g.nodes[0].params.path = "../outside"
    },
    (g) => {
      g.inputs.expected.default = "C:/secret"
    },
    (g) => {
      g.name = "api_key=abcdef"
    },
    (g) => {
      g.nodes[0].type = "condition"
    },
  ]
  for (const mutate of changes) {
    const graph = structuredClone(example)
    mutate(graph)
    assert.throws(() => validate(graph))
  }
  const branch = structuredClone(example)
  branch.edges.push({ from: "success", to: "failure", when: "always" })
  branch.bindings[4] = { from: "success", out: "text", to: "failure", in: "text" }
  assert.throws(() => validate(branch), /건너/)
  branch.nodes[4].params.text = "대체"
  validate(branch)
})

test("unverified subscription profiles stay disabled in session and node settings", (t) => {
  const { rt, session } = setup(t)
  for (const profile of ["codex", "claude", "deepseek", "gemini", "unknown"]) {
    assert.throws(() => rt.configure_session(session, "demo", [], prefs(profile)))
    assert.throws(() => rt.save_workflow(delegation(), { project: "demo" }, null, { child: prefs(profile) }))
  }
})

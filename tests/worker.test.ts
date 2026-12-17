import { test } from "node:test"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import type { Conversation, Overview } from "../src/shared/model.ts"
import { Remote } from "../src/core/remote.ts"

const run = promisify(execFile)

test(
  "independent worker finishes after the client exits, authenticates and never returns folder roots",
  { timeout: 25000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "agentrick worker "))
    const data = join(root, "data")
    const credentials = join(root, "token")
    const worker = "src/core/worker.ts"
    await run(process.execPath, [worker, "init-token", credentials])
    const token = (await readFile(credentials, "utf8")).trim()
    const server = spawn(process.execPath, [
      worker,
      "serve",
      "--token-file",
      credentials,
      "--data",
      data,
      "--port",
      "0",
    ])
    t.after(async () => {
      if (server.exitCode === null) {
        const end = once(server, "exit")
        server.kill()
        await end
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    })
    const [line] = await Promise.race([once(server.stdout, "data"), once(server, "exit")])
    const port = Number(String(line).trim().split(":").at(-1))
    const remote = new Remote(port, token)
    await assert.rejects(new Remote(port, "a".repeat(36)).call("overview", []), /인증/)
    await assert.rejects(remote.call("register", [root, "external", true]), /허용/)
    const overview = (await remote.call("overview", [])) as Overview
    assert.equal(overview.remote, true)
    assert.ok(!JSON.stringify(overview).includes(data))
    const client = `
    import {readFileSync} from 'node:fs'
    import {Remote} from './src/core/remote.ts'
    const [port,path,session]=process.argv.slice(1)
    const client=new Remote(Number(port),readFileSync(path,'utf8').trim())
    console.log(await client.call('send',[session,'원격 실행 '.repeat(50)]))
  `
    const submission = await run(process.execPath, [
      "--input-type=module",
      "-e",
      client,
      String(port),
      credentials,
      overview.selected,
    ])
    const status = () => new Remote(port, token).call("session", [overview.selected]) as Promise<Conversation>
    const started = await status()
    assert.equal(started.runs[0].id, submission.stdout.trim())
    assert.equal(started.runs[0].state, "running")
    await sleep(500)
    let result = await status()
    while (result.runs[0].state === "running") {
      await sleep(100)
      result = await status()
    }
    assert.equal(result.runs[0].state, "complete")
    assert.ok(result.events.some((event) => event.kind === "stream"))
    assert.ok(!JSON.stringify(result).includes(token))
    assert.ok(!(await readFile(join(data, "agentrick.sqlite3-wal"))).includes(token))
  },
)

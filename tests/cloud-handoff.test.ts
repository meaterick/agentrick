import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { cloudHandoffPrompt } from "../src/desktop/codex.ts"

const runner = fileURLToPath(new URL("../scripts/cloud-handoff.mjs", import.meta.url))
const request = () => ({
  id: randomUUID().replaceAll("-", ""),
  prompt: "Update the project; preserve `existing work` and $(echo literal).",
  order: ["claude", "codex", "gemini", "command"],
})

test("cloud submission preserves the user's prompt and provider order as data", () => {
  const { id, prompt } = request()
  const text = cloudHandoffPrompt(id, prompt, ["claude", "codex"])
  const payload = text.match(/printf '%s' '([A-Za-z0-9+/=]+)'/)?.[1]
  assert.ok(payload)
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64").toString()), {
    id, prompt, order: ["claude", "codex"],
  })
  assert.throws(() => cloudHandoffPrompt(id, prompt, ["claude", "claude"]))
})

test("headless runner reuses the worktree, fails over only for quota, and rejects repeated jobs", {
  skip: process.platform === "win32",
}, () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "agentrick-handoff-test-"))
  try {
    assert.equal(spawnSync("git", ["init", "--quiet"], { cwd }).status, 0)
    function stub(name: string, body: string) {
      writeFileSync(path.join(cwd, name), "#!/bin/sh\n" + body, { mode: 0o700 })
    }
    stub("claude", `cat > first-prompt.txt
test -z "$ANTHROPIC_API_KEY" || exit 4
printf 'partial\n' > work.txt
echo '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected"}}'
exit 1
`)
    stub("codex", `cat > second-prompt.txt
test "$(cat work.txt)" = partial || exit 4
printf 'finished\n' >> work.txt
echo '{"type":"turn.completed"}'
`)
    stub("agy", "touch unexpected-gemini")
    stub("cmd", "touch unexpected-command")
    const input = request()
    const env = { ...process.env, TMPDIR: cwd, PATH: cwd + path.delimiter + process.env.PATH, ANTHROPIC_API_KEY: "fixture" }
    const run = (value = input) => spawnSync(process.execPath, [runner], {
      cwd, env, input: JSON.stringify(value), encoding: "utf8",
    })
    const result = run()
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /claude: quota/)
    assert.match(result.stdout, /codex: completed/)
    assert.doesNotMatch(result.stdout, /gemini: started|command: started/)
    assert.equal(readFileSync(path.join(cwd, "work.txt"), "utf8"), "partial\nfinished\n")
    assert.equal(readFileSync(path.join(cwd, "first-prompt.txt"), "utf8"), input.prompt)
    assert.match(readFileSync(path.join(cwd, "second-prompt.txt"), "utf8"), /Continue in this same directory/)
    assert.equal(run().status, 1)

    stub("claude", `echo '{"type":"result","is_error":true,"result":"Not logged in"}'
exit 1
`)
    const authFailure = run(request())
    assert.match(authFailure.stdout, /claude: execution_error/)
    assert.doesNotMatch(authFailure.stdout, /codex: started/)
    assert.equal(authFailure.status, 1)

    stub("claude", `echo '{"type":"result","is_error":true,"result":"You hit your limit"}'
exit 1
`)
    stub("codex", `echo '{"type":"turn.failed","error":{"message":"Usage limit reached"}}'
exit 1
`)
    stub("agy", `cat > gemini-prompt.json
echo '{"event":"result","result":{"status":"ERROR","error":"Quota exhausted"}}'
exit 1
`)
    stub("cmd", `echo '{"type":"result","subtype":"success"}'
`)
    const allProviders = run(request())
    assert.equal(allProviders.status, 0, allProviders.stdout + allProviders.stderr)
    assert.match(allProviders.stdout, /claude: quota[\s\S]+codex: quota[\s\S]+gemini: quota[\s\S]+command: completed/)

    const geminiPrompt = JSON.parse(readFileSync(path.join(cwd, "gemini-prompt.json"), "utf8"))
    assert.equal(geminiPrompt.event, "user")
    assert.match(geminiPrompt.message.content, /claude, codex/)
    stub("cmd", "exit 10")
    const allLimited = run(request())
    assert.equal(allLimited.status, 2, allLimited.stdout + allLimited.stderr)
    assert.match(allLimited.stdout, /All selected providers reached their usage limits/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

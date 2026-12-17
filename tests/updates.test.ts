import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { releaseFor, download, checkLatest } from "../src/desktop/updates.ts"

const bytes = Buffer.from("mock Windows installer")
const asset = {
  name: "Agentrick-Setup-1.10.0.exe",
  state: "uploaded",
  size: bytes.length,
  browser_download_url:
    "https://github.com/meaterick/agentrick/releases/download/v1.10.0/Agentrick-Setup-1.10.0.exe",
  digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
}
const payload = { draft: false, prerelease: false, tag_name: "v1.10.0", assets: [asset] }

test("only newer stable releases with a matching repository, asset and digest qualify", () => {
  assert.equal(releaseFor("1.10.0", payload), undefined)
  assert.equal(releaseFor("2.0.0", payload), undefined)
  assert.equal(releaseFor("1.9.0", payload)?.version, "1.10.0")
  for (const change of [
    { draft: true },
    { prerelease: true },
    { tag_name: "v1.10.0-beta" },
    { assets: [] },
    { assets: [asset, asset] },
    { assets: [{ ...asset, digest: null }] },
    { assets: [{ ...asset, browser_download_url: "https://example.com/a.exe" }] },
  ]) {
    assert.throws(() => releaseFor("1.0.0", { ...payload, ...change }))
  }
})

test("update checks are on demand and failed downloads leave no runnable installer", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agentrick updates "))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(payload))
  const release = await checkLatest("1.0.0")
  assert.ok(release)
  mock.mock.mockImplementation(async () => new Response(null, { status: 404 }))
  assert.equal(await checkLatest("1.0.0"), undefined)
  mock.mock.mockImplementation(async () => Response.redirect("https://example.com/setup.exe"))
  await assert.rejects(download(release, directory))
  for (const invalid of [Buffer.alloc(bytes.length), bytes.subarray(1), Buffer.alloc(bytes.length + 1)]) {
    mock.mock.mockImplementation(async () => new Response(invalid))
    await assert.rejects(download(release, directory))
    assert.deepEqual(await readdir(directory), [])
  }
  mock.mock.mockImplementation(async () => new Response(bytes))
  const path = await download(release, directory)
  assert.deepEqual(await readFile(path), bytes)
})

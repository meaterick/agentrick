import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron, type Page } from "playwright-core"
import electron from "electron"

const dir = await mkdtemp(join(tmpdir(), "agentrick desktop "))
const errors: string[] = []
const capture = async (page: Page, name: string) => {
  if (!process.env.AGENTRICK_CAPTURES) return
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(process.env.AGENTRICK_CAPTURES, name + ".png") })
}
async function run(test: (page: Page) => Promise<void>) {
  const packaged = process.env.AGENTRICK_EXE
  const app = await _electron.launch({
    executablePath: packaged || String(electron),
    args: [
      ...(packaged ? [] : ["."]),
      "--user-data-dir=" + join(dir, "ui"),
      "--data",
      join(dir, "data"),
      "--slots",
      "1",
    ],
    timeout: 20000,
  })
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    page.setDefaultTimeout(8000)
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error(msg.text())
    })
    await page.getByPlaceholder("세션 검색").waitFor()
    assert.equal(
      await page.evaluate(() => typeof (window as Window & { require?: unknown }).require),
      "undefined",
    )
    await test(page).catch(async (error) => {
      await capture(page, "failure")
      throw error
    })
  } finally {
    await app.close()
  }
}

try {
  await run(async (page) => {
    const prompt = page.getByLabel("프롬프트", { exact: true })
    assert.equal(await prompt.inputValue(), "")
    await capture(page, "first")
    await prompt.fill("스트리밍 중지 확인 ".repeat(30))
    await page.getByRole("button", { name: "보내기" }).click()
    await page.locator(".assistant-line").first().waitFor()
    await page.getByRole("button", { name: "실행 중지", exact: true }).click()
    await page.locator(".status-line .cancelled").waitFor()
  })
  await run(async (page) => {
    const prompt = page.getByLabel("프롬프트", { exact: true })
    await page.locator(".status-line .cancelled").waitFor()
    await prompt.fill("이전 요청 확인")
    await prompt.press("Enter")
    await page.locator(".assistant-line").filter({ hasText: "이전 요청은" }).waitFor()
    await page.locator(".status-line .complete").first().waitFor()
    await page.locator(".side-link").click()
    const read = page.locator('[data-id="read"].react-flow__node')
    await read.waitFor()
    await page.waitForTimeout(400)
    await capture(page, "workflow")
    const rect = await read.boundingBox()
    assert.ok(rect?.width)
    await page.mouse.move(rect.x + 20, rect.y + 18)
    await page.mouse.down()
    await page.mouse.move(rect.x + 34, rect.y + 64, { steps: 8 })
    await page.mouse.up()
    await page.getByTitle("실행 취소", { exact: true }).click()
    await page.getByTitle("다시 실행", { exact: true }).click()
    await page.getByTitle("워크플로 복제").click()
    await page.getByRole("button", { name: "실행", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("expected").fill("missing")
    await dialog.getByRole("button", { name: "실행", exact: true }).click()
    await page.locator("summary").filter({ hasText: "FAIL:" }).waitFor()
    await page.locator("summary").filter({ hasText: "failure.txt" }).first().click()
    await page.getByRole("button", { name: "실행 기록", exact: true }).first().click()
    await page.locator(".run-pane").waitFor()
    await capture(page, "conversation")
    assert.match(await readFile(join(dir, "data", "project", "failure.txt"), "utf8"), /^FAIL/)
    await page.locator(".create").click()
    await page.getByText("모델 인계 예제").click()
    await page.getByRole("button", { name: "보내기" }).click()
    await page.locator(".handoff summary").waitFor()
    await page.locator(".status-line .complete").waitFor()
    await capture(page, "handoff")
    await page.getByRole("button", { name: /업데이트/ }).click()
    await dialog.getByText("업데이트 확인").waitFor()
  })
  await run(async (page) => {
    await page.locator(".handoff summary").waitFor()
    const prompt = page.getByLabel("프롬프트", { exact: true })
    await prompt.fill("인계한 작업 파일을 보여 줘.")
    await prompt.press("Enter")
    await page.locator(".assistant-line").filter({ hasText: "B continued from A's snapshot." }).waitFor()
    await page.locator(".status-line .complete").nth(1).waitFor()
    await capture(page, "follow-up")
  })
  assert.deepEqual(errors, [])
  console.log("Desktop smoke passed")
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
}

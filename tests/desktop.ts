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
    await prompt.press("ArrowUp")
    assert.equal(await prompt.inputValue(), "인계한 작업 파일을 보여 줘.")
    await prompt.press("ArrowDown")
    assert.equal(await prompt.inputValue(), "")
    await page.locator(".create").click()
    await page.locator(".terminal-mark").waitFor()
    await prompt.fill("/lo")
    await prompt.press("Tab")
    assert.equal(await prompt.inputValue(), "/login")
    await prompt.press("Enter")
    const dialog = page.getByRole("dialog")
    await dialog.getByText("어느 서비스를 사용하시나요?").waitFor()
    await capture(page, "accounts")
    await dialog.getByLabel("계정 별칭").fill("개인")
    await dialog.getByText("프로필 만들기").click()
    await dialog.getByText("Claude CLI 로그인", { exact: true }).waitFor()
    await dialog.getByText("참고 · 공식 웹사이트 및 과금·사용량 설정 페이지 (앱 연결용 아님)").waitFor()
    await dialog.getByText("계정 추가", { exact: true }).click()
    await dialog.getByRole("button", { name: /Command Code/ }).click()
    await dialog.getByText("프로필 만들기").click()
    assert.ok(await dialog.getByText("로컬 CLI 로그인 후 앱에서 사용").isDisabled())
    await dialog.getByText(/\$0\.10/).waitFor()
    await dialog.getByText("계정 추가", { exact: true }).click()
    await dialog.getByRole("button", { name: /Codex/ }).click()
    await dialog.getByText("프로필 만들기").click()
    await dialog.getByText("연결·잔여량 확인").click()
    await dialog.getByText("ChatGPT 로그인이 필요합니다.").waitFor({ timeout: 25000 })
    await capture(page, "codex")
    await dialog.getByRole("button", { name: /개인 Claude Code/ }).click()
    await dialog.getByText("공식 클라우드 선택").click()
    await page.getByTitle("클라우드 작업 링크").click()
    await dialog.getByLabel("작업 주소").fill("https://claude.ai/code/session_1234567890?from=cli")
    await dialog.getByText("링크 저장").click()
    await page.getByText("작업 연결됨").waitFor()
    await capture(page, "cloud")
  })
  await run(async (page) => {
    await page.getByText("작업 연결됨").waitFor()
    await page.getByTitle("클라우드 작업 링크").click()
    assert.equal(await page.getByLabel("작업 주소").inputValue(), "https://claude.ai/code/session_1234567890")
    await page.getByText("연결 해제").click()
    await page.getByText("로컬 PC로 전환").click()
    await page.getByText("작업 파일 읽기", { exact: true }).waitFor()
    await page.getByRole("button", { name: /환경 설정/ }).first().click()
    const dialog = page.getByRole("dialog")
    await dialog.getByText("자동 실행 및 백그라운드 동기화").waitFor()
    await dialog.getByRole("button", { name: /AI 실행 · 모델/ }).click()
    await dialog.getByLabel("Claude Code 모델").selectOption("claude-opus-4-6")
    await dialog.getByText("자동 저장됨").waitFor()
    await dialog.getByRole("button", { name: /작업 폴더 관리/ }).click()
    await dialog.getByText("승인된 프로젝트 폴더 관리").waitFor()
    await dialog.getByRole("button", { name: /화면 · 일반/ }).click()
    await dialog.getByText("주요 단축키").waitFor()
    await dialog.getByRole("button", { name: "완료", exact: true }).click()
    await page.getByTitle("작업 폴더와 파일").click()
    await dialog.locator(".file-check-item").filter({ hasText: "sample.txt" }).waitFor()
    await dialog.getByText("닫기", { exact: true }).click()
    // Verify in-app Workspace pane (file explorer, code preview, @mention, diff changes, AI switcher)
    await page.getByRole("button", { name: "작업 공간", exact: true }).first().click()
    const ws = page.locator(".workspace-pane")
    await ws.waitFor()
    await ws.locator(".ws-file-open").filter({ hasText: "sample.txt" }).click()
    await ws.locator(".code-preview").waitFor()
    await ws.getByRole("button", { name: "언급" }).click()
    assert.ok((await page.getByLabel("프롬프트", { exact: true }).inputValue()).includes("@sample.txt"))
    await ws.getByRole("tab", { name: /변경/ }).click()
    await ws.getByRole("tab", { name: /AI/ }).click()
    await ws.getByText("통합 자동 전환").waitFor()
    await capture(page, "workspace")
    await ws.getByTitle("작업 공간 닫기").click()
    // Verify Occam's Razor AI Hub + unified cross-provider model picker & Claude-Code + menu
    await page.getByRole("button", { name: "AI 계정" }).click()
    await dialog.getByText("AI 연결 · 자동 전환").waitFor()
    await dialog.getByText("고급 도구 · 워크스페이스 MCP · Remote Control · 네이티브 터미널").waitFor()
    // Add Codex FIRST, then Claude SECOND, so Codex (GPT) starts at #1 priority
    await dialog
      .locator(".pool-card.unlinked")
      .filter({ hasText: "Codex" })
      .first()
      .getByRole("button", { name: /순서에 추가/ })
      .click()
    await dialog
      .locator(".pool-card.unlinked")
      .filter({ hasText: "개인" })
      .getByRole("button", { name: /순서에 추가/ })
      .click()
    await dialog.getByRole("button", { name: "통합 자동 전환으로 사용" }).click()

    // Open unified model & effort popover: ALL 4 providers' models must be selectable even with Codex #1!
    const modelBtn = page.getByRole("button", { name: "동작 모델 선택" })
    await modelBtn.waitFor()
    await modelBtn.click()
    const modelPopover = page.locator(".model-popover")
    await modelPopover.waitFor()
    await modelPopover.getByText("Opus (최신)").waitFor()
    await modelPopover.getByText("GPT-6.1-Sol (기본)").waitFor()
    await modelPopover.getByText("Gemini 4 Neon").waitFor()
    await modelPopover.getByText("DeepSeek V3").waitFor()
    await modelPopover.getByRole("radio", { name: "최대" }).click()
    await capture(page, "model-popover")
    await modelPopover.getByRole("button", { name: /Opus \(최신\)/ }).click()
    await page.getByRole("button", { name: "동작 모델 선택" }).filter({ hasText: "Opus (최신)" }).waitFor()
    await page.getByRole("button", { name: "동작 모델 선택" }).filter({ hasText: "최대" }).waitFor()

    // Open Claude-Code '+' composer action menu and expand permission modes
    await page.getByRole("button", { name: "작업 메뉴 열기" }).click()
    const plusMenu = page.locator(".plus-menu")
    await plusMenu.waitFor()
    await plusMenu.getByRole("menuitem", { name: /권한 모드/ }).click()
    await plusMenu.getByRole("menuitemradio", { name: /계획 · 읽기 전용/ }).waitFor()
    await capture(page, "plus-menu")
    await plusMenu.getByRole("menuitemradio", { name: /계획 · 읽기 전용/ }).click()
    await capture(page, "session-model")
  })
  assert.deepEqual(errors, [])
  console.log("Desktop smoke passed")
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
}

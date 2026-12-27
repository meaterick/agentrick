import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _electron, type ElectronApplication, type Page } from "playwright-core"
import electron from "electron"
import { extractObscura } from "../src/desktop/obscura.ts"

async function verifyObscura(app: ElectronApplication) {
  const html = [
    "<!doctype html><meta charset=utf-8><title>Guide</title>",
    '<base href="https://example.org/"><nav>Menu</nav><main><h1>Guide</h1>',
    '<button aria-pressed="true">TypeScript<span>7</span></button><button aria-pressed="false">CSS<span>4</span></button>',
    "<pre><code>const ok = true</code></pre>",
    "<table><tr><th>Tool</th><th>Value</th></tr><tr><td>Example</td><td>42</td></tr></table>",
    '<p hidden>hidden note</p><div aria-hidden="true">private note</div>',
    '<form><label>form label<input value="personal"></label></form>',
    '<a href="/docs?k=private#test">Docs</a><a href="/docs">Docs again</a>',
    '<a href="javascript:void(0)">Ignore</a><a href="https://user:pass@example.org">Account</a>',
    '<p style="height:1400px">' + "아".repeat(8200) + "</p>",
    '<a href="/end">마지막 링크</a></main>',
  ].join("")
  const result = await app.evaluate(async ({ BrowserWindow }, { source, html }) => {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } })
    try {
      await win.loadURL("data:text/html;charset=UTF-8," + encodeURIComponent(html))
      const read = (mode: string, offset: number) => win.webContents.executeJavaScriptInIsolatedWorld(1001, [{
        code: "(" + source + ")(..." + JSON.stringify([mode, offset, false]) + ")",
      }])
      const first = await read("markdown", 0)
      return { first, second: await read("markdown", first.nextOffset), list: await read("links", 0) }
    } finally {
      win.destroy()
    }
  }, { source: extractObscura.toString(), html })
  assert.equal(result.first.nextOffset, 8000)
  assert.equal(result.second.nextOffset, null)
  assert.match(result.first.markdown, /^# Guide/)
  assert.match(result.first.markdown, /\[x\] TypeScript 7\n+\[ \] CSS 4/)
  assert.match(result.first.markdown, /\x60{3}\nconst ok = true\n\x60{3}/)
  assert.match(result.first.markdown, /\| Tool \| Value \|\n\| --- \| --- \|/)
  assert.match(result.second.markdown, /마지막 링크/)
  assert.doesNotMatch(JSON.stringify(result), /Menu|private|hidden note|personal|form label|javascript:|user:pass/)
  assert.deepEqual(result.list.links, [
    { text: "Docs", href: "https://example.org/docs" },
    { text: "마지막 링크", href: "https://example.org/end" },
  ])
}

const dir = await mkdtemp(join(tmpdir(), "agentrick desktop "))
const errors: string[] = []
const capture = async (page: Page, name: string) => {
  if (!process.env.AGENTRICK_CAPTURES) return
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(process.env.AGENTRICK_CAPTURES, name + ".png") })
}
async function run(test: (page: Page, app: ElectronApplication) => Promise<void>) {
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
    await test(page, app).catch(async (error) => {
      await capture(page, "failure")
      throw error
    })
  } finally {
    await app.close()
  }
}

try {
  await run(async (page, app) => {
    await verifyObscura(app)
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
  await run(async (page, app) => {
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
    const browserToggle = dialog.getByRole("checkbox", { name: /AI가 대화 중 브라우저 사용/ })
    assert.equal(await browserToggle.isChecked(), true)
    await browserToggle.locator("..").click()
    await dialog.getByText("자동 저장됨").waitFor()
    assert.equal(await browserToggle.isChecked(), false)
    await browserToggle.locator("..").click()
    await dialog.getByLabel("Codex 모델").selectOption("gpt-6.2-sol")
    await dialog.getByText("자동 저장됨").waitFor()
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
    // The account decides which model is marked as default. Offline presets have no default.
    const astra = modelPopover.getByText(/^GPT-6\.3-Astra( \(기본\))?$/)
    await astra.waitFor()
    await modelPopover.getByText("GPT-6.2-Sol", { exact: true }).waitFor()
    await modelPopover.getByText("GPT-6.2-Astra", { exact: true }).waitFor()
    await modelPopover.getByText("Gemini 4 Neon").waitFor()
    await modelPopover.getByText("DeepSeek V3").waitFor()
    await modelPopover.getByRole("radio", { name: "최대" }).click()
    await capture(page, "model-popover")
    const originalSize = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      const size = win.getSize()
      win.setSize(980, 650)
      return size
    })
    await page.waitForFunction(() => window.innerHeight <= 650)
    await modelPopover.getByRole("tab", { name: "Codex" }).click()
    const menuBox = await modelPopover.boundingBox()
    assert.ok(menuBox && menuBox.y >= 44, "Model picker must stay below the title bar")
    await modelPopover.getByText("GPT-6.1-Sol", { exact: true }).waitFor()
    await capture(page, "codex-models")
    await astra.click()
    await modelBtn.filter({ hasText: "GPT-6.3-Astra" }).waitFor()
    await app.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0].setSize(width, height)
    }, originalSize)
    await modelBtn.click()
    await modelPopover.getByRole("button", { name: /Opus \(최신\)/ }).click()
    await page.getByRole("button", { name: "동작 모델 선택" }).filter({ hasText: "Opus (최신)" }).waitFor()
    await page.getByRole("button", { name: "동작 모델 선택" }).filter({ hasText: "최대" }).waitFor()

    // Open Claude-Code '+' composer action menu and expand permission modes
    await page.getByRole("button", { name: "작업 메뉴 열기" }).click()
    const plusMenu = page.locator(".plus-menu")
    await plusMenu.waitFor()
    await plusMenu.getByRole("menuitem", { name: /AI 브라우저 검사/ }).click()
    const browserPrompt = page.getByLabel("프롬프트", { exact: true })
    assert.match(await browserPrompt.inputValue(), /^\/browser /)
    await browserPrompt.fill("")
    await page.getByRole("button", { name: "작업 메뉴 열기" }).click()
    await plusMenu.getByRole("menuitem", { name: /이미지 · 스크린샷 첨부/ }).waitFor()
    await plusMenu.getByRole("menuitem", { name: /현재 세션 분기/ }).waitFor()
    await plusMenu.getByRole("menuitem", { name: /권한 모드/ }).click()
    await plusMenu.getByRole("menuitemradio", { name: /계획 · 읽기 전용/ }).waitFor()
    await capture(page, "plus-menu")
    await plusMenu.getByRole("menuitemradio", { name: /계획 · 읽기 전용/ }).click()
    await capture(page, "session-model")

    // Verify Workspace Terminal & Preview tabs
    await page.getByRole("button", { name: "작업 공간", exact: true }).first().click()
    await ws.waitFor()
    await ws.getByRole("tab", { name: /터미널/ }).click()
    const termIn = ws.getByLabel("내장 터미널 명령어")
    await termIn.fill("rm -rf /tmp/never")
    await termIn.press("Enter")
    await ws.getByText("차단됨").waitFor()
    await termIn.fill("node -v")
    await termIn.press("Enter")
    await ws.locator(".ws-term-code.ok").waitFor()
    await capture(page, "workspace-terminal")
    await ws.getByRole("tab", { name: /프리뷰/ }).click()
    await ws.getByLabel("로컬 웹 프리뷰 주소").fill("https://evil.example.com")
    await ws.getByRole("button", { name: "열기", exact: true }).click()
    await ws.getByText(/localhost/).first().waitFor()
    await ws.getByTitle("작업 공간 닫기").click()

    // Verify Parallel Agent View modal
    await page.getByRole("button", { name: "에이전트", exact: true }).click()
    await dialog.getByText("다중 AI 동시 실행 비교 (Fan-out)").waitFor()
    await capture(page, "agent-view")
    await dialog.getByText("닫기", { exact: true }).click()

    // Verify Schedules modal
    await page.getByRole("button", { name: "예약 작업", exact: true }).click()
    await dialog.getByText("새 예약 작업 추가").waitFor()
    await dialog.getByPlaceholder("예: 매일 아침 PR 및 테스트 점검").fill("아침 점검")
    await dialog.getByPlaceholder("예: 변경 사항과 테스트 상태를 점검하고 요약 리포트를 작성해 줘.").fill("테스트 상태를 확인해 줘")
    await dialog.getByRole("button", { name: /예약 등록/ }).click()
    await dialog.getByText("아침 점검").waitFor()
    await capture(page, "schedules")
    await dialog.getByRole("button", { name: "완료", exact: true }).click()

    // Verify Doctor & Usage Dashboard modal
    await page.getByRole("button", { name: "진단 · 통계", exact: true }).click()
    await dialog.getByText("시스템 자가 진단 (Doctor)").waitFor()
    await dialog.getByText("Codex (GPT) 내장 CLI").waitFor()
    await dialog.getByRole("button", { name: /사용량 · 토큰 통계/ }).click()
    await dialog.getByText("통합 사용량 · 토큰 통계").waitFor()
    await capture(page, "doctor-usage")
    await dialog.getByRole("button", { name: "완료", exact: true }).click()

    // Verify Advanced Settings tabs (Customizations & Security/Remote)
    await page.getByRole("button", { name: /환경 설정/ }).first().click()
    await dialog.getByRole("button", { name: /확장 · 규칙 · MCP/ }).click()
    await dialog.getByText("확장 · 규칙 · MCP · 메모리 · 훅").waitFor()
    await dialog.getByRole("button", { name: /규칙 동기화/ }).click()
    await dialog.getByText("선택한 규칙 파일에 동기화").waitFor()
    await dialog.getByRole("button", { name: /보안 · 원격 · 알림/ }).click()
    await dialog.getByText("보안 샌드박스 · 원격 제어 · 메신저 알림").waitFor()
    await dialog.getByRole("button", { name: "원격 서버 시작" }).click()
    await dialog.getByText("원격 접속 링크").waitFor()
    await capture(page, "settings-advanced")
    await dialog.getByRole("button", { name: "서버 중지" }).click()
    await dialog.getByRole("button", { name: "원격 서버 시작" }).waitFor()
    await dialog.getByRole("button", { name: "완료", exact: true }).click()

    // Verify Prompt Queue & Mid-run immediate steer while a run is active on local mock session
    await page.locator(".create").click()
    await page.getByTitle("사용할 AI 또는 자동 전환 선택").click()
    await page.getByRole("menuitemradio", { name: /오프라인 테스트/ }).click()
    const prompt = page.getByLabel("프롬프트", { exact: true })
    await prompt.fill("대기열 확인용 긴 스트리밍 ".repeat(30))
    await prompt.press("Enter")
    await page.getByRole("button", { name: "실행 중지", exact: true }).waitFor()
    await prompt.fill("두 번째 대기 지시")
    await prompt.press("Enter")
    await page.locator(".queue-strip").getByText("대기 1").waitFor()
    await capture(page, "queue")
    await page.locator(".queue-steer-btn").click()
    await page.locator(".user-line").filter({ hasText: "두 번째 대기 지시" }).waitFor()
    await page.locator(".status-line .complete").first().waitFor()

    // Verify Single-Input 24/7 Assistant Auto-Triage + Inline Smart 2-Step Approval + 4-Tab Hub Modal
    await page.locator(".create").click()
    await page.locator(".terminal-mark").waitFor()
    await prompt.fill("내일 오후 3시 강남역 팀 미팅 일정 잡아주고, 앞으로 답변은 핵심 3줄로 정리해줘")
    await prompt.press("Enter")
    const triageCard = page.locator(".assistant-triage-card").first()
    await triageCard.waitFor()
    await triageCard.getByText(/개인 정리함 \+1/).waitFor()
    await capture(page, "assistant-triage")
    await triageCard.getByRole("button", { name: /승인 · 실행/ }).click()
    await triageCard.getByText("완료됨").waitFor()
    await page.locator(".status-line .complete").first().waitFor()

    // Open 24시 비서 Hub Modal & inspect all 4 tabs
    await page.locator(".bar-actions").getByRole("button", { name: /24시 비서/ }).click()
    await dialog.getByText("0토큰 실시간 브리핑").waitFor()
    await capture(page, "assistant-hub")

    await dialog.getByRole("button", { name: /캘린더 · 알림/ }).click()
    await dialog.getByText(/강남역/).first().waitFor()
    await dialog.getByPlaceholder("예: 내일 오후 3시 팀 주간 회의").fill("모레 오전 10시 치과 방문")
    await dialog.getByRole("button", { name: "일정 추가" }).click()
    await dialog.getByText("모레 오전 10시 치과 방문").waitFor()

    await dialog.getByRole("button", { name: /개인 정리함/ }).click()
    await dialog.getByText(/핵심 3줄/).first().waitFor()
    // Verify sensitive secret guard rejects passwords
    await dialog.getByPlaceholder("예: 김팀장 이메일 / 보고 스타일").fill("은행 비번")
    await dialog.getByPlaceholder("예: kim@company.com / 항상 핵심 3줄 요약 후 표로 정리").fill("비밀번호: 99887766")
    await dialog.getByRole("button", { name: "저장", exact: true }).click()
    await dialog.getByRole("alert").filter({ hasText: /민감 정보/ }).waitFor()

    await dialog.getByRole("button", { name: /24시간 AI 연동 \(16종\)/ }).click()
    await dialog.getByText("피클 (Pickle)", { exact: true }).waitFor()
    await dialog.getByText("네이버 버드 (Bird)", { exact: true }).waitFor()
    await dialog.getByText("OpenAI dots", { exact: true }).waitFor()
    await dialog.getByText("OpenClaw", { exact: true }).waitFor()
    await dialog.getByRole("button", { name: /로컬 허브 시작/ }).click()
    await dialog.getByText(/\/mcp/).first().waitFor()
    await dialog.getByText(/\/v1/).first().waitFor()
    await capture(page, "assistant-agents")
    await dialog.getByRole("button", { name: "서버 중지" }).click()
    await dialog.getByRole("button", { name: "완료", exact: true }).click()
  })
  assert.deepEqual(errors, [])
  console.log("Desktop smoke passed")
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
}

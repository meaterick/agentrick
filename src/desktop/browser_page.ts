import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { BrowserWindow, session } from "electron"
import { check, redact } from "../shared/safety.ts"
import { extractObscura } from "./obscura.ts"
import { browserUrl, type BrowserAction, type BrowserFactory, type BrowserSnapshot } from "./browser.ts"

type Confirm = (request: { title: string; detail: string; signal: AbortSignal }) => Promise<boolean>

// A hidden window may not paint its new layout immediately after a resize.
async function waitForLayout() {
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  const ready = async () => {
    await document.fonts.ready
    await frame()
    const animations = document.getAnimations().filter((a) =>
      a.playState === "running" && Number(a.effect?.getComputedTiming().endTime) <= 1500,
    )
    await Promise.allSettled(animations.map((a) => a.finished))
    await frame()
  }
  await Promise.race([ready(), new Promise((resolve) => setTimeout(resolve, 1600))])
}

// This fixed function runs in an isolated Chromium world. The model can only select a numbered control.
function inspectDocument() {
  type Control = { ref: number; label: string; href?: string; selected?: boolean; input?: boolean; search?: boolean }
  const controls: Control[] = []
  const nodes: HTMLElement[] = []
  const inView = (node: Element) => {
    const box = node.getBoundingClientRect()
    return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth
  }
  const describe = (node: HTMLElement, ref: number): Control | undefined => {
    if (!node.checkVisibility({ visibilityProperty: true }) || node.matches(":disabled,[aria-disabled=true],[download]")) return
    const input = node instanceof HTMLInputElement ? node : undefined
    const label = (node.getAttribute("aria-label") || input?.labels?.[0]?.innerText ||
      input?.placeholder || node.innerText || node.title || input?.name || "").trim().slice(0, 100)
    if (!label) return
    if (input) {
      if (!["text", "search"].includes(input.type) || input.readOnly) return
      if (input.autocomplete && !["on", "off"].includes(input.autocomplete)) return
      if (/pass(word|code)?|pin\b|otp|token|secret|card|credit|cvv|비밀번호|인증번호|카드/i.test([input.id, input.name, label].join(" "))) return
      const form = input.form
      const search = !!form && form.method === "get" && URL.parse(form.action)?.origin === location.origin &&
        (!form.target || form.target === "_self") && (input.type === "search" || form.role === "search")
      return { ref, label, input: true, search }
    }
    if (node.closest("form") || (node instanceof HTMLButtonElement && node.form)) return
    const href = node instanceof HTMLAnchorElement ? node.href : undefined
    if (href && (href.length > 512 || !/^https?:\/\//i.test(href))) return
    const state = node.ariaPressed ?? node.ariaSelected ?? node.ariaExpanded
    return { ref, label, href, selected: state == null ? undefined : state === "true" }
  }
  for (const node of document.querySelectorAll<HTMLElement>("a[href],button,[role=button],[role=tab],input")) {
    if (nodes.length >= 40) break
    if (!inView(node)) continue
    const info = describe(node, nodes.length + 1)
    if (!info) continue
    nodes.push(node)
    controls.push(info)
  }
  const state = window as Window & { useControl?: (ref: number, value?: string, submit?: boolean) => boolean }
  state.useControl = (ref, value, submit) => {
    const node = nodes[ref - 1]
    const saved = controls[ref - 1]
    if (!node?.isConnected || JSON.stringify(describe(node, ref)) !== JSON.stringify(saved)) return false
    node.scrollIntoView({ block: "nearest", behavior: "instant" })
    const box = node.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    if (!hit || !node.contains(hit)) return false
    if (node instanceof HTMLInputElement) {
      if (value === undefined || (submit && !saved.search)) return false
      node.focus()
      node.value = value
      node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }))
      node.dispatchEvent(new Event("change", { bubbles: true }))
      if (submit) {
        if (!node.isConnected || !node.form || !describe(node, ref)?.search) return false
        node.form.requestSubmit()
      }
    } else {
      if (value !== undefined) return false
      node.click()
    }
    return true
  }
  const visibleText = Array.from(document.querySelectorAll<HTMLElement>("h1,h2,h3,p,li,figcaption,pre,td"))
    .filter((node) => inView(node) && node.checkVisibility()).slice(0, 60)
    .map((node) => node.innerText.trim()).filter(Boolean).join("\n")
  return {
    title: document.title.slice(0, 160),
    path: location.pathname.slice(0, 256),
    viewport: [innerWidth, innerHeight],
    overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth),
    scrollY,
    controls,
    text: (visibleText || document.body?.innerText || "").slice(0, 3400),
  }
}

export function electronBrowser(confirm: Confirm): BrowserFactory {
  return (account, signal) => {
    let page: BrowserWindow | undefined
    let origin = ""
    let controls: ReturnType<typeof inspectDocument>["controls"] = []
    let errors = 0
    let blocked = 0
    const close = () => {
      signal.removeEventListener("abort", close)
      if (page && !page.isDestroyed()) page.destroy()
      page = undefined
    }
    signal.addEventListener("abort", close, { once: true })

    function createPage(site: string) {
      const isolated = session.fromPartition("browser-" + randomUUID(), { cache: false })
      isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
      isolated.setPermissionCheckHandler(() => false)
      isolated.on("will-download", (event) => event.preventDefault())
      // Enforce the approved origin for every request, including redirects and subresources.
      isolated.webRequest.onBeforeRequest(({ url, method, resourceType }, reply) => {
        const target = URL.parse(url)
        const sameSite = target?.origin === site && !target.username && !target.password &&
          (target.protocol === "https:" || target.protocol === "http:")
        const inlineImage = resourceType === "image" && target?.protocol === "data:"
        const allow = (sameSite || inlineImage) && ["GET", "HEAD"].includes(method) && resourceType !== "subFrame"
        if (!allow) blocked++
        reply({ cancel: !allow })
      })
      const win = new BrowserWindow({
        show: false, width: 1280, height: 800, useContentSize: true,
        webPreferences: {
          session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
          webviewTag: false, devTools: false, backgroundThrottling: false, disableDialogs: true, offscreen: true,
        },
      })
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      win.webContents.on("will-frame-navigate", (event) => {
        const url = URL.parse(event.url)
        if (!event.isMainFrame || url?.origin !== site || !["https:", "http:"].includes(url.protocol))
          event.preventDefault()
      })
      win.once("closed", () => {
        isolated.webRequest.onBeforeRequest(null)
        void isolated.clearStorageData().catch(() => {})
      })
      win.webContents.on("console-message", (details) => {
        if (details.level === "error") errors++
      })
      win.webContents.setAudioMuted(true)
      return win
    }

    async function approve(title: string, target: string, textOnly = false) {
      const detail = redact([
        "AI 브라우저 · " + account, target,
        textOnly ? "화면에 보이지 않는 아래쪽 본문까지 읽고 선택한 AI에 전달합니다. 이 단계에서는 캡처를 저장하지 않습니다."
          : "페이지 내용은 선택한 AI에 전송되며 화면 캡처가 대화에 저장됩니다.",
        "개인 브라우저와 분리된 세션에서 실행합니다.",
      ].join("\n")).replace(/[\u0000\u202a-\u202e\u2066-\u2069]/g, "")
      check(await confirm({ title, detail, signal }), "브라우저 요청을 거절했습니다.")
      signal.throwIfAborted()
    }

    async function run(action: BrowserAction): Promise<BrowserSnapshot> {
      signal.throwIfAborted()
      if (action.action === "click") {
        const link = controls.find((item) => item.ref === action.ref)?.href
        if (link && browserUrl(link).origin !== origin) return run({ action: "open", url: link })
      }
      const address = "url" in action && action.url ? browserUrl(action.url) : undefined
      if (address) {
        await approve("이 페이지를 열고 AI에 전달할까요?", address.href, action.action === "markdown")
        if (origin !== address.origin || !page) {
          page?.destroy()
          origin = address.origin
          page = createPage(origin)
        }
        controls = []
        errors = blocked = 0
      }
      check(page && !page.isDestroyed(), "먼저 browser_open으로 페이지를 열어 주세요.")
      const win = page
      const contents = win.webContents
      if (action.action === "click" || action.action === "fill") {
        const control = controls.find((item) => item.ref === action.ref)
        check(control, "현재 페이지에 없는 항목입니다.")
        if (action.action === "fill") {
          check(control.input && (!action.submit || control.search), "입력 또는 검색을 허용하지 않는 항목입니다.")
          await approve(action.submit ? "입력 후 검색할까요?" : "이 내용을 입력할까요?",
            [origin, control.label, action.text].join("\n"))
        } else {
          check(!control.input, "입력란은 텍스트 입력 도구로 조작하세요.")
          await approve("이 항목을 클릭할까요?", (control.href ?? origin) + "\n" + control.label)
        }
      }
      const evaluate = (code: string) => contents.executeJavaScriptInIsolatedWorld(1001, [{ code }])
      const inspect = async () => {
        if (address) await win.loadURL(address.href)
        if (action.action === "markdown" || action.action === "links") {
          if (address) {
            await sleep(300, undefined, { signal })
            await evaluate("(" + waitForLayout.toString() + ")()")
          }
          const args = [action.action, action.offset, action.action === "links" && action.internalOnly]
          const data: ReturnType<typeof extractObscura> =
            await evaluate("(" + extractObscura.toString() + ")(..." + JSON.stringify(args) + ")")
          check(new URL(contents.getURL()).origin === origin, "승인한 사이트에서 벗어났습니다.")
          const count = data.links ? data.links.length + "개" : data.markdown.length + "자"
          return {
            summary: [origin, count, "Obscura"].join(" · "),
            text: JSON.stringify({ origin, ...data }),
          }
        }
        switch (action.action) {
          case "viewport":
            win.setContentSize(action.width, action.height)
            break
          case "scroll":
            await evaluate("window.scrollBy(0, innerHeight * " + (action.direction === "up" ? "-0.8" : "0.8") + ")")
            break
          case "back": {
            // Chromium can skip entries reached through a scripted click or search.
            const history = contents.navigationHistory
            const previous = history.getActiveIndex() - 1
            const entry = previous >= 0 ? history.getEntryAtIndex(previous) : undefined
            check(entry && URL.parse(entry.url)?.origin === origin, "이전 페이지가 없습니다.")
            history.goToIndex(previous)
            break
          }
          case "click":
          case "fill": {
            const args = action.action === "click" ? [action.ref] : [action.ref, action.text, action.submit]
            check(await evaluate("window.useControl?.(..." + JSON.stringify(args) + ")"), "화면이 바뀌어 조작을 취소했습니다.")
            break
          }
        }
        await sleep(300, undefined, { signal })
        await evaluate("(" + waitForLayout.toString() + ")()")
        const snapshot: ReturnType<typeof inspectDocument> = await evaluate("(" + inspectDocument.toString() + ")()")
        check(new URL(contents.getURL()).origin === origin, "승인한 사이트에서 벗어났습니다.")
        controls = snapshot.controls
        const shot = await contents.capturePage()
        let image: string | undefined
        if (!shot.isEmpty()) {
          const preview = shot.getSize().width > 1050 ? shot.resize({ width: 1050 }) : shot
          let jpeg = preview.toJPEG(70)
          if (jpeg.length >= 250_000) jpeg = preview.resize({ width: Math.min(650, preview.getSize().width) }).toJPEG(55)
          if (jpeg.length < 250_000) image = "data:image/jpeg;base64," + jpeg.toString("base64")
        }
        const summary = [
          origin, snapshot.viewport.join("×"), "가로 넘침 " + snapshot.overflowX + "px",
          "콘솔 오류 " + errors, blocked ? "차단된 요청 " + blocked : "",
        ].filter(Boolean).join(" · ")
        return {
          summary,
          text: JSON.stringify({
            origin, errors, blocked, ...snapshot,
            controls: controls.map(({ href, ...control }) => ({ ...control, site: href ? URL.parse(href)?.origin : undefined })),
          }),
          image,
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          inspect(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              if (!win.isDestroyed()) win.destroy()
              page = undefined
              controls = []
              reject(new Error("브라우저 응답 시간이 초과됐습니다."))
            }, 20_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    return { run, close }
  }
}

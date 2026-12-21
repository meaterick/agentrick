import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import {
  browserNames,
  isProvider,
  providers,
  taskLink,
  type AccountPage,
  type Browser,
  type WebAccount,
} from "../shared/cloud.ts"
import { active } from "../shared/model.ts"
import { check, clean } from "../shared/safety.ts"
import { directory } from "../core/files.ts"
import type { Runtime } from "../core/runtime.ts"
import { uid } from "../core/store.ts"

export function installedBrowsers(): Partial<Record<Browser, string>> {
  const browsers: Partial<Record<Browser, string>> = { default: "default" }
  function find(browser: Browser, choices: string[]) {
    const executable = choices.find((p) => path.isAbsolute(p) && existsSync(p))
    if (executable) browsers[browser] = executable
  }
  if (process.platform === "win32") {
    const bases = [
      process.env["ProgramFiles(x86)"],
      process.env.ProgramFiles,
      process.env.LOCALAPPDATA,
    ].filter((dir): dir is string => !!dir)
    find(
      "chrome",
      bases.map((base) => path.join(base, "Google", "Chrome", "Application", "chrome.exe")),
    )
    find(
      "edge",
      bases.map((base) => path.join(base, "Microsoft", "Edge", "Application", "msedge.exe")),
    )
  } else if (process.platform === "darwin") {
    find("chrome", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"])
    find("edge", ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"])
  } else {
    find("chrome", ["/usr/bin/google-chrome"])
    find("chromium", ["/usr/bin/chromium", "/usr/bin/chromium-browser"])
    find("edge", ["/usr/bin/microsoft-edge"])
  }
  return browsers
}

interface BrowserHost {
  browsers: Partial<Record<Browser, string>>
  open(executable: string, args: string[]): Promise<void>
  openExternal?(url: string): Promise<void>
  copy(prompt: string): void
  disconnect?(id: string): Promise<void>
  confirmDelete(name: string): Promise<boolean>
}

export async function openBrowser(executable: string, args: string[]) {
  // No automation, no shell, no browser debugging channel. Only the official
  // browser owns the authentication flow and its OS-protected cookies.
  const child = spawn(executable, args, { detached: true, stdio: "ignore", shell: false })
  await once(child, "spawn")
  child.unref()
}

export class CloudProfiles {
  private local: Runtime
  private host: BrowserHost

  constructor(local: Runtime, host: BrowserHost) {
    check(!local.remote, "계정은 데스크톱에서 관리하세요.")
    this.local = local
    this.host = host
  }
  browsers() {
    return Object.keys(this.host.browsers) as Browser[]
  }
  add(provider: unknown, alias: unknown, browser: Browser, isolatedBrowser = false) {
    check(isProvider(provider), "지원하지 않는 서비스입니다.")
    check(this.browsers().includes(browser), "사용할 브라우저를 확인하고 앱을 다시 여세요.")
    check(
      typeof alias === "string" &&
        alias.trim().length > 0 &&
        alias.trim().length <= 30 &&
        !/[\x00-\x1f\x7f]/.test(alias),
      "계정 별칭을 1~30자로 입력하세요.",
    )
    const name = clean(alias.trim())
    const existing = this.local.store.list("accounts")
    check(
      !existing.some((a) => a.provider === provider && a.name.toLowerCase() === name.toLowerCase()),
      "이 서비스에 이미 등록한 별칭입니다.",
    )
    const needsHostCli =
      (provider === "claude" || provider === "gemini" || provider === "command") &&
      !existing.some((a) => a.provider === provider && a.hostCli)
    const account: WebAccount = {
      id: uid(),
      provider,
      name,
      browser,
      ...(isolatedBrowser && browser !== "default" ? { isolatedBrowser: true } : {}),
      ...(needsHostCli ? { hostCli: true } : {}),
    }
    this.local.store.put("accounts", account)
    return account
  }
  private get(id: string) {
    check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id), "계정 ID를 확인하세요.")
    const account = this.local.store.get("accounts", id)
    check(
      account.id === id && isProvider(account.provider) && Object.hasOwn(browserNames, account.browser),
      "등록한 계정을 확인하세요.",
    )
    return account
  }
  private profilePath(
    account: WebAccount,
    kind: "browser-profiles" | "codex" | "claude" | "gemini" | "command" = "browser-profiles",
  ) {
    // The app's data directory cannot be approved as a workflow resource.
    const parent = path.join(this.local.data, kind)
    if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 })
    const target = path.join(directory(parent), account.id)
    if (existsSync(target)) check(directory(target) === target, "브라우저 폴더를 확인하세요.")
    return target
  }
  private async open(account: WebAccount, url: string) {
    check(new URL(url).protocol === "https:", "안전한 HTTPS 주소만 열 수 있습니다.")
    if (!account.isolatedBrowser) {
      if (account.browser === "default" || !this.host.browsers[account.browser]) {
        if (this.host.openExternal) {
          await this.host.openExternal(url)
          return
        }
        const fallback = this.host.browsers.chrome ?? this.host.browsers.edge ?? this.host.browsers.chromium
        check(fallback, "열 수 있는 브라우저를 찾을 수 없습니다.")
        await this.host.open(fallback, [url])
        return
      }
      const exe = this.host.browsers[account.browser]!
      // Open directly in the user's already-running browser window as a new tab.
      await this.host.open(exe, [url])
      return
    }
    const exe = this.host.browsers[account.browser]
    check(exe && exe !== "default", browserNames[account.browser] + " 브라우저를 찾을 수 없습니다. 설치 후 다시 시도하세요.")
    const profile = this.profilePath(account)
    if (!existsSync(profile)) mkdirSync(profile, { mode: 0o700 })
    await this.host.open(exe, [
      "--user-data-dir=" + profile,
      "--no-first-run",
      "--no-default-browser-check",
      "--new-window",
      url,
    ])
  }
  authorize(id: string, url: string) {
    const account = this.get(id)
    check(account.provider === "codex", "Codex 프로필을 확인하세요.")
    return this.open(account, url)
  }
  async page(id: string, page: AccountPage) {
    const account = this.get(id)
    check(page === "login" || page === "usage" || page === "docs", "지원하지 않는 계정 화면입니다.")
    await this.open(account, providers[account.provider][page])
  }
  async remove(id: string) {
    const account = this.get(id)
    if (!(await this.host.confirmDelete(account.name))) return false
    if (
      account.provider === "codex" ||
      account.provider === "claude" ||
      account.provider === "gemini" ||
      account.provider === "command"
    ) {
      await this.host.disconnect?.(id).catch(() => {})
    }
    const folder = this.profilePath(account)
    const cli =
      account.provider === "codex" ||
      account.provider === "claude" ||
      account.provider === "gemini" ||
      account.provider === "command"
        ? this.profilePath(account, account.provider)
        : null
    try {
      // Only the generated, validated profile is eligible for removal.
      rmSync(folder, { recursive: true, force: true })
      if (cli) rmSync(cli, { recursive: true, force: true })
    } catch {
      throw new Error("이 계정의 브라우저 창을 모두 닫고 다시 시도하세요.")
    }
    this.local.store.transaction(() => {
      for (const session of this.local.store.list("sessions")) {
        if (session.cloudAccount !== id && session.activeAccount !== id && !session.cloudLinks?.[id]) continue
        if (session.cloudAccount === id) {
          delete session.cloudAccount
          delete session.direct
        }
        if (session.activeAccount === id) delete session.activeAccount
        delete session.cloudLinks?.[id]
        this.local.store.put("sessions", session)
      }
      this.local.store.deleteAccount(id)
    })
    return true
  }
  private checkedSession(sessionId: string) {
    const session = this.local.store.get("sessions", sessionId)
    check(
      !this.local.store.runs(sessionId).some((r) => active.has(r.state) || r.state === "attention"),
      "현재 실행을 마치고 쓰기 결과를 확인하세요.",
    )
    return session
  }
  private cloudAccount(id: string) {
    const account = this.get(id)
    const provider = providers[account.provider]
    check(provider.cloud, provider.billing)
    return account
  }
  select(sessionId: string, id: string | null, direct = false) {
    const session = this.checkedSession(sessionId)
    delete session.direct
    delete session.autoSwitch
    delete session.activeAccount
    if (id === null) {
      delete session.cloudAccount
    } else if (direct) {
      const account = this.get(id)
      check(
        ["claude", "codex", "gemini", "command"].includes(account.provider),
        "직접 연결을 지원하지 않습니다.",
      )
      session.direct = true
      session.cloudAccount = account.id
    } else {
      session.cloudAccount = this.cloudAccount(id).id
    }
    this.local.store.put("sessions", session)
  }
  selectAutoSwitch(sessionId: string, enabled: boolean) {
    const session = this.checkedSession(sessionId)
    delete session.direct
    delete session.cloudAccount
    if (enabled) {
      session.autoSwitch = true
    } else {
      delete session.autoSwitch
      delete session.activeAccount
    }
    this.local.store.put("sessions", session)
  }
  private selected(sessionId: string, id: string) {
    const session = this.checkedSession(sessionId)
    check(session.cloudAccount === id, "현재 세션의 클라우드 계정을 다시 선택하세요.")
    const account = this.cloudAccount(id)
    return { session, account }
  }
  link(sessionId: string, id: string, value: string) {
    const { session, account } = this.selected(sessionId, id)
    session.cloudLinks ??= {}
    if (value === "") delete session.cloudLinks[id]
    else session.cloudLinks[id] = taskLink(account.provider, value)
    this.local.store.put("sessions", session)
  }
  async openTask(sessionId: string, id: string) {
    const { session, account } = this.selected(sessionId, id)
    const link = session.cloudLinks?.[id]
    await this.open(account, link ? taskLink(account.provider, link) : providers[account.provider].login)
  }
  async prepare(sessionId: string, id: string, value: string) {
    check(
      typeof value === "string" && value.trim() && value.length <= 16000,
      "1~16,000자의 요청을 입력하세요.",
    )
    const prompt = clean(value.trim())
    await this.openTask(sessionId, id)
    const { session, account } = this.selected(sessionId, id)
    // No model call or automatic paste. The user chooses the repository, verifies
    // subscription settings and submits directly in the provider's own UI.
    this.host.copy(prompt)
    this.local.store.transaction(() => {
      if (["새 세션", "New session"].includes(session.name))
        session.name = prompt.replace(/\s+/g, " ").slice(0, 42)
      this.local.store.put("sessions", session)
      this.local.store.append({ session: sessionId, id: uid() }, "cloud_draft", {
        text: prompt,
        provider: providers[account.provider].name,
        alias: account.name,
      })
    })
  }
  async handoffWeb(sessionId: string, id: string, value: string) {
    const session = this.local.store.get("sessions", sessionId)
    const account = this.cloudAccount(id)
    const prompt = clean(value.trim())
    const link = session.cloudLinks?.[id]
    await this.open(account, link ? taskLink(account.provider, link) : providers[account.provider].login)
    this.host.copy(prompt)
    this.local.store.append({ session: sessionId, id: uid() }, "cloud_draft", {
      text: prompt,
      provider: providers[account.provider].name,
      alias: account.name,
    })
  }
}

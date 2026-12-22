import { app, BrowserWindow, Menu, Notification, dialog, ipcMain, clipboard, shell, session } from "electron"
import { parseArgs } from "node:util"
import { readFileSync, writeFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { Runtime, dispatch } from "../core/runtime.ts"
import { connectCodex, Subscriptions, runCodexCloud } from "./codex.ts"
import { CloudProfiles, installedBrowsers, openBrowser } from "./cloud.ts"
import { ProviderRouter } from "./router.ts"
import type {
  AccountAction,
  AccountPage,
  Browser,
  FailoverConfig,
  InstallableProvider,
  Provider,
  RemoteProvider,
} from "../shared/cloud.ts"
import { directory } from "../core/files.ts"
import { parseGraph, validate } from "../shared/graph.ts"
import { check, errorText } from "../shared/safety.ts"
import { checkLatest, download, type Release } from "./updates.ts"

const { values } = parseArgs({
  args: process.argv.slice(1),
  strict: false,
  allowPositionals: true,
  options: { data: { type: "string" }, slots: { type: "string", default: "2" } },
})
const data = path.resolve(
  typeof values.data === "string"
    ? values.data
    : path.join(process.env.LOCALAPPDATA || app.getPath("appData"), "agentrick"),
)
const page = path.join(__dirname, "index.html")
let window: BrowserWindow
let runtime: Runtime | undefined
let cloud: CloudProfiles
let subscriptions: Subscriptions
let router: ProviderRouter
let update: Release | undefined
let installing = false
let exiting = false

function notifyDesktop(title: string, body: string) {
  if (!Notification.isSupported()) return
  if (runtime && runtime.failoverConfig().desktopNotifications === false) return
  try {
    const notice = new Notification({ title, body })
    notice.on("click", () => {
      if (!window || window.isDestroyed()) return
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    })
    notice.show()
  } catch {
    // Ignore notification errors in headless/sandbox environments.
  }
}

async function chooseFolder(local: Runtime) {
  const { filePaths, canceled } = await dialog.showOpenDialog(window, {
    title: "작업 폴더 선택",
    properties: ["openDirectory"],
  })
  if (canceled) return null
  const root = directory(filePaths[0])
  const preferWrite = local.failoverConfig().defaultFolderWrite !== false
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    title: "폴더 승인",
    message: "작업 폴더에 허용할 권한을 선택하세요.",
    detail: root,
    buttons: ["읽기 전용", "읽기 및 쓰기", "취소"],
    defaultId: preferWrite ? 1 : 0,
    cancelId: 2,
  })
  if (response === 2) return null
  return local.register(root, path.basename(root), response === 1)
}

async function request(local: Runtime, method: string, args: unknown[]) {
  switch (method) {
    case "choose_folder":
      return chooseFolder(local)
    case "show_folder": {
      const selected = local.store.get("resources", String(args[0]))
      const error = await shell.openPath(directory(selected.root))
      check(!error, "폴더를 열 수 없습니다.")
      return
    }
    case "open_data_folder": {
      const error = await shell.openPath(directory(local.data))
      check(!error, "데이터 폴더를 열 수 없습니다.")
      return
    }
    case "import_graph": {
      const { filePaths, canceled } = await dialog.showOpenDialog(window, {
        title: "워크플로 가져오기",
        properties: ["openFile"],
        filters: [{ name: "JSON", extensions: ["json"] }],
      })
      if (canceled) return null
      check(statSync(filePaths[0]).size <= 1048576, "JSON 파일은 최대 1 MiB입니다.")
      return parseGraph(readFileSync(filePaths[0], "utf8"))
    }
    case "export_graph": {
      const { graph } = validate(args[0])
      const { filePath, canceled } = await dialog.showSaveDialog(window, {
        defaultPath: "workflow.json",
        title: "워크플로 내보내기",
        filters: [{ name: "JSON", extensions: ["json"] }],
      })
      if (canceled || !filePath) return false
      check(filePath.toLowerCase().endsWith(".json"), "JSON 파일을 선택하세요.")
      writeFileSync(filePath, JSON.stringify(graph, null, 2), "utf8")
      return true
    }
    case "codex_submit":
      return subscriptions.submit(
        String(args[0]),
        String(args[1]),
        String(args[2]),
        String(args[3]),
        args[4] as string,
      )
    case "codex_status":
      return subscriptions.status(String(args[0]), String(args[1]))
    case "subscription":
    case "cli_account":
      return router.accountAction(String(args[0]), args[1] as AccountAction)
    case "failover_get":
      return router.getFailover()
    case "failover_save":
      return router.saveFailover(args[0] as FailoverConfig)
    case "failover_select":
      return cloud.selectAutoSwitch(String(args[0]), args[1] === true)
    case "pool_status":
      return router.poolStatus(args[0] === true)
    case "list_models":
      return router.listModels(args[0] as Provider)
    case "detect_accounts":
      return router.detectAccounts()
    case "auto_sync":
      return router.autoSync(typeof args[0] === "string" ? args[0] : undefined)
    case "quick_connect":
      return router.quickConnect(
        args[0] as Provider,
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "confirm_all_ready":
      return router.confirmAllReady(typeof args[0] === "string" ? args[0] : undefined)
    case "clear_cooldown":
      return router.clearCooldown(String(args[0]))
    case "handoff_web":
      return cloud.handoffWeb(
        String(args[0]),
        String(args[1]),
        router.buildWebHandoff(String(args[0])),
      )
    case "workspace_capabilities":
      return router.workspaceCapabilities(String(args[0]))
    case "workspace_changes":
      return router.workspaceChanges(String(args[0]))
    case "remote_control":
      return router.remoteControlAction(
        args[0] as RemoteProvider,
        args[1] as "start" | "stop" | "status",
        String(args[2]),
      )
    case "open_cli_terminal":
      return router.openCliTerminal(
        String(args[0]),
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "install_cli":
      return router.installCli(args[0] as InstallableProvider)
    case "browsers":
      return cloud.browsers()
    case "new_account":
      return cloud.add(args[0], args[1], args[2] as Browser, args[3] === true)
    case "account_page":
      return cloud.page(String(args[0]), args[1] as AccountPage)
    case "delete_account":
      return cloud.remove(String(args[0]))
    case "cloud_select":
      return cloud.select(String(args[0]), args[1] as string | null, args[2] === true)
    case "cloud_link":
      return cloud.link(String(args[0]), String(args[1]), args[2] as string)
    case "cloud_open":
      return cloud.openTask(String(args[0]), String(args[1]))
    case "cloud_prepare":
      return cloud.prepare(String(args[0]), String(args[1]), args[2] as string)
    case "version":
      return app.getVersion()
    case "check_update": {
      update = await checkLatest(app.getVersion())
      return {
        version: app.getVersion(),
        available: update?.version,
        installed: app.isPackaged && process.platform === "win32",
      }
    }
    case "install_update": {
      check(
        update && app.isPackaged && process.platform === "win32" && !installing,
        "설치 가능한 Windows 업데이트를 먼저 확인하세요.",
      )
      installing = true
      try {
        const file = await download(update, app.getPath("temp"))
        const child = spawn(file, [], { detached: true, stdio: "ignore", shell: false })
        await once(child, "spawn")
        child.unref()
        app.quit()
      } finally {
        installing = false
      }
      return
    }
    default:
      return dispatch(local, method, args)
  }
}

async function openWindow() {
  app.setAppUserModelId("io.github.meaterick.agentrick")
  Menu.setApplicationMenu(null)
  runtime = new Runtime(data, Number(values.slots))
  const platform = process.platform
  const arch = platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl"
  const binary = platform === "win32" ? "codex.exe" : "codex"
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, "codex", "bin", binary)
    : path.join(
        app.getAppPath(),
        "node_modules",
        "@openai",
        "codex-" + platform + "-x64",
        "vendor",
        arch,
        "bin",
        binary,
      )
  subscriptions = new Subscriptions(
    runtime.store,
    runtime.data,
    (home, signal, agentCapable) => connectCodex(executable, home, signal, agentCapable),
    (id, url) => cloud.authorize(id, url),
    runCodexCloud(executable),
  )
  router = new ProviderRouter(runtime, subscriptions, {
    codexBinary: executable,
    defaultBrowser: () => "default",
    onNotify: notifyDesktop,
    openUrl: async (url) => {
      check(new URL(url).protocol === "https:", "안전한 HTTPS 주소만 열 수 있습니다.")
      await shell.openExternal(url)
    },
    confirmInstall: async (spec) => {
      const answer = await dialog.showMessageBox(window, {
        type: "question",
        title: "공식 CLI 설치",
        message: `${spec.label}을(를) 이 PC에 설치할까요?`,
        detail:
          `공급자의 공식 설치 명령을 실행합니다.\n\n실행 명령:\n${spec.displayCommand}\n\n` +
          (spec.requiresNode
            ? "Node.js(npm)가 필요하며, 설치가 완료되면 바로 로그인 및 자동 전환에 사용할 수 있습니다."
            : "관리자 권한 없이 사용자 폴더에 설치되며, 완료 후 바로 로그인 및 자동 전환에 사용할 수 있습니다."),
        buttons: ["취소", "공식 CLI 설치"],
        defaultId: 1,
        cancelId: 0,
      })
      return answer.response === 1
    },
  })
  runtime.engine.direct = router.direct
  runtime.engine.onAutoResume = () => {
    notifyDesktop("Agentrick · 작업 자동 재개", "한도 갱신 시각이 되어 대기 중이던 AI 작업을 자동으로 재개했습니다.")
  }
  runtime.engine.syncAutoResume()
  cloud = new CloudProfiles(runtime, {
    browsers: installedBrowsers(),
    open: openBrowser,
    openExternal: async (url) => {
      check(new URL(url).protocol === "https:", "안전한 HTTPS 주소만 열 수 있습니다.")
      await shell.openExternal(url)
    },
    disconnect: async (id) => {
      await router.accountAction(id, "logout")
    },
    copy: (text) => clipboard.writeText(text),
    confirmDelete: async (name) => {
      const answer = await dialog.showMessageBox(window, {
        type: "warning",
        title: "계정 삭제",
        message: name + " 계정을 이 PC의 Agentrick에서 삭제할까요?",
        detail:
          "분리 브라우저 프로필(사용 시)과 전용 CLI 데이터, 모든 세션의 작업 링크를 삭제합니다. 평소 사용 중인 기본 브라우저의 로그인·방문 기록과 Agentrick 대화 기록, 서비스의 계정 및 클라우드 작업은 유지됩니다.",
        buttons: ["취소", "이 PC에서 삭제"],
        defaultId: 0,
        cancelId: 0,
      })
      return answer.response === 1
    },
  })
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  window = new BrowserWindow({
    width: 1320,
    height: 870,
    minWidth: 980,
    minHeight: 650,
    show: false,
    title: "Agentrick",
    backgroundColor: "#191a1b",
    icon: path.join(__dirname, "icon.png"),
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#191a1b", symbolColor: "#e9e9e3", height: 44 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      webviewTag: false,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.on("will-navigate", (event) => event.preventDefault())
  window.webContents.on("context-menu", (_, params) => {
    if (params.isEditable || params.selectionText) {
      Menu.buildFromTemplate([
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ]).popup({ window })
    }
  })
  ipcMain.handle("agentrick", async (event, method, args) => {
    try {
      check(
        runtime &&
          !exiting &&
          event.senderFrame === window.webContents.mainFrame &&
          fileURLToPath(event.senderFrame.url) === page &&
          Array.isArray(args),
        "허용되지 않은 요청입니다.",
      )
      return { result: await request(runtime, method, args) }
    } catch (err) {
      return { error: errorText(err) }
    }
  })
  window.once("ready-to-show", () => window.show())
  await window.loadFile(page)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on("second-instance", () => {
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  app.on("before-quit", (event) => {
    if (!runtime || exiting) return
    event.preventDefault()
    exiting = true
    router?.close()
    void runtime.close().finally(() => app.quit())
  })
  app.on("window-all-closed", () => app.quit())
  app
    .whenReady()
    .then(openWindow)
    .catch((error) => {
      dialog.showErrorBox("Agentrick", errorText(error))
      app.quit()
    })
}

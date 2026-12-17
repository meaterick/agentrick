import { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, shell, session } from "electron"
import { parseArgs } from "node:util"
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { Runtime, dispatch } from "../core/runtime.ts"
import { Remote } from "../core/remote.ts"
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
let remote: Remote | undefined
let update: Release | undefined
let installing = false
let exiting = false

async function connect(port: number, provided: string) {
  check(Number.isInteger(port) && port > 0 && port < 65536, "포트를 확인하세요.")
  const vault = path.join(app.getPath("userData"), `worker-${port}.bin`)
  const secure =
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text")
  const token =
    provided || (secure && existsSync(vault) ? safeStorage.decryptString(readFileSync(vault)) : "")
  const worker = new Remote(port, token)
  const overview = await worker.call("overview", [])
  if (secure && provided) writeFileSync(vault, safeStorage.encryptString(token), { mode: 0o600 })
  remote = worker
  return overview
}

async function chooseFolder(local: Runtime) {
  check(!remote, "원격 폴더는 워커 호스트에서 등록하세요.")
  const { filePaths, canceled } = await dialog.showOpenDialog(window, {
    title: "작업 폴더 선택",
    properties: ["openDirectory"],
  })
  if (canceled) return null
  const root = directory(filePaths[0])
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    title: "폴더 승인",
    message: "작업 폴더에 허용할 권한을 선택하세요.",
    detail: root,
    buttons: ["읽기 전용", "읽기 및 쓰기", "취소"],
    defaultId: 0,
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
      check(!remote, "원격 폴더는 워커 호스트에서 열 수 있습니다.")
      const selected = local.store.get("resources", String(args[0]))
      const error = await shell.openPath(directory(selected.root))
      check(!error, "폴더를 열 수 없습니다.")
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
    case "local":
      remote = undefined
      return local.overview()
    case "connect":
      return connect(Number(args[0]), String(args[1] ?? ""))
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
      return remote ? remote.call(method, args) : dispatch(local, method, args)
  }
}

async function openWindow() {
  app.setAppUserModelId("io.github.meaterick.agentrick")
  Menu.setApplicationMenu(null)
  runtime = new Runtime(data, Number(values.slots))
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  window = new BrowserWindow({
    width: 1320,
    height: 870,
    minWidth: 980,
    minHeight: 650,
    show: false,
    title: "Agentrick",
    backgroundColor: "#fcfcfb",
    icon: path.join(__dirname, "icon.png"),
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#fcfcfb", symbolColor: "#444541", height: 44 },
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

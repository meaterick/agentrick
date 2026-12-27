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
import { electronBrowser } from "./browser_page.ts"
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
import { FeatureManager } from "./features.ts"
import { SchedulerManager } from "./scheduler.ts"
import { RemoteServerManager, sendWebhookNotification } from "./remote_server.ts"
import { AssistantManager } from "./assistant.ts"
import type {
  ApprovalLevel,
  AssistantConfig,
  CalendarEvent,
  DelegationChannel,
  DelegationPayload,
  ExternalAgentId,
  IntentCategory,
  PersonalFactCategory,
} from "../shared/assistant.ts"
import type { AttachmentRef, DoctorCheck, HookConfig, ScheduleTask, WebhookConfig } from "../shared/features.ts"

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
let features: FeatureManager
let scheduler: SchedulerManager
let remoteServer: RemoteServerManager
let assistant: AssistantManager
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
        args[5] as Provider[] | undefined,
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
      return router.listModels(args[0] as Provider, typeof args[1] === "string" ? args[1] : undefined)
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
    case "save_attachment":
      return features.saveAttachment(
        String(args[0]),
        String(args[1]),
        String(args[2]),
        String(args[3]),
      )
    case "list_checkpoints":
      return features.listCheckpoints(String(args[0]))
    case "rewind_checkpoint":
      return features.rewindCheckpoint(String(args[0]), String(args[1]))
    case "git_revert_file":
      return features.gitRevertFile(String(args[0]), String(args[1]))
    case "git_commit":
      return features.gitCommit(
        String(args[0]),
        String(args[1]),
        Array.isArray(args[2]) ? args[2].map(String) : undefined,
      )
    case "git_create_branch":
      return features.gitCreateBranch(String(args[0]), String(args[1]))
    case "git_open_pr": {
      const res = await features.gitOpenPr(String(args[0]))
      if (res.url) {
        check(new URL(res.url).protocol === "https:", "안전한 HTTPS 주소만 열 수 있습니다.")
        await shell.openExternal(res.url)
      }
      return res
    }
    case "worktree_list":
      return features.worktreeList(String(args[0]))
    case "worktree_create":
      return features.worktreeCreate(
        String(args[0]),
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "worktree_merge":
      return features.worktreeMerge(String(args[0]), String(args[1]))
    case "worktree_remove":
      return features.worktreeRemove(String(args[0]), String(args[1]))
    case "fanout_run":
      return features.fanoutRun(
        String(args[0]),
        String(args[1]),
        Array.isArray(args[2]) ? (args[2] as Provider[]) : [],
        args[3] === true,
      )
    case "skills_list":
      return features.listSkills(String(args[0]))
    case "skill_save":
      return features.saveSkill(
        String(args[0]),
        args[1] === "workspace" ? "workspace" : "global",
        String(args[2]),
        String(args[3] ?? ""),
        String(args[4]),
      )
    case "skill_delete":
      return features.deleteSkill(String(args[0]), String(args[1]))
    case "rules_read":
      return features.readRules(String(args[0]))
    case "rules_save":
      return features.saveRules(
        String(args[0]),
        String(args[1] ?? ""),
        Array.isArray(args[2]) ? args[2].map(String) : [],
      )
    case "mcp_list":
      return features.listMcpServers(String(args[0]))
    case "mcp_save":
      return features.saveMcpServer(
        String(args[0]),
        args[1] as { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string },
      )
    case "mcp_delete":
      return features.deleteMcpServer(String(args[0]), String(args[1]))
    case "memories_list":
      return features.listMemories(typeof args[0] === "string" ? args[0] : undefined)
    case "memory_save":
      return features.saveMemory(
        args[0] as {
          id?: string
          scope: "global" | "workspace"
          resourceId?: string
          title: string
          content: string
          pinned?: boolean
        },
      )
    case "memory_delete":
      return features.deleteMemory(String(args[0]))
    case "hooks_list":
      return features.listHooks()
    case "hook_save":
      return features.saveHook(args[0] as Omit<HookConfig, "id"> & { id?: string })
    case "hook_delete":
      return features.deleteHook(String(args[0]))
    case "terminal_run":
      return features.runTerminalCommand(String(args[0]), String(args[1]))
    case "schedules_list":
      return scheduler.list()
    case "schedule_save":
      return scheduler.save(args[0] as Omit<ScheduleTask, "id" | "createdAt"> & { id?: string })
    case "schedule_delete":
      return scheduler.delete(String(args[0]))
    case "schedule_run_now":
      return scheduler.runNow(String(args[0]))
    case "run_doctor":
      return features.runDoctor(typeof args[0] === "string" ? args[0] : undefined)
    case "doctor_fix":
      return features.doctorFix(
        args[0] as NonNullable<DoctorCheck["fixAction"]>,
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "usage_stats":
      return features.getUsageStats()
    case "remote_server": {
      const action = String(args[0])
      const opts = args[1] as { host?: "127.0.0.1" | "0.0.0.0"; port?: number } | undefined
      if (action === "start") return remoteServer.start(opts)
      if (action === "stop") return remoteServer.stop()
      if (action === "rotate") return remoteServer.rotateToken()
      return remoteServer.status()
    }
    case "webhook_test":
      return sendWebhookNotification(
        args[0] as WebhookConfig,
        "Agentrick · 연결 테스트",
        "메신저 알림 Webhook이 정상적으로 연결되었습니다.",
      )
    case "send": {
      const sessionId = String(args[0])
      const prompt = String(args[1])
      const attachments = Array.isArray(args[2]) ? (args[2] as AttachmentRef[]) : undefined
      const runId = local.send(sessionId, prompt, attachments)
      await assistant.triagePrompt(sessionId, prompt, runId).catch(() => {})
      return runId
    }
    case "assistant_overview":
      return assistant.overview()
    case "assistant_config_save":
      return assistant.saveConfig(args[0] as Partial<AssistantConfig>)
    case "assistant_triage_preview":
      return assistant.previewTriage(String(args[0] ?? ""))
    case "assistant_delegation_create":
      return assistant.createDelegation(
        args[0] as {
          title: string
          instruction: string
          category: IntentCategory
          targetAgent?: ExternalAgentId
          channel?: DelegationChannel
          approvalLevel?: ApprovalLevel
          payload?: DelegationPayload
          sessionId?: string
        },
      )
    case "assistant_delegation_approve":
      return assistant.approveDelegation(String(args[0]))
    case "assistant_delegation_reject":
      return assistant.rejectDelegation(
        String(args[0]),
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "assistant_delegation_complete":
      return assistant.completeDelegation(String(args[0]), String(args[1] ?? ""))
    case "assistant_delegation_delete":
      return assistant.deleteDelegation(String(args[0]))
    case "assistant_calendar_list":
      return assistant.listEvents()
    case "assistant_calendar_save":
      return assistant.saveEvent(
        args[0] as {
          id?: string
          title: string
          startAt?: number
          naturalText?: string
          location?: string
          notes?: string
          reminderMinutes?: number
          status?: CalendarEvent["status"]
        },
      )
    case "assistant_calendar_delete":
      return assistant.deleteEvent(String(args[0]))
    case "assistant_calendar_export_ics":
      return assistant.exportEventIcs(typeof args[0] === "string" ? args[0] : undefined)
    case "assistant_vault_list":
      return assistant.listFacts()
    case "assistant_vault_save":
      return assistant.saveFact(
        args[0] as {
          id?: string
          category: PersonalFactCategory
          key: string
          value: string
          pinned?: boolean
        },
      )
    case "assistant_vault_delete":
      return assistant.deleteFact(String(args[0]))
    case "assistant_briefing_ai":
      return assistant.generateAiBriefing(String(args[0]))
    case "assistant_briefing_schedule":
      return assistant.enableDailyBriefingSchedule(Number(args[0]), Number(args[1]))
    case "assistant_openclaw_test":
      return assistant.testOpenClaw(
        String(args[0] ?? ""),
        typeof args[1] === "string" ? args[1] : undefined,
      )
    case "assistant_open_agent": {
      const agentId = String(args[0] ?? "")
      const { EXTERNAL_AGENTS, isExternalAgentId } = await import("../shared/assistant.ts")
      check(isExternalAgentId(agentId), "지원하지 않는 외부 AI 서비스입니다.")
      const targetUrl = EXTERNAL_AGENTS[agentId].officialUrl
      check(new URL(targetUrl).protocol === "https:", "안전한 HTTPS 주소만 열 수 있습니다.")
      await shell.openExternal(targetUrl)
      return true
    }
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
  const confirmAction = async (
    { title, detail, signal }: { title: string; detail: string; signal: AbortSignal },
  ) => {
    if (exiting || !window || window.isDestroyed() || signal.aborted) return false
    if (window.isMinimized()) window.restore()
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      title: "Agentrick · 작업 승인",
      message: title,
      detail,
      buttons: ["거절", "이번 요청 허용"],
      defaultId: 0,
      cancelId: 0,
      signal,
    })
    return response === 1 && !exiting && !signal.aborted
  }
  subscriptions = new Subscriptions(
    runtime.store,
    runtime.data,
    (home, signal, agentCapable, browser) => connectCodex(executable, home, signal, agentCapable, browser),
    (id, url) => cloud.authorize(id, url),
    runCodexCloud(executable),
    confirmAction,
  )
  router = new ProviderRouter(runtime, subscriptions, {
    createBrowser: electronBrowser(confirmAction),
    confirmAction,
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
  features = new FeatureManager(runtime, router)
  router.attachFeatures(features)
  scheduler = new SchedulerManager(runtime, (title, body) => {
    notifyDesktop(title, body)
    const wh = router.getFailover().webhook
    if (wh?.notifyOnSchedule) {
      void sendWebhookNotification(wh, title, body).catch(() => {})
    }
  })
  scheduler.start()
  assistant = new AssistantManager(runtime, {
    onNotify: notifyDesktop,
    copy: (text) => clipboard.writeText(text),
    openExternal: async (url) => {
      const parsed = new URL(url)
      check(parsed.protocol === "https:" || parsed.protocol === "mailto:", "안전한 HTTPS 또는 mailto 주소만 열 수 있습니다.")
      await shell.openExternal(url)
    },
    openPath: async (filePath) => {
      await shell.openPath(filePath)
    },
    scheduler,
  })
  router.attachAssistant(assistant)
  assistant.start()
  remoteServer = new RemoteServerManager(runtime, assistant)
  runtime.engine.direct = router.direct
  runtime.engine.onAutoResume = () => {
    notifyDesktop("Agentrick · 작업 자동 재개", "한도 갱신 시각이 되어 대기 중이던 AI 작업을 자동으로 재개했습니다.")
  }
  runtime.engine.onRunComplete = (job, text) => {
    if (job.session.startsWith("byok-")) return
    void assistant.onAiTurnComplete(job.session, job.id, job.prompt ?? "", text).catch(() => {})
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
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    if (permission === "media" && window && !window.isDestroyed() && contents === window.webContents) {
      callback(true)
      return
    }
    callback(false)
  })
  window = new BrowserWindow({
    width: 1320,
    height: 870,
    minWidth: 980,
    minHeight: 650,
    show: false,
    title: "Agentrick",
    backgroundColor: "#1b1b1a",
    icon: path.join(__dirname, "icon.png"),
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#1b1b1a", symbolColor: "#ecebe4", height: 44 },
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
  window.once("closed", () => { if (!exiting) app.quit() })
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
    assistant?.close()
    scheduler?.close()
    remoteServer?.close()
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

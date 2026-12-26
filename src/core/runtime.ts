import { mkdirSync, realpathSync } from "node:fs"
import path from "node:path"
import {
  active,
  type Action,
  type Folder,
  type Graph,
  type Operations,
  type Preferences,
  type Session,
  type Values,
  type Workflow,
} from "../shared/model.ts"
import { isProvider, MODEL_ID_PATTERN, type Provider } from "../shared/cloud.ts"
import { example } from "../shared/example.ts"
import { inputsFor, validate } from "../shared/graph.ts"
import { catalog, defaults, verifyProfiles } from "../shared/profiles.ts"
import { check, clean, redact, relativePath } from "../shared/safety.ts"
import { directory, listFiles, overlaps, readFile, readFilePreview, writeFile } from "./files.ts"
import { Engine, type Job, initialStep, publicRun } from "./engine.ts"
import { Store, uid } from "./store.ts"

export class Runtime implements Operations {
  readonly store: Store
  readonly engine: Engine
  readonly remote: boolean
  readonly data: string
  private closed = false

  constructor(folder: string, slots = 2, remote = false) {
    check(Number.isInteger(slots) && slots >= 1 && slots <= 16, "동시 실행 수는 1~16입니다.")
    this.data = path.resolve(folder)
    this.remote = remote
    this.store = new Store(this.data)
    try {
      this.data = realpathSync.native(this.data)
      this.engine = new Engine(this.store, slots)
      this.engine.shouldAutoResume = () => !this.remote && this.failoverConfig().autoResume
      this.store.transaction(() => {
        if (!this.store.list("resources").length) {
          const root = path.join(this.data, "project")
          mkdirSync(root, { recursive: true })
          const resource = { id: "demo", name: "예제 프로젝트", root: directory(root), write: true }
          if (readFile(resource, "sample.txt", true) === null)
            writeFile(resource, "sample.txt", "Agentrick offline example is ready.\n")
          this.store.put("resources", resource)
        }
        if (!this.store.list("workflows").length) {
          this.store.put("workflows", {
            id: "example",
            revision: uid(),
            graph: example,
            links: { project: "demo" },
          })
        }
        if (!this.store.list("sessions").length) this.createSession()
      })
    } catch (err) {
      this.store.close()
      throw err
    }
  }
  failoverConfig() {
    if (this.remote) {
      return {
        enabled: false,
        order: [],
        autoResume: false,
        includeFiles: false,
        agentMode: "chat" as const,
        effort: "" as const,
        webSearch: false,
        browserTools: false,
        inheritHostConfig: false,
        models: {},
        autoDetectOnStart: false,
        autoActivateFailover: false,
        autoRefreshQuota: false,
        desktopNotifications: false,
        defaultFolderWrite: false,
      }
    }
    const saved = this.store.find("failover", "default")
    const valid = new Set(this.store.list("accounts").map((a) => a.id))
    const order = (saved?.order ?? []).filter((id, i, arr) => valid.has(id) && arr.indexOf(id) === i)
    return {
      enabled: saved?.enabled ?? true,
      order,
      autoResume: saved?.autoResume ?? true,
      includeFiles: saved?.includeFiles ?? false,
      agentMode: saved?.agentMode ?? ("auto" as const),
      effort: saved?.effort ?? ("" as const),
      webSearch: saved?.webSearch ?? true,
      browserTools: saved?.browserTools !== false,
      inheritHostConfig: saved?.inheritHostConfig ?? true,
      models: saved?.models ?? {},
      autoDetectOnStart: saved?.autoDetectOnStart ?? true,
      autoActivateFailover: saved?.autoActivateFailover ?? true,
      autoRefreshQuota: saved?.autoRefreshQuota ?? true,
      desktopNotifications: saved?.desktopNotifications ?? true,
      defaultFolderWrite: saved?.defaultFolderWrite ?? true,
      autoMemory: saved?.autoMemory ?? true,
      autoCheckpoint: saved?.autoCheckpoint ?? true,
      securityPolicy: saved?.securityPolicy,
      webhook: saved?.webhook,
    }
  }
  private createSession(previous?: Session) {
    const session: Session = {
      id: uid(),
      name: "새 세션",
      resource: "demo",
      files: ["sample.txt"],
      profiles: structuredClone(defaults),
    }
    // Reuse the visible provider or auto-switch mode, never a previous thread or cloud task.
    if (!this.remote && previous?.autoSwitch) {
      session.autoSwitch = true
    } else if (!this.remote && previous?.cloudAccount) {
      session.cloudAccount = previous.cloudAccount
      if (previous.direct) session.direct = true
    }
    if (!this.remote && previous?.models && Object.keys(previous.models).length) {
      session.models = { ...previous.models }
    }
    this.store.put("sessions", session)
    this.store.put("settings", { id: "desktop", session: session.id })
    return session
  }
  new_session() {
    return this.store.transaction(() => {
      const previous = this.store.get("settings", "desktop").session
      return this.createSession(this.store.get("sessions", previous))
    })
  }
  select_session(id: string) {
    const session = this.store.get("sessions", id)
    this.store.put("settings", { id: "desktop", session: id })
    return session
  }
  rename_session(id: string, name: string) {
    check(
      typeof name === "string" && name.trim().length > 0 && name.trim().length <= 60,
      "세션 이름을 1~60자로 입력하세요.",
    )
    const session = { ...this.store.get("sessions", id), name: clean(name.trim()) }
    this.store.put("sessions", session)
    return session
  }
  delete_session(id: string) {
    const session = this.store.get("sessions", id)
    check(
      !this.store.runs(session.id).some((r) => active.has(r.state) || r.state === "attention"),
      "진행 중인 실행을 먼저 중지하세요.",
    )
    return this.store.transaction(() => {
      this.store.deleteSession(session.id)
      const remaining = this.store.list("sessions")
      const current = this.store.find("settings", "desktop")?.session
      if (!remaining.length) {
        this.createSession(session)
      } else if (current === session.id) {
        this.store.put("settings", { id: "desktop", session: remaining[0].id })
      }
      return true
    })
  }
  overview() {
    return {
      selected: this.store.get("settings", "desktop").session,
      sessions: this.store.listSessions(),
      accounts: this.remote ? [] : this.store.list("accounts"),
      failover: this.failoverConfig(),
      catalog,
      remote: this.remote,
      workflows: this.store.list("workflows").map(({ id, graph }) => ({ id, name: graph.name })),
      resources: this.store.list("resources").map(({ id, name, write }) => ({ id, name, write })),
    }
  }
  session(id: string, after = 0) {
    check(Number.isSafeInteger(after) && after >= 0, "잘못된 대화 위치입니다.")
    return {
      session: this.store.get("sessions", id),
      runs: this.store.runs(id).map(publicRun),
      events: this.store.events(id, after),
    }
  }
  register(folder: string, name: string, write: boolean) {
    const root = directory(folder)
    check(name.trim() && typeof write === "boolean", "폴더 이름과 권한을 확인하세요.")
    check(
      !overlaps(root, this.data) && !this.store.list("resources").some((r) => overlaps(r.root, root)),
      "이미 등록된 폴더 또는 앱 데이터 폴더와 겹칩니다.",
    )
    const resource = { id: uid(), name: clean(name.trim()), write }
    this.store.put("resources", { ...resource, root })
    return resource
  }
  list_folder_files(resourceId: string) {
    const folder = this.store.get("resources", resourceId)
    return listFiles(folder)
  }
  read_folder_file(resourceId: string, relPath: string) {
    const folder = this.store.get("resources", resourceId)
    const rel = relativePath(relPath)
    const safe = readFilePreview(folder, rel)
    const limit = 48000
    return {
      path: rel,
      content: safe.length > limit ? safe.slice(0, limit) + "\n...(truncated)" : safe,
      truncated: safe.length > limit,
    }
  }
  set_folder_write(resourceId: string, write: boolean) {
    check(typeof write === "boolean", "폴더 권한을 확인하세요.")
    const folder = this.store.get("resources", resourceId)
    const updated = { ...folder, write }
    this.store.put("resources", updated)
    return { id: updated.id, name: updated.name, write: updated.write }
  }
  delete_folder(resourceId: string) {
    check(resourceId !== "demo", "기본 예제 폴더는 삭제할 수 없습니다.")
    const folder = this.store.get("resources", resourceId)
    const busy = this.store
      .list("runs")
      .some((r) => (active.has(r.state) || r.state === "attention") && Object.values(r.resources).some((f) => f.id === folder.id))
    check(!busy, "이 폴더에서 진행 중인 작업을 먼저 마치세요.")
    return this.store.transaction(() => {
      for (const session of this.store.list("sessions")) {
        if (session.resource === folder.id) {
          this.store.put("sessions", { ...session, resource: "demo", files: ["sample.txt"] })
        }
      }
      for (const wf of this.store.list("workflows")) {
        if (Object.values(wf.links).includes(folder.id)) {
          const nextLinks = Object.fromEntries(
            Object.entries(wf.links).filter(([, target]) => target !== folder.id),
          )
          this.store.put("workflows", { ...wf, links: nextLinks })
        }
      }
      this.store.remove("resources", folder.id)
      return true
    })
  }
  configure_session(id: string, resource: string, files: string[], settings: Preferences) {
    check(
      Array.isArray(files) &&
        files.length <= 16 &&
        new Set(files.map((file) => relativePath(file).toLowerCase())).size === files.length,
      "중복 없이 최대 16개의 파일을 선택하세요.",
    )
    this.store.get("resources", resource)
    const session = { ...this.store.get("sessions", id), resource, files, profiles: verifyProfiles(settings) }
    this.store.put("sessions", session)
    return session
  }
  set_session_model(id: string, provider: Provider, model: string) {
    check(isProvider(provider), "지원하지 않는 AI 서비스입니다.")
    check(typeof model === "string", "모델 이름을 확인하세요.")
    const trimmed = model.trim()
    if (trimmed) {
      check(MODEL_ID_PATTERN.test(trimmed), "모델 이름을 확인하세요.")
    }
    const existing = this.store.get("sessions", id)
    const nextModels: Partial<Record<Provider, string>> = { ...(existing.models ?? {}) }
    if (trimmed) nextModels[provider] = trimmed
    else delete nextModels[provider]
    const session: Session = { ...existing }
    if (Object.keys(nextModels).length) session.models = nextModels
    else delete session.models
    if (session.autoSwitch && session.activeAccount) {
      const activeAcc = this.store.find("accounts", session.activeAccount)
      if (!activeAcc || activeAcc.provider !== provider) {
        delete session.activeAccount
      }
    }
    this.store.put("sessions", session)
    return session
  }
  workflow(id: string) {
    return this.store.get("workflows", id)
  }
  private resolve(graph: Graph, links: Workflow["links"], required: boolean) {
    check(
      links &&
        !Array.isArray(links) &&
        typeof links === "object" &&
        Object.keys(links).every((name) => Object.hasOwn(graph.resources, name)),
      "폴더 별칭을 확인하세요.",
    )
    const folders: Record<string, Folder> = {}
    for (const [alias, access] of Object.entries(graph.resources)) {
      if (!links[alias]) {
        check(!required, `${alias}에 승인한 폴더를 연결하세요.`)
        continue
      }
      const resource = this.store.get("resources", links[alias])
      check(access === "read" || resource.write, `${alias} 폴더는 읽기 전용입니다.`)
      folders[alias] = { ...resource, write: access === "write" }
    }
    return folders
  }
  save_workflow(
    input: Graph,
    links: Workflow["links"],
    id?: string | null,
    overrides: Workflow["node_profiles"] = {},
  ) {
    const { graph, byId } = validate(input)
    if (id != null) this.workflow(id)
    this.resolve(graph, links, false)
    check(
      overrides && typeof overrides === "object" && !Array.isArray(overrides),
      "노드 프로필을 확인하세요.",
    )
    for (const [key, settings] of Object.entries(overrides)) {
      check(byId[key]?.type === "agent" && !byId[key].profile, "에이전트별 프로필 설정이 잘못되었습니다.")
      verifyProfiles(settings)
    }
    const workflow = { id: id ?? uid(), revision: uid(), graph, links, node_profiles: overrides }
    this.store.put("workflows", workflow)
    return workflow
  }
  private job(
    session: Session,
    type: Job["type"],
    name: string,
    keys: string[],
    resources: Job["resources"],
  ): Job {
    return {
      id: uid(),
      session: session.id,
      type,
      name,
      state: "queued",
      files: session.files,
      profiles: verifyProfiles(session.profiles),
      resources,
      steps: Object.fromEntries(keys.map((key) => [key, initialStep()])),
    }
  }
  fork_session(id: string) {
    const source = this.store.get("sessions", id)
    return this.store.transaction(() => {
      const baseName = source.name === "New session" ? "새 세션" : source.name
      const forked: Session = {
        ...structuredClone(source),
        id: uid(),
        name: clean(`${baseName.slice(0, 50)} (분기)`),
      }
      delete forked.activeAccount
      delete forked.cloudLinks
      this.store.put("sessions", forked)
      this.store.cloneEvents(source.id, forked.id)
      this.store.put("settings", { id: "desktop", session: forked.id })
      return forked
    })
  }
  compact_session(id: string) {
    const session = this.store.get("sessions", id)
    const afterSeq = session.compactedBeforeSeq ?? 0
    const all = this.store.transcript(id, afterSeq, 120)
    if (all.length <= 4) {
      return { compactedEvents: 0, summary: "압축할 이전 대화가 충분하지 않습니다." }
    }
    const toCompact = all.slice(0, -4)
    const lines: string[] = []
    for (const entry of toCompact) {
      if (entry.kind === "user" && typeof entry.body.text === "string") {
        lines.push(`- 사용자: ${entry.body.text.replace(/\s+/g, " ").slice(0, 140)}`)
      } else if (entry.kind === "result" && typeof entry.body.text === "string") {
        lines.push(`- AI: ${entry.body.text.replace(/\s+/g, " ").slice(0, 160)}`)
      }
    }
    const prev = session.compactedSummary ? `${session.compactedSummary}\n` : ""
    const summary = clean(redact(`${prev}${lines.join("\n")}`).slice(-4000))
    const cutoff = toCompact.at(-1)!.seq
    const updated: Session = {
      ...session,
      compactedBeforeSeq: cutoff,
      compactedSummary: summary,
    }
    this.store.put("sessions", updated)
    this.store.append(
      { id: "compact-" + uid().slice(0, 8), session: id },
      "compact",
      { count: toCompact.length, summary },
    )
    return { compactedEvents: toCompact.length, summary }
  }
  send(
    id: string,
    request: string,
    attachments?: import("../shared/features.ts").AttachmentRef[],
  ) {
    check(
      typeof request === "string" && request.trim() && request.length <= 16000,
      "1~16,000자의 요청을 입력하세요.",
    )
    const prompt = clean(redact(request.trim()))
    const safeAttachments = Array.isArray(attachments)
      ? attachments
          .slice(0, 4)
          .filter((a) => a && typeof a.path === "string" && typeof a.name === "string" && typeof a.mime === "string")
          .map((a) => ({
            id: clean(String(a.id || uid())),
            name: clean(a.name).slice(0, 120),
            mime: clean(a.mime).slice(0, 60),
            path: a.path,
            size: Number(a.size) || 0,
            ...(typeof a.previewDataUrl === "string" && a.previewDataUrl.startsWith("data:image/") && a.previewDataUrl.length < 300_000
              ? { previewDataUrl: a.previewDataUrl }
              : {}),
          }))
      : []
    const session = this.store.get("sessions", id)
    if (session.autoSwitch) {
      check(!this.remote && this.engine.direct, "자동 전환 연동은 데스크톱에서 실행하세요.")
      check(
        this.failoverConfig().order.length > 0,
        "자동 전환에 연동된 계정이 없습니다. 계정 및 클라우드에서 계정을 연결하세요.",
      )
    } else {
      check(
        !session.cloudAccount || (session.direct && !this.remote && this.engine.direct),
        "공식 클라우드 요청은 웹에서 전송하세요.",
      )
    }
    const resource = this.store.get("resources", session.resource)
    const job = this.job(session, "chat", prompt.slice(0, 60), ["message"], { session: resource })
    job.prompt = prompt
    if (safeAttachments.length) job.attachments = safeAttachments
    if (session.autoSwitch || session.direct) {
      const failover = this.failoverConfig()
      const pastRuns = this.store.runs(id)
      const sessions: NonNullable<Job["steps"]["message"]["cursor"]["sessions"]> = {}
      // Traverse oldest -> newest so each account keeps its latest native session binding across switches.
      for (const past of [...pastRuns].reverse()) {
        const pastSessions = past.steps.message?.cursor?.sessions
        if (pastSessions) Object.assign(sessions, structuredClone(pastSessions))
        if (past.subscription && past.steps.message?.cursor?.thread) {
          sessions[past.subscription] = {
            id: past.steps.message.cursor.thread,
            identity: past.steps.message.cursor.identity,
          }
        }
      }
      const cursor = job.steps.message.cursor
      if (Object.keys(sessions).length) cursor.sessions = sessions
      cursor.activeAccount =
        session.activeAccount ??
        pastRuns.find((r) => (r.autoSwitch || r.subscription) && r.activeAccount)?.activeAccount ??
        pastRuns.find((r) => r.subscription)?.subscription
      job.files = failover.includeFiles ? session.files : []
      if (session.autoSwitch) {
        job.autoSwitch = true
      } else if (session.direct) {
        check(session.cloudAccount, "연결된 AI 계정을 선택하세요.")
        const account = this.store.get("accounts", session.cloudAccount)
        check(
          ["claude", "codex", "gemini", "command"].includes(account.provider),
          "앱 직접 실행을 지원하지 않는 계정입니다.",
        )
        job.subscription = account.id
        job.profiles = { ...defaults, order: [account.provider === "command" ? "deepseek" : account.provider] }
        const previous = pastRuns.find(
          (r) => r.subscription === account.id && r.steps.message.cursor.thread,
        )
        cursor.thread = previous?.steps.message.cursor.thread ?? sessions[account.id]?.id
        cursor.identity = previous?.steps.message.cursor.identity ?? sessions[account.id]?.identity
      }
    }
    job.previous = this.store.history(id, "user").map((event) => String(event.text))
    // Keep the working fallback for follow-ups, but take a fresh snapshot on each turn.
    const last = this.store.lastChat(id)
    if (
      !session.autoSwitch &&
      !session.direct &&
      last?.state === "complete" &&
      last.resources.session?.id === session.resource &&
      JSON.stringify(last.files) === JSON.stringify(session.files) &&
      JSON.stringify(last.profiles.order) === JSON.stringify(job.profiles.order)
    ) {
      job.steps.message.cursor.groups = last.steps.message?.cursor?.groups
    }
    return this.engine.start(
      job,
      "user",
      {
        text: prompt,
        ...(safeAttachments.length
          ? {
              attachments: safeAttachments.map((a) => ({
                id: a.id,
                name: a.name,
                mime: a.mime,
                size: a.size,
                previewDataUrl: a.previewDataUrl,
              })),
            }
          : {}),
      },
      () => {
        if (["새 세션", "New session"].includes(session.name))
          session.name = prompt.replace(/\s+/g, " ").slice(0, 42)
        this.store.put("sessions", session)
      },
    )
  }
  start_workflow(sessionId: string, id: string, values: Values) {
    const session = this.store.get("sessions", sessionId)
    check(
      !session.cloudAccount || session.direct || session.autoSwitch,
      "외부 웹 모드에서는 워크플로를 실행할 수 없습니다. 앱 직접 AI 또는 로컬 모드로 전환하세요.",
    )
    const { graph, links, revision, node_profiles } = this.workflow(id)
    const { byId } = validate(graph)
    const resources = this.resolve(graph, links, true)
    resources.$session = this.store.get("resources", session.resource)
    const inputs = inputsFor(graph, values)
    const job = this.job(session, "workflow", graph.name, Object.keys(byId), resources)
    Object.assign(job, { graph, revision, inputs, node_profiles })
    if (session.autoSwitch) job.autoSwitch = true
    else if (session.direct && session.cloudAccount) job.subscription = session.cloudAccount
    return this.engine.start(job, "workflow", { name: graph.name, revision, inputs })
  }
  control(id: string, action: Action, node?: string) {
    return this.engine.control(id, action, node)
  }
  async close() {
    if (this.closed) return
    this.closed = true
    await this.engine.close()
    this.store.close()
  }
}

// Only the application shell or the worker host may register local resources.
export function dispatch(runtime: Runtime, method: string, args: unknown[]) {
  check(Array.isArray(args), "요청 인수 오류")
  switch (method) {
    case "overview":
      return runtime.overview()
    case "new_session":
      return runtime.new_session()
    case "select_session":
      return runtime.select_session(String(args[0]))
    case "rename_session":
      return runtime.rename_session(String(args[0]), String(args[1]))
    case "delete_session":
      return runtime.delete_session(String(args[0]))
    case "fork_session":
      return runtime.fork_session(String(args[0]))
    case "compact_session":
      return runtime.compact_session(String(args[0]))
    case "session":
      return runtime.session(...(args as Parameters<Operations["session"]>))
    case "configure_session":
      return runtime.configure_session(...(args as Parameters<Operations["configure_session"]>))
    case "set_session_model":
      return runtime.set_session_model(
        String(args[0]),
        args[1] as Provider,
        String(args[2] ?? ""),
      )
    case "list_folder_files":
      return runtime.list_folder_files(String(args[0]))
    case "read_folder_file":
      return runtime.read_folder_file(String(args[0]), String(args[1]))
    case "set_folder_write":
      return runtime.set_folder_write(String(args[0]), args[1] === true)
    case "delete_folder":
      return runtime.delete_folder(String(args[0]))
    case "workflow":
      return runtime.workflow(String(args[0]))
    case "save_workflow":
      return runtime.save_workflow(...(args as Parameters<Operations["save_workflow"]>))
    case "send":
      return runtime.send(...(args as Parameters<Operations["send"]>))
    case "start_workflow":
      return runtime.start_workflow(...(args as Parameters<Operations["start_workflow"]>))
    case "control":
      return runtime.control(...(args as Parameters<Operations["control"]>))
    default:
      throw new Error("허용되지 않은 워커 작업입니다.")
  }
}

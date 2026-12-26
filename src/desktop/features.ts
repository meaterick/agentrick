import { execFile, spawn } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { directory, listFiles } from "../core/files.ts"
import type { Runtime } from "../core/runtime.ts"
import { uid } from "../core/store.ts"
import { providers, type Provider } from "../shared/cloud.ts"
import {
  DEFAULT_SECURITY_POLICY,
  type AttachmentRef,
  type CheckpointFileEntry,
  type CheckpointRecord,
  type DoctorCheck,
  type DoctorReport,
  type FanoutResult,
  type HookConfig,
  type HookEvent,
  type HookRunResult,
  type McpServerConfig,
  type MemoryItem,
  type ProviderUsageSummary,
  type RulesSyncState,
  type SecurityPolicy,
  type SkillItem,
  type TerminalResult,
  type UsageStats,
  type WorktreeInfo,
} from "../shared/features.ts"
import { check, clean, redact, relativePath } from "../shared/safety.ts"
import { findCliBinary, resolveSpawnTarget } from "./cli.ts"
import type { ProviderRouter } from "./router.ts"

const execFileAsync = promisify(execFile)

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_CHECKPOINT_FILES = 150
const MAX_CHECKPOINT_FILE_BYTES = 1024 * 1024
const MAX_CHECKPOINTS_PER_SESSION = 30
const RULE_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"] as const

export function sessionImagePath(data: string, sessionId: string, image: AttachmentRef) {
  const ext = ALLOWED_IMAGE_MIMES[image.mime]
  const error = "이 세션에 저장된 이미지가 아닙니다. 다시 첨부하세요."
  check(ext && /^[a-f0-9]{32}$/.test(image.id), error)
  const root = directory(path.join(data, "attachments", sessionId))
  const file = path.join(root, `${image.id}.${ext}`)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  check(stat?.isFile() && stat.nlink === 1 && stat.size <= MAX_ATTACHMENT_BYTES && sameFsPath(file, image.path), error)
  return file
}

function isSafeRelPath(relPath: string): boolean {
  try {
    relativePath(relPath)
    return true
  } catch {
    return false
  }
}

function canonicalFsPath(p: string): string {
  const resolved = path.resolve(p)
  try {
    const real = typeof realpathSync.native === "function" ? realpathSync.native(resolved) : realpathSync(resolved)
    return process.platform === "win32" ? real.toLowerCase() : real
  } catch {
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
}

function sameFsPath(a: string, b: string): boolean {
  return canonicalFsPath(a) === canonicalFsPath(b)
}

export function parseCommandLine(input: string): string[] {
  const args: string[] = []
  let current = ""
  let quote: '"' | "'" | null = null
  const isWin = process.platform === "win32"
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]
    if (ch === "\\") {
      if (quote === '"' && (next === '"' || next === "\\")) {
        current += next
        i++
        continue
      }
      if (!quote && !isWin && next !== undefined) {
        current += next
        i++
        continue
      }
      current += ch
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current) args.push(current)
  return args
}

export function matchDeniedCommand(commandLine: string, policy?: SecurityPolicy): string | undefined {
  const normalized = commandLine.trim().toLowerCase().replace(/\s+/g, " ")
  if (!normalized) return undefined
  const denylist = policy?.commandDenylist ?? DEFAULT_SECURITY_POLICY.commandDenylist
  for (const raw of denylist) {
    const rule = raw.trim().toLowerCase().replace(/\s+/g, " ")
    if (!rule) continue
    if (normalized.includes(rule)) return raw
  }
  return undefined
}

async function runGit(cwd: string, args: string[], timeout = 20_000): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
}

function safeInside(root: string, relPath: string): string {
  const rel = relativePath(relPath)
  const target = path.resolve(root, rel)
  const back = path.relative(root, target)
  check(back && !back.startsWith("..") && !path.isAbsolute(back), "작업 폴더 밖의 경로입니다.")
  return target
}

function parseSkillMarkdown(raw: string, fallbackName: string): { name: string; description: string; content: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { name: fallbackName, description: "", content: raw.trim() }
  const front = match[1]
  const body = match[2].trim()
  const nameMatch = front.match(/^name:\s*(.+)$/m)
  const descMatch = front.match(/^description:\s*(.+)$/m)
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "")
  return {
    name: nameMatch ? unquote(nameMatch[1]) : fallbackName,
    description: descMatch ? unquote(descMatch[1]) : "",
    content: body,
  }
}

export class FeatureManager {
  private runtime: Runtime
  private router: ProviderRouter

  constructor(runtime: Runtime, router: ProviderRouter) {
    this.runtime = runtime
    this.router = router
  }

  private getSessionFolder(sessionId: string) {
    const session = this.runtime.store.get("sessions", sessionId)
    const folder = this.runtime.store.get("resources", session.resource)
    return { session, folder, root: directory(folder.root) }
  }

  // ── 1. Image Attachments ──────────────────────────────────────────────────

  saveAttachment(sessionId: string, name: string, mime: string, base64: string): AttachmentRef {
    this.runtime.store.get("sessions", sessionId)
    const normalizedMime = String(mime || "").toLowerCase().trim()
    const ext = ALLOWED_IMAGE_MIMES[normalizedMime]
    check(ext, "PNG, JPEG, WebP, GIF 이미지만 첨부할 수 있습니다.")
    const cleanBase64 = String(base64 || "").replace(/^data:[^;]+;base64,/, "").trim()
    check(cleanBase64.length > 0, "이미지 데이터가 비어 있습니다.")
    const buf = Buffer.from(cleanBase64, "base64")
    check(buf.length > 0 && buf.length <= MAX_ATTACHMENT_BYTES, "이미지는 최대 10 MiB까지 첨부할 수 있습니다.")

    const dir = path.join(this.runtime.data, "attachments", sessionId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const id = uid()
    const safeName = clean(path.basename(name || `image.${ext}`)).slice(0, 80) || `image.${ext}`
    const filePath = path.join(dir, `${id}.${ext}`)
    writeFileSync(filePath, buf, { mode: 0o600 })
    const previewDataUrl =
      buf.length <= 240_000 ? `data:${normalizedMime};base64,${buf.toString("base64")}` : undefined
    return {
      id,
      name: safeName,
      mime: normalizedMime,
      path: filePath,
      size: buf.length,
      previewDataUrl,
    }
  }

  // ── 2. Turn Checkpoints & Rewind ──────────────────────────────────────────

  captureCheckpoint(sessionId: string, label: string, runId?: string): CheckpointRecord | null {
    const { folder, root } = this.getSessionFolder(sessionId)
    if (!folder.write) return null
    const relPaths = listFiles(folder).slice(0, MAX_CHECKPOINT_FILES)
    const id = uid()
    const backupDir = path.join(this.runtime.data, "checkpoints", id)
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })

    const files: CheckpointFileEntry[] = []
    let idx = 0
    for (const rel of relPaths) {
      if (!isSafeRelPath(rel)) continue
      try {
        const full = safeInside(root, rel)
        const st = statSync(full)
        if (!st.isFile() || st.size > MAX_CHECKPOINT_FILE_BYTES) continue
        const backupName = `f_${idx++}.bak`
        copyFileSync(full, path.join(backupDir, backupName))
        files.push({ path: rel, existed: true, backupName })
      } catch {
        // Skip unreadable files safely.
      }
    }

    const record: CheckpointRecord = {
      id,
      sessionId,
      resourceId: folder.id,
      runId,
      label: clean(label.trim()).slice(0, 80) || "작업 전 스냅샷",
      createdAt: Math.floor(Date.now() / 1000),
      files,
    }
    this.runtime.store.put("checkpoints", record)

    // Prune older checkpoints for this session beyond cap.
    const allForSession = this.listCheckpoints(sessionId)
    if (allForSession.length > MAX_CHECKPOINTS_PER_SESSION) {
      for (const stale of allForSession.slice(MAX_CHECKPOINTS_PER_SESSION)) {
        this.runtime.store.remove("checkpoints", stale.id)
        rmSync(path.join(this.runtime.data, "checkpoints", stale.id), { recursive: true, force: true })
      }
    }
    return record
  }

  listCheckpoints(sessionId: string): CheckpointRecord[] {
    return this.runtime.store
      .list("checkpoints")
      .filter((c) => c.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  rewindCheckpoint(sessionId: string, checkpointId: string): { restored: number; removed: number } {
    const cp = this.runtime.store.get("checkpoints", checkpointId)
    check(cp.sessionId === sessionId, "해당 세션의 체크포인트가 아닙니다.")
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 되돌릴 수 없습니다.")
    check(cp.resourceId === folder.id, "다른 작업 폴더의 체크포인트입니다.")

    const backupDir = path.join(this.runtime.data, "checkpoints", cp.id)
    const known = new Set<string>()
    let restored = 0
    for (const item of cp.files) {
      known.add(item.path)
      if (!item.existed || !item.backupName) continue
      const src = path.join(backupDir, item.backupName)
      if (!existsSync(src)) continue
      const dest = safeInside(root, item.path)
      mkdirSync(path.dirname(dest), { recursive: true })
      copyFileSync(src, dest)
      restored++
    }

    // Remove newly created non-protected files that did not exist at checkpoint time.
    let removed = 0
    for (const rel of listFiles(folder)) {
      if (known.has(rel) || !isSafeRelPath(rel)) continue
      try {
        const target = safeInside(root, rel)
        unlinkSync(target)
        removed++
      } catch {
        // Ignore locked/already removed files.
      }
    }

    this.runtime.store.append(
      { id: "rewind-" + uid().slice(0, 8), session: sessionId },
      "rewind",
      { checkpointId: cp.id, label: cp.label, restored, removed },
    )
    return { restored, removed }
  }

  // ── 3. Git Review Actions & Worktree Isolation ────────────────────────────

  async gitRevertFile(sessionId: string, relPath: string): Promise<{ reverted: string }> {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 변경을 되돌릴 수 없습니다.")
    const rel = relativePath(relPath)
    const full = safeInside(root, rel)

    let tracked = false
    try {
      await runGit(root, ["ls-files", "--error-unmatch", "--", rel])
      tracked = true
    } catch {
      tracked = false
    }

    if (tracked) {
      await runGit(root, ["checkout", "--", rel])
    } else if (existsSync(full)) {
      unlinkSync(full)
    }
    return { reverted: rel }
  }

  async gitCommit(
    sessionId: string,
    message: string,
    paths?: string[],
  ): Promise<{ hash: string; summary: string }> {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 커밋할 수 없습니다.")
    const msg = clean(String(message || "").trim())
    check(msg.length >= 1 && msg.length <= 200, "커밋 메시지를 1~200자로 입력하세요.")

    if (Array.isArray(paths) && paths.length > 0) {
      const safePaths = paths.map((p) => relativePath(p)).filter((p) => !!isSafeRelPath(p))
      check(safePaths.length > 0, "커밋할 파일을 선택하세요.")
      await runGit(root, ["add", "--", ...safePaths])
    } else {
      await runGit(root, ["add", "-A"])
    }
    const out = await runGit(root, ["commit", "-m", msg])
    const hash = (await runGit(root, ["rev-parse", "--short", "HEAD"])).trim()
    return { hash, summary: out.trim().split("\n")[0] || `${hash} ${msg}` }
  }

  async gitCreateBranch(sessionId: string, branchName: string): Promise<{ branch: string }> {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 브랜치를 변경할 수 없습니다.")
    const branch = String(branchName || "").trim()
    check(/^[a-zA-Z0-9._/-]{1,80}$/.test(branch) && !branch.startsWith("-"), "유효한 브랜치 이름을 입력하세요.")
    try {
      await runGit(root, ["checkout", "-b", branch])
    } catch {
      await runGit(root, ["checkout", branch])
    }
    return { branch }
  }

  async gitOpenPr(sessionId: string): Promise<{ url?: string; message: string }> {
    const { root } = this.getSessionFolder(sessionId)
    try {
      const branch = (await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
      const remote = (await runGit(root, ["remote", "get-url", "origin"])).trim()
      const ghMatch = remote.match(/github\.com[:/]([^/\s]+)\/([^/\s.]+?)(?:\.git)?$/i)
      if (ghMatch && branch && branch !== "HEAD") {
        const url = `https://github.com/${ghMatch[1]}/${ghMatch[2]}/compare/${encodeURIComponent(branch)}?expand=1`
        return { url, message: `GitHub PR 비교 페이지를 준비했습니다 (${branch}).` }
      }
      return { message: "GitHub 원격 저장소(origin)를 찾을 수 없습니다." }
    } catch {
      return { message: "Git 저장소 또는 원격 저장소(origin)가 설정되어 있지 않습니다." }
    }
  }

  async worktreeList(sessionId: string): Promise<WorktreeInfo[]> {
    const { root } = this.getSessionFolder(sessionId)
    try {
      const raw = await runGit(root, ["worktree", "list", "--porcelain"])
      const blocks = raw.trim().split(/\r?\n\r?\n/).filter(Boolean)
      const result: WorktreeInfo[] = []
      blocks.forEach((block, index) => {
        let wtPath = ""
        let head = ""
        let branch = "detached"
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim()
          else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim().slice(0, 8)
          else if (line.startsWith("branch ")) branch = line.slice("branch ".length).replace(/^refs\/heads\//, "").trim()
        }
        if (wtPath) {
          result.push({
            path: wtPath,
            branch,
            head,
            isMain: index === 0,
            managed: wtPath.includes("agentrick-worktrees"),
          })
        }
      })
      return result
    } catch {
      return []
    }
  }

  async worktreeCreate(sessionId: string, branchName?: string) {
    const { session, folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 Worktree를 생성할 수 없습니다.")
    const topLevel = (await runGit(root, ["rev-parse", "--show-toplevel"])).trim()
    const repoName = path.basename(topLevel).replace(/[^a-zA-Z0-9_-]/g, "-") || "repo"
    const suffix = uid().slice(0, 6)
    const branch = branchName?.trim()
      ? branchName.trim()
      : `agentrick/wt-${suffix}`
    check(/^[a-zA-Z0-9._/-]{1,80}$/.test(branch) && !branch.startsWith("-"), "유효한 브랜치 이름을 입력하세요.")

    // Place worktrees outside both repoRoot and runtime.data so Runtime.register overlap check stays clean.
    const wtBase = path.join(os.tmpdir(), "agentrick-worktrees", repoName)
    mkdirSync(wtBase, { recursive: true })
    const wtPath = path.join(wtBase, `${branch.replace(/[^a-zA-Z0-9_-]/g, "-")}-${suffix}`)
    await runGit(topLevel, ["worktree", "add", "-b", branch, wtPath])

    const resource = this.runtime.register(wtPath, `${folder.name} (${branch})`, true)
    const nextSession = this.runtime.new_session()
    const updated = {
      ...nextSession,
      name: clean(`Worktree · ${branch}`).slice(0, 56),
      resource: resource.id,
      files: [],
      worktreeBranch: branch,
      ...(session.autoSwitch ? { autoSwitch: true } : {}),
      ...(session.direct && session.cloudAccount ? { direct: true, cloudAccount: session.cloudAccount } : {}),
    }
    this.runtime.store.put("sessions", updated)
    this.runtime.store.put("settings", { id: "desktop", session: updated.id })
    const head = (await runGit(wtPath, ["rev-parse", "--short", "HEAD"])).trim()
    return {
      session: updated,
      worktree: { path: wtPath, branch, head, isMain: false, managed: true },
    }
  }

  async worktreeMerge(sessionId: string, worktreePath: string): Promise<{ mergedBranch: string; message: string }> {
    const { folder } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 병합할 수 없습니다.")
    const list = await this.worktreeList(sessionId)
    const target = list.find((w) => sameFsPath(w.path, worktreePath))
    check(target && !target.isMain, "병합할 보조 Worktree를 찾을 수 없습니다.")
    const mainWt = list.find((w) => w.isMain)
    check(mainWt, "메인 저장소를 찾을 수 없습니다.")
    await runGit(mainWt.path, ["merge", "--no-edit", target.branch])
    return {
      mergedBranch: target.branch,
      message: `${target.branch} 브랜치를 ${mainWt.branch}에 병합했습니다.`,
    }
  }

  async worktreeRemove(sessionId: string, worktreePath: string): Promise<{ removed: boolean }> {
    const { root } = this.getSessionFolder(sessionId)
    const list = await this.worktreeList(sessionId)
    const target = list.find((w) => sameFsPath(w.path, worktreePath))
    check(target && !target.isMain, "메인 Worktree는 삭제할 수 없습니다.")
    const mainWt = list.find((w) => w.isMain)
    await runGit(mainWt?.path ?? root, ["worktree", "remove", "--force", target.path])
    // Clean up registered resource if present and unused.
    const matchingRes = this.runtime.store
      .list("resources")
      .find((r) => sameFsPath(r.root, target.path))
    if (matchingRes && matchingRes.id !== "demo") {
      try {
        this.runtime.delete_folder(matchingRes.id)
      } catch {
        // Keep resource if another session still references an active run.
      }
    }
    return { removed: true }
  }

  async fanoutRun(
    sessionId: string,
    prompt: string,
    targetProviders: Provider[],
    useWorktrees: boolean,
  ): Promise<FanoutResult> {
    const cleanPrompt = clean(redact(String(prompt || "").trim()))
    check(cleanPrompt.length > 0 && cleanPrompt.length <= 16000, "비교 실행할 프롬프트를 입력하세요.")
    const uniqueProviders = [...new Set(targetProviders)].filter((p) => Object.hasOwn(providers, p))
    check(uniqueProviders.length >= 2, "병렬 비교(Fan-out)는 2개 이상의 AI를 선택해야 합니다.")

    const baseSession = this.runtime.store.get("sessions", sessionId)
    const accounts = this.runtime.store.list("accounts")
    const isGit = (await this.worktreeList(sessionId)).length > 0
    const created: FanoutResult["sessions"] = []

    for (const prov of uniqueProviders) {
      const account = accounts.find((a) => a.provider === prov)
      let targetSessionId: string
      let wtPath: string | undefined
      let wtBranch: string | undefined

      if (useWorktrees && isGit) {
        const res = await this.worktreeCreate(sessionId, `fanout/${prov}-${uid().slice(0, 5)}`)
        targetSessionId = res.session.id
        wtPath = res.worktree.path
        wtBranch = res.worktree.branch
      } else {
        const child = this.runtime.new_session()
        targetSessionId = child.id
      }

      const childSession = this.runtime.store.get("sessions", targetSessionId)
      const nextSession = {
        ...childSession,
        name: clean(`[비교] ${providers[prov].name} · ${cleanPrompt.slice(0, 28)}`),
        resource: wtPath ? childSession.resource : baseSession.resource,
        files: wtPath ? [] : [...baseSession.files],
        ...(account
          ? { direct: true, cloudAccount: account.id, autoSwitch: undefined }
          : { direct: undefined, cloudAccount: undefined, autoSwitch: undefined }),
      }
      this.runtime.store.put("sessions", nextSession)
      const runId = this.runtime.send(nextSession.id, cleanPrompt)
      created.push({
        sessionId: nextSession.id,
        runId,
        provider: prov,
        worktreePath: wtPath,
        branch: wtBranch,
      })
    }

    if (created.length > 0) {
      this.runtime.store.put("settings", { id: "desktop", session: created[0].sessionId })
    }
    return { sessions: created }
  }

  // ── 4. Unified Customizations: Skills, Rules, MCP, Memory, Hooks ─────────

  private globalSkillsDir() {
    const dir = path.join(this.runtime.data, "skills")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  listSkills(sessionId: string): SkillItem[] {
    const results: SkillItem[] = []
    const scanDir = (dir: string, scope: "global" | "workspace") => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          const full = path.join(dir, entry.name)
          const parsed = parseSkillMarkdown(readFileSync(full, "utf8"), entry.name.replace(/\.md$/i, ""))
          results.push({
            id: `${scope}:${entry.name}`,
            name: parsed.name,
            description: parsed.description,
            content: parsed.content,
            scope,
            filePath: full,
          })
        } else if (entry.isDirectory()) {
          const skillFile = path.join(dir, entry.name, "SKILL.md")
          if (existsSync(skillFile)) {
            const parsed = parseSkillMarkdown(readFileSync(skillFile, "utf8"), entry.name)
            results.push({
              id: `${scope}:${entry.name}`,
              name: parsed.name,
              description: parsed.description,
              content: parsed.content,
              scope,
              filePath: skillFile,
            })
          }
        }
      }
    }

    scanDir(this.globalSkillsDir(), "global")
    try {
      const { root } = this.getSessionFolder(sessionId)
      scanDir(path.join(root, ".agents", "skills"), "workspace")
      scanDir(path.join(root, ".claude", "skills"), "workspace")
    } catch {
      // Ignore if session folder unavailable.
    }
    return results
  }

  saveSkill(
    sessionId: string,
    scope: "global" | "workspace",
    name: string,
    description: string,
    content: string,
  ): SkillItem {
    const safeName = clean(String(name || "").trim())
    check(safeName.length >= 1 && safeName.length <= 60, "스킬 이름을 1~60자로 입력하세요.")
    const slug = safeName.toLowerCase().replace(/[^a-z0-9가-힣_-]+/g, "-").replace(/^-+|-+$/g, "") || "skill"
    const body = clean(String(content || "").trim())
    check(body.length > 0 && body.length <= 32000, "스킬 지시 내용을 입력하세요.")
    const desc = clean(String(description || "").trim()).slice(0, 160)

    let targetPath: string
    if (scope === "workspace") {
      const { folder, root } = this.getSessionFolder(sessionId)
      check(folder.write, "읽기 전용 폴더에는 프로젝트 스킬을 저장할 수 없습니다.")
      const dir = path.join(root, ".agents", "skills")
      mkdirSync(dir, { recursive: true })
      targetPath = path.join(dir, `${slug}.md`)
    } else {
      targetPath = path.join(this.globalSkillsDir(), `${slug}.md`)
    }

    const md = `---\nname: ${safeName}\ndescription: ${desc}\n---\n\n${body}\n`
    writeFileSync(targetPath, md, "utf8")
    return {
      id: `${scope}:${slug}.md`,
      name: safeName,
      description: desc,
      content: body,
      scope,
      filePath: targetPath,
    }
  }

  deleteSkill(_id: string, filePath: string): boolean {
    const resolved = path.resolve(filePath)
    const allowedRoots = [
      path.resolve(this.globalSkillsDir()),
      ...this.runtime.store.list("resources").map((r) => path.resolve(r.root)),
    ]
    const permitted = allowedRoots.some((root) => {
      const rel = path.relative(root, resolved)
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel)
    })
    check(permitted && resolved.toLowerCase().endsWith(".md"), "허용된 스킬 파일만 삭제할 수 있습니다.")
    if (existsSync(resolved)) {
      unlinkSync(resolved)
      return true
    }
    return false
  }

  readRules(sessionId: string): RulesSyncState {
    const { folder, root } = this.getSessionFolder(sessionId)
    const files = RULE_FILES.map((name) => ({
      name,
      exists: existsSync(path.join(root, name)),
    }))
    let content = ""
    for (const name of RULE_FILES) {
      const p = path.join(root, name)
      if (existsSync(p)) {
        content = readFileSync(p, "utf8")
        break
      }
    }
    return { workspaceName: folder.name, content, files }
  }

  saveRules(sessionId: string, content: string, syncTargets: string[]): RulesSyncState {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 규칙 파일을 수정할 수 없습니다.")
    const allowed = new Set<string>(RULE_FILES)
    const targets = syncTargets.filter((name) => allowed.has(name))
    check(targets.length > 0, "동기화할 규칙 파일을 하나 이상 선택하세요.")
    const text = String(content ?? "")
    check(text.length <= 64_000, "규칙 파일은 최대 64KB까지 저장할 수 있습니다.")
    for (const name of targets) {
      writeFileSync(safeInside(root, name), text, "utf8")
    }
    return this.readRules(sessionId)
  }

  listMcpServers(sessionId: string): McpServerConfig[] {
    const { root } = this.getSessionFolder(sessionId)
    const list: McpServerConfig[] = []
    const seen = new Set<string>()
    const wsFile = path.join(root, ".mcp.json")
    if (existsSync(wsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(wsFile, "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> }
        for (const [name, cfg] of Object.entries(parsed.mcpServers ?? {})) {
          if (!cfg || typeof cfg !== "object") continue
          seen.add(`workspace:${name}`)
          const url = typeof cfg.url === "string" ? cfg.url : undefined
          const command = typeof cfg.command === "string" ? cfg.command : undefined
          const args = Array.isArray(cfg.args) ? cfg.args.map(String) : undefined
          list.push({
            name,
            source: "workspace (.mcp.json)",
            editable: true,
            transport: url ? "http" : "stdio",
            command,
            args,
            url,
          })
        }
      } catch {
        // Ignore malformed .mcp.json.
      }
    }
    const caps = this.router.workspaceCapabilities(sessionId)
    for (const srv of caps.mcpServers) {
      const key = `${srv.source}:${srv.name}`
      if (seen.has(key)) continue
      seen.add(key)
      list.push({
        name: srv.name,
        source: srv.source,
        editable: false,
        transport: "stdio",
      })
    }
    return list
  }

  saveMcpServer(
    sessionId: string,
    server: { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string },
  ): McpServerConfig[] {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 .mcp.json을 수정할 수 없습니다.")
    const name = String(server.name || "").trim()
    check(/^[a-zA-Z0-9._-]{1,64}$/.test(name), "MCP 서버 이름은 영문·숫자·_- 1~64자로 입력하세요.")

    const wsFile = path.join(root, ".mcp.json")
    let doc: { mcpServers: Record<string, unknown> } = { mcpServers: {} }
    if (existsSync(wsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(wsFile, "utf8")) as { mcpServers?: Record<string, unknown> }
        if (parsed && typeof parsed === "object") {
          doc = { ...parsed, mcpServers: { ...(parsed.mcpServers ?? {}) } }
        }
      } catch {
        doc = { mcpServers: {} }
      }
    }

    if (server.transport === "http") {
      const url = String(server.url || "").trim()
      check(/^https?:\/\/[^\s]+$/i.test(url), "올바른 HTTP/HTTPS MCP URL을 입력하세요.")
      doc.mcpServers[name] = { type: "http", url }
    } else {
      const command = String(server.command || "").trim()
      check(command.length > 0 && !/[;&|<>`$]/.test(command), "안전한 실행 명령어를 입력하세요.")
      const args = Array.isArray(server.args)
        ? server.args.map((a) => String(a).trim()).filter(Boolean)
        : []
      doc.mcpServers[name] = { command, args }
    }
    writeFileSync(wsFile, JSON.stringify(doc, null, 2) + "\n", "utf8")
    return this.listMcpServers(sessionId)
  }

  deleteMcpServer(sessionId: string, name: string): McpServerConfig[] {
    const { folder, root } = this.getSessionFolder(sessionId)
    check(folder.write, "읽기 전용 폴더에서는 .mcp.json을 수정할 수 없습니다.")
    const wsFile = path.join(root, ".mcp.json")
    if (existsSync(wsFile)) {
      const parsed = JSON.parse(readFileSync(wsFile, "utf8")) as { mcpServers?: Record<string, unknown> }
      if (parsed.mcpServers && Object.hasOwn(parsed.mcpServers, name)) {
        delete parsed.mcpServers[name]
        writeFileSync(wsFile, JSON.stringify(parsed, null, 2) + "\n", "utf8")
      }
    }
    return this.listMcpServers(sessionId)
  }

  listMemories(resourceId?: string): MemoryItem[] {
    return this.runtime.store
      .list("memories")
      .filter((m) => !resourceId || m.scope === "global" || m.resourceId === resourceId)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
  }

  saveMemory(input: {
    id?: string
    scope: "global" | "workspace"
    resourceId?: string
    title: string
    content: string
    pinned?: boolean
  }): MemoryItem {
    const title = clean(redact(String(input.title || "").trim())).slice(0, 80)
    const content = clean(redact(String(input.content || "").trim())).slice(0, 2000)
    check(title.length > 0 && content.length > 0, "메모리 제목과 내용을 입력하세요.")
    const item: MemoryItem = {
      id: input.id || uid(),
      scope: input.scope === "workspace" ? "workspace" : "global",
      resourceId: input.scope === "workspace" ? input.resourceId : undefined,
      title,
      content,
      pinned: !!input.pinned,
      updatedAt: Math.floor(Date.now() / 1000),
    }
    this.runtime.store.put("memories", item)
    return item
  }

  deleteMemory(id: string): boolean {
    this.runtime.store.remove("memories", id)
    return true
  }

  formatMemoriesContext(resourceId?: string): string {
    const config = this.router.getFailover()
    if (config.autoMemory === false) return ""
    const items = this.listMemories(resourceId).slice(0, 10)
    if (!items.length) return ""
    const lines = items.map((m) => `- [${m.title}] ${m.content}`)
    return `<agentrick_memory>\n${lines.join("\n")}\n</agentrick_memory>`
  }

  listHooks(): HookConfig[] {
    return this.runtime.store.list("hooks")
  }

  saveHook(input: Omit<HookConfig, "id"> & { id?: string }): HookConfig {
    const name = clean(String(input.name || "").trim()).slice(0, 60)
    const command = String(input.command || "").trim()
    check(name.length > 0, "훅 이름을 입력하세요.")
    check(command.length > 0 && !/[;&|<>`$\r\n]/.test(command), "안전한 실행 파일 이름을 입력하세요.")
    const validEvents: HookEvent[] = ["before_send", "after_edit", "after_turn", "on_failover"]
    check(validEvents.includes(input.event), "지원하지 않는 훅 이벤트입니다.")
    const args = Array.isArray(input.args) ? input.args.map((a) => String(a)) : []
    const hook: HookConfig = {
      id: input.id || uid(),
      name,
      event: input.event,
      command,
      args,
      enabled: input.enabled !== false,
      timeoutMs: Math.min(60_000, Math.max(1000, Number(input.timeoutMs) || 15_000)),
    }
    this.runtime.store.put("hooks", hook)
    return hook
  }

  deleteHook(id: string): boolean {
    this.runtime.store.remove("hooks", id)
    return true
  }

  async runHooks(
    event: HookEvent,
    cwd: string | undefined,
    extraEnv: Record<string, string> = {},
  ): Promise<HookRunResult[]> {
    const matching = this.listHooks().filter((h) => h.enabled && h.event === event)
    if (!matching.length || !cwd) return []
    const policy = this.router.getFailover().securityPolicy
    const results: HookRunResult[] = []

    for (const hook of matching) {
      const fullCmd = [hook.command, ...hook.args].join(" ")
      const denied = matchDeniedCommand(fullCmd, policy)
      if (denied) {
        results.push({
          hookId: hook.id,
          name: hook.name,
          event,
          ok: false,
          code: -1,
          output: `보안 정책(${denied})에 의해 훅 실행이 차단되었습니다.`,
        })
        continue
      }
      try {
        const target = resolveSpawnTarget(hook.command, hook.args)
        const out = await new Promise<{ code: number | null; output: string }>((resolve) => {
          const child = spawn(target.command, target.args, {
            cwd,
            env: { ...process.env, ...extraEnv, ...(target.envPatch ?? {}) },
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: target.verbatim,
            stdio: ["ignore", "pipe", "pipe"],
          })
          let combined = ""
          const append = (chunk: Buffer) => {
            if (combined.length < 16_000) combined += chunk.toString("utf8")
          }
          child.stdout?.on("data", append)
          child.stderr?.on("data", append)
          const timer = setTimeout(() => {
            child.kill()
            resolve({ code: null, output: combined + "\n(시간 초과)" })
          }, hook.timeoutMs ?? 15_000)
          child.on("error", (err) => {
            clearTimeout(timer)
            resolve({ code: -1, output: err.message })
          })
          child.on("close", (code) => {
            clearTimeout(timer)
            resolve({ code, output: combined.trim() })
          })
        })
        results.push({
          hookId: hook.id,
          name: hook.name,
          event,
          ok: out.code === 0,
          code: out.code,
          output: redact(out.output).slice(0, 4000),
        })
      } catch (err) {
        results.push({
          hookId: hook.id,
          name: hook.name,
          event,
          ok: false,
          code: -1,
          output: redact(err instanceof Error ? err.message : String(err)),
        })
      }
    }
    return results
  }

  // ── 5. Safe In-App Terminal Console ───────────────────────────────────────

  async runTerminalCommand(sessionId: string, commandLine: string): Promise<TerminalResult> {
    const { root } = this.getSessionFolder(sessionId)
    const trimmed = String(commandLine || "").trim()
    check(trimmed.length > 0 && trimmed.length <= 2000, "실행할 명령어를 입력하세요.")
    const policy = this.router.getFailover().securityPolicy
    const denied = matchDeniedCommand(trimmed, policy)
    if (denied) {
      return {
        command: trimmed,
        cwd: root,
        code: -1,
        stdout: "",
        stderr: `보안 정책(차단 패턴: ${denied})에 의해 명령 실행이 차단되었습니다.`,
        durationMs: 0,
        blocked: true,
      }
    }

    const parts = parseCommandLine(trimmed)
    check(parts.length > 0, "실행할 명령어를 입력하세요.")
    const [exe, ...args] = parts
    const started = Date.now()
    const target = resolveSpawnTarget(exe, args)

    return await new Promise<TerminalResult>((resolve) => {
      const child = spawn(target.command, target.args, {
        cwd: root,
        env: { ...process.env, ...(target.envPatch ?? {}) },
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: target.verbatim,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < 64_000) stdout += chunk.toString("utf8")
      })
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 64_000) stderr += chunk.toString("utf8")
      })
      const timer = setTimeout(() => {
        child.kill()
        resolve({
          command: trimmed,
          cwd: root,
          code: null,
          stdout: redact(stdout),
          stderr: redact(stderr + "\n명령 실행 시간이 30초를 초과해 종료되었습니다."),
          durationMs: Date.now() - started,
        })
      }, 30_000)
      child.on("error", (err) => {
        clearTimeout(timer)
        resolve({
          command: trimmed,
          cwd: root,
          code: -1,
          stdout: redact(stdout),
          stderr: redact(err.message),
          durationMs: Date.now() - started,
        })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        resolve({
          command: trimmed,
          cwd: root,
          code,
          stdout: redact(stdout),
          stderr: redact(stderr),
          durationMs: Date.now() - started,
        })
      })
    })
  }

  // ── 6. Doctor Diagnostics & Usage Analytics Dashboard ────────────────────

  async runDoctor(sessionId?: string): Promise<DoctorReport> {
    const checks: DoctorCheck[] = []
    const claudeBin = findCliBinary("claude")
    const agyBin = findCliBinary("agy")
    const geminiBin = findCliBinary("gemini")
    const cmdBin = findCliBinary("command")

    checks.push({
      id: "cli-codex",
      category: "cli",
      title: "Codex (GPT) 내장 CLI",
      status: "ok",
      detail: "앱 내장 Codex 바이너리 준비됨",
    })
    checks.push({
      id: "cli-claude",
      category: "cli",
      title: "Claude Code CLI",
      status: claudeBin ? "ok" : "warn",
      detail: claudeBin ? `감지됨 (${claudeBin})` : "미설치 · 원클릭 설치로 바로 연결할 수 있습니다.",
      ...(claudeBin ? {} : { fixAction: "install_claude", fixLabel: "지금 설치" }),
    })
    checks.push({
      id: "cli-gemini",
      category: "cli",
      title: "Gemini / Antigravity CLI",
      status: agyBin || geminiBin ? "ok" : "warn",
      detail: agyBin
        ? `Antigravity CLI 감지됨 (${agyBin})`
        : geminiBin
          ? `Gemini CLI 감지됨 (${geminiBin})`
          : "미설치 · Gemini CLI 설치 또는 Antigravity CLI를 연결하세요.",
      ...(agyBin || geminiBin ? {} : { fixAction: "install_gemini", fixLabel: "지금 설치" }),
    })
    checks.push({
      id: "cli-command",
      category: "cli",
      title: "Command Code CLI",
      status: cmdBin ? "ok" : "warn",
      detail: cmdBin ? `감지됨 (${cmdBin})` : "미설치 · DeepSeek/오픈 모델 사용 시 설치할 수 있습니다.",
      ...(cmdBin ? {} : { fixAction: "install_command", fixLabel: "지금 설치" }),
    })

    const accounts = this.runtime.store.list("accounts")
    const pool = await this.router.poolStatus(false).catch(() => [])
    const eligible = pool.filter((p) => p.eligible).length
    const cooldowns = this.runtime.store
      .list("cooldowns")
      .filter((c) => c.until > Math.floor(Date.now() / 1000))

    checks.push({
      id: "account-pool",
      category: "account",
      title: "연결된 AI 계정 풀",
      status: eligible > 0 ? "ok" : accounts.length > 0 ? "warn" : "warn",
      detail:
        eligible > 0
          ? `전체 ${accounts.length}개 중 ${eligible}개 즉시 사용 가능`
          : accounts.length > 0
            ? `계정 ${accounts.length}개 등록됨 · 로그인 또는 상태 새로고침이 필요합니다.`
            : "아직 연결된 AI 계정이 없습니다. 자동 동기화를 실행해 보세요.",
      ...(eligible === 0 ? { fixAction: "sync_accounts", fixLabel: "계정 자동 감지" } : {}),
    })

    if (cooldowns.length > 0) {
      checks.push({
        id: "account-cooldowns",
        category: "account",
        title: "한도 쿨다운 계정",
        status: "warn",
        detail: `${cooldowns.length}개 계정이 한도 대기(쿨다운) 상태입니다.`,
        fixAction: "clear_cooldowns",
        fixLabel: "쿨다운 초기화",
      })
    }

    let gitOk = false
    try {
      const ver = (await execFileAsync("git", ["--version"], { shell: false, windowsHide: true, timeout: 4000 })).stdout.trim()
      gitOk = true
      checks.push({
        id: "sys-git",
        category: "workspace",
        title: "Git 도구",
        status: "ok",
        detail: ver,
      })
    } catch {
      checks.push({
        id: "sys-git",
        category: "workspace",
        title: "Git 도구",
        status: "warn",
        detail: "Git이 설치되어 있지 않아 Worktree·커밋·Diff 기능을 사용할 수 없습니다.",
      })
    }

    if (sessionId && gitOk) {
      try {
        const wts = await this.worktreeList(sessionId)
        checks.push({
          id: "ws-git",
          category: "workspace",
          title: "현재 작업 폴더 Git 상태",
          status: wts.length > 0 ? "ok" : "warn",
          detail: wts.length > 0 ? `Git 저장소 활성 · Worktree ${wts.length}개` : "일반 폴더 (Git 저장소가 아님)",
        })
      } catch {
        // Skip.
      }
    }

    const hooks = this.listHooks()
    const schedules = this.runtime.store.list("schedules")
    checks.push({
      id: "auto-summary",
      category: "automation",
      title: "자동화 · 훅 · 메모리",
      status: "ok",
      detail: `활성 훅 ${hooks.filter((h) => h.enabled).length}개 · 예약 작업 ${schedules.filter((s) => s.enabled).length}개 · 메모리 ${this.runtime.store.list("memories").length}개`,
    })

    return { checkedAt: Math.floor(Date.now() / 1000), checks }
  }

  async doctorFix(action: NonNullable<DoctorCheck["fixAction"]>, sessionId?: string): Promise<string> {
    switch (action) {
      case "clear_cooldowns": {
        const list = this.runtime.store.list("cooldowns")
        for (const item of list) this.router.clearCooldown(item.id)
        return `${list.length}개 계정의 쿨다운을 초기화했습니다.`
      }
      case "sync_accounts": {
        const res = await this.router.autoSync(sessionId)
        return `자동 동기화 완료 (신규 추가 ${res.added.length}개, 사용 가능 ${res.pool.filter((p) => p.eligible).length}개)`
      }
      case "install_claude": {
        const r = await this.router.installCli("claude")
        return r.message
      }
      case "install_gemini": {
        const r = await this.router.installCli("gemini")
        return r.message
      }
      case "install_command": {
        const r = await this.router.installCli("command")
        return r.message
      }
    }
  }

  getUsageStats(): UsageStats {
    const runs = this.runtime.store.list("runs")
    const checkpoints = this.runtime.store.list("checkpoints")
    const sessions = this.runtime.store.list("sessions")

    let failoverCount = 0
    for (const s of sessions) {
      const evs = this.runtime.store.events(s.id, 0)
      for (const e of evs) {
        if (e.kind === "handoff") failoverCount++
      }
    }

    const byProv = new Map<string, ProviderUsageSummary>()
    let totalInput = 0
    let totalCache = 0
    let totalOutput = 0
    let totalThinking = 0
    let completed = 0

    for (const run of runs) {
      if (run.state === "complete") completed++
      const key = run.activeProvider || run.profiles.order[0] || "local"
      const row = byProv.get(key) ?? {
        provider: key,
        runs: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
      }
      row.runs++
      const u = run.usage
      if (u) {
        row.inputTokens += u.input ?? 0
        row.cacheReadTokens += u.cacheRead ?? 0
        row.outputTokens += u.output ?? 0
        row.thinkingTokens += u.thinking ?? 0
        totalInput += u.input ?? 0
        totalCache += u.cacheRead ?? 0
        totalOutput += u.output ?? 0
        totalThinking += u.thinking ?? 0
      }
      byProv.set(key, row)
    }

    const denom = totalInput + totalCache
    const cacheHitRate = denom > 0 ? Math.round((totalCache / denom) * 100) : 0

    return {
      totalRuns: runs.length,
      completedRuns: completed,
      failoverCount,
      checkpointCount: checkpoints.length,
      totalInputTokens: totalInput,
      totalCacheReadTokens: totalCache,
      totalOutputTokens: totalOutput,
      totalThinkingTokens: totalThinking,
      cacheHitRate,
      byProvider: [...byProv.values()].sort((a, b) => b.runs - a.runs),
    }
  }
}

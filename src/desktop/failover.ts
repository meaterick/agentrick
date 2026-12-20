import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { redact } from "../shared/safety.ts"
import type { Entry } from "../shared/model.ts"

const execFileAsync = promisify(execFile)

export const RESEED_HISTORY_CAP = 12288
export const AGENT_RESEED_HISTORY_CAP = 6144
export const WORKSPACE_FILES_CAP = 12288
export const GIT_STATE_CAP = 1024
export const DEFAULT_QUOTA_COOLDOWN_SEC = 300

export type FailureKind = "quota" | "temporary" | "authentication" | "policy" | "failure"

export interface TranscriptTurn {
  seq: number
  role: "user" | "assistant"
  text: string
  provider?: string
}

export interface FileSnapshot {
  path: string
  content: string
}

export interface HandoffResult {
  text: string
  historyChars: number
  truncated: boolean
  includedFiles: string[]
  overheadChars: number
}

const QUOTA_PATTERNS = [
  /\b429\b/i,
  /\b529\b/i,
  /rate[\s_-]?limit/i,
  /too many (?:requests|concurrent requests)/i,
  /resource[\s_-]?exhausted/i,
  /exhausted your capacity/i,
  /quota(?:[\s_-]?limit)?[\s_-]?(?:exceeded|reached|exhausted)?/i,
  /(?:session|usage|weekly|monthly|daily|plan|token|credit)[\s_-]?(?:limit|allowance|cap)[\s_-]?(?:reached|exceeded|used|exhausted)?/i,
  /hit your (?:session |usage |weekly |monthly )?limit/i,
  /throttl(?:ed|ing)/i,
  /overloaded/i,
  /overage/i,
  /한도.*(?:소진|초과|도달)/,
  /사용량.*(?:소진|초과|도달)/,
]

const AUTH_PATTERNS = [
  /\b401\b/i,
  /\b403\b/i,
  /unauthorized/i,
  /unauthenticated/i,
  /not logged in/i,
  /please (?:run \/login|log ?in|sign ?in)/i,
  /login (?:required|expired)/i,
  /sign[- ]in (?:required|expired)/i,
  /invalid[_ -]grant/i,
  /invalid[_ -]?api[_ -]?key/i,
  /authentication (?:failed|error|required)/i,
  /ineligibletiererror/i,
  /no longer supported for gemini code assist/i,
  /api key (?:invalid|expired|missing|not found)/i,
  /로그인이?\s*필요/,
  /인증\s*실패/,
]

const TEMPORARY_PATTERNS = [
  /\b502\b/i,
  /\b503\b/i,
  /\b504\b/i,
  /\b520\b/i,
  /\b522\b/i,
  /\b524\b/i,
  /\b408\b/i,
  /timed?\s*out/i,
  /econnreset|etimedout|eai_again|econnrefused|epipe/i,
  /socket hang up/i,
  /network[\s_-]?error/i,
  /(?:upstream|backend|internal server) error/i,
  /temporarily unavailable/i,
  /응답 시간이 초과/,
  /일시적/,
]

const POLICY_PATTERNS = [
  /content[\s_-]?policy/i,
  /safety[\s_-]?(?:refusal|filter|blocked)/i,
  /invalid[\s_-]?request/i,
  /context[\s_-]?length[\s_-]?exceeded/i,
  /prompt is too long/i,
  /자동\s*충전/,
  /크레딧\s*잔액/,
  /추가\s*크레딧/,
  /정책/,
]

export function classifyProviderError(raw: string): FailureKind {
  const text = raw.trim()
  if (!text) return "failure"
  if (QUOTA_PATTERNS.some((pattern) => pattern.test(text))) return "quota"
  if (AUTH_PATTERNS.some((pattern) => pattern.test(text))) return "authentication"
  if (TEMPORARY_PATTERNS.some((pattern) => pattern.test(text))) return "temporary"
  if (POLICY_PATTERNS.some((pattern) => pattern.test(text))) return "policy"
  return "failure"
}

export function parseResetTime(raw: string, nowSec = Math.floor(Date.now() / 1000)): number | undefined {
  const text = raw.trim()
  if (!text) return undefined
  const maxSec = nowSec + 31 * 86400

  // 1. Explicit ISO-8601 timestamp (e.g. 2026-12-20T15:00:00Z or +09:00)
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/i)
  if (iso) {
    const parsed = Math.floor(Date.parse(iso[1]) / 1000)
    if (Number.isFinite(parsed) && parsed > nowSec && parsed <= maxSec) return parsed
  }

  // 2. Relative durations: "retry in 32s", "reset after 43s", "in 2h 15m", "2시간 30분 후"
  const relative = text.match(
    /(?:retry|try again|reset(?:s)?|available|wait|후)\s*(?:in|after)?\s*((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?|일|시간|분|초)\s*)+)/i,
  )
  const koreanRelative = text.match(
    /((?:\d+\s*(?:일|시간|분|초)\s*)+)(?:후|뒤|남음)/,
  )
  const durationText = relative?.[1] ?? koreanRelative?.[1]
  if (durationText) {
    let delta = 0
    for (const part of durationText.matchAll(
      /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?|일|시간|분|초)/gi,
    )) {
      const n = Number(part[1])
      const unit = part[2].toLowerCase()
      if (unit.startsWith("d") || unit === "일") delta += n * 86400
      else if (unit.startsWith("h") || unit === "시간") delta += n * 3600
      else if (unit.startsWith("m") || unit === "분") delta += n * 60
      else delta += n
    }
    if (delta > 0 && delta <= 31 * 86400) return nowSec + delta
  }

  // 3. Clock time: "resets 3pm", "resets at 3:30pm (UTC)", "resets at 15:00"
  const clock = text.match(
    /(?:resets?(?:\s+at)?|갱신(?:\s*시각)?)\s*:?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\((UTC|GMT)\))?/i,
  )
  if (clock) {
    let hour = Number(clock[1])
    const minute = clock[2] ? Number(clock[2]) : 0
    const meridiem = clock[3]?.toLowerCase()
    const isUtc = !!clock[4] || /\b(?:UTC|GMT)\b/.test(text)
    if (meridiem === "pm" && hour < 12) hour += 12
    if (meridiem === "am" && hour === 12) hour = 0
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const target = new Date(nowSec * 1000)
      if (isUtc) target.setUTCHours(hour, minute, 0, 0)
      else target.setHours(hour, minute, 0, 0)
      let candidate = Math.floor(target.getTime() / 1000)
      if (candidate <= nowSec + 30) candidate += 86400
      if (candidate > nowSec && candidate <= maxSec) return candidate
    }
  }

  return undefined
}

export function extractTranscript(events: Entry[], excludeRunId?: string): TranscriptTurn[] {
  const turns: TranscriptTurn[] = []
  for (const entry of events) {
    if (excludeRunId && entry.run === excludeRunId) continue
    if (entry.kind === "user" && typeof entry.body.text === "string" && entry.body.text.trim()) {
      turns.push({ seq: entry.seq, role: "user", text: redact(entry.body.text.trim()) })
    } else if (
      entry.kind === "result" &&
      entry.body.node === "message" &&
      typeof entry.body.text === "string" &&
      entry.body.text.trim()
    ) {
      turns.push({
        seq: entry.seq,
        role: "assistant",
        text: redact(entry.body.text.trim()),
        provider: typeof entry.body.provider === "string" ? entry.body.provider : undefined,
      })
    }
  }
  return turns
}

function renderBoundedTurns(turns: TranscriptTurn[], cap: number) {
  if (!turns.length) return { body: "", chars: 0, truncated: false }
  const blocks = turns.map((turn) => {
    const speaker =
      turn.role === "user" ? "User" : turn.provider ? `Assistant (${turn.provider})` : "Assistant"
    return `[${speaker}]\n${redact(turn.text)}`
  })
  const selected: string[] = []
  let used = 0
  let truncated = false
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    const separator = selected.length ? 2 : 0
    if (used + block.length + separator <= cap) {
      selected.unshift(block)
      used += block.length + separator
    } else {
      truncated = true
      if (!selected.length && cap > 120) {
        const clipped = block.slice(block.length - (cap - 60))
        selected.unshift("(truncated)\n" + clipped)
        used = selected[0].length
      }
      break
    }
  }
  const prefix = truncated && !selected[0]?.startsWith("(truncated)") ? "[이전 대화 일부 생략 (truncated)]\n\n" : ""
  const body = prefix + selected.join("\n\n")
  return { body, chars: body.length, truncated }
}

function renderBoundedFiles(files: FileSnapshot[], cap: number) {
  const included: string[] = []
  const sections: string[] = []
  let used = 0
  for (const file of files) {
    const safe = redact(file.content)
    const header = `--- ${file.path} ---\n`
    const budget = cap - used - header.length - 4
    if (budget <= 80) break
    const clipped = safe.length > budget ? safe.slice(0, budget - 16) + "\n...(truncated)" : safe
    const block = header + clipped
    sections.push(block)
    included.push(file.path)
    used += block.length + 2
  }
  return { body: sections.join("\n\n"), included }
}

export async function readGitWorkspaceState(cwd: string): Promise<string> {
  try {
    const [statusRes, diffRes] = await Promise.all([
      execFileAsync("git", ["status", "--short", "--branch"], {
        cwd,
        timeout: 2000,
        maxBuffer: 32768,
        windowsHide: true,
      }).catch(() => null),
      execFileAsync("git", ["diff", "--stat"], {
        cwd,
        timeout: 2000,
        maxBuffer: 32768,
        windowsHide: true,
      }).catch(() => null),
    ])
    const status = statusRes?.stdout?.trim() ?? ""
    const diffStat = diffRes?.stdout?.trim() ?? ""
    const lines = status.split(/\r?\n/).filter(Boolean)
    // Skip clean repos with only branch header (`## main`) and no changed files.
    const hasChanges = lines.some((line) => !line.startsWith("##")) || !!diffStat
    if (!hasChanges) return ""
    const combined = [status, diffStat].filter(Boolean).join("\n")
    const safe = redact(combined)
    return safe.length > GIT_STATE_CAP ? safe.slice(0, GIT_STATE_CAP - 15) + "\n...(truncated)" : safe
  } catch {
    return ""
  }
}

export function buildHandoffPrompt(opts: {
  mode: "direct" | "delta" | "reseed"
  prompt: string
  transcript: TranscriptTurn[]
  partial?: string
  fromLabel?: string
  toLabel?: string
  files?: FileSnapshot[]
  workspaceState?: string
  cap?: number
}): HandoffResult {
  const safePrompt = redact(opts.prompt.trim())
  const cap = opts.cap ?? RESEED_HISTORY_CAP

  if (opts.mode === "direct") {
    return { text: safePrompt, historyChars: 0, truncated: false, includedFiles: [], overheadChars: 0 }
  }

  const safeWorkspace = opts.workspaceState?.trim()
    ? redact(opts.workspaceState.trim()).slice(0, GIT_STATE_CAP)
    : ""

  if (opts.mode === "delta") {
    const history = renderBoundedTurns(opts.transcript, cap)
    const files = opts.files?.length ? renderBoundedFiles(opts.files, WORKSPACE_FILES_CAP) : { body: "", included: [] }
    if (!history.body && !files.body && !safeWorkspace) {
      return { text: safePrompt, historyChars: 0, truncated: false, includedFiles: [], overheadChars: 0 }
    }
    const parts: string[] = []
    if (history.body) {
      parts.push(
        "다른 AI 계정에서 이어서 진행한 최근 대화 내용입니다. 이 문맥을 반영해 아래 요청에 답하세요.",
        `<conversation_updates>\n${history.body}\n</conversation_updates>`,
      )
    }
    if (safeWorkspace) {
      parts.push(`<workspace_state>\n${safeWorkspace}\n</workspace_state>`)
    }
    if (files.body) {
      parts.push(`<workspace_files>\n${files.body}\n</workspace_files>`)
    }
    parts.push(`<current_request>\n${safePrompt}\n</current_request>`)
    const text = parts.join("\n\n")
    return {
      text,
      historyChars: history.chars,
      truncated: history.truncated,
      includedFiles: files.included,
      overheadChars: Math.max(0, text.length - safePrompt.length),
    }
  }

  // mode === "reseed": fresh session after provider switch or failover (OpenClaw pattern)
  const history = renderBoundedTurns(opts.transcript, cap)
  const files = opts.files?.length ? renderBoundedFiles(opts.files, WORKSPACE_FILES_CAP) : { body: "", included: [] }
  const safePartial = opts.partial?.trim() ? redact(opts.partial.trim()).slice(-4096) : ""
  if (!history.body && !safePartial && !files.body && !safeWorkspace) {
    return { text: safePrompt, historyChars: 0, truncated: false, includedFiles: [], overheadChars: 0 }
  }
  const parts: string[] = [
    opts.fromLabel
      ? `이전 AI 계정(${opts.fromLabel})의 사용 한도가 소진되어 ${opts.toLabel ?? "현재 계정"}으로 작업이 자동 인계되었습니다. 아래 문맥을 바탕으로 작업을 끊김 없이 이어서 완료하세요.`
      : "이전 세션 대화 문맥을 이어받아 아래 요청을 처리하세요.",
  ]
  if (history.body) {
    parts.push(`<conversation_history>\n${history.body}\n</conversation_history>`)
  }
  if (safeWorkspace) {
    parts.push(
      `<workspace_state>\n현재 프로젝트 폴더의 변경 상태입니다. 필요한 파일은 직접 읽어 확인하세요.\n${safeWorkspace}\n</workspace_state>`,
    )
  }
  if (safePartial) {
    parts.push(
      `<partial_progress>\n이전 계정이 한도 소진 직전까지 출력한 일부 응답입니다. 중복을 줄이고 이어서 완성하세요.\n${safePartial}\n</partial_progress>`,
    )
  }
  if (files.body) {
    parts.push(`<workspace_files>\n${files.body}\n</workspace_files>`)
  }
  parts.push(`<current_request>\n${safePrompt}\n</current_request>`)
  const text = parts.join("\n\n")
  return {
    text,
    historyChars: history.chars,
    truncated: history.truncated,
    includedFiles: files.included,
    overheadChars: Math.max(0, text.length - safePrompt.length),
  }
}

export async function readWorkspaceChanges(cwd: string): Promise<{
  isGit: boolean
  branch?: string
  files: { path: string; status: "added" | "modified" | "deleted"; diff: string }[]
}> {
  const { existsSync, readFileSync, statSync } = await import("node:fs")
  const pathMod = await import("node:path")
  const { createTwoFilesPatch } = await import("diff")
  try {
    const statusRes = await execFileAsync("git", ["status", "--porcelain", "--branch"], {
      cwd,
      timeout: 3000,
      maxBuffer: 65536,
      windowsHide: true,
    })
    const lines = statusRes.stdout.split(/\r?\n/).filter(Boolean)
    let branch: string | undefined
    const files: { path: string; status: "added" | "modified" | "deleted"; diff: string }[] = []
    for (const line of lines) {
      if (line.startsWith("## ")) {
        branch = line.slice(3).split("...")[0].trim()
        continue
      }
      if (files.length >= 24) break
      const code = line.slice(0, 2)
      let rel = line.slice(3).trim()
      if (rel.includes(" -> ")) rel = rel.split(" -> ").at(-1)!.trim()
      rel = rel.replace(/^"|"$/g, "")
      if (!rel || /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$)/i.test(pathMod.basename(rel))) continue
      const isDeleted = code.includes("D")
      const isAdded = code === "??" || code.includes("A")
      const status: "added" | "modified" | "deleted" = isDeleted ? "deleted" : isAdded ? "added" : "modified"
      let diffText = ""
      if (code === "??") {
        try {
          const full = pathMod.join(cwd, rel)
          if (existsSync(full) && statSync(full).isFile() && statSync(full).size <= 131072) {
            const content = redact(readFileSync(full, "utf8"))
            diffText =
              createTwoFilesPatch("/dev/null", "b/" + rel, "", content, "", "", { timeout: 200 }) ?? ""
          }
        } catch {
          diffText = ""
        }
      } else {
        const diffRes = await execFileAsync("git", ["diff", "HEAD", "--", rel], {
          cwd,
          timeout: 2500,
          maxBuffer: 65536,
          windowsHide: true,
        }).catch(() =>
          execFileAsync("git", ["diff", "--", rel], {
            cwd,
            timeout: 2500,
            maxBuffer: 65536,
            windowsHide: true,
          }).catch(() => null),
        )
        diffText = redact(diffRes?.stdout ?? "")
      }
      if (diffText.length > 12000) diffText = diffText.slice(0, 12000) + "\n...(truncated)"
      files.push({ path: rel, status, diff: diffText })
    }
    return { isGit: true, branch, files }
  } catch {
    return { isGit: false, files: [] }
  }
}

export interface WorkspaceSnapshot {
  files: Map<string, { mtimeMs: number; size: number; content?: string }>
}

export async function snapshotWorkspaceFiles(cwd: string): Promise<WorkspaceSnapshot> {
  const { lstatSync, readFileSync } = await import("node:fs")
  const pathMod = await import("node:path")
  const { listFiles } = await import("../core/files.ts")
  const files = new Map<string, { mtimeMs: number; size: number; content?: string }>()
  try {
    const rels = listFiles({ id: "snap", name: "snap", root: cwd, write: false }, 200, 4)
    for (const rel of rels) {
      try {
        const full = pathMod.join(cwd, rel)
        const st = lstatSync(full)
        if (!st.isFile() || st.size > 131072) continue
        const content = st.size <= 65536 ? readFileSync(full, "utf8") : undefined
        files.set(rel, { mtimeMs: st.mtimeMs, size: st.size, content })
      } catch {
        // Skip unreadable files.
      }
    }
  } catch {
    // Skip on invalid folder.
  }
  return { files }
}

export async function diffWorkspaceSnapshots(
  cwd: string,
  before: WorkspaceSnapshot,
): Promise<{ path: string; change: "created" | "modified"; diff: string }[]> {
  const { lstatSync, readFileSync } = await import("node:fs")
  const pathMod = await import("node:path")
  const { createTwoFilesPatch } = await import("diff")
  const { listFiles } = await import("../core/files.ts")
  const changes: { path: string; change: "created" | "modified"; diff: string }[] = []
  try {
    const rels = listFiles({ id: "snap", name: "snap", root: cwd, write: false }, 200, 4)
    for (const rel of rels) {
      if (changes.length >= 12) break
      try {
        const full = pathMod.join(cwd, rel)
        const st = lstatSync(full)
        if (!st.isFile() || st.size > 131072) continue
        const prev = before.files.get(rel)
        if (!prev) {
          const after = redact(readFileSync(full, "utf8"))
          let patch =
            createTwoFilesPatch("/dev/null", "b/" + rel, "", after, "", "", { timeout: 200 }) ?? ""
          if (patch.length > 12000) patch = patch.slice(0, 12000) + "\n...(truncated)"
          changes.push({ path: rel, change: "created", diff: patch })
        } else if (prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
          const after = redact(readFileSync(full, "utf8"))
          const oldText = prev.content !== undefined ? redact(prev.content) : ""
          if (prev.content !== undefined && oldText === after) continue
          let patch =
            createTwoFilesPatch("a/" + rel, "b/" + rel, oldText, after, "", "", { timeout: 200 }) ?? ""
          if (patch.length > 12000) patch = patch.slice(0, 12000) + "\n...(truncated)"
          changes.push({ path: rel, change: "modified", diff: patch })
        }
      } catch {
        // Skip unreadable or binary files.
      }
    }
  } catch {
    // Ignore snapshot diff errors.
  }
  return changes
}


export function formatResetClock(epochSec: number) {
  return new Date(epochSec * 1000).toLocaleString("ko-KR", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

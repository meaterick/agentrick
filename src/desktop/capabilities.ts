import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { directory } from "../core/files.ts"
import type {
  Provider,
  RemoteControlState,
  RemoteProvider,
  WorkspaceCapabilities,
} from "../shared/cloud.ts"
import { check, redact } from "../shared/safety.ts"
import { claudeEnv, findCliBinary, geminiEnv, resolveSpawnTarget } from "./cli.ts"

const INSTRUCTION_CANDIDATES = [
  "CLAUDE.md",
  path.join(".claude", "CLAUDE.md"),
  "AGENTS.md",
  "GEMINI.md",
  path.join(".agents", "skills"),
  path.join(".claude", "skills"),
  ".mcp.json",
]

function readJsonMcpNames(filePath: string): string[] {
  if (!existsSync(filePath)) return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>
    const servers = parsed.mcpServers
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      return Object.keys(servers).filter((k) => k.trim().length > 0)
    }
  } catch {
    // Ignore malformed config files; never expose contents or secrets.
  }
  return []
}

function readCodexTomlMcpNames(filePath: string): string[] {
  if (!existsSync(filePath)) return []
  try {
    const text = readFileSync(filePath, "utf8")
    const names = new Set<string>()
    for (const match of text.matchAll(/^\s*\[mcp_servers\.([^\].\s]+)\]/gm)) {
      const name = match[1].replace(/^["']|["']$/g, "").trim()
      if (name) names.add(name)
    }
    return [...names]
  } catch {
    return []
  }
}

export function discoverWorkspaceCapabilities(
  workspaceCwd: string | undefined,
  remoteControl: Record<RemoteProvider, RemoteControlState>,
  overrides?: {
    homeDir?: string
    codexBinary?: string
    findBinary?: (name: "claude" | "agy" | "gemini" | "command") => string | undefined
  },
): WorkspaceCapabilities {
  const home = overrides?.homeDir ?? os.homedir()
  const finder = overrides?.findBinary ?? findCliBinary
  const instructions: string[] = []

  if (workspaceCwd) {
    for (const rel of INSTRUCTION_CANDIDATES) {
      if (existsSync(path.join(workspaceCwd, rel))) {
        instructions.push(rel.replaceAll("\\", "/"))
      }
    }
  }

  // Strictly extract server NAMES only — never read env, headers, tokens, or API keys.
  const mcpServers: { name: string; source: string }[] = []
  const seen = new Set<string>()
  const pushServers = (names: string[], source: string) => {
    for (const name of names) {
      const key = `${source}:${name}`
      if (seen.has(key)) continue
      seen.add(key)
      mcpServers.push({ name, source })
    }
  }

  if (workspaceCwd) {
    pushServers(readJsonMcpNames(path.join(workspaceCwd, ".mcp.json")), "workspace")
    pushServers(readJsonMcpNames(path.join(workspaceCwd, ".agents", "mcp_config.json")), "antigravity")
    pushServers(readJsonMcpNames(path.join(workspaceCwd, ".gemini", "settings.json")), "gemini")
  }
  pushServers(readJsonMcpNames(path.join(home, ".claude.json")), "claude")
  pushServers(readJsonMcpNames(path.join(home, ".claude", "settings.json")), "claude")
  pushServers(readCodexTomlMcpNames(path.join(home, ".codex", "config.toml")), "codex")
  pushServers(readJsonMcpNames(path.join(home, ".antigravity", "mcp_config.json")), "antigravity")
  pushServers(readJsonMcpNames(path.join(home, ".gemini", "settings.json")), "gemini")
  pushServers(readJsonMcpNames(path.join(home, ".commandcode", "mcp.json")), "command")

  const claudeBin = finder("claude")
  const agyBin = finder("agy")
  const geminiBin = finder("gemini")
  const cmdBin = finder("command")

  return {
    instructions,
    mcpServers,
    clis: {
      claude: {
        installed: !!claudeBin,
        flavor: claudeBin ? "claude" : undefined,
        features: ["파일 편집·Bash", "MCP·Skills·Hooks", "CLAUDE.md", "Remote Control (Connect)", "네이티브 --resume"],
      },
      codex: {
        installed: overrides?.codexBinary ? existsSync(overrides.codexBinary) : true,
        flavor: "bundled",
        features: ["파일 편집·터미널", "MCP 승인", "실시간 웹 검색", "추론 강도", "Codex Cloud"],
      },
      gemini: {
        installed: !!(agyBin || geminiBin),
        flavor: agyBin ? "agy" : geminiBin ? "gemini" : undefined,
        features: agyBin
          ? ["Antigravity 에이전트(agy)", "실시간 사용량 조회", "Remote Control", "AGENTS.md·GEMINI.md", "네이티브 세션 재개"]
          : ["Gemini CLI 도구 실행", "MCP·확장", "GEMINI.md", "Antigravity 웹 인계"],
      },
      command: {
        installed: !!cmdBin,
        flavor: cmdBin ? (process.platform === "win32" ? "cmdc" : "cmd") : undefined,
        features: ["로컬 CLI 무료·구독 티어", "DeepSeek 등 오픈 모델", "Taste·Hooks", "네이티브 --resume"],
      },
    },
    remoteControl,
  }
}

interface ManagedRemote {
  child: ChildProcess
  state: RemoteControlState
}

const REMOTE_URL_PATTERN =
  /https:\/\/(?:claude\.ai\/(?:code|remote)[^\s"'<>]*|antigravity\.google(?:\.com)?\/[^\s"'<>]*)/i

export class RemoteControlManager {
  private processes = new Map<RemoteProvider, ManagedRemote>()
  private findBinary: (name: "claude" | "agy" | "gemini" | "command") => string | undefined

  constructor(findBinary?: (name: "claude" | "agy" | "gemini" | "command") => string | undefined) {
    this.findBinary = findBinary ?? findCliBinary
  }

  status(provider: RemoteProvider): RemoteControlState {
    const active = this.processes.get(provider)
    if (!active || active.child.exitCode !== null) {
      this.processes.delete(provider)
      return { provider, running: false }
    }
    return { ...active.state }
  }

  allStates(): Record<RemoteProvider, RemoteControlState> {
    return {
      claude: this.status("claude"),
      gemini: this.status("gemini"),
    }
  }

  async start(provider: RemoteProvider, workspaceCwd: string): Promise<RemoteControlState> {
    const existing = this.status(provider)
    if (existing.running) return existing

    const cwd = directory(workspaceCwd)
    const binary = provider === "claude" ? this.findBinary("claude") : this.findBinary("agy")
    check(
      binary,
      provider === "claude"
        ? "Claude Code CLI(claude)가 설치되어 있지 않습니다."
        : "Antigravity CLI(agy)가 설치되어 있지 않습니다.",
    )
    const args = provider === "claude" ? ["remote-control"] : ["remote-control", "start"]
    const target = resolveSpawnTarget(binary, args)
    const env = {
      ...(provider === "claude" ? claudeEnv(undefined, false) : geminiEnv(undefined, true)),
      ...(target.envPatch ?? {}),
    }

    const child = spawn(target.command, target.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: target.verbatim,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const state: RemoteControlState = {
      provider,
      running: true,
      message:
        provider === "claude"
          ? "Claude Code Remote Control(Connect) 세션 연결 중…"
          : "Antigravity Remote Control 세션 연결 중…",
    }
    const entry: ManagedRemote = { child, state }
    this.processes.set(provider, entry)

    const inspectChunk = (chunk: Buffer) => {
      const text = redact(chunk.toString("utf8"))
      const match = text.match(REMOTE_URL_PATTERN)
      if (match) {
        entry.state.url = match[0]
        entry.state.message = "원격 제어 연결 준비 완료"
      } else if (/connected|ready|listening|started/i.test(text) && !entry.state.url) {
        entry.state.message = "원격 제어 연결 활성화됨"
      }
    }
    child.stdout?.on("data", inspectChunk)
    child.stderr?.on("data", inspectChunk)
    child.on("exit", (code) => {
      entry.state.running = false
      if (code && code !== 0 && !entry.state.url) {
        entry.state.message = `원격 제어 프로세스가 종료되었습니다 (코드 ${code}).`
      }
      if (this.processes.get(provider) === entry) this.processes.delete(provider)
    })

    // Give the CLI a brief window to print a connect URL or fail fast.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1200)
      child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
      child.stdout?.once("data", () => {
        setTimeout(() => {
          clearTimeout(timer)
          resolve()
        }, 250)
      })
    })
    return this.status(provider)
  }

  stop(provider: RemoteProvider): RemoteControlState {
    const active = this.processes.get(provider)
    if (active) {
      if (active.child.exitCode === null) active.child.kill()
      this.processes.delete(provider)
    }
    return { provider, running: false, message: "원격 제어를 중지했습니다." }
  }

  close() {
    for (const provider of [...this.processes.keys()]) this.stop(provider)
  }
}

export function openNativeCliTerminal(
  provider: Provider,
  workspaceCwd: string,
  sessionId?: string,
  opts?: { codexBinary?: string; codexHome?: string },
): string {
  const cwd = directory(workspaceCwd)
  let cliCmd = ""
  let cliArgs: string[] = []

  if (provider === "claude") {
    const bin = findCliBinary("claude")
    check(bin, "Claude Code CLI(claude)가 설치되어 있지 않습니다.")
    cliCmd = bin
    if (sessionId) cliArgs = ["--resume", sessionId]
  } else if (provider === "codex") {
    cliCmd = opts?.codexBinary || "codex"
    if (sessionId) cliArgs = ["resume", sessionId]
  } else if (provider === "gemini") {
    const agy = findCliBinary("agy")
    const gemini = findCliBinary("gemini")
    check(agy || gemini, "Antigravity CLI(agy) 또는 Gemini CLI(gemini)가 설치되어 있지 않습니다.")
    cliCmd = (agy ?? gemini)!
    if (sessionId) cliArgs = agy ? ["--conversation", sessionId] : ["--resume", sessionId]
  } else {
    const bin = findCliBinary("command")
    check(bin, "Command Code CLI(cmd / cmdc)가 설치되어 있지 않습니다.")
    cliCmd = bin
    if (sessionId) cliArgs = ["--resume", sessionId]
  }

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (provider === "codex" && opts?.codexHome) env.CODEX_HOME = opts.codexHome

  if (process.platform === "win32") {
    const quotePs = (v: string) => `'${v.replaceAll("'", "''")}'`
    const psCmd = `& ${quotePs(cliCmd)} ${cliArgs.map(quotePs).join(" ")}`.trim()
    const child = spawn("powershell.exe", ["-NoExit", "-Command", psCmd], {
      cwd,
      env,
      shell: false,
      detached: true,
      stdio: "ignore",
    })
    child.unref()
  } else if (process.platform === "darwin") {
    const quoteSh = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
    const script = `cd ${quoteSh(cwd)} && ${[cliCmd, ...cliArgs].map(quoteSh).join(" ")}`
    const child = spawn(
      "osascript",
      ["-e", `tell application "Terminal" to do script ${JSON.stringify(script)}`],
      { shell: false, detached: true, stdio: "ignore" },
    )
    child.unref()
  } else {
    const target = resolveSpawnTarget(cliCmd, cliArgs)
    const child = spawn("x-terminal-emulator", ["-e", target.command, ...target.args], {
      cwd,
      env,
      shell: false,
      detached: true,
      stdio: "ignore",
    })
    child.unref()
  }
  return `${path.basename(cliCmd)} ${cliArgs.join(" ")}`.trim()
}

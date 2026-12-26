import { spawn } from "node:child_process"
import { Readable, Writable } from "node:stream"
import { ClientApp, ndJsonStream, PROTOCOL_VERSION, type NewSessionResponse, type LoadSessionResponse } from "@agentclientprotocol/sdk"
import manifest from "../../package.json" with { type: "json" }
import { Stop } from "../core/agents.ts"
import { check, errorText, redact } from "../shared/safety.ts"
import type { BrowserEndpoint } from "./browser_config.ts"
import { createRedactingStream, resolveSpawnTarget, SessionExpiredError, type ProviderTurnOptions, type ProviderTurnResult } from "./cli.ts"
import { classifyProviderError, parseResetTime } from "./failover.ts"

type Flavor = "gemini" | "agy" | "command"

// These CLIs accept per-session HTTP MCP servers over the Agent Client Protocol.
// Persisted credentials, command-line arguments and project settings never contain our bearer token.
export async function acpTurn(
  flavor: Flavor,
  binary: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: ProviderTurnOptions,
  browser: BrowserEndpoint,
  identity: string,
): Promise<ProviderTurnResult | undefined> {
  const { signal, onTool, account } = options
  signal.throwIfAborted()
  const args = [flavor === "gemini" ? "--acp" : "acp"]
  const target = resolveSpawnTarget(binary, args)
  const child = spawn(target.command, target.args, {
    cwd, env: { ...env, ...target.envPatch }, shell: false, windowsHide: true,
    windowsVerbatimArguments: target.verbatim, stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdin.on("error", () => {})
  child.stderr.resume()
  let sessionId: string | undefined
  let started = false
  const browserCalls = new Set<string>()
  const stream = createRedactingStream(options.onDelta)
  const client = new ClientApp()
    .onRequest("session/request_permission", async ({ params }) => {
      const once = params.options.find((o) => o.kind === "allow_once")
      const tool = params.toolCall
      const meta = tool._meta?.["gemini-cli"] as { mcp?: { server_name?: string; tool_name?: string } } | undefined
      // Only this session's own browser is reviewed by Electron directly at execution time.
      const ownBrowser = flavor === "gemini" && meta?.mcp?.server_name === "agentrick" &&
        /^browser_(open|back|read|scroll|viewport|markdown|links|click|fill)$/.test(meta.mcp.tool_name ?? "")
      const detail = redact([account.name, tool.title, JSON.stringify(tool.rawInput)].filter(Boolean).join("\n"))
        .replaceAll(browser.token, "[REDACTED]").slice(0, 1600)
      if (once && started && params.sessionId === sessionId && !signal.aborted &&
        (ownBrowser || (!browser.readOnly && await options.confirmAction?.({
          title: "AI가 이 도구를 한 번 사용하도록 허용할까요?", detail, signal,
        })))) {
        return { outcome: { outcome: "selected", optionId: once.optionId } }
      }
      return { outcome: { outcome: "cancelled" } }
    })
    .onNotification("session/update", ({ params }) => {
      // Loading a previous conversation can replay its whole transcript.
      if (!started || params.sessionId !== sessionId || signal.aborted) return
      const u = params.update
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
        if (!stream.push(u.content.text)) connection.close(new Stop("failure", "응답이 너무 깁니다."))
      } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        if (/^(?:mcp_agentrick_)?browser_(open|back|read|scroll|viewport|markdown|links|click|fill)\b/.test(u.title ?? "")) {
          browserCalls.add(u.toolCallId)
        }
        if (browserCalls.has(u.toolCallId)) return
        const summary = redact(u.title || u.kind || "도구 실행").replaceAll(browser.token, "[REDACTED]").slice(0, 200)
        const status = u.status === "failed" ? "error" : u.status === "completed" ? "done" : "running"
        onTool?.({ tool: u.kind || "ACP", summary, status })
      }
    })
  const connection = client.connect(ndJsonStream(
    Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  ))
  const abort = () => connection.close(signal.reason)
  const setupTimer = setTimeout(() => connection.close(new Error("CLI 연결 시간 초과")), 25000)
  signal.addEventListener("abort", abort, { once: true })
  child.once("error", (error) => connection.close(error))
  const { agent } = connection
  try {
    const init = await agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "agentrick", version: manifest.version },
    })
    check(init.agentCapabilities?.mcpCapabilities?.http, "HTTP MCP를 지원하는 CLI가 필요합니다.")
    const mcpServers = [{
      type: "http" as const, name: "agentrick", url: browser.url,
      headers: [{ name: "Authorization", value: "Bearer " + browser.token }],
    }]
    const session = options.sessionId
      ? (await agent.request<LoadSessionResponse>("session/load", { sessionId: options.sessionId, cwd, mcpServers }) ?? {})
      : await agent.request<NewSessionResponse>("session/new", { cwd, mcpServers })
    sessionId = options.sessionId || ("sessionId" in session && typeof session.sessionId === "string" ? session.sessionId : "")
    check(sessionId, "CLI 세션을 열 수 없습니다.")
    const mode = options.agentMode ?? "auto"
    const modes = session.modes?.availableModes ?? []
    const names = browser.readOnly ? ["plan", "read-only"] : mode === "full-auto" ? ["yolo", "full-auto"]
      : mode === "accept-edits" ? ["accept-edits", "auto_edit"] : ["auto", "auto_edit", "default"]
    const modeId = names.find((id) => modes.some((m) => m.id === id))
    if (modeId && modeId !== session.modes?.currentModeId) {
      await agent.request("session/set_mode", { sessionId, modeId })
    }
    const model = options.model?.trim()
    if (model) {
      const config = session.configOptions?.find((o) => o.category === "model")
      if (config) await agent.request("session/set_config_option", { sessionId, configId: config.id, value: model })
      else await agent.request("session/set_model", { sessionId, modelId: model })
    }
    const effort = session.configOptions?.find((o) => o.category === "thought_level" || o.id === "effort")
    if (options.effort && effort) {
      await agent.request("session/set_config_option", { sessionId, configId: effort.id, value: options.effort })
    }
    clearTimeout(setupTimer)
    signal.throwIfAborted()
    started = true
    options.onSession?.(sessionId, identity)
    const reply = await agent.request("session/prompt", {
      sessionId, prompt: [{ type: "text", text: options.prompt }],
    })
    signal.throwIfAborted()
    check(reply.stopReason !== "cancelled", "AI 요청이 취소되었습니다.")
    const text = stream.finish().trim()
    check(text, "AI 응답 내용이 없습니다.")
    const usage = (reply as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
    return { text, identity, sessionId, usage: usage && { input: usage.inputTokens, output: usage.outputTokens } }
  } catch (error) {
    signal.throwIfAborted()
    const message = errorText(error).replaceAll(browser.token, "[REDACTED]")
    if (options.sessionId && /session.*not found|conversation.*not found|could not resume/i.test(message))
      throw new SessionExpiredError(message)
    if (started) throw new Stop(classifyProviderError(message), message, parseResetTime(message))
    // Preserve ordinary CLI chat on older installations. Never submit an already sent prompt again.
    onTool?.({ tool: "브라우저", status: "error", summary: "이 CLI에서 브라우저를 연결하지 못했습니다. " + message })
    return undefined
  } finally {
    clearTimeout(setupTimer)
    signal.removeEventListener("abort", abort)
    connection.close()
    child.stdin.destroy()
    if (child.exitCode === null) child.kill()
  }
}

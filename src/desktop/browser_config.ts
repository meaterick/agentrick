import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export type BrowserEndpoint = { url: string; token: string; readOnly: boolean }

// Claude Code accepts an additional MCP configuration for one process only.
export function claudeBrowserConfig(args: string[], { url, token, readOnly }: BrowserEndpoint) {
  const dir = mkdtempSync(path.join(tmpdir(), "agentrick-mcp-"))
  const file = path.join(dir, "claude.json")
  const headers = { Authorization: "Bearer " + token }
  const servers = { mcpServers: { agentrick: { type: "http", url, headers } } }
  const dispose = () => rmSync(dir, { force: true, recursive: true, maxRetries: 2 })
  try {
    writeFileSync(file, JSON.stringify(servers), { mode: 0o600, flag: "wx" })
    const tools = ["open", "read", "back", "scroll", "viewport", "markdown", "links"]
    if (!readOnly) tools.push("click", "fill")
    args.push("--mcp-config", file, "--allowedTools", tools.map((name) => "mcp__agentrick__browser_" + name).join(","))
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}

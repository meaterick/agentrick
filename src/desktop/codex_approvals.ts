import { lstatSync } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { DEFAULT_SECURITY_POLICY, type SecurityPolicy } from "../shared/features.ts"
import { redact } from "../shared/safety.ts"
import type { ProviderToolEvent } from "./cli.ts"
import { matchDeniedCommand } from "./features.ts"

export type ConfirmCodexAction = (action: {
  title: string
  detail: string
  signal: AbortSignal
}) => Promise<boolean>

interface ReviewContext {
  thread: string
  workspace?: string
  account: string
  policy?: SecurityPolicy
  edits: Map<string, string[]>
  signal: AbortSignal
  confirm?: ConfirmCodexAction
  onTool?: (event: ProviderToolEvent) => void
}

const permissionSchema = z.strictObject({
  network: z.strictObject({ enabled: z.boolean().nullable() }).nullish(),
  fileSystem: z.strictObject({
    read: z.array(z.string()).nullish(),
    write: z.array(z.string()).nullish(),
    entries: z.array(z.strictObject({
      path: z.strictObject({ type: z.literal("path"), path: z.string() }),
      access: z.enum(["read", "write", "deny"]),
    })).optional(),
    globScanMaxDepth: z.int().optional(),
  }).nullish(),
})

// Only concrete paths can be reviewed. A link inside the workspace can point outside it.
function allowedPath(root: string, target: string, policy: SecurityPolicy) {
  if (!target || target.includes("\0")) return false
  const relative = path.relative(root, path.resolve(root, target))
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))
    return policy.sandboxMode !== "strict" && ["ask", "allow"].includes(policy.nonWorkspaceAccess)
  let current = root
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part)
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false
  }
  return true
}

// A push can include entire source files. Keep target paths and branch names visible in the dialog.
function toolParameters(params: unknown) {
  if (!params) return ""
  return JSON.stringify(params, (key, value) => {
    if (typeof value === "string" && ["content", "body", "patch"].includes(key) && value.length > 500)
      return `[본문 ${value.length}자 생략]`
    return value
  })
}

export async function reviewCodexRequest(
  { method, params }: { method: string; params: Record<string, unknown> },
  context: ReviewContext,
) {
  const { workspace, confirm, signal, policy = DEFAULT_SECURITY_POLICY } = context
  const canAsk = !!workspace && !!confirm && params?.threadId === context.thread && !signal.aborted
  const canEscalate = policy.sandboxMode !== "strict"
  const canNetwork = policy.networkAccess === "allow" || policy.networkAccess === "ask"
  const reason = typeof params?.reason === "string" ? params.reason : ""
  const ask = async (title: string, details: string[]) => {
    if (!canAsk) return false
    const detail = redact([`Codex · ${context.account}`, `프로젝트  ${workspace}`, ...details, reason]
      .filter(Boolean).join("\n")).replace(/[\u0000\u202a-\u202e\u2066-\u2069]/g, "")
    const accepted = await confirm({ title, detail, signal }).catch(() => false)
    return accepted === true && !signal.aborted
  }
  const report = (allowed: boolean, action: string) => {
    if (signal.aborted) return
    context.onTool?.({
      tool: "Codex 승인",
      summary: (allowed ? "허용 · " : "거절 · ") + redact(action).slice(0, 120),
      status: allowed ? "done" : "error",
    })
  }

  switch (method) {
    case "item/commandExecution/requestApproval": {
      const command = typeof params.command === "string" ? params.command : ""
      const cwd = typeof params.cwd === "string" ? params.cwd : workspace
      const network = params.networkApprovalContext as { host?: string; protocol?: string } | null
      const host = network?.host ? `${network.protocol ?? ""} ${network.host}` : ""
      const allowed = canAsk && canEscalate && canNetwork && !!(command || host) &&
        !!cwd && allowedPath(workspace, cwd, policy) && !matchDeniedCommand(command, policy) &&
        await ask("이 명령의 추가 권한을 허용할까요?", [
          "샌드박스 밖에서 실행될 수 있습니다.",
          cwd !== workspace ? `실행 위치  ${cwd}` : "",
          command, host,
        ])
      report(allowed, command || host)
      return { decision: allowed ? "accept" : "decline" }
    }
    case "item/fileChange/requestApproval": {
      const paths = context.edits.get(String(params.itemId)) ?? []
      const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot : ""
      const allowed = canAsk && paths.length > 0 && paths.every((p) => allowedPath(workspace, p, policy)) &&
        (!grantRoot || allowedPath(workspace, grantRoot, policy)) &&
        await ask("이 파일 변경을 허용할까요?", [...paths, grantRoot ? "요청한 쓰기 범위  " + grantRoot : ""])
      report(allowed, paths.join(", ") || "파일 변경")
      return { decision: allowed ? "accept" : "decline" }
    }
    case "item/permissions/requestApproval": {
      const request = permissionSchema.safeParse(params.permissions)
      const files = request.data?.fileSystem
      const net = request.data?.network?.enabled === true
      const paths = [
        ...(files?.read ?? []), ...(files?.write ?? []),
        ...(files?.entries ?? []).map((entry) => entry.path.path),
      ]
      const allowed = canAsk && request.success && canEscalate && (net || paths.length > 0) &&
        (!net || canNetwork) &&
        paths.every((p) => path.isAbsolute(p) && allowedPath(workspace, p, policy)) &&
        await ask("이번 턴에만 추가 권한을 허용할까요?", [
          net ? "네트워크 접근" : "",
          ...(files?.read ?? []).map((p) => "읽기  " + p),
          ...(files?.write ?? []).map((p) => "쓰기  " + p),
          ...(files?.entries ?? []).map((entry) => entry.access + "  " + entry.path.path),
        ])
      report(allowed, "이번 턴의 추가 권한")
      return { permissions: allowed ? request.data : {}, scope: "turn" }
    }
    case "mcpServer/elicitation/request": {
      // Codex tool approvals are empty forms. Never invent answers to forms or follow URLs.
      const schema = params.requestedSchema as { type?: string; properties?: object; required?: unknown[] } | null
      const meta = params._meta as Record<string, unknown> | null
      const server = typeof params.serverName === "string" ? params.serverName : ""
      const tool = typeof meta?.tool_name === "string" ? meta.tool_name : ""
      const message = typeof params.message === "string" ? params.message : ""
      const name = [server, meta?.connector_name, tool].filter(Boolean).join(" · ")
      const allowed = canAsk && canNetwork && !!server && !!message &&
        params.mode === "form" && schema?.type === "object" && !!schema.properties &&
        !Object.keys(schema.properties).length && !schema.required?.length &&
        await ask("이 MCP 요청을 허용할까요?", [
          name, message, toolParameters(meta?.tool_params),
        ])
      report(allowed, name)
      return { action: allowed ? "accept" : "decline", content: allowed ? {} : null, _meta: null }
    }
    default:
      return undefined
  }
}

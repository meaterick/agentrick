import { randomBytes, timingSafeEqual } from "node:crypto"
import http from "node:http"
import os from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import manifest from "../../package.json" with { type: "json" }
import type { Runtime } from "../core/runtime.ts"
import { uid } from "../core/store.ts"
import {
  EXTERNAL_AGENTS,
  isExternalAgentId,
  type ApprovalLevel,
  type ExternalAgentId,
  type IntentCategory,
} from "../shared/assistant.ts"
import type { Provider } from "../shared/cloud.ts"
import type { RemoteServerState, WebhookConfig } from "../shared/features.ts"
import { active, type Session } from "../shared/model.ts"
import { defaults } from "../shared/profiles.ts"
import { check, clean, redact } from "../shared/safety.ts"
import type { AssistantManager } from "./assistant.ts"

const MOBILE_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>Agentrick Remote · 24시 비서</title>
<style>
  :root { color-scheme: dark; --bg:#1b1b1a; --card:#262624; --line:#383834; --fg:#ecebe4; --muted:#9c9b93; --accent:#d97757; --ok:#4ade80; --warn:#f59e0b; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--fg); display:flex; flex-direction:column; height:100dvh; }
  header { padding:10px 12px; border-bottom:1px solid var(--line); display:flex; align-items:center; justify-content:space-between; gap:8px; background:#151514; }
  header strong { font-size:15px; letter-spacing:-0.01em; }
  .tabs { display:flex; gap:6px; padding:8px 12px; border-bottom:1px solid var(--line); background:#181817; }
  .tab { flex:1; background:var(--card); color:var(--muted); border:1px solid var(--line); border-radius:10px; padding:8px 10px; font-weight:600; font-size:13px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; }
  .tab.active { background:var(--accent); color:#fff; border-color:var(--accent); }
  .badge { background:#111; color:#fff; border-radius:99px; padding:1px 7px; font-size:11px; }
  .tab.active .badge { background:rgba(0,0,0,0.28); }
  select, input, textarea, button { font:inherit; color:inherit; }
  select, textarea, input { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:8px 10px; }
  button { background:var(--accent); color:#fff; border:0; border-radius:10px; padding:8px 12px; font-weight:600; cursor:pointer; font-size:13px; }
  button.sec { background:var(--card); color:var(--fg); border:1px solid var(--line); }
  button.ok { background:#1f6f43; color:#fff; }
  button.sm { padding:6px 10px; font-size:12px; }
  main { flex:1; overflow:auto; padding:12px; display:flex; flex-direction:column; gap:10px; }
  .msg { padding:10px 13px; border-radius:12px; line-height:1.6; white-space:pre-wrap; font-size:14px; }
  .msg.user { align-self:flex-end; background:#2e2e2b; max-width:86%; }
  .msg.ai { align-self:flex-start; background:var(--card); border:1px solid var(--line); max-width:96%; }
  .msg small { display:block; color:var(--muted); margin-bottom:4px; font-size:11px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:8px; }
  .card h3 { margin:0; font-size:14px; display:flex; align-items:center; justify-content:space-between; gap:8px; }
  .card p { margin:0; font-size:13px; color:#d8d7cf; white-space:pre-wrap; line-height:1.5; }
  .meta { font-size:11px; color:var(--muted); }
  .row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
  .pill { font-size:11px; padding:2px 7px; border-radius:99px; background:#33332f; color:#e3e2da; }
  .pill.warn { background:rgba(245,158,11,0.2); color:#fbbf24; }
  .pill.ok { background:rgba(74,222,128,0.18); color:#86efac; }
  a.link-btn { display:inline-block; text-decoration:none; background:#32322e; color:var(--fg); border:1px solid var(--line); border-radius:10px; padding:6px 10px; font-size:12px; font-weight:600; }
  footer { padding:10px 12px; border-top:1px solid var(--line); display:flex; gap:8px; background:#151514; }
  footer textarea { flex:1; resize:none; min-height:42px; max-height:120px; }
  .pair { max-width:380px; margin:auto; padding:20px; background:var(--card); border:1px solid var(--line); border-radius:14px; display:flex; flex-direction:column; gap:10px; }
  .toast { position:fixed; bottom:74px; left:50%; transform:translateX(-50%); background:#111; border:1px solid var(--line); color:var(--fg); padding:8px 14px; border-radius:99px; font-size:12px; display:none; z-index:20; }
</style>
</head>
<body>
<header>
  <strong>Agentrick</strong>
  <div style="display:flex;gap:6px;align-items:center">
    <select id="sessions" aria-label="세션 선택"></select>
    <button class="sec sm" id="refreshBtn">새로고침</button>
  </div>
</header>
<div class="tabs">
  <button class="tab active" id="tabChat">채팅</button>
  <button class="tab" id="tabAssistant">24시 비서 <span class="badge" id="pendingBadge" style="display:none">0</span></button>
</div>
<main id="log"></main>
<footer id="composer">
  <textarea id="prompt" rows="1" placeholder="하나의 입력창에서 AI·일정·예약·메일 지시…"></textarea>
  <button id="sendBtn">전송</button>
</footer>
<div class="toast" id="toast"></div>
<script>
  const hashToken = new URLSearchParams(location.hash.slice(1)).get("token") || "";
  if (hashToken) { sessionStorage.setItem("ag_token", hashToken); history.replaceState(null, "", location.pathname); }
  let token = sessionStorage.getItem("ag_token") || "";
  const logEl = document.getElementById("log");
  const selEl = document.getElementById("sessions");
  const promptEl = document.getElementById("prompt");
  const composerEl = document.getElementById("composer");
  const tabChat = document.getElementById("tabChat");
  const tabAssistant = document.getElementById("tabAssistant");
  const badgeEl = document.getElementById("pendingBadge");
  const toastEl = document.getElementById("toast");
  let currentId = "";
  let activeTab = "chat";

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.style.display = "block";
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { toastEl.style.display = "none"; }, 2400);
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: { "Authorization": "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw new Error("UNAUTHORIZED");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "요청 실패");
    return data;
  }

  function renderPair(err) {
    logEl.innerHTML = '<div class="pair"><strong>원격 페어링 토큰 입력</strong><p style="margin:0;color:#9c9b93;font-size:13px">데스크톱 Agentrick 환경 설정 → 보안·원격 또는 24시 비서에서 발급된 토큰을 입력하세요.</p>'
      + (err ? '<div style="color:#f09480;font-size:12px">' + err + '</div>' : '')
      + '<input id="tokIn" placeholder="페어링 토큰" /><button id="tokGo">연결</button></div>';
    document.getElementById("tokGo").onclick = () => {
      token = document.getElementById("tokIn").value.trim();
      sessionStorage.setItem("ag_token", token);
      loadAll();
    };
  }

  async function refreshBadge() {
    try {
      const data = await api("/api/assistant/inbox");
      const n = data?.overview?.briefing?.pendingApprovals?.length || 0;
      badgeEl.textContent = String(n);
      badgeEl.style.display = n > 0 ? "inline-block" : "none";
      return data;
    } catch { return null; }
  }

  async function loadSession(id) {
    if (!id) return;
    currentId = id;
    const conv = await api("/api/session/" + encodeURIComponent(id));
    if (activeTab !== "chat") return;
    logEl.innerHTML = "";
    const streams = new Map();
    for (const ev of conv.events) {
      if (ev.kind === "user") {
        const d = document.createElement("div");
        d.className = "msg user";
        d.textContent = String(ev.body.text || "");
        logEl.appendChild(d);
      } else if (ev.kind === "stream") {
        const key = String(ev.body.attempt || ev.run);
        let box = streams.get(key);
        if (!box) {
          box = document.createElement("div");
          box.className = "msg ai";
          const head = document.createElement("small");
          head.textContent = String(ev.body.profile || "AI") + (ev.body.model ? " · " + ev.body.model : "");
          const body = document.createElement("div");
          box.appendChild(head);
          box.appendChild(body);
          logEl.appendChild(box);
          streams.set(key, box);
        }
        box.lastChild.textContent += String(ev.body.text || "");
      } else if (ev.kind === "assistant_triage" || ev.kind === "assistant_digest") {
        const box = document.createElement("div");
        box.className = "msg ai";
        const head = document.createElement("small");
        head.textContent = ev.kind === "assistant_digest" ? "24시 비서 · 즉시 브리핑 (0토큰)" : "24시 비서 · 자동 분류";
        const body = document.createElement("div");
        body.textContent = String(ev.body.summaryText || ev.body.summary || "");
        box.appendChild(head);
        box.appendChild(body);
        logEl.appendChild(box);
      }
    }
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function loadAssistant() {
    const data = await refreshBadge();
    if (activeTab !== "assistant") return;
    logEl.innerHTML = "";
    if (!data || !data.available || !data.overview) {
      logEl.innerHTML = '<div class="card"><p>24시 비서 엔진이 활성화되지 않았습니다.</p></div>';
      return;
    }
    const { briefing, delegations } = data.overview;
    const agents = data.agents || {};

    const briefCard = document.createElement("div");
    briefCard.className = "card";
    briefCard.innerHTML = '<h3><span>오늘 브리핑</span><span class="pill ok">0토큰 로컬</span></h3>';
    const bMeta = document.createElement("div");
    bMeta.className = "meta";
    bMeta.textContent = briefing.headline;
    const bBody = document.createElement("p");
    bBody.textContent = briefing.summaryText;
    briefCard.appendChild(bMeta);
    briefCard.appendChild(bBody);
    logEl.appendChild(briefCard);

    const pending = delegations.filter(d => d.status === "pending_approval");
    for (const item of pending) {
      const agent = item.targetAgent ? agents[item.targetAgent] : null;
      const c = document.createElement("div");
      c.className = "card";
      const h = document.createElement("h3");
      const t = document.createElement("span");
      t.textContent = item.title;
      const p = document.createElement("span");
      p.className = "pill warn";
      p.textContent = agent ? agent.name : "승인 대기";
      h.append(t, p);
      const body = document.createElement("p");
      body.textContent = item.instruction;
      const actions = document.createElement("div");
      actions.className = "row";
      const okBtn = document.createElement("button");
      okBtn.className = "ok sm";
      okBtn.textContent = "승인 · 실행";
      okBtn.onclick = async () => { await api("/api/assistant/approve", { id: item.id }); showToast("승인 및 실행 완료"); loadAssistant(); };
      const noBtn = document.createElement("button");
      noBtn.className = "sec sm";
      noBtn.textContent = "거절";
      noBtn.onclick = async () => { await api("/api/assistant/reject", { id: item.id }); showToast("거절되었습니다"); loadAssistant(); };
      actions.append(okBtn, noBtn);
      c.append(h, body, actions);
      logEl.appendChild(c);
    }

    const activeItems = delegations.filter(d => ["queued", "in_progress", "awaiting_user"].includes(d.status));
    for (const item of activeItems) {
      const agent = item.targetAgent ? agents[item.targetAgent] : null;
      const c = document.createElement("div");
      c.className = "card";
      const h = document.createElement("h3");
      const t = document.createElement("span");
      t.textContent = item.title;
      const p = document.createElement("span");
      p.className = "pill";
      p.textContent = agent ? agent.name : item.channel;
      h.append(t, p);
      const note = document.createElement("div");
      note.className = "meta";
      note.textContent = item.dispatchNote || item.status;
      const body = document.createElement("p");
      body.textContent = item.instruction;
      const row = document.createElement("div");
      row.className = "row";
      const copyBtn = document.createElement("button");
      copyBtn.className = "sec sm";
      copyBtn.textContent = "지시서 복사";
      copyBtn.onclick = async () => {
        try { await navigator.clipboard.writeText(item.instruction); showToast("지시서를 복사했습니다"); }
        catch { showToast("복사 권한이 필요합니다"); }
      };
      row.appendChild(copyBtn);
      if (agent && agent.officialUrl) {
        const a = document.createElement("a");
        a.className = "link-btn";
        a.href = agent.officialUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = agent.name + " 열기";
        row.appendChild(a);
      }
      const doneRow = document.createElement("div");
      doneRow.className = "row";
      const inp = document.createElement("input");
      inp.style.flex = "1";
      inp.placeholder = "처리 결과 메모 (예: 7시 예약 확정)";
      const doneBtn = document.createElement("button");
      doneBtn.className = "sm";
      doneBtn.textContent = "완료 기록";
      doneBtn.onclick = async () => {
        await api("/api/assistant/complete", { id: item.id, resultSummary: inp.value.trim() || "모바일에서 완료 처리함" });
        showToast("완료 기록됨");
        loadAssistant();
      };
      doneRow.append(inp, doneBtn);
      c.append(h, note, body, row, doneRow);
      logEl.appendChild(c);
    }

    if (!pending.length && !activeItems.length) {
      const empty = document.createElement("div");
      empty.className = "card";
      empty.innerHTML = '<div class="meta">승인 대기 또는 진행 중인 24시간 위임 작업이 없습니다. 채팅 탭에서 일정·이메일·예약을 지시해 보세요.</div>';
      logEl.appendChild(empty);
    }
  }

  function setTab(tab) {
    activeTab = tab;
    tabChat.classList.toggle("active", tab === "chat");
    tabAssistant.classList.toggle("active", tab === "assistant");
    composerEl.style.display = tab === "chat" ? "flex" : "none";
    if (tab === "chat") loadSession(currentId).catch(() => {});
    else loadAssistant().catch(() => {});
  }

  async function loadAll() {
    if (!token) return renderPair("");
    try {
      const ov = await api("/api/overview");
      selEl.innerHTML = "";
      for (const s of ov.sessions) {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = s.name === "New session" ? "새 세션" : s.name;
        if (s.id === (currentId || ov.selected)) opt.selected = true;
        selEl.appendChild(opt);
      }
      currentId = currentId || ov.selected;
      await refreshBadge();
      if (activeTab === "chat") await loadSession(currentId);
      else await loadAssistant();
    } catch (e) {
      renderPair(e.message === "UNAUTHORIZED" ? "토큰이 일치하지 않습니다." : e.message);
    }
  }

  tabChat.onclick = () => setTab("chat");
  tabAssistant.onclick = () => setTab("assistant");
  selEl.onchange = () => loadSession(selEl.value);
  document.getElementById("refreshBtn").onclick = loadAll;
  document.getElementById("sendBtn").onclick = async () => {
    const text = promptEl.value.trim();
    if (!text || !currentId) return;
    promptEl.value = "";
    await api("/api/send", { sessionId: currentId, prompt: text });
    setTimeout(() => { loadSession(currentId); refreshBadge(); }, 400);
  };
  loadAll();
  setInterval(() => {
    if (!token) return;
    if (activeTab === "chat" && currentId) loadSession(currentId).catch(() => {});
    refreshBadge().catch(() => {});
  }, 4000);
</script>
</body>
</html>`

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8")
  const b = Buffer.from(expected, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function listPrivateLanIps(): string[] {
  const ips: string[] = []
  const nets = os.networkInterfaces()
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push(net.address)
      }
    }
  }
  return ips
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) {
      throw Object.assign(new Error("요청 크기가 너무 큽니다."), { statusCode: 413 })
    }
    chunks.push(chunk as Buffer)
  }
  const raw = Buffer.concat(chunks).toString("utf8")
  return raw ? JSON.parse(raw) : {}
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

function resolveProviderHint(model: string): Provider | undefined {
  const m = model.trim().toLowerCase()
  if (m === "claude" || m.startsWith("claude-")) return "claude"
  if (m === "codex" || m.startsWith("gpt-") || m.startsWith("o3") || m.startsWith("o4")) return "codex"
  if (m === "gemini" || m.startsWith("gemini-")) return "gemini"
  if (m === "command" || m.startsWith("command-")) return "command"
  return undefined
}

function jsonToolResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  }
}

export class RemoteServerManager {
  private runtime: Runtime
  private assistant?: AssistantManager
  private server?: http.Server
  private token = ""
  private host: "127.0.0.1" | "0.0.0.0" = "127.0.0.1"
  private port = 0
  private startedAt?: number

  constructor(runtime: Runtime, assistant?: AssistantManager) {
    this.runtime = runtime
    this.assistant = assistant
  }

  attachAssistant(assistant: AssistantManager) {
    this.assistant = assistant
  }

  status(): RemoteServerState {
    if (!this.server || !this.server.listening) {
      return { running: false, host: this.host, port: this.port || 38420 }
    }
    const base = `http://127.0.0.1:${this.port}/#token=${this.token}`
    const lanUrls =
      this.host === "0.0.0.0"
        ? listPrivateLanIps().map((ip) => `http://${ip}:${this.port}/#token=${this.token}`)
        : []
    return {
      running: true,
      host: this.host,
      port: this.port,
      url: base,
      lanUrls,
      mcpUrl: `http://127.0.0.1:${this.port}/mcp`,
      openaiBaseUrl: `http://127.0.0.1:${this.port}/v1`,
      token: this.token,
      startedAt: this.startedAt,
    }
  }

  async start(options?: { host?: "127.0.0.1" | "0.0.0.0"; port?: number }): Promise<RemoteServerState> {
    if (this.server?.listening) return this.status()
    const host = options?.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1"
    const requestedPort =
      typeof options?.port === "number" && options.port >= 0 && options.port <= 65535
        ? Math.floor(options.port)
        : 38420
    this.token = randomBytes(24).toString("base64url")
    this.host = host

    const server = http.createServer((req, res) => {
      void this.handle(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(requestedPort, host, () => {
        server.off("error", reject)
        resolve()
      })
    }).catch(async () => {
      // Fallback to an ephemeral port if preferred port is busy.
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, host, () => {
          server.off("error", reject)
          resolve()
        })
      })
    })

    const addr = server.address()
    this.port = typeof addr === "object" && addr ? addr.port : requestedPort
    this.server = server
    this.startedAt = Math.floor(Date.now() / 1000)
    return this.status()
  }

  rotateToken(): RemoteServerState {
    if (this.server?.listening) {
      this.token = randomBytes(24).toString("base64url")
    }
    return this.status()
  }

  async stop(): Promise<RemoteServerState> {
    if (this.server) {
      const target = this.server
      this.server = undefined
      target.closeAllConnections?.()
      await new Promise<void>((resolve) => target.close(() => resolve()))
    }
    this.token = ""
    this.startedAt = undefined
    return this.status()
  }

  close() {
    if (this.server) {
      this.server.closeAllConnections?.()
      this.server.close()
      this.server = undefined
    }
  }

  // ── Reverse MCP Hub (/mcp) ───────────────────────────────────────────────

  private createHubMcpServer(assistant: AssistantManager): McpServer {
    const server = new McpServer({ name: "agentrick-hub", version: manifest.version })

    server.registerTool(
      "agentrick_list_delegations",
      {
        description:
          "List delegated tasks in Agentrick's 24/7 inbox. Filter optionally by target external agent ID or status (e.g. queued, pending_approval, in_progress).",
        inputSchema: {
          agentId: z.string().max(64).optional(),
          status: z
            .enum(["pending_approval", "queued", "in_progress", "awaiting_user", "completed", "failed", "rejected"])
            .optional(),
        },
      },
      async ({ agentId, status }) => {
        let items = assistant.listDelegations()
        if (agentId) items = items.filter((d) => d.targetAgent === agentId)
        if (status) items = items.filter((d) => d.status === status)
        return jsonToolResult({
          count: items.length,
          delegations: items.slice(0, 40).map((d) => ({
            ...d,
            targetAgentName: d.targetAgent ? EXTERNAL_AGENTS[d.targetAgent]?.name : undefined,
          })),
        })
      },
    )

    server.registerTool(
      "agentrick_update_delegation",
      {
        description:
          "Report progress, request user confirmation, or mark a delegated Agentrick task completed/failed.",
        inputSchema: {
          id: z.string().min(1).max(64),
          status: z.enum(["queued", "in_progress", "awaiting_user", "completed", "failed"]),
          resultSummary: z.string().max(1500).optional(),
          dispatchNote: z.string().max(300).optional(),
        },
      },
      async ({ id, status, resultSummary, dispatchNote }) => {
        const updated = assistant.updateDelegationExternal(id, status, resultSummary, dispatchNote)
        return jsonToolResult(updated)
      },
    )

    server.registerTool(
      "agentrick_request_approval",
      {
        description:
          "Create a new 1-click user approval card in Agentrick's 24/7 inbox (e.g. before sending an email, making a phone reservation, or confirming an external action).",
        inputSchema: {
          title: z.string().min(1).max(80),
          instruction: z.string().min(1).max(4000),
          category: z
            .enum(["coding", "calendar", "email", "call_reservation", "life_errand", "research_monitor", "general"])
            .optional(),
          targetAgent: z.string().max(64).optional(),
          approvalLevel: z.enum(["L1_auto", "L2_approve", "L3_handoff"]).optional(),
          emailTo: z.string().max(160).optional(),
          location: z.string().max(120).optional(),
        },
      },
      async ({ title, instruction, category, targetAgent, approvalLevel, emailTo, location }) => {
        const resolvedAgent: ExternalAgentId | undefined = isExternalAgentId(targetAgent)
          ? targetAgent
          : undefined
        const created = assistant.createDelegation({
          title,
          instruction,
          category: (category ?? "general") as IntentCategory,
          targetAgent: resolvedAgent,
          approvalLevel: (approvalLevel ?? "L2_approve") as ApprovalLevel,
          payload: {
            ...(emailTo ? { emailTo } : {}),
            ...(location ? { location } : {}),
          },
        })
        return jsonToolResult(created)
      },
    )

    server.registerTool(
      "agentrick_get_briefing",
      {
        description:
          "Get the user's current 0-token daily briefing: today's events, upcoming 7-day schedule, pending approvals, active 24/7 delegations, and stale follow-ups.",
        inputSchema: {},
      },
      async () => jsonToolResult(assistant.buildBriefing()),
    )

    server.registerTool(
      "agentrick_calendar_list",
      {
        description: "List scheduled calendar events stored locally in Agentrick.",
        inputSchema: {},
      },
      async () => jsonToolResult({ events: assistant.listEvents() }),
    )

    server.registerTool(
      "agentrick_calendar_propose",
      {
        description:
          "Propose or register a calendar event. Under smart_two_step policy this creates a 1-click approval card; under max_auto it saves the event directly.",
        inputSchema: {
          title: z.string().min(1).max(100),
          startAt: z.number().int().positive().optional(),
          naturalText: z.string().max(240).optional(),
          location: z.string().max(120).optional(),
          notes: z.string().max(1000).optional(),
        },
      },
      async ({ title, startAt, naturalText, location, notes }) => {
        const cfg = assistant.getConfig()
        if (cfg.approvalPolicy === "max_auto") {
          const event = assistant.saveEvent({
            title,
            startAt,
            naturalText,
            location,
            notes,
            source: "mcp",
          })
          return jsonToolResult({ mode: "saved", event })
        }
        const delegation = assistant.createDelegation({
          title: `일정 등록: ${title}`,
          instruction: [title, naturalText, location ? `장소: ${location}` : "", notes].filter(Boolean).join("\n"),
          category: "calendar",
          channel: "calendar",
          approvalLevel: "L2_approve",
          payload: {
            ...(startAt ? { scheduledAt: startAt } : {}),
            ...(location ? { location } : {}),
          },
        })
        return jsonToolResult({ mode: "pending_approval", delegation })
      },
    )

    server.registerTool(
      "agentrick_vault_search",
      {
        description:
          "Search the user's non-sensitive local Personal Context Vault (preferences, contacts, decisions, TODOs, summaries). Passwords and financial secrets are never stored.",
        inputSchema: {
          query: z.string().max(160).optional(),
          category: z.enum(["preference", "contact", "decision", "todo", "summary"]).optional(),
        },
      },
      async ({ query, category }) => {
        let items = assistant.listFacts()
        if (category) items = items.filter((f) => f.category === category)
        if (query?.trim()) {
          const q = query.trim().toLowerCase()
          items = items.filter(
            (f) => f.key.toLowerCase().includes(q) || f.value.toLowerCase().includes(q),
          )
        }
        return jsonToolResult({ count: items.length, facts: items.slice(0, 30) })
      },
    )

    server.registerTool(
      "agentrick_delegate_coding_task",
      {
        description:
          "Send a local coding, file analysis, or build task to Agentrick's multi-AI desktop session (Claude/Codex/Gemini/Command Code with automatic quota failover).",
        inputSchema: {
          prompt: z.string().min(1).max(8000),
          sessionId: z.string().max(64).optional(),
        },
      },
      async ({ prompt, sessionId }) => {
        const targetSession = sessionId || this.runtime.overview().selected
        const runId = this.runtime.send(targetSession, prompt)
        return jsonToolResult({ sessionId: targetSession, runId })
      },
    )

    return server
  }

  // ── Local OpenAI-Compatible BYOK Proxy (/v1) ─────────────────────────────

  private async runOpenAiProxyTurn(
    model: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<{ content: string; model: string; inputTokens?: number; outputTokens?: number }> {
    const tempSessionId = `byok-${uid()}`
    const cfg = this.runtime.failoverConfig()
    const linkedAccounts = cfg.order
      .map((id) => this.runtime.store.find("accounts", id))
      .filter((a): a is NonNullable<typeof a> => !!a)

    const hint = resolveProviderHint(model)
    const matchedAccount = hint ? linkedAccounts.find((a) => a.provider === hint) : undefined
    const hasDirect = !!this.runtime.engine.direct && linkedAccounts.length > 0

    const resources = this.runtime.store.list("resources")
    const resourceId = resources[0]?.id ?? "demo"
    const tempSession: Session = {
      id: tempSessionId,
      name: "[BYOK Proxy]",
      resource: resourceId,
      files: [],
      profiles: structuredClone(defaults),
      ...(hasDirect
        ? matchedAccount
          ? { cloudAccount: matchedAccount.id, direct: true }
          : { autoSwitch: true }
        : {}),
    }

    this.runtime.store.put("sessions", tempSession)
    let runId = ""
    try {
      runId = this.runtime.send(tempSessionId, prompt)
      const deadline = Date.now() + 90_000
      while (Date.now() < deadline) {
        if (signal.aborted) {
          try {
            this.runtime.control(runId, "cancel")
          } catch {
            // Ignore cancellation race.
          }
          throw new Error("요청이 취소되었습니다.")
        }
        const run = this.runtime.store.find("runs", runId)
        if (!run) throw new Error("실행 기록을 찾을 수 없습니다.")
        if (!active.has(run.state)) {
          const outText = String(run.steps.message?.outputs?.text ?? "").trim()
          const streamFallback = this.runtime.store
            .events(tempSessionId, 0)
            .filter((e) => e.run === runId && e.kind === "stream")
            .map((e) => String(e.body.text ?? ""))
            .join("")
            .trim()
          const content = outText || streamFallback
          if (run.state === "complete" || content) {
            return {
              content: content || "완료되었습니다.",
              model: run.activeProvider ? `agentrick/${run.activeProvider}` : model || "agentrick-auto",
              inputTokens: run.usage?.input,
              outputTokens: run.usage?.output,
            }
          }
          const lastNodeErr = this.runtime.store
            .events(tempSessionId, 0)
            .filter((e) => e.run === runId && (e.kind === "node" || e.kind === "profile") && e.body.message)
            .at(-1)?.body.message
          throw new Error(String(lastNodeErr || `작업이 완료되지 않았습니다 (${run.state}).`))
        }
        await sleep(40)
      }
      try {
        this.runtime.control(runId, "cancel")
      } catch {
        // Ignore timeout cancellation race.
      }
      throw new Error("프록시 응답 시간이 초과되었습니다 (90초).")
    } finally {
      try {
        this.runtime.store.deleteSession(tempSessionId)
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("X-Frame-Options", "DENY")

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      res.end(MOBILE_HTML)
      return
    }

    // All /api/*, /mcp, and /v1/* endpoints strictly require Bearer token authentication.
    const auth = req.headers.authorization || ""
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!this.token || !bearer || !safeTokenEqual(bearer, this.token)) {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "인증 토큰이 필요합니다." }))
      return
    }

    try {
      // 1. Reverse MCP Hub (/mcp)
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "POST 요청만 지원합니다." }))
          return
        }
        if (!this.assistant) {
          res.writeHead(503, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: "24시 비서 엔진이 연결되지 않았습니다." }))
          return
        }
        const body = await readJsonBody(req, 64_000)
        const mcp = this.createHubMcpServer(this.assistant)
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        })
        res.once("close", () => {
          void mcp.close().catch(() => {})
        })
        await mcp.connect(transport)
        await transport.handleRequest(req, res, body)
        return
      }

      // 2. Local OpenAI-Compatible BYOK Proxy (/v1/models, /v1/chat/completions)
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const now = Math.floor(Date.now() / 1000)
        const ids = ["agentrick-auto", "claude", "codex", "gemini", "command"]
        const configured = Object.values(this.runtime.failoverConfig().models ?? {}).filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        )
        const unique = [...new Set([...ids, ...configured])]
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(
          JSON.stringify({
            object: "list",
            data: unique.map((id) => ({ id, object: "model", created: now, owned_by: "agentrick" })),
          }),
        )
        return
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = (await readJsonBody(req, 256_000)) as {
          model?: string
          stream?: boolean
          messages?: { role?: string; content?: unknown }[]
        }
        check(
          Array.isArray(body.messages) && body.messages.length > 0,
          "messages 배열이 비어 있습니다.",
        )
        const formatted = body.messages
          .slice(-20)
          .map((m) => {
            const role = String(m.role || "user").toLowerCase()
            const text = clean(extractMessageText(m.content)).trim()
            if (!text) return ""
            return role === "user" ? text : `[${role}] ${text}`
          })
          .filter(Boolean)
          .join("\n\n")
        check(formatted.length > 0, "유효한 메시지 텍스트가 없습니다.")

        const requestedModel = String(body.model || "agentrick-auto").trim() || "agentrick-auto"
        const ac = new AbortController()
        req.once("close", () => {
          if (!res.writableEnded) ac.abort()
        })
        const result = await this.runOpenAiProxyTurn(requestedModel, formatted.slice(0, 16_000), ac.signal)
        const completionId = `chatcmpl-${uid().slice(0, 20)}`
        const created = Math.floor(Date.now() / 1000)

        if (body.stream === true) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          })
          const headChunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: result.model,
            choices: [{ index: 0, delta: { role: "assistant", content: result.content }, finish_reason: null }],
          }
          const endChunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: result.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }
          res.write(`data: ${JSON.stringify(headChunk)}\n\n`)
          res.write(`data: ${JSON.stringify(endChunk)}\n\n`)
          res.write("data: [DONE]\n\n")
          res.end()
          return
        }

        const promptTokens = result.inputTokens ?? Math.ceil(formatted.length / 4)
        const completionTokens = result.outputTokens ?? Math.ceil(result.content.length / 4)
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(
          JSON.stringify({
            id: completionId,
            object: "chat.completion",
            created,
            model: result.model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: result.content },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          }),
        )
        return
      }

      // 3. Companion Mobile & Desktop Remote API
      if (req.method === "GET" && url.pathname === "/api/overview") {
        const ov = this.runtime.overview()
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(JSON.stringify({ selected: ov.selected, sessions: ov.sessions }))
        return
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/session/")) {
        const sessionId = decodeURIComponent(url.pathname.slice("/api/session/".length))
        const conv = this.runtime.session(sessionId, 0)
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(JSON.stringify(conv))
        return
      }
      if (req.method === "GET" && url.pathname === "/api/assistant/inbox") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        res.end(
          JSON.stringify({
            available: !!this.assistant,
            overview: this.assistant ? this.assistant.overview() : null,
            agents: EXTERNAL_AGENTS,
          }),
        )
        return
      }
      if (
        req.method === "POST" &&
        (url.pathname === "/api/send" ||
          url.pathname === "/api/control" ||
          url.pathname === "/api/assistant/approve" ||
          url.pathname === "/api/assistant/reject" ||
          url.pathname === "/api/assistant/complete")
      ) {
        const body = (await readJsonBody(req, 64_000)) as Record<string, unknown>
        if (url.pathname === "/api/send") {
          const sessionId = String(body.sessionId || "")
          const prompt = String(body.prompt || "")
          const runId = this.runtime.send(sessionId, prompt)
          void this.assistant?.triagePrompt(sessionId, prompt, runId).catch(() => {})
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ runId }))
          return
        }
        if (url.pathname === "/api/control") {
          const result = this.runtime.control(
            String(body.runId || ""),
            body.action as "pause" | "resume" | "cancel",
          )
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ result }))
          return
        }
        check(this.assistant, "24시 비서 엔진이 활성화되지 않았습니다.")
        if (url.pathname === "/api/assistant/approve") {
          const item = await this.assistant.approveDelegation(String(body.id || ""))
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ item }))
          return
        }
        if (url.pathname === "/api/assistant/reject") {
          const item = this.assistant.rejectDelegation(
            String(body.id || ""),
            typeof body.reason === "string" ? body.reason : undefined,
          )
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ item }))
          return
        }
        const item = this.assistant.completeDelegation(
          String(body.id || ""),
          String(body.resultSummary || ""),
        )
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ item }))
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Not found" }))
    } catch (err) {
      const statusCode =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 400
      if (!res.headersSent) {
        res.writeHead(statusCode, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: redact(err instanceof Error ? err.message : String(err)) }))
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }
}

export function validateWebhookUrl(config: WebhookConfig): URL {
  const raw = String(config.url || "").trim()
  check(raw.startsWith("https://"), "안전한 HTTPS Webhook 주소만 지원합니다.")
  const url = new URL(raw)
  const host = url.hostname.toLowerCase()
  if (config.platform === "discord") {
    check(host === "discord.com" || host === "discordapp.com", "공식 Discord Webhook 주소를 입력하세요.")
  } else if (config.platform === "slack") {
    check(host === "hooks.slack.com", "공식 Slack Incoming Webhook 주소를 입력하세요.")
  } else if (config.platform === "telegram") {
    check(host === "api.telegram.org", "공식 Telegram Bot API 주소를 입력하세요.")
    check(String(config.chatId || "").trim().length > 0, "Telegram Chat ID를 입력하세요.")
  }
  return url
}

export async function sendWebhookNotification(
  config: WebhookConfig | undefined,
  title: string,
  body: string,
): Promise<{ ok: boolean; message: string }> {
  if (!config?.enabled || !config.url) {
    return { ok: false, message: "메신저 알림이 꺼져 있습니다." }
  }
  const url = validateWebhookUrl(config)
  const safeText = redact(`**${title}**\n${body}`).slice(0, 1800)
  const payload =
    config.platform === "discord"
      ? { content: safeText }
      : config.platform === "slack"
        ? { text: safeText }
        : { chat_id: String(config.chatId || "").trim(), text: safeText }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) {
    return { ok: false, message: `Webhook 응답 오류 (HTTP ${res.status})` }
  }
  return { ok: true, message: "메신저 알림 전송에 성공했습니다." }
}

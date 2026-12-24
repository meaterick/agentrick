import { randomBytes, timingSafeEqual } from "node:crypto"
import http from "node:http"
import os from "node:os"
import type { Runtime } from "../core/runtime.ts"
import type { RemoteServerState, WebhookConfig } from "../shared/features.ts"
import { check, redact } from "../shared/safety.ts"

const MOBILE_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>Agentrick Remote</title>
<style>
  :root { color-scheme: dark; --bg:#1b1b1a; --card:#262624; --line:#383834; --fg:#ecebe4; --muted:#9c9b93; --accent:#d97757; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--fg); display:flex; flex-direction:column; height:100dvh; }
  header { padding:12px 14px; border-bottom:1px solid var(--line); display:flex; align-items:center; justify-content:space-between; gap:8px; background:#151514; }
  header strong { font-size:15px; }
  select, input, textarea, button { font:inherit; color:inherit; }
  select, textarea, input { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:8px 10px; }
  button { background:var(--accent); color:#fff; border:0; border-radius:10px; padding:8px 14px; font-weight:600; cursor:pointer; }
  button.sec { background:var(--card); color:var(--fg); border:1px solid var(--line); }
  main { flex:1; overflow:auto; padding:14px; display:flex; flex-direction:column; gap:10px; }
  .msg { padding:10px 13px; border-radius:12px; line-height:1.6; white-space:pre-wrap; font-size:14px; }
  .msg.user { align-self:flex-end; background:#2e2e2b; max-width:86%; }
  .msg.ai { align-self:flex-start; background:var(--card); border:1px solid var(--line); max-width:96%; }
  .msg small { display:block; color:var(--muted); margin-bottom:4px; font-size:11px; }
  footer { padding:10px 12px; border-top:1px solid var(--line); display:flex; gap:8px; background:#151514; }
  footer textarea { flex:1; resize:none; min-height:42px; max-height:120px; }
  .pair { max-width:380px; margin:auto; padding:20px; background:var(--card); border:1px solid var(--line); border-radius:14px; display:flex; flex-direction:column; gap:10px; }
</style>
</head>
<body>
<header>
  <strong>Agentrick Remote</strong>
  <div style="display:flex;gap:6px;align-items:center">
    <select id="sessions" aria-label="세션 선택"></select>
    <button class="sec" id="refreshBtn">새로고침</button>
  </div>
</header>
<main id="log"></main>
<footer>
  <textarea id="prompt" rows="1" placeholder="원격으로 지시 입력…"></textarea>
  <button id="sendBtn">전송</button>
</footer>
<script>
  const hashToken = new URLSearchParams(location.hash.slice(1)).get("token") || "";
  if (hashToken) { sessionStorage.setItem("ag_token", hashToken); history.replaceState(null, "", location.pathname); }
  let token = sessionStorage.getItem("ag_token") || "";
  const logEl = document.getElementById("log");
  const selEl = document.getElementById("sessions");
  const promptEl = document.getElementById("prompt");
  let currentId = "";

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
    logEl.innerHTML = '<div class="pair"><strong>원격 페어링 토큰 입력</strong><p style="margin:0;color:#9c9b93;font-size:13px">데스크톱 Agentrick 환경 설정 → 보안·원격에서 발급된 토큰을 입력하세요.</p>'
      + (err ? '<div style="color:#f09480;font-size:12px">' + err + '</div>' : '')
      + '<input id="tokIn" placeholder="페어링 토큰" /><button id="tokGo">연결</button></div>';
    document.getElementById("tokGo").onclick = () => {
      token = document.getElementById("tokIn").value.trim();
      sessionStorage.setItem("ag_token", token);
      loadAll();
    };
  }

  async function loadSession(id) {
    if (!id) return;
    currentId = id;
    const conv = await api("/api/session/" + encodeURIComponent(id));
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
      }
    }
    logEl.scrollTop = logEl.scrollHeight;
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
      await loadSession(currentId || ov.selected);
    } catch (e) {
      renderPair(e.message === "UNAUTHORIZED" ? "토큰이 일치하지 않습니다." : e.message);
    }
  }

  selEl.onchange = () => loadSession(selEl.value);
  document.getElementById("refreshBtn").onclick = loadAll;
  document.getElementById("sendBtn").onclick = async () => {
    const text = promptEl.value.trim();
    if (!text || !currentId) return;
    promptEl.value = "";
    await api("/api/send", { sessionId: currentId, prompt: text });
    setTimeout(() => loadSession(currentId), 400);
  };
  loadAll();
  setInterval(() => { if (token && currentId) loadSession(currentId).catch(() => {}); }, 3500);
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

export class RemoteServerManager {
  private runtime: Runtime
  private server?: http.Server
  private token = ""
  private host: "127.0.0.1" | "0.0.0.0" = "127.0.0.1"
  private port = 0
  private startedAt?: number

  constructor(runtime: Runtime) {
    this.runtime = runtime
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
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
      this.server = undefined
    }
    this.token = ""
    this.startedAt = undefined
    return this.status()
  }

  close() {
    if (this.server) {
      this.server.close()
      this.server = undefined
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

    // All /api/* endpoints strictly require Bearer token authentication.
    const auth = req.headers.authorization || ""
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
    if (!this.token || !bearer || !safeTokenEqual(bearer, this.token)) {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "인증 토큰이 필요합니다." }))
      return
    }

    try {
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
      if (req.method === "POST" && (url.pathname === "/api/send" || url.pathname === "/api/control")) {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += (chunk as Buffer).length
          if (size > 64_000) {
            res.writeHead(413, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: "요청 크기가 너무 큽니다." }))
            return
          }
          chunks.push(chunk as Buffer)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>
        if (url.pathname === "/api/send") {
          const runId = this.runtime.send(String(body.sessionId || ""), String(body.prompt || ""))
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ runId }))
          return
        }
        const result = this.runtime.control(
          String(body.runId || ""),
          body.action as "pause" | "resume" | "cancel",
        )
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ result }))
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "Not found" }))
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: redact(err instanceof Error ? err.message : String(err)) }))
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

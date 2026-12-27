import { useCallback, useEffect, useState } from "react"
import {
  Bell,
  BookOpen,
  Brain,
  Check,
  Copy,
  Globe,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Webhook,
} from "lucide-react"
import type { FailoverConfig } from "../shared/cloud.ts"
import {
  DEFAULT_SECURITY_POLICY,
  type HookConfig,
  type HookEvent,
  type McpServerConfig,
  type MemoryItem,
  type RemoteServerState,
  type RulesSyncState,
  type SecurityPolicy,
  type SkillItem,
  type WebhookConfig,
} from "../shared/features.ts"
import type { Session } from "../shared/model.ts"
import { call, ErrorLine, IconButton, message, ToggleSwitch } from "./common.tsx"

type SubSection = "skills" | "rules" | "mcp" | "memory" | "hooks"

export function CustomizationsTab({
  session,
  config,
  onSaveConfig,
  onNotice,
}: {
  session: Session
  config: FailoverConfig
  onSaveConfig: (next: FailoverConfig, notice?: string) => Promise<void>
  onNotice: (text: string) => void
}) {
  const [section, setSection] = useState<SubSection>("skills")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  // Skills
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [skillScope, setSkillScope] = useState<"global" | "workspace">("global")
  const [skillName, setSkillName] = useState("")
  const [skillDesc, setSkillDesc] = useState("")
  const [skillBody, setSkillBody] = useState("")

  // Rules
  const [rules, setRules] = useState<RulesSyncState>()
  const [rulesText, setRulesText] = useState("")
  const [syncTargets, setSyncTargets] = useState<string[]>(["CLAUDE.md", "AGENTS.md", "GEMINI.md"])

  // MCP
  const [mcps, setMcps] = useState<McpServerConfig[]>([])
  const [mcpName, setMcpName] = useState("")
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http">("stdio")
  const [mcpCommand, setMcpCommand] = useState("")
  const [mcpArgs, setMcpArgs] = useState("")
  const [mcpUrl, setMcpUrl] = useState("")

  // Memory
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [memScope, setMemScope] = useState<"workspace" | "global">("workspace")
  const [memTitle, setMemTitle] = useState("")
  const [memContent, setMemContent] = useState("")

  // Hooks
  const [hooks, setHooks] = useState<HookConfig[]>([])
  const [hookName, setHookName] = useState("")
  const [hookEvent, setHookEvent] = useState<HookEvent>("after_edit")
  const [hookCommand, setHookCommand] = useState("")
  const [hookArgs, setHookArgs] = useState("")

  const loadAll = useCallback(async () => {
    try {
      const [sk, rl, mp, mm, hk] = await Promise.all([
        call("skills_list", session.id),
        call("rules_read", session.id),
        call("mcp_list", session.id),
        call("memories_list", session.resource),
        call("hooks_list"),
      ])
      setSkills(sk)
      setRules(rl)
      setRulesText(rl.content)
      setMcps(mp)
      setMemories(mm)
      setHooks(hk)
    } catch (e) {
      setError(message(e))
    }
  }, [session.id, session.resource])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const run = async (work: () => Promise<void>, okMsg?: string) => {
    setBusy(true)
    setError("")
    try {
      await work()
      if (okMsg) onNotice(okMsg)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="settings-head">
        <h3>확장 · 규칙 · MCP · 메모리 · 훅</h3>
        <p>Claude · Codex · Gemini · Command Code 전체에서 공유하는 스킬·규칙·MCP·장기 메모리·자동화 훅을 관리합니다.</p>
      </div>
      <ErrorLine text={error} />

      <div className="pill-group">
        <button className={section === "skills" ? "chosen" : ""} onClick={() => setSection("skills")}>
          <BookOpen size={13} /> 스킬 ({skills.length})
        </button>
        <button className={section === "rules" ? "chosen" : ""} onClick={() => setSection("rules")}>
          규칙 동기화
        </button>
        <button className={section === "mcp" ? "chosen" : ""} onClick={() => setSection("mcp")}>
          <Plug size={13} /> MCP ({mcps.length})
        </button>
        <button className={section === "memory" ? "chosen" : ""} onClick={() => setSection("memory")}>
          <Brain size={13} /> 교차 AI 메모리 ({memories.length})
        </button>
        <button className={section === "hooks" ? "chosen" : ""} onClick={() => setSection("hooks")}>
          <Webhook size={13} /> Hooks ({hooks.length})
        </button>
      </div>

      {section === "skills" && (
        <div className="panel-section">
          <div className="split">
            <label>
              스킬 이름 (채팅에서 /skill:이름으로 호출)
              <input
                placeholder="예: code-review"
                value={skillName}
                onChange={(e) => setSkillName(e.target.value)}
              />
            </label>
            <label>
              저장 범위
              <select value={skillScope} onChange={(e) => setSkillScope(e.target.value as "global" | "workspace")}>
                <option value="global">전체 프로젝트 (공용)</option>
                <option value="workspace">현재 프로젝트 (.agents/skills)</option>
              </select>
            </label>
          </div>
          <label>
            짧은 설명
            <input
              placeholder="예: 변경된 파일의 버그·보안·테스트 누락 점검"
              value={skillDesc}
              onChange={(e) => setSkillDesc(e.target.value)}
            />
          </label>
          <label>
            스킬 지시 내용 (Markdown)
            <textarea
              rows={3}
              placeholder="AI가 이 스킬을 실행할 때 따를 구체적인 절차를 입력하세요…"
              value={skillBody}
              onChange={(e) => setSkillBody(e.target.value)}
            />
          </label>
          <div className="inline">
            <span className="spacer" />
            <button
              className="primary"
              disabled={busy || !skillName.trim() || !skillBody.trim()}
              onClick={() =>
                void run(async () => {
                  await call("skill_save", session.id, skillScope, skillName, skillDesc, skillBody)
                  setSkillName("")
                  setSkillDesc("")
                  setSkillBody("")
                  setSkills(await call("skills_list", session.id))
                }, "스킬을 저장했습니다.")
              }
            >
              <Plus size={14} /> 스킬 저장
            </button>
          </div>
          <div className="failover-list">
            {skills.map((item) => (
              <div key={item.id + item.filePath} className="pool-card">
                <div className="pool-card-head">
                  <div className="pool-meta">
                    <strong>
                      /skill:{item.name} <small>({item.scope === "global" ? "공용" : "프로젝트"})</small>
                    </strong>
                    <span>{item.description || item.content.slice(0, 90)}</span>
                  </div>
                  <IconButton
                    icon={Trash2}
                    title="스킬 삭제"
                    disabled={busy}
                    click={() =>
                      void run(async () => {
                        await call("skill_delete", item.id, item.filePath)
                        setSkills(await call("skills_list", session.id))
                      }, "스킬을 삭제했습니다.")
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {section === "rules" && (
        <div className="panel-section">
          <p>
            프로젝트 규칙을 한 번 작성하면 <b>CLAUDE.md · AGENTS.md · GEMINI.md</b>에 한꺼번에 동기화되어
            어떤 AI로 자동 전환되어도 동일한 코딩 컨벤션을 따릅니다.
          </p>
          <div className="pill-group">
            {["CLAUDE.md", "AGENTS.md", "GEMINI.md"].map((file) => {
              const checked = syncTargets.includes(file)
              const exists = rules?.files.find((f) => f.name === file)?.exists
              return (
                <button
                  key={file}
                  type="button"
                  className={checked ? "chosen" : ""}
                  onClick={() =>
                    setSyncTargets((old) =>
                      old.includes(file) ? old.filter((f) => f !== file) : [...old, file],
                    )
                  }
                >
                  {file} {exists ? "✓" : ""}
                </button>
              )
            })}
          </div>
          <textarea
            rows={7}
            aria-label="프로젝트 통합 규칙"
            placeholder="# 프로젝트 규칙&#10;- TypeScript strict 준수&#10;- 변경 후 npm test 실행"
            value={rulesText}
            onChange={(e) => setRulesText(e.target.value)}
          />
          <div className="inline">
            <span className="spacer" />
            <button
              className="primary"
              disabled={busy || syncTargets.length === 0}
              onClick={() =>
                void run(async () => {
                  const next = await call("rules_save", session.id, rulesText, syncTargets)
                  setRules(next)
                }, `${syncTargets.join(", ")}에 동기화했습니다.`)
              }
            >
              <Check size={14} /> 선택한 규칙 파일에 동기화
            </button>
          </div>
        </div>
      )}

      {section === "mcp" && (
        <div className="panel-section">
          <div className="split">
            <label>
              MCP 서버 이름
              <input placeholder="예: github-mcp" value={mcpName} onChange={(e) => setMcpName(e.target.value)} />
            </label>
            <label>
              전송 방식
              <select value={mcpTransport} onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http")}>
                <option value="stdio">로컬 명령 (stdio)</option>
                <option value="http">원격 HTTP/SSE</option>
              </select>
            </label>
          </div>
          {mcpTransport === "stdio" ? (
            <div className="split">
              <label>
                실행 명령
                <input placeholder="예: npx" value={mcpCommand} onChange={(e) => setMcpCommand(e.target.value)} />
              </label>
              <label>
                인수 (공백 구분)
                <input
                  placeholder="예: -y @modelcontextprotocol/server-filesystem ."
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                />
              </label>
            </div>
          ) : (
            <label>
              MCP 서버 URL
              <input
                placeholder="https://mcp.example.com/sse"
                value={mcpUrl}
                onChange={(e) => setMcpUrl(e.target.value)}
              />
            </label>
          )}
          <div className="inline">
            <span className="spacer" />
            <button
              className="primary"
              disabled={busy || !mcpName.trim()}
              onClick={() =>
                void run(async () => {
                  const next = await call("mcp_save", session.id, {
                    name: mcpName.trim(),
                    transport: mcpTransport,
                    command: mcpCommand.trim(),
                    args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/) : [],
                    url: mcpUrl.trim(),
                  })
                  setMcps(next)
                  setMcpName("")
                  setMcpCommand("")
                  setMcpArgs("")
                  setMcpUrl("")
                }, "워크스페이스 .mcp.json에 MCP 서버를 저장했습니다.")
              }
            >
              <Plus size={14} /> MCP 추가
            </button>
          </div>
          <div className="failover-list">
            {mcps.map((srv) => (
              <div key={`${srv.source}:${srv.name}`} className="pool-card">
                <div className="pool-card-head">
                  <Plug size={15} />
                  <div className="pool-meta">
                    <strong>{srv.name}</strong>
                    <span>
                      {srv.source} · {srv.transport}
                      {srv.command ? ` · ${srv.command} ${(srv.args ?? []).join(" ")}` : srv.url ? ` · ${srv.url}` : ""}
                    </span>
                  </div>
                  {srv.editable && (
                    <IconButton
                      icon={Trash2}
                      title="MCP 삭제"
                      disabled={busy}
                      click={() =>
                        void run(async () => {
                          setMcps(await call("mcp_delete", session.id, srv.name))
                        }, "MCP 서버를 제거했습니다.")
                      }
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {section === "memory" && (
        <div className="panel-section">
          <ToggleSwitch
            label="교차 AI 자동 장기 메모리 공유"
            description="새 세션이나 다른 AI로 자동 전환 시 저장된 프로젝트·개인 메모리를 함께 전달합니다."
            checked={config.autoMemory !== false}
            onChange={(next) => void onSaveConfig({ ...config, autoMemory: next })}
          />
          <div className="split">
            <label>
              메모리 제목
              <input
                placeholder="예: 테스트 실행 규칙"
                value={memTitle}
                onChange={(e) => setMemTitle(e.target.value)}
              />
            </label>
            <label>
              범위
              <select value={memScope} onChange={(e) => setMemScope(e.target.value as "workspace" | "global")}>
                <option value="workspace">현재 프로젝트 전용</option>
                <option value="global">모든 프로젝트 공용</option>
              </select>
            </label>
          </div>
          <label>
            기억할 내용 (채팅창에서도 /remember 내용 으로 바로 저장 가능)
            <textarea
              rows={2}
              placeholder="예: 커밋 전 항상 npm run check && npm test를 실행하고 한국어로 요약 보고할 것."
              value={memContent}
              onChange={(e) => setMemContent(e.target.value)}
            />
          </label>
          <div className="inline">
            <span className="spacer" />
            <button
              className="primary"
              disabled={busy || !memTitle.trim() || !memContent.trim()}
              onClick={() =>
                void run(async () => {
                  await call("memory_save", {
                    scope: memScope,
                    resourceId: session.resource,
                    title: memTitle.trim(),
                    content: memContent.trim(),
                  })
                  setMemTitle("")
                  setMemContent("")
                  setMemories(await call("memories_list", session.resource))
                }, "장기 메모리에 저장했습니다.")
              }
            >
              <Plus size={14} /> 메모리 저장
            </button>
          </div>
          <div className="failover-list">
            {memories.map((m) => (
              <div key={m.id} className="pool-card">
                <div className="pool-card-head">
                  <Brain size={15} />
                  <div className="pool-meta">
                    <strong>
                      {m.title} <small>({m.scope === "global" ? "공용" : "프로젝트"})</small>
                    </strong>
                    <span>{m.content}</span>
                  </div>
                  <IconButton
                    icon={Trash2}
                    title="메모리 삭제"
                    click={() =>
                      void run(async () => {
                        await call("memory_delete", m.id)
                        setMemories(await call("memories_list", session.resource))
                      }, "메모리를 삭제했습니다.")
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {section === "hooks" && (
        <div className="panel-section">
          <p>
            파일 편집 후 자동 포맷/테스트, 턴 완료 후 검증, AI 전환 시 알림 등 결정론적 훅을 실행합니다 (보안상{" "}
            <code>shell: false</code>로 안전 실행).
          </p>
          <div className="split">
            <label>
              훅 이름
              <input placeholder="예: 타입 검사" value={hookName} onChange={(e) => setHookName(e.target.value)} />
            </label>
            <label>
              실행 시점 (이벤트)
              <select value={hookEvent} onChange={(e) => setHookEvent(e.target.value as HookEvent)}>
                <option value="after_edit">파일 수정 후 (after_edit)</option>
                <option value="after_turn">턴 완료 후 (after_turn)</option>
                <option value="on_failover">AI 자동 전환 시 (on_failover)</option>
                <option value="before_send">전송 전 (before_send)</option>
              </select>
            </label>
          </div>
          <div className="split">
            <label>
              실행 파일
              <input placeholder="예: npm" value={hookCommand} onChange={(e) => setHookCommand(e.target.value)} />
            </label>
            <label>
              인수 (공백 구분)
              <input placeholder="예: run check" value={hookArgs} onChange={(e) => setHookArgs(e.target.value)} />
            </label>
          </div>
          <div className="inline">
            <span className="spacer" />
            <button
              className="primary"
              disabled={busy || !hookName.trim() || !hookCommand.trim()}
              onClick={() =>
                void run(async () => {
                  await call("hook_save", {
                    name: hookName.trim(),
                    event: hookEvent,
                    command: hookCommand.trim(),
                    args: hookArgs.trim() ? hookArgs.trim().split(/\s+/) : [],
                    enabled: true,
                  })
                  setHookName("")
                  setHookCommand("")
                  setHookArgs("")
                  setHooks(await call("hooks_list"))
                }, "훅을 등록했습니다.")
              }
            >
              <Plus size={14} /> 훅 추가
            </button>
          </div>
          <div className="failover-list">
            {hooks.map((h) => (
              <div key={h.id} className="pool-card">
                <div className="pool-card-head">
                  <Terminal size={15} />
                  <div className="pool-meta">
                    <strong>
                      {h.name} <small>({h.event})</small>
                    </strong>
                    <span>
                      <code>
                        {h.command} {h.args.join(" ")}
                      </code>
                    </span>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      void run(async () => {
                        await call("hook_save", { ...h, enabled: !h.enabled })
                        setHooks(await call("hooks_list"))
                      })
                    }
                  >
                    {h.enabled ? "켜짐" : "꺼짐"}
                  </button>
                  <IconButton
                    icon={Trash2}
                    title="훅 삭제"
                    click={() =>
                      void run(async () => {
                        await call("hook_delete", h.id)
                        setHooks(await call("hooks_list"))
                      }, "훅을 삭제했습니다.")
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

export function SecurityRemoteTab({
  config,
  onSaveConfig,
  onNotice,
}: {
  config: FailoverConfig
  onSaveConfig: (next: FailoverConfig, notice?: string) => Promise<void>
  onNotice: (text: string) => void
}) {
  const policy: SecurityPolicy = config.securityPolicy ?? DEFAULT_SECURITY_POLICY
  const webhook: WebhookConfig = config.webhook ?? {
    enabled: false,
    platform: "discord",
    url: "",
    chatId: "",
    notifyOnComplete: true,
    notifyOnFailover: true,
    notifyOnSchedule: true,
  }

  const [denyText, setDenyText] = useState(policy.commandDenylist.join("\n"))
  const [remoteState, setRemoteState] = useState<RemoteServerState>()
  const [bindHost, setBindHost] = useState<"127.0.0.1" | "0.0.0.0">("127.0.0.1")
  const [whState, setWhState] = useState<WebhookConfig>(webhook)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    setWhState(webhook)
  }, [config.webhook])

  useEffect(() => {
    void call("remote_server", "status")
      .then(setRemoteState)
      .catch(() => {})
  }, [])

  const updatePolicy = (patch: Partial<SecurityPolicy>) => {
    const nextPolicy: SecurityPolicy = { ...policy, ...patch }
    void onSaveConfig({ ...config, securityPolicy: nextPolicy }, "보안 정책을 저장했습니다.")
  }

  const runRemote = async (action: "start" | "stop" | "rotate") => {
    setBusy(true)
    setError("")
    try {
      const next = await call("remote_server", action, action === "start" ? { host: bindHost } : undefined)
      setRemoteState(next)
      onNotice(
        action === "start"
          ? "원격 웹·모바일 서버를 시작했습니다."
          : action === "stop"
            ? "원격 서버를 중지했습니다."
            : "페어링 토큰을 재발급했습니다.",
      )
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="settings-head">
        <h3>보안 샌드박스 · 원격 제어 · 메신저 알림</h3>
        <p>세밀한 명령 차단·샌드박스 정책과 모바일/웹 원격 서버, Discord·Slack·Telegram 알림을 설정합니다.</p>
      </div>
      <ErrorLine text={error} />

      <div className="panel-section">
        <h4>
          <Shield size={14} /> 보안 정책 & 자동 체크포인트
        </h4>
        <ToggleSwitch
          label="턴 실행 전 자동 체크포인트 저장"
          description="AI가 파일을 수정하기 전에 자동으로 스냅샷을 남겨 대화창에서 원클릭 되돌리기(Rewind)가 가능합니다."
          checked={config.autoCheckpoint !== false}
          onChange={(next) => void onSaveConfig({ ...config, autoCheckpoint: next })}
        />
        <div className="split">
          <label>
            터미널 샌드박스 수준
            <select
              value={policy.sandboxMode}
              onChange={(e) =>
                updatePolicy({ sandboxMode: e.target.value as SecurityPolicy["sandboxMode"] })
              }
            >
              <option value="default">기본 샌드박스 (권장)</option>
              <option value="strict">엄격 (전체 허용 모드 자동 제한)</option>
              <option value="off">끄기</option>
            </select>
          </label>
          <label>
            인터넷 · 웹 검색 접근
            <select
              value={policy.networkAccess}
              onChange={(e) =>
                updatePolicy({ networkAccess: e.target.value as SecurityPolicy["networkAccess"] })
              }
            >
              <option value="allow">허용</option>
              <option value="ask">확인 후 허용</option>
              <option value="deny">차단 (웹 검색 비활성화)</option>
            </select>
          </label>
        </div>
        <label>
          차단 명령어 패턴 (Denylist — 한 줄에 하나씩, 내장 터미널과 훅에서 강제 차단)
          <textarea
            rows={4}
            value={denyText}
            onChange={(e) => setDenyText(e.target.value)}
            onBlur={() =>
              updatePolicy({
                commandDenylist: denyText
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
      </div>

      <div className="panel-section">
        <h4>
          <Globe size={14} /> 원격 웹 · 모바일 제어 서버 (옵트인)
        </h4>
        <p>
          켜면 암호화 페어링 토큰으로 보호되는 경량 웹 UI가 열려 같은 Wi-Fi/Tailscale의 스마트폰이나 브라우저에서
          세션을 모니터링하고 지시할 수 있습니다.
        </p>
        <div className="inline">
          <select
            aria-label="원격 서버 바인딩 주소"
            value={bindHost}
            disabled={!!remoteState?.running}
            onChange={(e) => setBindHost(e.target.value as "127.0.0.1" | "0.0.0.0")}
          >
            <option value="127.0.0.1">이 PC 전용 (127.0.0.1)</option>
            <option value="0.0.0.0">같은 네트워크 · 모바일 허용 (LAN/Tailscale)</option>
          </select>
          {remoteState?.running ? (
            <>
              <button className="secondary" disabled={busy} onClick={() => void runRemote("rotate")}>
                <RefreshCw size={13} /> 토큰 재발급
              </button>
              <button className="secondary" disabled={busy} onClick={() => void runRemote("stop")}>
                서버 중지
              </button>
            </>
          ) : (
            <button className="primary" disabled={busy} onClick={() => void runRemote("start")}>
              원격 서버 시작
            </button>
          )}
        </div>
        {remoteState?.running && remoteState.url && (
          <div className="account-guide">
            <strong>원격 접속 링크 (토큰 포함 · 외부 유출 주의)</strong>
            <div className="cap-link-row">
              <code>{remoteState.url}</code>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(remoteState.url!)
                  onNotice("원격 접속 링크를 복사했습니다.")
                }}
              >
                <Copy size={13} /> 복사
              </button>
            </div>
            {(remoteState.lanUrls ?? []).map((lanUrl) => (
              <div key={lanUrl} className="cap-link-row">
                <code>{lanUrl}</code>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(lanUrl)
                    onNotice("모바일 LAN 접속 링크를 복사했습니다.")
                  }}
                >
                  <Copy size={13} /> 복사
                </button>
              </div>
            ))}
            {remoteState.mcpUrl && (
              <>
                <strong style={{ marginTop: 6 }}>역방향 MCP 허브 (OpenAI dots · Claude Duet · Grok Bot · Copilot 연동)</strong>
                <div className="cap-link-row">
                  <code>{remoteState.mcpUrl}</code>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(remoteState.mcpUrl!)
                      onNotice("역방향 MCP 허브 주소를 복사했습니다.")
                    }}
                  >
                    <Copy size={13} /> 복사
                  </button>
                </div>
              </>
            )}
            {remoteState.openaiBaseUrl && (
              <>
                <strong style={{ marginTop: 6 }}>로컬 BYOK OpenAI 호환 프록시 (OpenClaw · Twinly 두뇌 공급)</strong>
                <div className="cap-link-row">
                  <code>{remoteState.openaiBaseUrl}</code>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      void navigator.clipboard?.writeText(remoteState.openaiBaseUrl!)
                      onNotice("BYOK 프록시 주소(/v1)를 복사했습니다.")
                    }}
                  >
                    <Copy size={13} /> 복사
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="panel-section">
        <h4>
          <Bell size={14} /> 메신저 Webhook 알림 (Discord · Slack · Telegram)
        </h4>
        <ToggleSwitch
          label="메신저 알림 사용"
          description="작업 완료, AI 자동 전환, 예약 작업 결과를 메신저로 바로 받아봅니다."
          checked={whState.enabled}
          onChange={(enabled) => {
            const next = { ...whState, enabled }
            setWhState(next)
            void onSaveConfig({ ...config, webhook: next })
          }}
        />
        <div className="split">
          <label>
            플랫폼
            <select
              value={whState.platform}
              onChange={(e) => setWhState({ ...whState, platform: e.target.value as WebhookConfig["platform"] })}
            >
              <option value="discord">Discord Webhook</option>
              <option value="slack">Slack Incoming Webhook</option>
              <option value="telegram">Telegram Bot API</option>
            </select>
          </label>
          {whState.platform === "telegram" && (
            <label>
              Telegram Chat ID
              <input
                placeholder="예: 123456789"
                value={whState.chatId ?? ""}
                onChange={(e) => setWhState({ ...whState, chatId: e.target.value })}
              />
            </label>
          )}
        </div>
        <label>
          Webhook HTTPS 주소
          <input
            type="url"
            placeholder={
              whState.platform === "discord"
                ? "https://discord.com/api/webhooks/..."
                : whState.platform === "slack"
                  ? "https://hooks.slack.com/services/..."
                  : "https://api.telegram.org/bot<TOKEN>/sendMessage"
            }
            value={whState.url ?? ""}
            onChange={(e) => setWhState({ ...whState, url: e.target.value })}
          />
        </label>
        <div className="inline">
          <button
            className="secondary"
            disabled={busy || !whState.url?.trim()}
            onClick={() => {
              setBusy(true)
              setError("")
              void call("webhook_test", { ...whState, enabled: true })
                .then((res) => {
                  if (res.ok) onNotice(res.message)
                  else setError(res.message)
                })
                .catch((e) => setError(message(e)))
                .finally(() => setBusy(false))
            }}
          >
            테스트 전송
          </button>
          <span className="spacer" />
          <button
            className="primary"
            disabled={busy}
            onClick={() => void onSaveConfig({ ...config, webhook: whState }, "메신저 알림 설정을 저장했습니다.")}
          >
            알림 저장
          </button>
        </div>
      </div>
    </>
  )
}

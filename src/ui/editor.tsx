import { useEffect, useMemo, useState, type ReactNode } from "react"
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Node,
  type NodeProps,
  type Edge,
} from "@xyflow/react"
import {
  ArrowLeft,
  CheckCircle2,
  Copy,
  Download,
  FileInput,
  FileOutput,
  GitBranch,
  GitFork,
  GitMerge,
  Play,
  Plus,
  Redo2,
  Save,
  Sparkles,
  TestTube2,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react"
import {
  type Graph,
  type Kind,
  type Overview,
  type Workflow,
  type WorkflowNode,
  ports,
  kinds,
  type PortType,
} from "../shared/model.ts"
import { validate } from "../shared/graph.ts"
import { defaults } from "../shared/profiles.ts"
import { call, ErrorLine, IconButton, message } from "./common.tsx"
import { ProfileOrder } from "./settings.tsx"

const icons = {
  read: FileInput,
  write: FileOutput,
  test: TestTube2,
  parallel: GitFork,
  join: GitMerge,
  condition: GitBranch,
  agent: Sparkles,
  save: Save,
}
const inputLabels: Record<string, string> = {
  path: "상대 경로",
  text: "텍스트",
  prompt: "프롬프트",
  value: "조건",
  contains: "찾을 문자열",
}
const labels = { pass: "성공", fail: "실패", always: "항상" }
type Tile = Node<{ item: WorkflowNode; entry: boolean; selected: boolean }, "tile">
function NodeTile({ data: { item, entry, selected } }: NodeProps<Tile>) {
  const Icon = icons[item.type]
  return (
    <div className={`tile ${item.type} ${selected ? "selected" : ""}`}>
      {entry && <span className="entry">시작</span>}
      <Handle type="target" position={Position.Left} />
      <div className="tile-title">
        <i>
          <Icon size={18} />
        </i>
        <b>{ports[item.type].label}</b>
      </div>
      <code>{item.params.path ?? item.id}</code>
      {item.type === "condition" ? (
        <>
          <Handle type="source" position={Position.Right} id="pass" className="pass" style={{ top: "30%" }} />
          <Handle type="source" position={Position.Right} id="fail" className="fail" style={{ top: "70%" }} />
        </>
      ) : (
        <Handle type="source" position={Position.Right} id="always" />
      )}
    </div>
  )
}
const nodeTypes = { tile: NodeTile }
const initial = (): Workflow => ({
  id: "",
  revision: "",
  node_profiles: {},
  links: {},
  graph: {
    format: 1,
    name: "새 워크플로",
    entry: "",
    nodes: [],
    edges: [],
    layout: {},
    bindings: [],
    inputs: {},
    resources: { project: "write" },
  },
})
const newId = (kind: string) => kind + "-" + crypto.randomUUID().slice(0, 5)
const fallback = (i: number): [number, number] => [50 + (i % 4) * 250, 100 + Math.floor(i / 4) * 170]
type Edit = (change: (workflow: Workflow) => void) => void
interface Props {
  overview: Overview
  refresh: () => Promise<void>
  dirty: boolean
  setDirty: (value: boolean) => void
  run: (flow: Workflow) => void
  back: () => void
  busy: boolean
}
function inspectorValue(
  type: PortType,
  value: unknown,
  set: (v: string | boolean | number | undefined) => void,
) {
  if (type === "bool")
    return (
      <select
        value={String(value ?? "")}
        onChange={(event) => set(event.target.value ? event.target.value === "true" : undefined)}
      >
        <option value="">기본값 없음</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    )
  if (type === "int")
    return (
      <input
        type="number"
        value={String(value ?? "")}
        onChange={(e) => set(e.target.value ? Number(e.target.value) : undefined)}
      />
    )
  return <input value={String(value ?? "")} onChange={(e) => set(e.target.value)} />
}
function NodeInspector({
  flow,
  node,
  edit,
  duplicate,
  remove,
}: {
  flow: Workflow
  node: WorkflowNode
  edit: Edit
  duplicate: () => void
  remove: () => void
}) {
  const { graph } = flow
  const { id, type } = node
  const update = (fn: (n: WorkflowNode) => void) => edit((d) => fn(d.graph.nodes.find((n) => n.id === id)!))
  const next = graph.edges.filter((e) => e.from === id)
  const override =
    flow.node_profiles?.[id] ?? (node.profile ? { ...defaults, order: [node.profile] } : undefined)
  return (
    <>
      <header>
        <b>{ports[type].label}</b>
        <div className="spacer" />
        <IconButton icon={Copy} title="노드 복제" click={duplicate} />
        <IconButton icon={Trash2} title="노드 삭제" click={remove} />
      </header>
      <code>{id}</code>
      <label className="inline">
        <input
          type="radio"
          checked={graph.entry === id}
          onChange={() =>
            edit((d) => {
              d.graph.entry = id
            })
          }
        />
        시작 노드
      </label>
      {["read", "write", "save"].includes(type) && (
        <label>
          작업 폴더 별칭
          <select
            value={node.resource ?? ""}
            onChange={(e) =>
              update((n) => {
                n.resource = e.target.value
              })
            }
          >
            <option value="" disabled>
              별칭 선택
            </option>
            {Object.keys(graph.resources).map((alias) => (
              <option key={alias}>{alias}</option>
            ))}
          </select>
        </label>
      )}
      {Object.entries(ports[type].inputs).map(([port, format]) => {
        const binding = graph.bindings.find((b) => b.to === id && b.in === port)
        const choices: ReactNode[] = []
        for (const [name, input] of Object.entries(graph.inputs)) {
          if (input.type === format)
            choices.push(
              <option key={"$input." + name} value={"$input." + name}>
                입력 · {name}
              </option>,
            )
        }
        for (const source of graph.nodes) {
          if (source.id === id) continue
          for (const [out, outType] of Object.entries(ports[source.type].outputs)) {
            if (outType === format)
              choices.push(<option key={source.id + "." + out}>{source.id + "." + out}</option>)
          }
        }
        const set = (value: string | boolean | number | undefined) =>
          update((n) => {
            if (value === undefined || (value === "" && (binding || port === "path"))) delete n.params[port]
            else n.params[port] = value
          })
        return (
          <div className="input-port" key={port}>
            <label>
              {inputLabels[port]} · {format}
              <select
                value={binding ? binding.from + "." + binding.out : ""}
                onChange={(e) =>
                  edit((d) => {
                    d.graph.bindings = d.graph.bindings.filter((b) => b.to !== id || b.in !== port)
                    const [from, out] = e.target.value.split(".")
                    if (from) d.graph.bindings.push({ from, out, to: id, in: port })
                  })
                }
              >
                <option value="">직접 입력</option>
                {choices}
              </select>
            </label>
            {binding && <small>건너뛸 때 사용할 기본값 (선택)</small>}
            {port === "text" || port === "prompt" ? (
              <textarea
                rows={3}
                value={String(node.params[port] ?? "")}
                onChange={(e) => set(e.target.value)}
              />
            ) : (
              inspectorValue(format, node.params[port], set)
            )}
          </div>
        )
      })}
      {type === "agent" && (
        <>
          <label>
            위임할 하위 노드
            <select
              value={node.delegate || ""}
              onChange={(e) =>
                update((n) => {
                  if (e.target.value) n.delegate = e.target.value
                  else delete n.delegate
                })
              }
            >
              <option value="">위임 안 함</option>
              {graph.nodes
                .filter((n) => n.id !== id && n.type === "agent")
                .map((n) => (
                  <option key={n.id}>{n.id}</option>
                ))}
            </select>
          </label>
          <label className="inline">
            <input
              type="checkbox"
              checked={!!override}
              onChange={(e) =>
                edit((d) => {
                  delete d.graph.nodes.find((n) => n.id === id)!.profile
                  d.node_profiles ??= {}
                  if (e.target.checked) d.node_profiles[id] = structuredClone(defaults)
                  else delete d.node_profiles[id]
                })
              }
            />
            노드별 프로필 지정
          </label>
          {override && (
            <ProfileOrder
              settings={override}
              onChange={(settings) =>
                edit((d) => {
                  delete d.graph.nodes.find((n) => n.id === id)!.profile
                  d.node_profiles ??= {}
                  d.node_profiles[id] = settings
                })
              }
            />
          )}
        </>
      )}
      <h4>다음 실행</h4>
      {next.map((edge) => (
        <div className="inline" key={graph.edges.indexOf(edge)}>
          {type === "condition" && (
            <select
              aria-label="분기"
              value={edge.when}
              onChange={(e) =>
                edit((d) => {
                  d.graph.edges[graph.edges.indexOf(edge)].when = e.target.value as "pass" | "fail"
                })
              }
            >
              <option value="pass">성공</option>
              <option value="fail">실패</option>
            </select>
          )}
          <span>{edge.to}</span>
          <IconButton
            icon={X}
            title="연결 제거"
            click={() =>
              edit((d) => {
                d.graph.edges.splice(graph.edges.indexOf(edge), 1)
              })
            }
          />
        </div>
      ))}
      <select
        aria-label="다음 실행 추가"
        value=""
        onChange={(e) =>
          edit((d) => {
            d.graph.edges.push({
              from: id,
              to: e.target.value,
              when: type === "condition" ? (next.some((v) => v.when === "pass") ? "fail" : "pass") : "always",
            })
          })
        }
      >
        <option value="" disabled>
          + 실행 연결
        </option>
        {graph.nodes
          .filter((n) => n.id !== id)
          .map((n) => (
            <option key={n.id}>{n.id}</option>
          ))}
      </select>
    </>
  )
}

function GraphInspector({ flow, overview, edit }: { flow: Workflow; overview: Overview; edit: Edit }) {
  const [alias, setAlias] = useState("")
  const [input, setInput] = useState("")
  const valid = (id: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(id) && !(id in Object.prototype)
  return (
    <>
      <label>
        워크플로 이름
        <input
          value={flow.graph.name}
          maxLength={100}
          onChange={(e) =>
            edit((d) => {
              d.graph.name = e.target.value
            })
          }
        />
      </label>
      <h4>승인한 폴더 연결</h4>
      {Object.entries(flow.graph.resources).map(([name, access]) => (
        <div className="input-port" key={name}>
          <div className="inline">
            <strong>{name}</strong>
            <select
              aria-label="폴더 권한"
              value={access}
              onChange={(e) =>
                edit((d) => {
                  d.graph.resources[name] = e.target.value as "read" | "write"
                })
              }
            >
              <option value="read">읽기</option>
              <option value="write">읽기 및 쓰기</option>
            </select>
            <IconButton
              icon={Trash2}
              title="별칭 삭제"
              click={() =>
                edit((d) => {
                  delete d.graph.resources[name]
                  delete d.links[name]
                })
              }
            />
          </div>
          <select
            aria-label={name + " 연결 폴더"}
            value={flow.links[name] || ""}
            onChange={(e) =>
              edit((d) => {
                if (e.target.value) d.links[name] = e.target.value
                else delete d.links[name]
              })
            }
          >
            <option value="">폴더 선택</option>
            {overview.resources.map((r) => (
              <option key={r.id} value={r.id} disabled={!r.write && access === "write"}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
      ))}
      <div className="inline">
        <input placeholder="폴더 별칭" value={alias} onChange={(e) => setAlias(e.target.value)} />
        <IconButton
          icon={Plus}
          title="폴더 별칭 추가"
          disabled={!valid(alias) || alias in flow.graph.resources}
          click={() => {
            edit((d) => {
              d.graph.resources[alias] = "read"
            })
            setAlias("")
          }}
        />
      </div>
      <h4>워크플로 입력</h4>
      {Object.entries(flow.graph.inputs).map(([name, spec]) => (
        <div className="input-port" key={name}>
          <div className="inline">
            <strong>{name}</strong>
            <select
              value={spec.type}
              onChange={(e) =>
                edit((d) => {
                  d.graph.inputs[name] = { type: e.target.value as PortType }
                })
              }
            >
              <option>text</option>
              <option>int</option>
              <option>bool</option>
            </select>
            <IconButton
              icon={Trash2}
              title="입력 삭제"
              click={() =>
                edit((d) => {
                  delete d.graph.inputs[name]
                })
              }
            />
          </div>
          <small>기본값</small>
          {inspectorValue(spec.type, spec.default, (v) =>
            edit((d) => {
              if (v === undefined) delete d.graph.inputs[name].default
              else d.graph.inputs[name].default = v
            }),
          )}
        </div>
      ))}
      <div className="inline">
        <input placeholder="입력 이름" value={input} onChange={(e) => setInput(e.target.value)} />
        <IconButton
          icon={Plus}
          title="입력 추가"
          disabled={!valid(input) || input in flow.graph.inputs}
          click={() => {
            edit((d) => {
              d.graph.inputs[input] = { type: "text" }
            })
            setInput("")
          }}
        />
      </div>
    </>
  )
}

function Canvas({ overview, refresh, dirty, setDirty, run, back, busy }: Props) {
  const [flow, setFlow] = useState(initial)
  const [selected, select] = useState("")
  const [undo, setUndo] = useState<Workflow[]>([])
  const [redo, setRedo] = useState<Workflow[]>([])
  const [positions, setPositions] = useState<Graph["layout"]>({})
  const [status, setStatus] = useState("")
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const [showData, setShowData] = useState(false)
  const { fitView } = useReactFlow()
  const { graph } = flow
  const node = graph.nodes.find((n) => n.id === selected)
  const report = (e: unknown) => {
    setError(message(e))
    setStatus("")
  }
  const fit = () => requestAnimationFrame(() => void fitView({ padding: 0.13, maxZoom: 1.1, duration: 200 }))
  function reset(next: Workflow, modified = false) {
    setFlow(next)
    select("")
    setUndo([])
    setRedo([])
    setError("")
    setStatus("")
    setDirty(modified)
    fit()
  }
  function canReplace() {
    return !dirty || confirm("저장하지 않은 워크플로 변경을 버릴까요?")
  }
  function load(id: string) {
    if (canReplace())
      void call("workflow", id)
        .then((doc) => reset(doc))
        .catch(report)
  }
  useEffect(() => {
    if (overview.workflows.length) load(overview.workflows[0].id)
  }, [])
  function changed(next: Workflow) {
    setFlow(next)
    setDirty(true)
    setError("")
    setStatus("")
  }
  const edit: Edit = (change) => {
    const next = structuredClone(flow)
    change(next)
    setUndo([...undo.slice(-59), flow])
    setRedo([])
    changed(next)
  }
  function travel(forward: boolean) {
    const from = forward ? redo : undo
    const snapshot = from.at(-1)
    if (!snapshot) return
    setRedo(forward ? redo.slice(0, -1) : [...redo, flow])
    setUndo(forward ? [...undo, flow] : undo.slice(0, -1))
    changed(snapshot)
  }
  function add(type: Kind, original?: WorkflowNode) {
    const id = newId(type)
    edit((d) => {
      const g = d.graph
      const n: WorkflowNode = original ? { ...original, id } : { id, type, params: {} }
      delete n.delegate
      if (original && d.node_profiles?.[original.id])
        d.node_profiles[id] = structuredClone(d.node_profiles[original.id])
      if (!original && ["read", "save", "write"].includes(type)) n.resource = Object.keys(g.resources)[0]
      const [x, y] = (original && g.layout[original.id]) || fallback(g.nodes.length)
      g.layout[id] = original ? [x + 32, y + 112] : [x, y]
      if (!g.entry) g.entry = id
      g.nodes.push(n)
    })
    select(id)
    fit()
  }
  function remove() {
    edit((d) => {
      const g = d.graph
      g.nodes = g.nodes.filter((n) => n.id !== selected)
      for (const n of g.nodes) if (n.delegate === selected) delete n.delegate
      g.edges = g.edges.filter((e) => e.to !== selected && e.from !== selected)
      g.bindings = g.bindings.filter((b) => b.to !== selected && b.from !== selected)
      delete g.layout[selected]
      if (d.node_profiles) delete d.node_profiles[selected]
      if (g.entry === selected) g.entry = g.nodes[0]?.id ?? ""
    })
    select("")
  }
  function connect(link: Connection) {
    edit((d) =>
      d.graph.edges.push({
        from: link.source,
        to: link.target,
        when: (link.sourceHandle || "always") as Graph["edges"][number]["when"],
      }),
    )
  }
  function verify() {
    try {
      validate(graph)
      for (const [alias, access] of Object.entries(graph.resources)) {
        const folder = overview.resources.find((r) => r.id === flow.links[alias])
        if (!folder || (access === "write" && !folder.write))
          throw new Error(alias + "의 폴더 연결 및 권한을 확인하세요.")
      }
      setError("")
      setStatus("검증 완료")
      return true
    } catch (e) {
      report(e)
      return false
    }
  }
  async function save(execute = false) {
    if (saving || !verify()) return
    setSaving(true)
    try {
      const result = await call("save_workflow", graph, flow.links, flow.id || null, flow.node_profiles || {})
      setFlow(result)
      setDirty(false)
      setStatus("저장 완료")
      setUndo([])
      setRedo([])
      await refresh()
      if (execute) run(result)
    } catch (e) {
      report(e)
    } finally {
      setSaving(false)
    }
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      const target = event.target as HTMLElement
      if (
        document.querySelector("dialog[open]") ||
        target.closest("[hidden]") ||
        !document.querySelector(".editor-page:not([hidden])")
      )
        return
      if (event.ctrlKey && event.key === "s") {
        event.preventDefault()
        void save()
        return
      }
      if (target.matches("textarea,input,select")) return
      if (event.ctrlKey && ["z", "y"].includes(event.key.toLowerCase())) {
        event.preventDefault()
        travel(event.shiftKey || event.key === "y")
      }
      if (node && event.key === "Delete") remove()
      if (node && event.ctrlKey && event.key === "d") {
        event.preventDefault()
        add(node.type, node)
      }
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  })
  const nodes: Tile[] = useMemo(
    () =>
      graph.nodes.map((item, index) => {
        const [x, y] = positions[item.id] ?? graph.layout[item.id] ?? fallback(index)
        return {
          id: item.id,
          type: "tile",
          width: 193,
          height: 89,
          position: { x, y },
          data: { item, entry: item.id === graph.entry, selected: selected === item.id },
        }
      }),
    [graph, positions, selected],
  )
  const edges: Edge[] = graph.edges.map(({ from: source, to: target, when }, i) => {
    const stroke = when === "pass" ? "#229b72" : when === "fail" ? "#d96b57" : "#96958c"
    return {
      id: "edge" + i,
      source,
      target,
      sourceHandle: when,
      style: { stroke, strokeWidth: 2 },
      markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
      label: when === "always" ? "" : labels[when],
    }
  })
  if (showData)
    graph.bindings.forEach((b, i) => {
      if (b.from === "$input") return
      const conditional = graph.nodes.some((item) => item.id === b.from && item.type === "condition")
      edges.push({
        id: "bind" + i,
        source: b.from,
        target: b.to,
        sourceHandle: conditional ? "pass" : "always",
        type: "straight",
        style: { stroke: "#5383ca", strokeDasharray: "5 4", strokeWidth: 1.6 },
        label: b.out + " → " + b.in,
        labelStyle: { fontSize: 11, fill: "#4269a6" },
        labelBgPadding: [4, 2],
      })
    })
  for (const item of graph.nodes)
    if (item.delegate)
      edges.push({
        id: "delegate" + item.id,
        source: item.id,
        target: item.delegate,
        sourceHandle: "always",
        style: { stroke: "#ef883e", strokeDasharray: "4 4" },
        label: "위임",
      })
  return (
    <div className="workflow-editor">
      <div className="workflow-bar">
        <IconButton title="세션으로" icon={ArrowLeft} click={back} />
        <select aria-label="저장한 워크플로" value={flow.id} onChange={(e) => load(e.target.value)}>
          {!flow.id && <option value="">{graph.name}</option>}
          {overview.workflows.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        {dirty && <i className="unsaved" title="저장되지 않은 변경" />}
        <IconButton
          title="새 워크플로"
          icon={Plus}
          click={() => {
            if (canReplace()) reset(initial())
          }}
        />
        <IconButton
          title="워크플로 복제"
          icon={Copy}
          click={() => {
            const copy = structuredClone(flow)
            copy.id = ""
            copy.graph.name = copy.graph.name.slice(0, 94) + " 복사본"
            reset(copy, true)
          }}
        />
        <IconButton
          title="JSON 가져오기"
          icon={Upload}
          click={() => {
            if (canReplace())
              void call("import_graph")
                .then((graph) => {
                  if (graph) reset({ ...initial(), graph }, true)
                })
                .catch(report)
          }}
        />
        <IconButton
          title="JSON 내보내기"
          icon={Download}
          click={() =>
            void call("export_graph", graph)
              .then((saved) => {
                if (saved) setStatus("내보내기 완료")
              })
              .catch(report)
          }
        />
        <IconButton title="실행 취소" icon={Undo2} disabled={!undo.length} click={() => travel(false)} />
        <IconButton title="다시 실행" icon={Redo2} disabled={!redo.length} click={() => travel(true)} />
        <div className="spacer" />
        <IconButton title="검증" icon={CheckCircle2} click={verify} />
        <button className="secondary" disabled={saving} onClick={() => save()}>
          저장
        </button>
        <button className="primary" disabled={saving || busy} onClick={() => save(true)}>
          <Play />
          실행
        </button>
      </div>
      <div className="work-area">
        <div className="board">
          <div className="palette">
            {kinds.map((kind) => {
              const Icon = icons[kind]
              return (
                <button key={kind} title={ports[kind].label + " 추가"} onClick={() => add(kind)}>
                  <Icon />
                  {ports[kind].label}
                </button>
              )
            })}
          </div>
          <div className="flow-viewport">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onConnect={connect}
              minZoom={0.2}
              deleteKeyCode={null}
              onPaneClick={() => select("")}
              onNodeClick={(_, n) => select(n.id)}
              onNodesChange={(changes) => {
                if (!changes.some((change) => change.type === "position")) return
                setPositions((old) => {
                  const next = { ...old }
                  for (const change of changes)
                    if (change.type === "position" && change.position)
                      next[change.id] = [change.position.x, change.position.y]
                  return next
                })
              }}
              onNodeDragStop={(_, n) => {
                edit((d) => {
                  d.graph.layout[n.id] = [
                    Math.max(0, Math.round(n.position.x)),
                    Math.max(0, Math.round(n.position.y)),
                  ]
                })
                setPositions({})
                select(n.id)
              }}
              fitView
            >
              <Background gap={20} size={1.2} color="#d5d6cf" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
          <div className="canvas-footer">
            <label className="inline">
              <input type="checkbox" checked={showData} onChange={(e) => setShowData(e.target.checked)} />
              데이터 바인딩 표시
            </label>
            <span className="spacer" />
            <ErrorLine text={error} />
            {!error && <span>{status || "포트를 끌어 실행 순서를 연결하세요."}</span>}
          </div>
        </div>
        <aside className="inspector">
          <div className="inspector-tabs">
            <button className={node ? "" : "selected"} onClick={() => select("")}>
              워크플로
            </button>
            <button className={node ? "selected" : ""} disabled={!node}>
              노드 설정
            </button>
          </div>
          {node ? (
            <NodeInspector
              flow={flow}
              node={node}
              edit={edit}
              duplicate={() => add(node.type, node)}
              remove={remove}
            />
          ) : (
            <GraphInspector flow={flow} overview={overview} edit={edit} />
          )}
        </aside>
      </div>
    </div>
  )
}

export function Editor(props: Props) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  )
}

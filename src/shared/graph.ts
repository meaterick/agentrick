import { z } from "zod"
import { kinds, ports, type Graph, type Link, type Values } from "./model.ts"
import { defaults, verifyProfiles } from "./profiles.ts"
import { check, clean, relativePath } from "./safety.ts"

const id = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((name) => !(name in Object.prototype))
const value = z.union([z.string(), z.boolean(), z.int()])
const coordinate = z.number().min(0).max(20000)
const schema = z.strictObject({
  format: z.literal(1),
  name: z.string().trim().min(1).max(100),
  entry: id,
  nodes: z
    .array(
      z.strictObject({
        id,
        type: z.enum(kinds),
        params: z.record(id, value),
        resource: id.optional(),
        delegate: id.optional(),
        profile: id.optional(),
      }),
    )
    .min(1)
    .max(100),
  layout: z.record(id, z.tuple([coordinate, coordinate])),
  resources: z.record(id, z.enum(["read", "write"])),
  inputs: z.record(id, z.strictObject({ type: z.enum(["text", "bool", "int"]), default: value.optional() })),
  edges: z.array(z.strictObject({ from: id, to: id, when: z.enum(["always", "pass", "fail"]) })).max(400),
  bindings: z
    .array(z.strictObject({ from: z.union([id, z.literal("$input")]), to: id, in: id, out: id }))
    .max(400),
})
const types = { text: "string", bool: "boolean", int: "number" }

function portable(value: unknown) {
  if (typeof value === "string") {
    clean(value)
    check(
      !/(?:^|[\s"'(=])(?:[a-z]:[\\/]|[\\/]{2}|\/[^\s/])/i.test(value),
      "JSON에는 절대 경로 대신 폴더 별칭을 사용하세요.",
    )
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      check(!["__proto__", "prototype", "constructor"].includes(key), "잘못된 JSON 속성입니다.")
      portable(key)
      portable(item)
    }
  }
}

export function parseGraph(text: string) {
  check(new TextEncoder().encode(text).length <= 1048576, "JSON 파일은 최대 1 MiB입니다.")
  const graph: unknown = JSON.parse(text)
  // Native JSON.parse accepts duplicate keys. Inspect just the object keys after syntax validation.
  const stack: Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === "{") stack.push(new Set())
    if (token === "}") stack.pop()
    if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1))
      const keys = stack.at(-1)!
      check(!keys.has(key), "중복된 JSON 속성입니다.")
      keys.add(key)
    }
  }
  return validate(graph).graph
}

export function inputsFor(graph: Graph, values: Values) {
  check(
    values &&
      typeof values === "object" &&
      !Array.isArray(values) &&
      Object.keys(values).every((key) => Object.hasOwn(graph.inputs, key)),
    "정의되지 않은 입력이 있습니다.",
  )
  const resolved: Values = {}
  for (const [name, spec] of Object.entries(graph.inputs)) {
    const input = Object.hasOwn(values, name) ? values[name] : spec.default
    check(
      input !== undefined &&
        typeof input === types[spec.type] &&
        (spec.type !== "int" || Number.isSafeInteger(input)),
      `${name} 입력은 ${spec.type} 형식이어야 합니다.`,
    )
    resolved[name] = typeof input === "string" ? clean(input) : input
  }
  for (const binding of graph.bindings) {
    if (binding.from === "$input" && binding.in === "path") relativePath(String(resolved[binding.out]))
  }
  return resolved
}

// A reduced ordered decision diagram lets us check conditional availability
// without enumerating every combination of pass/fail branches.
function routes(order: string[], incoming: Record<string, Link[]>) {
  const decisions: { rank: number; no: number; yes: number }[] = []
  const unique = new Map<string, number>()
  const cache = new Map<string, number>()
  const rank = (id: number) => decisions[id - 2]?.rank ?? Infinity
  function decision(at: number, no: number, yes: number) {
    if (no === yes) return no
    const key = [at, no, yes].join()
    if (!unique.has(key)) {
      check(unique.size < 50000, "분기 조합이 너무 많습니다.")
      unique.set(key, decisions.push({ rank: at, no, yes }) + 1)
    }
    return unique.get(key)!
  }
  function combine(a: number, b: number, op: "or" | "and" | "except"): number {
    if (a < 2 && b < 2) {
      if (op === "except") return a && !b ? 1 : 0
      return op === "or" ? a || b : a && b
    }
    const key = [a, op, b].join()
    if (cache.has(key)) return cache.get(key)!
    const at = Math.min(rank(a), rank(b))
    const branch = (v: number, dir: "no" | "yes") => (at === rank(v) ? decisions[v - 2][dir] : v)
    const result = decision(
      at,
      combine(branch(a, "no"), branch(b, "no"), op),
      combine(branch(a, "yes"), branch(b, "yes"), op),
    )
    cache.set(key, result)
    return result
  }
  const active: Record<string, number> = {}
  for (const key of order) {
    active[key] = incoming[key].length ? 0 : 1
    for (const { from, when } of incoming[key]) {
      let route = active[from]
      if (when !== "always") {
        const condition = decision(order.indexOf(from), Number(when === "fail"), Number(when === "pass"))
        route = combine(route, condition, "and")
      }
      active[key] = combine(active[key], route, "or")
    }
  }
  return (target: string, source: string) => combine(active[target], active[source], "except") === 0
}

export function validate(input: unknown) {
  const json = JSON.stringify(input)
  check(json && new TextEncoder().encode(json).length <= 1048576, "그래프 크기를 확인하세요.")
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`${issue.path.join(".") || "워크플로"} 형식을 확인하세요. ${issue.message}`)
  }
  portable(input)
  const graph: Graph = parsed.data
  const { nodes, entry, resources, layout, edges, bindings, inputs } = graph
  const byId = Object.fromEntries(nodes.map((node) => [node.id, node]))
  const delegates: Record<string, string> = {}
  const incoming: Record<string, Link[]> = {}
  const outgoing: Record<string, Link[]> = {}
  check(Object.keys(byId).length === nodes.length, "중복된 노드 ID가 있습니다.")
  check(
    Object.keys(inputs).length <= 100 && Object.keys(resources).length <= 100,
    "최대 100개까지 선언할 수 있습니다.",
  )
  for (const [name, spec] of Object.entries(inputs)) {
    check(spec.default === undefined || typeof spec.default === types[spec.type], `${name} 기본값 타입 오류`)
  }
  for (const key of Object.keys(layout)) check(byId[key], `${key}에 대한 좌표가 잘못되었습니다.`)
  for (const node of nodes) {
    const { id, type, params, resource, delegate, profile } = node
    incoming[id] = []
    outgoing[id] = []
    for (const [name, value] of Object.entries(params)) {
      const port = ports[type].inputs[name]
      check(port && typeof value === types[port], `${id}.${name} 입력 타입 오류`)
      if (name === "path") relativePath(String(value))
    }
    if (["read", "write", "save"].includes(type)) {
      check(
        resource && resources[resource] && (type === "read" || resources[resource] === "write"),
        `${id} 폴더 권한을 확인하세요.`,
      )
    } else check(!resource, `${id} 노드는 폴더 별칭을 받지 않습니다.`)
    check(type === "agent" || !(delegate || profile), "에이전트에서만 위임과 프로필을 지정할 수 있습니다.")
    if (profile) verifyProfiles({ ...defaults, order: [profile] })
    if (delegate) {
      check(
        delegate !== id &&
          !delegates[delegate] &&
          byId[delegate]?.type === "agent" &&
          !byId[delegate].delegate,
        `${id}의 위임 대상은 전용 하위 에이전트여야 합니다.`,
      )
      delegates[delegate] = id
    }
  }
  check(byId[entry] && !delegates[entry], "시작 노드를 선택하세요.")
  for (const link of edges) {
    const { from, to, when } = link
    check(
      byId[from] && byId[to] && !delegates[from] && !delegates[to] && to !== entry,
      `${from} → ${to} 실행 연결을 확인하세요.`,
    )
    check(
      (byId[from].type === "condition") === (when !== "always") &&
        !outgoing[from].some((edge) => edge.to === to && edge.when === when),
      "잘못되거나 중복된 분기입니다.",
    )
    incoming[to].push(link)
    outgoing[from].push(link)
  }
  const remaining: Record<string, number> = {}
  const parents: Record<string, Set<string>> = {}
  for (const { id, type } of nodes) {
    if (delegates[id]) continue
    remaining[id] = incoming[id].length
    parents[id] = new Set()
    const next = outgoing[id]
    if (type === "condition")
      check(new Set(next.map((link) => link.when)).size === 2, `${id}의 성공·실패 분기를 모두 연결하세요.`)
    if (type === "parallel") check(next.length >= 2, "병렬 작업을 두 개 이상 연결하세요.")
    if (type === "join")
      check(new Set(incoming[id].map((link) => link.from)).size >= 2, "합류할 작업을 두 개 이상 연결하세요.")
    check(next.length || type === "save", `${id} 경로는 결과 저장 노드로 끝나야 합니다.`)
  }
  const order = Object.keys(remaining).filter((id) => !remaining[id])
  for (const id of order) {
    for (const { to } of outgoing[id]) {
      parents[to].add(id)
      for (const ancestor of parents[id]) parents[to].add(ancestor)
      if (--remaining[to] === 0) order.push(to)
    }
  }
  check(order.length === Object.keys(remaining).length, "실행 연결에 순환이 있습니다.")
  check(
    order.every((id) => id === entry || parents[id].has(entry)),
    "시작점에서 도달할 수 없는 노드가 있습니다.",
  )
  const available = routes(order, incoming)
  const bound = new Set<string>()
  for (const { from, out, to, in: name } of bindings) {
    const target = delegates[to] || to
    const key = `${to}.${name}`
    check(byId[to] && !bound.has(key), `${key} 중복 또는 잘못된 바인딩`)
    let output = inputs[out]?.type
    if (from !== "$input") {
      check(from === delegates[to] || parents[target].has(from), `${key}에 선행 노드의 출력을 연결하세요.`)
      output = ports[byId[from].type].outputs[out]
      check(
        name in byId[to].params || available(target, from),
        `${key}의 원본이 건너뛰어질 수 있습니다. 기본값을 지정하세요.`,
      )
    }
    check(output && ports[byId[to].type].inputs[name] === output, `${key} 연결 타입이 일치하지 않습니다.`)
    bound.add(key)
  }
  for (const { id, type, params } of nodes) {
    for (const name of Object.keys(ports[type].inputs)) {
      check(
        Object.hasOwn(params, name) || bound.has(`${id}.${name}`),
        `${id}.${name} 필수 입력이 비었습니다.`,
      )
    }
  }
  return { graph, byId, incoming, delegates, order }
}

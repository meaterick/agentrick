import json
import re
from collections import defaultdict, deque
from functools import cache

from .files import clean_text, parts

PORTS = {
    "read": ({"path": "text"}, {"text": "text"}),
    "write": ({"path": "text", "text": "text"}, {"path": "text", "text": "text"}),
    "test": ({"text": "text", "contains": "text"}, {"passed": "bool", "summary": "text"}),
    "condition": ({"value": "bool"}, {"passed": "bool"}),
    "parallel": ({}, {"done": "bool"}),
    "join": ({}, {"done": "bool"}),
    "agent": ({"prompt": "text"}, {"text": "text"}),
    "save": ({"path": "text", "text": "text"}, {"path": "text", "text": "text"}),
}
PERMISSION = {"read": "read", "write": "write", "save": "write"}
TYPES = {"text": str, "bool": bool, "int": int}
ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
ABSOLUTE = re.compile(r"(?i)(?:^|[\s\x22\x27(=])(?:[a-z]:[\\/]|[\\/]{2}|/[\w.~])")


def typed(value, name):
    return name in TYPES and type(value) is TYPES[name]


def portable(value):
    if isinstance(value, str):
        clean_text(value)
        if ABSOLUTE.search(value):
            raise ValueError("Use relative paths and resource aliases in workflow JSON")
    elif isinstance(value, list):
        for item in value:
            portable(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            portable(key)
            portable(item)


def decode(text):
    if not isinstance(text, str) or len(text.encode("utf-8")) > 1024 * 1024:
        raise ValueError("Workflow JSON is limited to 1 MiB")

    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError(f"Duplicate JSON field: {key}")
            result[key] = value
        return result

    def invalid(value):
        raise ValueError(f"Invalid JSON constant: {value}")

    return json.loads(text, object_pairs_hook=pairs, parse_constant=invalid)


def fields(obj, required, optional=()):
    if not isinstance(obj, dict) or set(required) - obj.keys() or obj.keys() - set(required) - set(optional):
        raise ValueError(f"Expected fields: {', '.join(required)}")
    return obj


def identifier(value):
    if not isinstance(value, str) or ID.fullmatch(value) is None:
        raise ValueError("IDs may use only letters, numbers, underscores and hyphens")
    return value


def check_binding_availability(order, incoming, entry, nodes, children, bindings):
    # Model each condition as an independent Boolean choice. A non-fallback binding
    # is valid only when every active route to its target also activates the source.
    decisions = []
    unique = {}
    ranks = {key: rank for rank, key in enumerate(order)}

    def decision(rank, fail, passed):
        if fail == passed:
            return fail
        value = (rank, fail, passed)
        if value not in unique:
            if len(decisions) >= 50000:
                raise ValueError("Branch combinations exceed validation limits")
            unique[value] = len(decisions) + 2
            decisions.append(value)
        return unique[value]

    def rank(value):
        return decisions[value - 2][0] if value >= 2 else len(order)

    def split(value, at):
        if rank(value) == at and value >= 2:
            return decisions[value - 2][1:]
        return value, value

    @cache
    def either(left, right):
        if left == 1 or right == 1:
            return 1
        if left == 0 or left == right:
            return right
        if right == 0:
            return left
        at = min(rank(left), rank(right))
        lf, lp = split(left, at)
        rf, rp = split(right, at)
        return decision(at, either(lf, rf), either(lp, rp))

    @cache
    def on_branch(value, at, passed):
        if value <= 1:
            return decision(at, 0 if passed else value, value if passed else 0)
        root, fail, succeeds = decisions[value - 2]
        return decision(root, on_branch(fail, at, passed), on_branch(succeeds, at, passed))

    @cache
    def implies(left, right):
        if left == right or left == 0 or right == 1:
            return True
        if left == 1 or right == 0:
            return False
        at = min(rank(left), rank(right))
        lf, lp = split(left, at)
        rf, rp = split(right, at)
        return implies(lf, rf) and implies(lp, rp)

    active = {entry: 1}
    for key in order:
        reachable = int(key == entry)
        for edge in incoming[key]:
            source = edge["from"]
            when = edge["when"]
            path = active[source] if when == "always" else on_branch(active[source], ranks[source], when == "pass")
            reachable = either(reachable, path)
        active[key] = reachable

    for bind in bindings:
        source, target, port = bind["from"], bind["to"], bind["in"]
        if source != "$input" and port not in nodes[target]["params"]:
            if not implies(active[children.get(target, target)], active[source]):
                raise ValueError(f"{target}.{port}: source may be skipped; provide a literal fallback")


def validate(graph):
    fields(graph, ("format", "name", "entry", "nodes", "layout", "edges", "bindings", "inputs", "resources"))
    portable(graph)
    if type(graph["format"]) is not int or graph["format"] != 1:
        raise ValueError("Unsupported workflow format")
    if not isinstance(graph["name"], str) or not graph["name"].strip() or len(graph["name"]) > 100:
        raise ValueError("Enter a workflow name")
    resources = graph["resources"]
    declarations = graph["inputs"]
    for obj in (resources, declarations, graph["layout"]):
        if not isinstance(obj, dict) or len(obj) > 100:
            raise ValueError("Expected an object with at most 100 entries")
    for alias, permission in resources.items():
        identifier(alias)
        if permission not in ("read", "write"):
            raise ValueError(f"{alias}: select read or write permission")
    for name, spec in declarations.items():
        identifier(name)
        fields(spec, ("type",), ("default",))
        if spec["type"] not in ("text", "bool", "int"):
            raise ValueError(f"{name}: invalid input type")
        if "default" in spec and not typed(spec["default"], spec["type"]):
            raise ValueError(f"{name}: invalid default type")

    raw_nodes = graph["nodes"]
    if not isinstance(raw_nodes, list) or not 1 <= len(raw_nodes) <= 100:
        raise ValueError("A workflow needs 1–100 nodes")
    nodes = {}
    children = {}
    for node in raw_nodes:
        fields(node, ("id", "type", "params"), ("resource", "delegate", "profile"))
        key = identifier(node["id"])
        kind = node["type"]
        if key in nodes or not isinstance(kind, str) or kind not in PORTS:
            raise ValueError(f"{key}: duplicate ID or unsupported node type")
        nodes[key] = node
        inputs = PORTS[kind][0]
        params = fields(node["params"], (), inputs)
        for port, value in params.items():
            if not typed(value, inputs[port]):
                raise ValueError(f"{key}.{port}: expected {inputs[port]}")
        if "path" in params:
            parts(params["path"])
        if kind in PERMISSION:
            resource = identifier(node.get("resource"))
            if resource not in resources or (PERMISSION[kind] == "write" and resources[resource] != "write"):
                raise ValueError(f"{key}: resource permission mismatch")
        elif "resource" in node:
            raise ValueError(f"{key}: this node has no folder input")
        if kind != "agent" and ({"delegate", "profile"} & node.keys()):
            raise ValueError(f"{key}: only agents can select profiles or delegate")
        if "delegate" in node:
            child = identifier(node["delegate"])
            if child in children or child == key:
                raise ValueError(f"{key}: delegations require a dedicated child")
            children[child] = key
        if "profile" in node:
            identifier(node["profile"])

    for child, parent in children.items():
        if (child not in nodes or nodes[child]["type"] != "agent"
                or parent in children):
            raise ValueError(f"{parent}: delegate to a dedicated agent node")
    entry = identifier(graph["entry"])
    if entry not in nodes or entry in children:
        raise ValueError("Choose a control-flow entry node")
    for key, position in graph["layout"].items():
        if (key not in nodes or not isinstance(position, list) or len(position) != 2
                or any(type(value) not in (int, float) or not 0 <= value <= 20000 for value in position)):
            raise ValueError(f"{key}: invalid canvas position")

    outgoing = defaultdict(list)
    incoming = defaultdict(list)
    seen = set()
    edges = graph["edges"]
    if not isinstance(edges, list) or len(edges) > 400:
        raise ValueError("Invalid execution links")
    for edge in edges:
        fields(edge, ("from", "to", "when"))
        source, target = identifier(edge["from"]), identifier(edge["to"])
        if (source not in nodes or target not in nodes or target == entry
                or source in children or target in children):
            raise ValueError(f"{source} → {target}: invalid execution link")
        allowed = ("pass", "fail") if nodes[source]["type"] == "condition" else ("always",)
        if edge["when"] not in allowed or (source, target, edge["when"]) in seen:
            raise ValueError(f"{source} → {target}: invalid or duplicate branch")
        seen.add((source, target, edge["when"]))
        outgoing[source].append(edge)
        incoming[target].append(edge)

    for key, node in nodes.items():
        if key in children:
            continue
        links = outgoing[key]
        if node["type"] == "condition" and {edge["when"] for edge in links} != {"pass", "fail"}:
            raise ValueError(f"{key}: connect both pass and fail")
        if not links and node["type"] != "save":
            raise ValueError(f"{key}: every execution path must end in a result node")
        if node["type"] == "parallel" and len(links) < 2:
            raise ValueError(f"{key}: parallel needs at least two branches")
        if node["type"] == "join" and len({edge["from"] for edge in incoming[key]}) < 2:
            raise ValueError(f"{key}: join needs at least two predecessors")

    order = []
    parents = defaultdict(set)
    counts = {key: len(incoming[key]) for key in nodes if key not in children}
    ready = deque(key for key, count in counts.items() if count == 0)
    while ready:
        source = ready.popleft()
        order.append(source)
        for edge in outgoing[source]:
            target = edge["to"]
            parents[target].update(parents[source] | {source})
            counts[target] -= 1
            if counts[target] == 0:
                ready.append(target)
    if len(order) != len(counts):
        raise ValueError("Execution links contain a cycle")
    if any(key != entry and entry not in parents[key] for key in order):
        raise ValueError("Some nodes are unreachable from the entry")

    bindings = graph["bindings"]
    if not isinstance(bindings, list) or len(bindings) > 400:
        raise ValueError("Invalid data bindings")
    bound = defaultdict(set)
    for bind in bindings:
        fields(bind, ("from", "out", "to", "in"))
        source, output, target, port = (bind[name] for name in ("from", "out", "to", "in"))
        if any(not isinstance(value, str) for value in (source, output, target, port)):
            raise ValueError("Binding endpoints must be strings")
        if target not in nodes or port in bound[target]:
            raise ValueError(f"{target}.{port}: duplicate or unknown binding")
        if source == "$input":
            output_type = declarations.get(output, {}).get("type")
        elif source == children.get(target) or source in parents[children.get(target, target)]:
            output_type = PORTS[nodes[source]["type"]][1].get(output)
        else:
            raise ValueError(f"{target}.{port}: bind from a predecessor or workflow input")
        input_type = PORTS[nodes[target]["type"]][0].get(port)
        if input_type is None or output_type != input_type:
            raise ValueError(f"{target}.{port}: binding type mismatch")
        bound[target].add(port)

    for key, node in nodes.items():
        missing = PORTS[node["type"]][0].keys() - node["params"].keys() - bound[key]
        if missing:
            raise ValueError(f"{key}: missing {', '.join(sorted(missing))}")
    check_binding_availability(order, incoming, entry, nodes, children, bindings)
    return nodes, incoming, children


def run_inputs(graph, values):
    if not isinstance(values, dict) or values.keys() - graph["inputs"].keys():
        raise ValueError("Workflow inputs contain unknown names")
    resolved = {}
    for key, spec in graph["inputs"].items():
        value = values.get(key, spec.get("default"))
        if not typed(value, spec["type"]):
            raise ValueError(f"{key}: expected {spec['type']}")
        if isinstance(value, str):
            clean_text(value)
        resolved[key] = value
    return resolved


def example():
    return {
        "format": 1, "name": "Read → Test → Save", "entry": "read",
        "resources": {"project": "write"},
        "inputs": {"expected": {"type": "text", "default": "ready"}},
        "nodes": [
            {"id": "read", "type": "read", "resource": "project", "params": {"path": "sample.txt"}},
            {"id": "test", "type": "test", "params": {}},
            {"id": "branch", "type": "condition", "params": {}},
            {"id": "success", "type": "save", "resource": "project", "params": {"path": "success.txt"}},
            {"id": "failure", "type": "save", "resource": "project", "params": {"path": "failure.txt"}},
        ],
        "layout": {"read": [36, 160], "test": [230, 160], "branch": [424, 160],
                   "success": [620, 78], "failure": [620, 244]},
        "edges": [
            {"from": "read", "to": "test", "when": "always"},
            {"from": "test", "to": "branch", "when": "always"},
            {"from": "branch", "to": "success", "when": "pass"},
            {"from": "branch", "to": "failure", "when": "fail"},
        ],
        "bindings": [
            {"from": "read", "out": "text", "to": "test", "in": "text"},
            {"from": "$input", "out": "expected", "to": "test", "in": "contains"},
            {"from": "test", "out": "passed", "to": "branch", "in": "value"},
            {"from": "test", "out": "summary", "to": "success", "in": "text"},
            {"from": "test", "out": "summary", "to": "failure", "in": "text"},
        ],
    }


def blank():
    return {
        "format": 1, "name": "Untitled workflow", "entry": "", "nodes": [], "layout": {},
        "edges": [], "bindings": [], "inputs": {}, "resources": {},
    }

import copy
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import graph, profiles
from .files import approve, change, clean_text, parts, read_file, redact, write_file
from .store import Store, uid

ACTIVE = {"queued", "running", "pausing", "cancelling"}
SETTLED = {"complete", "skipped", "failed", "cancelled"}
MUTATING = {"write", "save"}


def new_step():
    return {"state": "pending", "attempts": [], "outputs": {}, "effect": None, "cursor": {}}


class NodeSignal:
    def __init__(self, runtime, run, node, stop):
        self.runtime = runtime
        self.run = run
        self.node = node
        self.stop = stop

    def wait(self, seconds):
        deadline = time.monotonic() + seconds
        while True:
            request = self.runtime.current(self.run)["steps"][self.node].get("request")
            if request:
                raise profiles.Outcome(request, "Node paused" if request == "paused" else "Node cancelled")
            remaining = max(0, deadline - time.monotonic())
            if self.stop.wait(min(remaining, 0.05)):
                return True
            if remaining == 0:
                return False


class Runtime:
    def __init__(self, directory, slots=2, remote=False):
        self.directory = Path(directory).resolve()
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.lease = self.lock_directory()
        self.store = Store(self.directory / "agentrick.sqlite3")
        self.remote = remote
        self.jobs = {}
        self.dispatch_lock = threading.RLock()
        self.pool_size = max(1, min(int(slots), 16))
        self.pool = ThreadPoolExecutor(max_workers=self.pool_size)
        self.writers = {}
        self.initialize()

    def lock_directory(self):
        lease = (self.directory / ".worker.lock").open("a+b")
        try:
            if os.name == "nt":
                import msvcrt
                if lease.tell() == 0:
                    lease.write(b"0")
                    lease.flush()
                lease.seek(0)
                msvcrt.locking(lease.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            lease.close()
            raise ValueError("This data directory already has an active worker") from None
        return lease

    def initialize(self):
        with self.store.transaction():
            if not self.store.list("resources"):
                demo = self.directory / "project"
                demo.mkdir(exist_ok=True)
                resource = {"id": "demo", "name": "Built-in project", "root": str(approve(demo)), "write": True}
                if read_file(resource, "sample.txt", missing=True) is None:
                    write_file(resource, "sample.txt", "Agentrick offline example is ready.\n", uid())
                self.store.put("resources", resource)
            if not self.store.list("workflows"):
                self.store.put("workflows", {"id": "example", "graph": graph.example(),
                                              "revision": uid(), "links": {"project": "demo"}})
            if not self.store.list("sessions"):
                self._new_session()
            for run in self.store.list("runs"):
                if run["state"] not in ACTIVE:
                    continue
                uncertain = False
                for step in run["steps"].values():
                    if step["state"] != "running":
                        continue
                    request = step.pop("request", "pending")
                    step["state"] = "uncertain" if step["effect"] else request
                    if step["attempts"]:
                        step["attempts"][-1]["state"] = "interrupted"
                    uncertain |= bool(step["effect"])
                cancelling = run["state"] == "cancelling"
                run["state"] = "attention" if uncertain else ("cancelled" if cancelling else "paused")
                if cancelling and not uncertain:
                    for step in run["steps"].values():
                        if step["state"] not in SETTLED:
                            step["state"] = "cancelled"
                self.store.put("runs", run)
                self.event(run, "status", {"message": "Worker restarted", "state": run["state"]})

    def pause_for_exit(self):
        with self.store.transaction():
            for run in self.store.list("runs"):
                if run["state"] in {"queued", "running"}:
                    run["state"] = "pausing"
                    self.store.put("runs", run)

    def close(self):
        with self.dispatch_lock:
            jobs = list(self.jobs.values())
        for _, thread in jobs:
            thread.join()
        self.pool.shutdown()
        self.store.close()
        self.lease.close()

    def _new_session(self):
        session = {"id": uid(), "name": "New session", "resource": "demo",
                   "files": ["sample.txt"], "profiles": copy.deepcopy(profiles.DEFAULTS)}
        self.store.put("sessions", session)
        self.store.put("settings", {"id": "desktop", "session": session["id"]})
        return session

    def new_session(self):
        with self.store.transaction():
            return self._new_session()

    def select_session(self, session_id):
        with self.store.transaction():
            session = self.store.get("sessions", session_id)
            self.store.put("settings", {"id": "desktop", "session": session_id})
        return session

    def overview(self):
        with self.store.transaction():
            return {
                "sessions": self.store.list("sessions"),
                "selected": self.store.get("settings", "desktop")["session"],
                "resources": [{k: item[k] for k in ("id", "name", "write")}
                              for item in self.store.list("resources")],
                "workflows": [{"id": item["id"], "name": item["graph"]["name"]}
                              for item in self.store.list("workflows") if not item.get("draft")],
                "catalog": {key: {"name": item.name, "reason": item.reason, "group": item.group}
                            for key, item in profiles.PROFILES.items()},
                "remote": self.remote,
            }

    def session(self, session_id, after=0):
        with self.store.transaction():
            session = self.store.get("sessions", session_id)
            runs = []
            for run in self.store.list("runs"):
                if run["session"] != session_id:
                    continue
                runs.append(self.public_run(run))
            return {"session": session, "runs": runs, "events": self.store.events(session_id, after)}

    @staticmethod
    def public_run(run):
        return {
            "id": run["id"], "type": run["type"], "state": run["state"],
            "name": run["name"], "revision": run.get("revision"), "inputs": run.get("inputs", {}),
            "resources": {alias: item["id"] for alias, item in run["resources"].items()},
            "profiles": run["profiles"], "node_profiles": run.get("node_profiles", {}),
            "steps": {
                name: {
                    "state": step["state"], "attempts": step["attempts"], "outputs": step["outputs"],
                    "effect": step["effect"],
                }
                for name, step in run["steps"].items()
            },
        }

    def register_folder(self, path, name, writable):
        if self.remote:
            raise ValueError("Register remote folders on the worker host")
        return self.approve_folder(path, name, writable)

    def approve_folder(self, path, name, writable):
        root = approve(path)
        if type(writable) is not bool or not isinstance(name, str) or not name.strip():
            raise ValueError("A folder name and explicit permission are required")
        clean_text(name)
        if root == self.directory or root in self.directory.parents or (
                self.directory in root.parents and root != self.directory / "project"):
            raise ValueError("The worker data directory is protected")
        with self.store.transaction():
            for item in self.store.list("resources"):
                registered = Path(item["root"])
                if root == registered or root in registered.parents or registered in root.parents:
                    raise ValueError("This folder overlaps an existing approval")
            item = {"id": uid(), "name": name.strip(), "root": str(root), "write": writable}
            self.store.put("resources", item)
            return {key: item[key] for key in ("id", "name", "write")}

    def configure_session(self, session_id, resource_id, files, settings):
        profiles.preferences(settings)
        if (not isinstance(files, list) or len(files) > 16
                or any(not isinstance(path, str) for path in files) or len(set(files)) != len(files)):
            raise ValueError("Choose up to 16 distinct relative working files")
        for path in files:
            parts(path)
        with self.store.transaction():
            self.store.get("resources", resource_id)
            session = self.store.get("sessions", session_id)
            session.update(resource=resource_id, files=files, profiles=settings)
            self.store.put("sessions", session)
        return session

    def workflow(self, workflow_id):
        with self.store.transaction():
            return self.store.get("workflows", workflow_id)

    def save_workflow(self, document, links, workflow_id=None, node_profiles=None):
        nodes, _, _ = graph.validate(document)
        node_profiles = node_profiles if node_profiles is not None else {}
        if not isinstance(node_profiles, dict) or node_profiles.keys() - nodes.keys():
            raise ValueError("Unknown node profile override")
        for key, settings in node_profiles.items():
            if nodes[key]["type"] != "agent":
                raise ValueError("Only agent nodes can have a profile order")
            profiles.preferences(settings)
        with self.store.transaction():
            self.resolve_links(document, links, required=False)
            if workflow_id is not None:
                self.store.get("workflows", workflow_id)
            record = {"id": workflow_id or uid(), "revision": uid(), "graph": document,
                      "links": links, "node_profiles": node_profiles}
            self.store.put("workflows", record)
            return record

    def resolve_links(self, document, links, required):
        if not isinstance(links, dict) or links.keys() - document["resources"].keys():
            raise ValueError("Unknown resource alias")
        resources = {}
        for alias, permission in document["resources"].items():
            if alias not in links:
                if required:
                    raise ValueError(f"Connect an approved folder to {alias}")
                continue
            resource = self.store.get("resources", links[alias])
            if permission == "write" and not resource["write"]:
                raise ValueError(f"{alias}: the approved folder is read-only")
            if permission == "read":
                resource["write"] = False
            resources[alias] = resource
        return resources

    def _new_run(self, session, run_type, name, resources, steps):
        if any(run["session"] == session["id"] and run["state"] in ACTIVE | {"attention"}
               for run in self.store.list("runs")):
            raise ValueError("This session already has active work or an unconfirmed write")
        return {
            "id": uid(), "session": session["id"], "type": run_type, "name": name,
            "state": "queued", "resources": resources, "profiles": session["profiles"],
            "files": session["files"], "steps": {key: new_step() for key in steps},
        }

    def send(self, session_id, prompt):
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 16000:
            raise ValueError("Enter a prompt up to 16,000 characters")
        prompt = redact(prompt.strip())
        with self.store.transaction():
            session = self.store.get("sessions", session_id)
            resource = self.store.get("resources", session["resource"])
            previous = []
            for event in self.store.db.execute(
                "SELECT body FROM events WHERE session=? AND kind='user' ORDER BY seq DESC LIMIT 12",
                (session_id,),
            ):
                previous.append(json.loads(event["body"])["text"])
            run = self._new_run(session, "chat", prompt[:60], {"session": resource}, ("message",))
            run.update(prompt=prompt, previous=list(reversed(previous)))
            if session["name"] == "New session":
                session["name"] = prompt.replace("\n", " ")[:42]
                self.store.put("sessions", session)
            self.store.put("runs", run)
            self.event(run, "user", {"text": prompt})
        self.launch(run["id"])
        return run["id"]

    def start_workflow(self, session_id, workflow_id, values):
        with self.store.transaction():
            session = self.store.get("sessions", session_id)
            document = self.store.get("workflows", workflow_id)
            definition = document["graph"]
            nodes, _, _ = graph.validate(definition)
            inputs = graph.run_inputs(definition, values)
            for binding in definition["bindings"]:
                if binding["from"] == "$input" and binding["in"] == "path":
                    parts(inputs[binding["out"]])
            resources = self.resolve_links(definition, document["links"], required=True)
            resources["$session"] = self.store.get("resources", session["resource"])
            run = self._new_run(session, "workflow", definition["name"], resources, nodes)
            run.update(graph=definition, revision=document["revision"], inputs=inputs,
                       node_profiles=document.get("node_profiles", {}))
            for node in nodes.values():
                if node.get("profile"):
                    profiles.preferences({**run["profiles"], "order": [node["profile"]]})
            self.store.put("runs", run)
            self.event(run, "workflow", {"name": run["name"], "revision": run["revision"], "inputs": inputs})
        self.launch(run["id"])
        return run["id"]

    def event(self, run, kind, data):
        self.store.event(run["session"], run["id"], kind, data)

    def emit(self, run, kind, data):
        with self.store.transaction():
            self.event(run, kind, data)

    def update_step(self, run_id, node, change_step, event=None):
        with self.store.transaction():
            run = self.store.get("runs", run_id)
            step = run["steps"][node]
            change_step(step)
            self.store.put("runs", run)
            if event is not None:
                self.event(run, event[0], {"node": node, **event[1]})

    def current(self, run_id):
        with self.store.transaction():
            return self.store.get("runs", run_id)

    def control(self, run_id, action, node=None):
        should_launch = False
        with self.store.transaction():
            run = self.store.get("runs", run_id)
            state = run["state"]
            if action in {"pause_node", "cancel_node", "resume_node"}:
                should_launch = self.node_control(run, node, action)
            elif action == "pause" and state in {"queued", "running"}:
                run["state"] = "pausing"
            elif action == "cancel" and state in ACTIVE:
                run["state"] = "cancelling"
            elif action == "cancel" and state in {"paused", "waiting", "failed"}:
                run["state"] = "cancelled"
                for step in run["steps"].values():
                    if step["state"] not in SETTLED:
                        step["state"] = "cancelled"
            elif action == "resume" and state in {"paused", "waiting"}:
                if any(item["id"] != run_id and item["session"] == run["session"]
                       and item["state"] in ACTIVE | {"attention"} for item in self.store.list("runs")):
                    raise ValueError("Stop the other active run in this session before resuming")
                for step in run["steps"].values():
                    if step["state"] == "waiting":
                        step["state"] = "pending"
                        step["cursor"].pop("groups", None)
                        step["cursor"]["resume_count"] = step["cursor"].get("resume_count", 0) + 1
                run["state"] = "queued"
                should_launch = True
            elif action in {"retry", "confirm_retry", "confirm_complete"}:
                if node not in run["steps"] or state in ACTIVE:
                    raise ValueError("Select a stopped node")
                step = run["steps"][node]
                expected = {"failed", "waiting"} if action == "retry" else {"uncertain"}
                if step["state"] not in expected:
                    raise ValueError("This node is not eligible for that action")
                if action == "confirm_complete":
                    effect = step["effect"]
                    if not effect or effect["outputs"] is None:
                        raise ValueError("Inspect the files and use Confirm retry for this operation")
                    step["outputs"] = effect["outputs"]
                    step["state"] = "complete"
                    self.event(run, "result", {"node": node, **step["outputs"]})
                    self.event(run, "file", {"node": node, **effect["change"]})
                else:
                    step["state"] = "pending"
                    step["cursor"].pop("groups", None)
                step["effect"] = None
                run["state"] = "attention" if any(
                    item["state"] == "uncertain" for item in run["steps"].values()
                ) else "paused"
            else:
                raise ValueError(f"Cannot {action} while run is {state}")
            self.store.put("runs", run)
            self.event(run, "status", {"state": run["state"], "message": action, "node": node})
        if action == "cancel":
            with self.dispatch_lock:
                if run_id in self.jobs:
                    self.jobs[run_id][0].set()
        if should_launch:
            self.launch(run_id)
        return run["state"]

    def node_control(self, run, node, action):
        if node not in run["steps"] or run["state"] not in {"queued", "running", "paused", "waiting", "failed"}:
            raise ValueError("This run has no controllable node")
        step = run["steps"][node]
        state = step["state"]
        if action == "resume_node" and state == "paused":
            if run["state"] not in ACTIVE:
                if any(item["id"] != run["id"] and item["session"] == run["session"]
                       and item["state"] in ACTIVE | {"attention"} for item in self.store.list("runs")):
                    raise ValueError("Stop the other active run in this session before resuming")
                run["state"] = "queued"
            step["state"] = "pending"
            return run["state"] == "queued"
        allowed = {"pending", "running"} if action == "pause_node" else {"pending", "running", "paused", "waiting"}
        if action == "resume_node" or state not in allowed:
            raise ValueError(f"Cannot {action.replace('_', ' ')} while node is {state}")
        desired = "paused" if action == "pause_node" else "cancelled"
        if state == "running":
            step["request"] = desired
        else:
            step["state"] = desired
            if desired == "cancelled" and run["type"] == "chat":
                run["state"] = "cancelled"
        return False

    def launch(self, run_id):
        with self.dispatch_lock:
            if run_id in self.jobs:
                return
            stop = threading.Event()
            thread = threading.Thread(target=self.run, args=(run_id, stop), daemon=True)
            self.jobs[run_id] = (stop, thread)
            thread.start()

    def run(self, run_id, stop):
        try:
            with self.store.transaction():
                run = self.store.get("runs", run_id)
                if run["state"] == "queued":
                    run["state"] = "running"
                    self.store.put("runs", run)
                    self.event(run, "status", {"state": "running"})
            self.schedule(run, stop)
        except Exception as error:
            self.finish(run_id, "failed", self.error_message(error))
        finally:
            with self.dispatch_lock:
                self.jobs.pop(run_id, None)
            if self.current(run_id)["state"] == "queued":
                self.launch(run_id)

    @staticmethod
    def error_message(error):
        if isinstance(error, OSError):
            return f"File operation failed: {error.strerror or type(error).__name__}"
        return redact(str(error))[:800]

    def finish(self, run_id, state, message=""):
        with self.store.transaction():
            run = self.store.get("runs", run_id)
            if any(step["state"] == "uncertain" for step in run["steps"].values()):
                state = "attention"
            elif run["state"] == "cancelling":
                state = "cancelled"
                for step in run["steps"].values():
                    if step["state"] not in SETTLED:
                        step["state"] = "cancelled"
            elif run["state"] == "pausing" and state != "complete":
                state = "paused"
            run["state"] = state
            self.store.put("runs", run)
            self.event(run, "status", {"state": state, "message": message})

    def schedule(self, initial, stop):
        from concurrent.futures import FIRST_COMPLETED, wait

        run_id = initial["id"]
        is_chat = initial["type"] == "chat"
        nodes, incoming, children = ({}, {}, {}) if is_chat else graph.validate(initial["graph"])
        delegated = {parent: child for child, parent in children.items()}
        futures = {}
        while True:
            run = self.current(run_id)
            steps = run["steps"]
            progressed = False
            if run["state"] == "running":
                for key, step in steps.items():
                    if key in futures:
                        continue
                    if step["state"] == "delegated":
                        child = delegated[key]
                        if steps[child]["state"] == "cancelled":
                            self.update_step(run_id, key, lambda item: item.update(state="cancelled"),
                                             ("node", {"state": "cancelled", "message": "Delegate cancelled"}))
                            progressed = True
                        if steps[child]["state"] == "complete":
                            outputs = {"text": step["outputs"]["text"] + "\n" + steps[child]["outputs"]["text"]}
                            self.complete_step(run_id, key, outputs)
                            progressed = True
                        continue
                    if step["state"] != "pending":
                        continue
                    if key in children:
                        parent = steps[children[key]]["state"]
                        if parent in {"skipped", "cancelled"}:
                            self.skip(run_id, key)
                            progressed = True
                        if parent != "delegated":
                            continue
                    elif not is_chat:
                        edges = incoming[key]
                        if any(steps[edge["from"]]["state"] not in {"complete", "skipped", "cancelled"} for edge in edges):
                            continue
                        if edges and not any(self.selected(edge, steps) for edge in edges):
                            self.skip(run_id, key)
                            progressed = True
                            continue
                    if len(futures) < self.pool_size:
                        futures[key] = self.pool.submit(self.execute, run_id, key, nodes.get(key), stop)
                        progressed = True
            if futures:
                done, _ = wait(futures.values(), return_when=FIRST_COMPLETED)
                for key in list(futures):
                    if futures[key] in done:
                        futures.pop(key).result()
                continue
            if progressed:
                continue
            state = self.current(run_id)["state"]
            statuses = {step["state"] for step in self.current(run_id)["steps"].values()}
            if "uncertain" in statuses:
                self.finish(run_id, "attention", "Confirm the outcome of an interrupted write")
            elif state in {"cancelling", "pausing"}:
                self.finish(run_id, "paused")
            elif "failed" in statuses:
                self.finish(run_id, "failed")
            elif "paused" in statuses:
                self.finish(run_id, "paused")
            elif "waiting" in statuses:
                self.finish(run_id, "waiting", "All available quota groups are exhausted")
            elif statuses <= {"complete", "skipped", "cancelled"}:
                self.finish(run_id, "cancelled" if "cancelled" in statuses else "complete")
            else:
                self.finish(run_id, "failed", "No ready node")
            return

    @staticmethod
    def selected(edge, steps):
        step = steps[edge["from"]]
        if step["state"] != "complete":
            return False
        when = edge["when"]
        return when == "always" or step["outputs"].get("passed") is (when == "pass")

    def skip(self, run_id, node):
        self.update_step(run_id, node, lambda step: step.update(state="skipped"), ("node", {"state": "skipped"}))

    def complete_step(self, run_id, node, outputs, delegated=False):
        state = "delegated" if delegated else "complete"

        def update(step):
            step.pop("request", None)
            step.update(state=state, outputs=outputs, effect=None)
            step["attempts"][-1]["state"] = state

        self.update_step(run_id, node, update, ("result", {"state": state, **outputs}))

    def execute(self, run_id, key, node, stop):
        attempt = uid()
        with self.store.transaction():
            run = self.store.get("runs", run_id)
            if run["state"] != "running":
                return
            step = run["steps"][key]
            if step["state"] != "pending":
                return
            step["state"] = "running"
            step["attempts"].append({"id": attempt, "state": "running"})
            self.store.put("runs", run)
            self.event(run, "tool", {"node": key, "attempt": attempt,
                                     "operation": node["type"] if node else "chat"})
        signal = NodeSignal(self, run_id, key, stop)
        try:
            self.interrupted(signal)
            if node is None:
                result = self.agent(run, key, run["prompt"], run["profiles"], signal)
            else:
                result = self.execute_node(run, node, attempt, signal)
            self.complete_step(run_id, key, result, bool(node and node.get("delegate")))
        except Exception as error:
            status = error.status if isinstance(error, profiles.Outcome) else "failure"

            def fail(step):
                step.pop("request", None)
                if step["effect"]:
                    step["state"] = "uncertain"
                else:
                    step["state"] = status if status in ("waiting", "paused", "cancelled") else "failed"
                step["attempts"][-1]["state"] = status

            self.update_step(run_id, key, fail, ("node", {
                "state": status, "message": self.error_message(error), "attempt": attempt,
            }))

    @staticmethod
    def interrupted(stop, seconds=0):
        if stop.wait(seconds):
            raise profiles.Outcome("cancelled", "Stopped")

    def execute_node(self, run, node, attempt, stop):
        key, kind = node["id"], node["type"]
        inputs = dict(node["params"])
        for bind in run["graph"]["bindings"]:
            if bind["to"] != key:
                continue
            source = bind["from"]
            port = bind["out"]
            if source == "$input":
                inputs[bind["in"]] = run["inputs"][port]
            else:
                output = run["steps"][source]["outputs"]
                if port in output:
                    inputs[bind["in"]] = output[port]
                elif bind["in"] not in inputs:
                    raise ValueError(f"Selected branch produced no value for {key}.{bind['in']}")
        if kind == "read":
            return {"text": read_file(run["resources"][node["resource"]], inputs["path"])}
        if kind in MUTATING:
            resource = run["resources"][node["resource"]]
            self.apply_write(run, key, resource, inputs["path"], inputs["text"], attempt, stop,
                             outputs=inputs, clear=False)
            return inputs
        if kind == "test":
            passed = inputs["contains"] in inputs["text"]
            result = {"passed": passed, "summary": "PASS: text contains expected value."
                      if passed else "FAIL: expected text was absent."}
            self.emit(run, "test", {"node": key, **result})
            return result
        if kind == "condition":
            return {"passed": inputs["value"]}
        if kind == "agent":
            settings = run["node_profiles"].get(key, run["profiles"])
            if node.get("profile"):
                settings = {**settings, "order": [node["profile"]]}
            return self.agent(run, key, inputs["prompt"], settings, stop)
        return {"done": True}

    def writer(self, resource):
        with self.dispatch_lock:
            return self.writers.setdefault(resource["root"], threading.RLock())

    def apply_write(self, run, node, resource, path, text, attempt, stop, outputs=None, clear=True):
        if not resource["write"]:
            raise ValueError("Folder approval is read-only")
        text = clean_text(text)
        with self.writer(resource):
            self.interrupted(stop)
            before = read_file(resource, path, missing=True)
            patch = change(path, before, text)
            if before == text:
                return patch
            effect = {"resource": resource["id"], "path": path, "outputs": outputs, "change": patch}
            self.update_step(run["id"], node, lambda step: step.update(effect=effect),
                             ("write_start", {"path": path, "attempt": attempt}))
            write_file(resource, path, text, attempt)

            def committed(step):
                if clear:
                    step["cursor"].setdefault("changes", []).append(patch)
                    step["effect"] = None

            self.update_step(run["id"], node, committed, ("file", patch))
            return patch

    def agent(self, run, key, goal, settings, stop):
        resource = run["resources"]["session" if run["type"] == "chat" else "$session"]
        cursor = run["steps"][key]["cursor"]
        baseline = cursor.get("baseline")
        if baseline is None:
            with self.writer(resource):
                baseline = {path: read_file(resource, path, missing=True) for path in run["files"]}
            self.update_step(run["id"], key, lambda step: step["cursor"].update(baseline=baseline))
        groups = set(cursor.get("groups", []))
        for profile_id in settings["order"]:
            profile = profiles.PROFILES[profile_id]
            if profile.group in groups:
                self.emit(run, "profile_skip", {"node": key, "profile": profile_id, "group": profile.group})
                continue
            for retry in range(settings["retries"] + 1):
                self.interrupted(stop)
                attempt = uid()
                self.record_profile(run, key, attempt, profile_id, retry, "running")
                try:
                    context = self.agent_context(run, key, resource, goal, baseline)
                    if context["changes"]:
                        self.emit(run, "handoff", {
                            "node": key, "profile": profile_id, "goal": goal,
                            "baseline": sorted(baseline), "changes": context["changes"],
                            "new_files": [path for path, before in baseline.items()
                                          if before is None and context["workspace"][path] is not None],
                            "remaining": context["remaining"], "tests": context["tests"],
                        })

                    def stream(chunk):
                        self.interrupted(stop, 0.045)
                        self.emit(run, "stream", {"node": key, "attempt": attempt,
                                                  "profile": profile_id, "text": chunk})

                    def update(path, content):
                        if path not in baseline:
                            raise ValueError("The path is outside the approved working snapshot")
                        self.apply_write(run, key, resource, path, content, attempt, stop)

                    if profile.behavior in {"edit", "continue"}:
                        with self.writer(resource):
                            context["workspace"] = {
                                path: read_file(resource, path, missing=True) for path in baseline
                            }
                            output = profiles.mock_reply(profile, context, retry, stream, update)
                    else:
                        output = profiles.mock_reply(profile, context, retry, stream, update)
                except profiles.Outcome as outcome:
                    self.record_profile(run, key, attempt, profile_id, retry, outcome.status, str(outcome))
                    if outcome.status == "quota":
                        groups.add(profile.group)
                        self.update_step(run["id"], key, lambda step: step["cursor"].update(groups=sorted(groups)))
                        break
                    if outcome.status == "temporary" and retry < settings["retries"]:
                        self.interrupted(stop, settings["delay_ms"] / 1000)
                        continue
                    raise
                except Exception as error:
                    self.record_profile(run, key, attempt, profile_id, retry, "failure", self.error_message(error))
                    raise
                self.record_profile(run, key, attempt, profile_id, retry, "complete")
                return {"text": output}
        raise profiles.Outcome("waiting", "All available quota groups are exhausted")

    def agent_context(self, run, key, resource, goal, baseline):
        with self.writer(resource):
            workspace = {path: read_file(resource, path, missing=True) for path in baseline}
        current = self.current(run["id"])
        with self.store.transaction():
            rows = list(self.store.db.execute("""
                SELECT body FROM events WHERE session=? AND kind='test' ORDER BY seq DESC LIMIT 12
            """, (run["session"],)))
            assistant = [item["steps"]["message"]["outputs"]["text"]
                         for item in self.store.list("runs")
                         if item["session"] == run["session"] and item["type"] == "chat"
                         and item["id"] != run["id"] and "text" in item["steps"]["message"]["outputs"]][:12]
        return {
            "goal": goal, "baseline": baseline, "workspace": workspace,
            "resume_count": current["steps"][key]["cursor"].get("resume_count", 0),
            "changes": current["steps"][key]["cursor"].get("changes", []),
            "remaining": [goal], "tests": [json.loads(row["body"]) for row in reversed(rows)],
            "previous": run.get("previous", []), "assistant_history": list(reversed(assistant)),
        }

    def record_profile(self, run, node, attempt, profile, retry, state, message=""):
        profile_event = {"attempt": attempt, "profile": profile, "retry": retry,
                         "state": state, "message": message}
        self.emit(run, "profile", {"node": node, **profile_event})

import copy
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from agentrick import graph
from agentrick.files import approve, parts, read_file, write_file
from agentrick.runtime import ACTIVE, Runtime, new_step

ROOT = Path(__file__).resolve().parent.parent


def settings(*order):
    return {"order": list(order), "retries": 2, "delay_ms": 10}


def until(test, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = test()
        if value:
            return value
        time.sleep(.015)
    raise AssertionError("Timed out waiting for the expected state")


def agent_graph():
    return {
        "format": 1, "name": "Delegate then save", "entry": "parent",
        "nodes": [
            {"id": "parent", "type": "agent", "params": {"prompt": "Parent"}, "delegate": "child"},
            {"id": "child", "type": "agent", "params": {"prompt": "Child"}},
            {"id": "save", "type": "save", "params": {"path": "delegate.txt"}, "resource": "project"},
        ],
        "layout": {}, "edges": [{"from": "parent", "to": "save", "when": "always"}],
        "bindings": [{"from": "parent", "out": "text", "to": "save", "in": "text"}],
        "resources": {"project": "write"}, "inputs": {},
    }


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name) / "data"
        self.runtime = Runtime(self.data, slots=1)
        self.session = self.runtime.overview()["selected"]
        self.addCleanup(self.close)

    def close(self):
        if self.runtime:
            self.runtime.close()
            self.runtime = None

    def restart(self):
        self.close()
        self.runtime = Runtime(self.data, slots=1)

    def settle(self, run, state):
        def done():
            record = self.runtime.current(run)
            return record if record["state"] not in ACTIVE else None

        result = until(done)
        self.assertEqual(result["state"], state, result)
        return result

    def events(self, run=None):
        events = self.runtime.session(self.session)["events"]
        return [event for event in events if run is None or event["run"] == run]

    def test_new_session_stream_stop_and_restart(self):
        self.assertEqual(self.events(), [])
        self.assertEqual(len(self.runtime.overview()["sessions"]), 1)
        run = self.runtime.send(self.session, "first request " * 45)
        until(lambda: any(event["kind"] == "stream" for event in self.events(run)))
        self.runtime.control(run, "cancel")
        self.settle(run, "cancelled")
        self.restart()
        self.assertEqual(self.runtime.overview()["selected"], self.session)
        self.assertEqual(self.runtime.session(self.session)["session"]["files"], ["sample.txt"])
        followup = self.runtime.send(self.session, "second request")
        self.assertIn("Previous request: first request",
                      self.settle(followup, "complete")["steps"]["message"]["outputs"]["text"])
        self.assertGreater(len([event for event in self.events(followup) if event["kind"] == "stream"]), 1)
        new = self.runtime.new_session()
        self.assertEqual(self.runtime.session(new["id"])["events"], [])

    def test_example_bindings_branches_pinned_version_and_restart(self):
        good = self.runtime.start_workflow(self.session, "example", {})
        result = self.settle(good, "complete")
        self.assertEqual(result["steps"]["failure"]["state"], "skipped")
        bad = self.runtime.start_workflow(self.session, "example", {"expected": "missing"})
        result = self.settle(bad, "complete")
        self.assertEqual(result["steps"]["success"]["state"], "skipped")
        self.assertTrue((self.data / "project/success.txt").read_text().startswith("PASS"))
        self.assertTrue((self.data / "project/failure.txt").read_text().startswith("FAIL"))
        document = self.runtime.workflow("example")
        definition = document["graph"]
        for edge in definition["edges"]:
            if edge["from"] == "branch":
                edge["when"] = "pass" if edge["when"] == "fail" else "fail"
        definition["bindings"][-1]["from"] = "read"
        definition["bindings"][-1]["out"] = "text"
        changed = self.runtime.save_workflow(definition, document["links"], "example")
        run = self.runtime.start_workflow(self.session, "example", {})
        result = self.settle(run, "complete")
        self.assertEqual(result["steps"]["success"]["state"], "skipped")
        self.assertEqual(result["revision"], changed["revision"])
        self.assertNotEqual(self.runtime.current(good)["revision"], result["revision"])
        self.assertIn("offline example", (self.data / "project/failure.txt").read_text())
        self.restart()
        self.assertEqual(self.runtime.current(run)["steps"]["failure"]["state"], "complete")
        self.assertTrue(any(event["kind"] == "test" for event in self.events(run)))
        self.assertTrue(any(event["kind"] == "file" and "@@" in event["body"]["diff"]
                            for event in self.events(run)))

    def test_handoff_edits_snapshot_and_quota_groups(self):
        baseline = (self.data / "project/sample.txt").read_text()
        self.runtime.configure_session(self.session, "demo", ["sample.txt", "new.txt"],
                                       settings("mock-a", "mock-shared", "mock-b"))
        run = self.runtime.send(self.session, "Prepare and continue the two files")
        result = self.settle(run, "complete")
        cursor = result["steps"]["message"]["cursor"]
        self.assertEqual(cursor["baseline"], {"sample.txt": baseline, "new.txt": None})
        self.assertEqual(len(cursor["changes"]), 3)
        self.assertIn("A prepared", (self.data / "project/sample.txt").read_text())
        self.assertIn("A created", (self.data / "project/new.txt").read_text())
        self.assertIn("B continued", (self.data / "project/new.txt").read_text())
        events = self.events(run)
        skip = next(event for event in events if event["kind"] == "profile_skip")
        handoff = next(event for event in events if event["kind"] == "handoff")
        self.assertEqual(skip["body"]["profile"], "mock-shared")
        self.assertEqual(handoff["body"]["new_files"], ["new.txt"])
        self.assertTrue(handoff["body"]["remaining"])
        self.assertEqual(len(handoff["body"]["changes"]), 2)
        self.restart()
        self.assertIn("B continued", (self.data / "project/new.txt").read_text())
        self.assertTrue(any(event["kind"] == "handoff" for event in self.events(run)))

    def test_temporary_waiting_resume_and_failure_classes(self):
        for profile, final, statuses in (
            ("mock-rate", "complete", ["running", "temporary", "running", "complete"]),
            ("mock-auth", "failed", ["running", "authentication"]),
            ("mock-failure", "failed", ["running", "failure"]),
            ("mock-unknown", "failed", ["running", "unclassified"]),
            ("mock-policy", "failed", ["running", "policy"]),
        ):
            with self.subTest(profile=profile):
                self.runtime.configure_session(self.session, "demo", [], settings(profile, "mock-b"))
                run = self.runtime.send(self.session, "Handle a provider status")
                self.settle(run, final)
                attempts = [event["body"] for event in self.events(run) if event["kind"] == "profile"]
                self.assertEqual([item["state"] for item in attempts], statuses)
                self.assertTrue(all(item["profile"] == profile for item in attempts))
        self.runtime.configure_session(self.session, "demo", [], settings("mock-empty", "mock-renew"))
        run = self.runtime.send(self.session, "Wait for renewal")
        self.settle(run, "waiting")
        self.restart()
        self.assertEqual(self.runtime.current(run)["state"], "waiting")
        self.runtime.control(run, "resume")
        self.settle(run, "complete")

    def test_delegation_at_concurrency_one_and_profile_override(self):
        item = self.runtime.save_workflow(agent_graph(), {"project": "demo"},
                                          node_profiles={"child": settings("mock-rate")})
        run = self.runtime.start_workflow(self.session, item["id"], {})
        result = self.settle(run, "complete")
        self.assertEqual(result["steps"]["child"]["state"], "complete")
        self.assertIn("Child", (self.data / "project/delegate.txt").read_text())
        self.assertTrue(any(event["body"].get("node") == "child" and event["body"].get("state") == "temporary"
                            for event in self.events(run)))

    def test_parallel_reads_join_and_same_folder_writes_are_serialized(self):
        self.close()
        self.runtime = Runtime(self.data, slots=2)
        definition = {
            "format": 1, "name": "Parallel work and join", "entry": "split", "layout": {}, "inputs": {},
            "resources": {"project": "write"},
            "nodes": [
                {"id": "split", "type": "parallel", "params": {}},
                {"id": "left", "type": "read", "params": {"path": "sample.txt"}, "resource": "project"},
                {"id": "right", "type": "read", "params": {"path": "sample.txt"}, "resource": "project"},
                {"id": "joined", "type": "join", "params": {}},
                {"id": "write_l", "type": "save", "params": {"path": "left.txt"}, "resource": "project"},
                {"id": "write_r", "type": "save", "params": {"path": "right.txt"}, "resource": "project"},
            ],
            "edges": [{"from": a, "to": b, "when": "always"} for a, b in (
                ("split", "left"), ("split", "right"), ("left", "joined"), ("right", "joined"),
                ("joined", "write_l"), ("joined", "write_r"),
            )],
            "bindings": [
                {"from": "left", "out": "text", "to": "write_l", "in": "text"},
                {"from": "right", "out": "text", "to": "write_r", "in": "text"},
            ],
        }
        item = self.runtime.save_workflow(definition, {"project": "demo"})
        readers = threading.Barrier(2)
        writer_entered = threading.Lock()

        def parallel_read(resource, path, missing=False):
            if path == "sample.txt":
                readers.wait(timeout=3)
            return read_file(resource, path, missing)

        def serial_write(resource, path, text, attempt):
            if not writer_entered.acquire(blocking=False):
                raise AssertionError("Two writes overlapped in the same folder")
            try:
                time.sleep(.04)
                write_file(resource, path, text, attempt)
            finally:
                writer_entered.release()

        with (patch("agentrick.runtime.read_file", side_effect=parallel_read),
              patch("agentrick.runtime.write_file", side_effect=serial_write)):
            run = self.runtime.start_workflow(self.session, item["id"], {})
            result = self.settle(run, "complete")
        self.assertTrue(result["steps"]["joined"]["outputs"]["done"])
        self.assertIn("ready", (self.data / "project/left.txt").read_text())
        self.assertIn("ready", (self.data / "project/right.txt").read_text())

    def test_pause_drains_and_resume_and_retry(self):
        item = self.runtime.save_workflow(agent_graph(), {"project": "demo"})
        run = self.runtime.start_workflow(self.session, item["id"], {})
        until(lambda: any(event["kind"] == "stream" for event in self.events(run)))
        self.runtime.control(run, "pause")
        paused = self.settle(run, "paused")
        self.assertEqual(paused["steps"]["parent"]["state"], "delegated")
        self.assertEqual(paused["steps"]["child"]["state"], "pending")
        self.restart()
        self.runtime.control(run, "resume")
        self.settle(run, "complete")

        definition = graph.example()
        definition["nodes"][0]["params"]["path"] = "absent.txt"
        item = self.runtime.save_workflow(definition, {"project": "demo"})
        run = self.runtime.start_workflow(self.session, item["id"], {})
        self.settle(run, "failed")
        (self.data / "project/absent.txt").write_text("ready", encoding="utf-8")
        self.runtime.control(run, "retry", "read")
        self.runtime.control(run, "resume")
        result = self.settle(run, "complete")
        self.assertEqual(len(result["steps"]["read"]["attempts"]), 2)

    def test_individual_node_pause_resume_and_cancel(self):
        definition = agent_graph()
        definition["nodes"][0]["params"]["prompt"] = "Allow time to pause the node. " * 30
        item = self.runtime.save_workflow(definition, {"project": "demo"})
        run = self.runtime.start_workflow(self.session, item["id"], {})
        until(lambda: any(event["kind"] == "stream" for event in self.events(run)))
        self.runtime.control(run, "pause_node", "parent")
        result = self.settle(run, "paused")
        self.assertEqual(result["steps"]["parent"]["state"], "paused")
        self.assertEqual(result["steps"]["child"]["state"], "pending")
        self.runtime.control(run, "resume_node", "parent")
        until(lambda: sum(event["kind"] == "stream" for event in self.events(run)) > 1)
        self.runtime.control(run, "cancel_node", "parent")
        result = self.settle(run, "cancelled")
        self.assertEqual(result["steps"]["parent"]["state"], "cancelled")
        self.assertEqual(result["steps"]["child"]["state"], "skipped")
        self.assertEqual(result["steps"]["save"]["state"], "skipped")

    def test_uncertain_write_recovered_and_requires_confirmation(self):
        real_write = write_file

        def write_then_fail(resource, path, text, attempt):
            real_write(resource, path, text, attempt)
            raise OSError("Simulated interruption after replace")

        with patch("agentrick.runtime.write_file", side_effect=write_then_fail):
            run = self.runtime.start_workflow(self.session, "example", {})
            self.settle(run, "attention")
        self.restart()
        with self.assertRaisesRegex(ValueError, "Cannot resume"):
            self.runtime.control(run, "resume")
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            self.runtime.send(self.session, "Another run must wait")
        self.runtime.control(run, "confirm_complete", "success")
        self.runtime.control(run, "resume")
        self.settle(run, "complete")

    def test_recover_running_records_and_complete_outputs(self):
        run_id = self.runtime.start_workflow(self.session, "example", {})
        self.settle(run_id, "complete")
        run = self.runtime.current(run_id)
        run["state"] = "running"
        run["steps"]["success"] = new_step()
        run["steps"]["success"]["state"] = "running"
        run["steps"]["success"]["effect"] = {"path": "success.txt", "outputs": None}
        with self.runtime.store.transaction():
            self.runtime.store.put("runs", run)
        self.restart()
        result = self.settle(run_id, "attention")
        self.assertEqual(result["steps"]["test"]["state"], "complete")
        self.assertEqual(result["steps"]["success"]["state"], "uncertain")

    def test_paths_permissions_and_secret_exclusion(self):
        outside = Path(self.temp.name) / "other"
        outside.mkdir()
        (outside / "secret.txt").write_text("outside", encoding="utf-8")
        resource = self.runtime.register_folder(outside, "Read only", False)
        with self.assertRaisesRegex(ValueError, "read-only"):
            self.runtime.save_workflow(graph.example(), {"project": resource["id"]})
        local = {"root": str(self.data / "project"), "write": True}
        for name in ("../secret.txt", "a/../b", "C:/Windows", "a\\b", "a:stream", "CON.txt", ".env", "x.pem",
                     "/etc/passwd", "//server/name", " trailing.", "a//b"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                parts(name)
        target = self.data / "project" / "redirect"
        if os.name == "nt":
            created = subprocess.run(["cmd", "/c", "mklink", "/J", str(target), str(outside)],
                                     capture_output=True).returncode == 0
        else:
            target.symlink_to(outside, target_is_directory=True)
            created = True
        if created:
            with self.assertRaises((OSError, ValueError)):
                read_file(local, "redirect/secret.txt")
            with self.assertRaises((OSError, ValueError)):
                write_file(local, "redirect/secret.txt", "overwrite", "test")
            with self.assertRaises((OSError, ValueError)):
                approve(target)
        secret = "sk-proj-abcdefghijklmnopqrstuvwxyz"
        with self.assertRaisesRegex(ValueError, "credential"):
            write_file(local, "bad.txt", secret, "test")
        run = self.runtime.send(self.session, secret)
        self.settle(run, "complete")
        self.assertNotIn(secret, json.dumps(self.events(run)))
        self.assertNotIn(secret.encode(), (self.data / "agentrick.sqlite3-wal").read_bytes())


class GraphTest(unittest.TestCase):
    def test_invalid_graphs(self):
        definition = graph.example()
        for mutate, error in (
            (lambda g: g["edges"].append({"from": "success", "to": "test", "when": "always"}), "cycle"),
            (lambda g: g["edges"].pop(), "both pass and fail"),
            (lambda g: g["bindings"][2].update(out="summary"), "type mismatch"),
            (lambda g: g["bindings"].pop(), "missing"),
            (lambda g: g["nodes"].append({"id": "orphan", "type": "save", "resource": "project",
                                          "params": {"text": "result", "path": "orphan.txt"}}), "unreachable"),
            (lambda g: g["nodes"][0]["params"].update(path="C:/secret"), "relative paths"),
            (lambda g: g["resources"].update(project="read"), "permission mismatch"),
            (lambda g: g["nodes"][0]["params"].update(path=".env"), "protected"),
        ):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                copy_ = copy.deepcopy(definition)
                mutate(copy_)
                graph.validate(copy_)
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            graph.decode('{"format": 1, "format": 2}')

    def test_branch_binding_requires_a_value_on_selected_routes(self):
        definition = graph.example()
        for edge in definition["edges"]:
            if edge["from"] == "branch" and edge["when"] == "fail":
                edge["to"] = "merged"
        definition["edges"].append({"from": "success", "to": "merged", "when": "always"})
        definition["nodes"][-1]["id"] = "merged"
        definition["layout"].pop("failure")
        definition["bindings"][-1] = {"from": "success", "out": "text", "to": "merged", "in": "text"}
        with self.assertRaisesRegex(ValueError, "may be skipped"):
            graph.validate(definition)
        definition["nodes"][-1]["params"]["text"] = "Fallback"
        graph.validate(definition)

    def test_paid_profile_selection_stays_disabled(self):
        from agentrick.profiles import preferences

        for key in ("codex", "claude", "gemini", "deepseek"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "unverified"):
                preferences(settings(key))


if __name__ == "__main__":
    unittest.main()

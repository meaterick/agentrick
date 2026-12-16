import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from agentrick.worker import Remote, init_token

ROOT = Path(__file__).resolve().parent.parent


def free_port():
    with socket.socket() as endpoint:
        endpoint.bind(("127.0.0.1", 0))
        return endpoint.getsockname()[1]


class WorkerTest(unittest.TestCase):
    def test_job_continues_after_client_process_exits(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            root = Path(directory)
            token_path = root / "worker.token"
            init_token(token_path)
            credential = token_path.read_text(encoding="ascii").strip()
            port = free_port()
            url = f"http://127.0.0.1:{port}"
            child = subprocess.Popen([
                sys.executable, "-m", "agentrick", "worker", "serve", "--data", str(root / "data"),
                "--token-file", str(token_path), "--port", str(port),
            ], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, start_new_session=os.name != "nt")
            try:
                client = Remote(url, credential)
                deadline = time.monotonic() + 8
                while True:
                    try:
                        overview = client.overview()
                        break
                    except ValueError:
                        if time.monotonic() > deadline or child.poll() is not None:
                            self.fail("The independent worker did not become ready")
                        time.sleep(.04)
                self.assertTrue(overview["remote"])
                session = overview["selected"]
                with self.assertRaisesRegex(ValueError, "authentication"):
                    Remote(url, "invalid_" + "x" * 36).overview()
                with self.assertRaisesRegex(ValueError, "Unknown worker operation"):
                    client.call("register_folder", "/", "root", True)
                client_code = """
import json
import sys
from pathlib import Path
from agentrick.worker import Remote

url, path, session = sys.argv[1:]
remote = Remote(url, Path(path).read_text(encoding='ascii').strip())
run = remote.send(session, 'Continue after the client exits. ' * 45)
print(json.dumps({'id': run}))
"""
                request = subprocess.run([sys.executable, "-c", client_code, url, str(token_path), session],
                                         cwd=ROOT, check=True, capture_output=True, text=True, timeout=8)
                run_id = json.loads(request.stdout)["id"]
                with self.subTest(stage="after submit client exited"):
                    run = next(item for item in client.session(session)["runs"] if item["id"] == run_id)
                    self.assertIn(run["state"], {"queued", "running"})
                del client
                time.sleep(.4)
                reconnected = Remote(url, credential)
                deadline = time.monotonic() + 10
                while True:
                    result = reconnected.session(session)
                    run = next(item for item in result["runs"] if item["id"] == run_id)
                    if run["state"] == "complete":
                        break
                    self.assertLess(time.monotonic(), deadline, run)
                    time.sleep(.05)
                self.assertIn("Continue after the client exits", run["steps"]["message"]["outputs"]["text"])
                self.assertGreater(sum(event["kind"] == "stream" for event in result["events"]), 3)
                db = (root / "data" / "agentrick.sqlite3-wal").read_bytes()
                self.assertNotIn(credential.encode(), db)
            finally:
                if child.poll() is None:
                    if os.name == "nt":
                        child.terminate()
                    else:
                        child.send_signal(signal.SIGINT)
                _, errors = child.communicate(timeout=10)
                if os.name != "nt":
                    self.assertEqual(child.returncode, 0, errors.decode())


if __name__ == "__main__":
    unittest.main()

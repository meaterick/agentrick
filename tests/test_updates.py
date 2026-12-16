import hashlib
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request
from zipfile import ZipFile

from agentrick import __version__, updates

ROOT = Path(__file__).resolve().parent.parent

SUCCESSFUL_START = """
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--data", type=Path)
parser.add_argument("--slots", type=int)
parser.add_argument("--update-ready", type=Path)
parser.add_argument("--update-error")
args = parser.parse_args()
report = {"slots": args.slots, "error": args.update_error}
receipt = args.data / "started.tmp"
receipt.write_text(json.dumps(report), encoding="utf-8")
receipt.replace(args.data / "started.json")
if args.update_ready:
    args.update_ready.touch(exist_ok=False)
"""


def make_archive(path, version, entry=SUCCESSFUL_START):
    with ZipFile(path, "w") as archive:
        archive.writestr("__main__.py", entry)
        archive.writestr("agentrick/__main__.py", "")
        archive.writestr("agentrick/VERSION", version + "\n")
    return path.read_bytes()


def published(version, asset):
    release = updates.Release(version, len(asset), hashlib.sha256(asset).hexdigest())
    return release, {
        "draft": False, "prerelease": False, "tag_name": "v" + version,
        "assets": [{"name": updates.ASSET, "state": "uploaded", "size": release.size,
                    "digest": "sha256:" + release.sha256, "browser_download_url": release.download_url}],
    }


def read_version(path):
    with ZipFile(path) as archive:
        return archive.read("agentrick/VERSION").decode("ascii").strip()


class UpdatesTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(workspace.cleanup)
        self.workspace = Path(workspace.name).resolve()
        self.archive = self.workspace / "Agentrick.pyzw"
        self.data = self.workspace / "session data"
        self.data.mkdir()
        self.new_version = "10.12.0"

    def check(self, payload):
        with patch("agentrick.updates.open_release", return_value=io.BytesIO(json.dumps(payload).encode())) as opened:
            result = updates.check_for_update()
        opened.assert_called_once_with(updates.LATEST, "application/vnd.github+json")
        return result

    def test_check_only_offers_a_newer_stable_version(self):
        release, payload = published(self.new_version, b"archive")
        self.assertEqual(self.check(payload), release)
        self.assertIsNone(updates.release_from_metadata(payload, "10.12.0"))
        self.assertIsNone(updates.release_from_metadata(payload, "10.13.0"))
        for change in ({"prerelease": True}, {"draft": True}, {"tag_name": "v10.12.0-beta"}, {"assets": []}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.check({**payload, **change})
        with patch("agentrick.updates.open_release", side_effect=HTTPError(updates.LATEST, 404, "", None, None)):
            self.assertIsNone(updates.check_for_update())
        with patch("agentrick.updates.open_release", side_effect=HTTPError(updates.LATEST, 503, "", None, None)):
            with self.assertRaisesRegex(ValueError, "503"):
                updates.check_for_update()

    def test_rejects_missing_digest_wrong_repo_and_untrusted_redirects(self):
        _, payload = published(self.new_version, b"archive")
        original = payload["assets"][0]
        for change in (
            {"digest": None}, {"digest": "sha256:wrong"}, {"size": updates.MAX_PACKAGE + 1},
            {"browser_download_url": "https://github.com/other/project/releases/download/v10.12.0/Agentrick.pyzw"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.check({**payload, "assets": [{**original, **change}]})
        redirect = updates.ReleaseRedirect()
        request = Request(original["browser_download_url"])
        allowed = "https://release-assets.githubusercontent.com/file"
        self.assertEqual(redirect.redirect_request(request, None, 302, "", {}, allowed).full_url, allowed)
        for invalid in ("http://github.com/file", "https://github.com.example.com/file",
                        "https://github.com@other.example/file", "https://github.com:8443/file"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                redirect.redirect_request(request, None, 302, "", {}, invalid)

    def download(self, release, asset):
        with patch("agentrick.updates.open_release", return_value=io.BytesIO(asset)) as opened:
            folder = updates.download_update(release, self.archive)
        opened.assert_called_once_with(release.download_url, "application/octet-stream")
        return folder

    def test_download_rejects_damaged_and_mismatched_packages_without_changing_installed_file(self):
        installed = make_archive(self.archive, __version__)
        asset = make_archive(self.workspace / "source.pyzw", self.new_version)
        release, _ = published(self.new_version, asset)
        cases = [(release, b"x" * len(asset)), (release, asset[:-1]), (release, asset + b"x"),
                 (published("10.13.0", asset)[0], asset), (published("10.13.0", b"invalid zip")[0], b"invalid zip")]
        for expected, downloaded in cases:
            with self.subTest(version=expected.version, size=len(downloaded)), self.assertRaises(ValueError):
                self.download(expected, downloaded)
            self.assertEqual(self.archive.read_bytes(), installed)
            self.assertEqual(list(self.workspace.glob(".agentrick-update-*")), [])

    def run_install(self, entry):
        installed = make_archive(self.archive, __version__)
        asset = make_archive(self.workspace / "source.pyzw", self.new_version, entry)
        release, _ = published(self.new_version, asset)
        folder = self.download(release, asset)
        (self.data / "agentrick.sqlite3").write_bytes(b"saved session")
        process = updates.start_install(self.archive, folder, release, self.data, 3)
        try:
            self.assertEqual(self.archive.read_bytes(), installed)
            self.assertIsNone(process.poll())
            with process.stdin as signal:
                signal.write(b"1")
            self.assertEqual(process.wait(timeout=12), 0)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        self.assertFalse(folder.exists())
        self.assertEqual((self.data / "agentrick.sqlite3").read_bytes(), b"saved session")
        deadline = time.monotonic() + 5
        while not (self.data / "started.json").is_file():
            self.assertLess(time.monotonic(), deadline, "The desktop did not restart")
            time.sleep(.02)
        return json.loads((self.data / "started.json").read_text(encoding="utf-8"))

    def test_installs_in_separate_process_and_preserves_restart_arguments(self):
        interpreter = Path(sys.executable)
        if os.name == "nt":
            interpreter = interpreter.with_name("pythonw.exe")
            self.assertTrue(interpreter.is_file())
        with patch("agentrick.updates.sys.executable", str(interpreter)):
            report = self.run_install(SUCCESSFUL_START)
        self.assertEqual(read_version(self.archive), self.new_version)
        self.assertEqual(report, {"slots": 3, "error": None})

    def test_rolls_back_if_new_app_cannot_start(self):
        report = self.run_install("raise SystemExit(1)")
        self.assertEqual(read_version(self.archive), __version__)
        self.assertIn("previous version was kept", report["error"])

    def test_keeps_current_archive_if_install_is_aborted_before_shutdown(self):
        installed = make_archive(self.archive, __version__)
        asset = make_archive(self.workspace / "source.pyzw", self.new_version)
        release, _ = published(self.new_version, asset)
        folder = self.download(release, asset)
        process = updates.start_install(self.archive, folder, release, self.data, 3)
        process.stdin.close()
        self.assertEqual(process.wait(timeout=8), 0)
        self.assertEqual(self.archive.read_bytes(), installed)
        self.assertFalse(folder.exists())


if __name__ == "__main__":
    unittest.main()

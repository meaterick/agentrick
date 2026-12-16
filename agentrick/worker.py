import argparse
import hmac
import json
import secrets
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .runtime import Runtime

RPC = frozenset({
    "overview", "new_session", "select_session", "session", "configure_session",
    "workflow", "save_workflow", "send", "start_workflow", "control",
})


class Worker(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, runtime, token):
        self.runtime = runtime
        self.token = token
        super().__init__(("127.0.0.1", port), Handler)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        token = self.headers.get("Authorization", "").encode("utf-8")
        if not hmac.compare_digest(token, f"Bearer {self.server.token}".encode("utf-8")):
            self.reply(401, {"error": "Worker authentication required"})
            return
        if self.path != "/rpc" or self.headers.get_content_type() != "application/json":
            self.reply(404, {"error": "Unknown worker endpoint"})
            return
        self.connection.settimeout(10)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 1024 * 1024:
                raise ValueError("Invalid request size")
            request = json.loads(self.rfile.read(size))
            if (not isinstance(request, dict) or set(request) != {"method", "args"}
                    or not isinstance(request["method"], str) or request["method"] not in RPC
                    or not isinstance(request["args"], list)):
                raise ValueError("Unknown worker operation")
            method = getattr(self.server.runtime, request["method"])
            self.reply(200, {"result": method(*request["args"])})
        except (ValueError, TypeError, KeyError, OSError) as error:
            self.reply(400, {"error": Runtime.error_message(error)})


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Remote:
    def __init__(self, url, token):
        parsed = urlsplit(url)
        if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.port is None
                or parsed.path not in ("", "/") or parsed.username or parsed.password
                or parsed.query or parsed.fragment):
            raise ValueError("Enter the local SSH tunnel URL, e.g. http://127.0.0.1:8765")
        if len(token) < 32 or not token.isascii() or not all(char.isalnum() or char in "_-" for char in token):
            raise ValueError("Enter the worker token")
        self.url = f"http://127.0.0.1:{parsed.port}/rpc"
        self.token = token
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def __getattr__(self, method):
        if method not in RPC:
            raise AttributeError(method)
        return lambda *args: self.call(method, *args)

    def call(self, method, *args):
        data = json.dumps({"method": method, "args": args}).encode("utf-8")
        request = Request(self.url, data=data, headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.token}",
        })
        try:
            with self.opener.open(request, timeout=4) as response:
                return json.load(response)["result"]
        except HTTPError as error:
            with error:
                raise ValueError(json.load(error)["error"]) from None
        except OSError:
            raise ValueError("Worker unavailable. Check the SSH tunnel and worker service.") from None


def init_token(path):
    import os

    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as file:
        file.write(secrets.token_urlsafe(36) + "\n")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="agentrick worker")
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve")
    serve.add_argument("--data", type=Path, required=True)
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--slots", type=int, default=2)
    serve.add_argument("--token-file", type=Path, required=True)
    token = commands.add_parser("init-token")
    token.add_argument("path", type=Path)
    approve = commands.add_parser("approve")
    approve.add_argument("--data", type=Path, required=True)
    approve.add_argument("--write", action="store_true")
    approve.add_argument("name")
    approve.add_argument("folder", type=Path)
    args = parser.parse_args(argv)
    if args.command == "init-token":
        init_token(args.path)
        return
    if args.command == "approve":
        runtime = Runtime(args.data, remote=True)
        try:
            result = runtime.approve_folder(args.folder, args.name, args.write)
            print(f"{result['name']} · {result['id']}")
        finally:
            runtime.close()
        return
    if sys.platform != "win32" and args.token_file.stat().st_mode & 0o077:
        parser.error("The token file must be accessible only to the worker account")
    credential = args.token_file.read_text(encoding="ascii").strip()
    if len(credential) < 32 or not all(char.isalnum() or char in "_-" for char in credential):
        parser.error("Invalid credential file")
    runtime = Runtime(args.data, slots=args.slots, remote=True)
    server = Worker(args.port, runtime, credential)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        runtime.close()

import argparse
import os
import sys
from pathlib import Path

from agentrick import __version__


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "worker":
        from agentrick.worker import main as worker_main
        worker_main(sys.argv[2:])
        return

    parser = argparse.ArgumentParser(prog="agentrick")
    default = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share")) / "agentrick"
    parser.add_argument("--data", type=Path, default=default)
    parser.add_argument("--slots", type=int, default=2)
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument("--update-ready", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--update-error", help=argparse.SUPPRESS)
    args = parser.parse_args()

    from agentrick.desktop import Desktop
    from agentrick.runtime import Runtime
    app = Desktop(Runtime(args.data, args.slots))
    if args.update_ready:
        from agentrick.updates import confirm_startup

        app.after_idle(confirm_startup, args.update_ready)
    if args.update_error:
        from tkinter.messagebox import showerror

        app.after_idle(lambda: showerror("Agentrick update", args.update_error, parent=app))
    app.mainloop()
    if app.update_process:
        with app.update_process.stdin as signal:
            signal.write(b"1")


if __name__ == "__main__":
    main()

import argparse
import os
import sys
from pathlib import Path


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "worker":
        from agentrick.worker import main as worker_main
        worker_main(sys.argv[2:])
        return

    parser = argparse.ArgumentParser(prog="agentrick")
    default = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share")) / "agentrick"
    parser.add_argument("--data", type=Path, default=default)
    parser.add_argument("--slots", type=int, default=2)
    args = parser.parse_args()

    from agentrick.desktop import Desktop
    from agentrick.runtime import Runtime
    Desktop(Runtime(args.data, args.slots)).mainloop()


if __name__ == "__main__":
    main()

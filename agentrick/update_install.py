"""Install in a separate process after the desktop releases its data directory."""

import hashlib
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from zipfile import BadZipFile, ZipFile


def launch(path, arguments):
    return subprocess.Popen([sys.executable, str(path), *arguments],
                            stdin=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)


def wait_for_startup(process, marker, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if marker.is_file():
            return
        if process.poll() is not None:
            break
        time.sleep(0.05)
    if marker.is_file():
        return
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    raise ValueError("The new version did not open successfully.")


def lock_archive(file):
    if os.name == "nt":
        import msvcrt

        if file.tell() == 0:
            file.write(b"0")
            file.flush()
        file.seek(0)
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)


def install(archive, folder, digest, expected_version, arguments, timeout=20):
    package, backup, ready = folder / "Agentrick.pyzw", folder / "previous.pyzw", folder / "ready"
    replaced = False
    try:
        with ZipFile(archive) as installed:
            if installed.read("agentrick/VERSION").decode("ascii").strip() != expected_version:
                raise ValueError("The installed version changed. Check for updates again.")
        with package.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != digest:
                raise ValueError("The staged package failed its checksum check.")
        shutil.copy2(archive, backup)
        os.replace(package, archive)
        replaced = True
        process = launch(archive, [*arguments, "--update-ready", str(ready)])
        wait_for_startup(process, ready, timeout)
    except (OSError, ValueError, BadZipFile, KeyError) as error:
        if replaced:
            try:
                os.replace(backup, archive)
            except OSError as failure:
                raise OSError(f"Could not restore the previous version. Its archive is at {backup}.") from failure
        try:
            launch(archive, [*arguments, "--update-error", f"{error}\nThe previous version was kept."])
        finally:
            shutil.rmtree(folder, ignore_errors=True)
    else:
        shutil.rmtree(folder, ignore_errors=True)


def main():
    archive, folder, digest, expected_version, *args = sys.argv[1:]
    archive, folder = Path(archive), Path(folder)
    if (folder.parent != archive.parent or not folder.name.startswith(".agentrick-update-")
            or folder.resolve() != folder or archive.suffix.lower() not in {".pyzw", ".pyz"}):
        raise ValueError("Invalid update staging directory")
    if sys.stdin.buffer.read(1) != b"1":
        shutil.rmtree(folder, ignore_errors=True)
        return
    try:
        lock_path = archive.with_name(f".{archive.name}.update.lock")
        with lock_path.open("a+b") as lease:
            try:
                lock_archive(lease)
            except OSError:
                shutil.rmtree(folder, ignore_errors=True)
                launch(archive, [*args, "--update-error", "An update is already in progress. Check again later."])
                return
            install(archive, folder, digest, expected_version, args)
    except OSError as error:
        import tkinter as tk
        from tkinter import messagebox

        app = tk.Tk()
        app.withdraw()
        messagebox.showerror("Agentrick update", str(error), parent=app)
        app.destroy()


if __name__ == "__main__":
    main()

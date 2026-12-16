import queue
import shutil
import threading
import tkinter as tk
import webbrowser
from tkinter import messagebox

from . import __version__, updates
from .desktop import BG, MUTED, button, label, surface


class UpdateDialog:
    def __init__(self, app):
        self.app = app
        self.target = updates.installed_archive()
        self.release = None
        self.busy = False
        self.window = tk.Toplevel(app, bg=BG)
        self.window.title("Agentrick updates")
        self.window.transient(app)
        self.window.resizable(False, False)
        self.window.protocol("WM_DELETE_WINDOW", self.close)
        self.window.bind("<Escape>", lambda _: self.close())
        label(self.window, f"Installed version {__version__}", size=15, bold=True).pack(
            anchor="w", padx=18, pady=(15, 7))
        self.status = label(self.window, "Check GitHub for a newer stable version.", MUTED,
                            wraplength=425, justify="left", anchor="w", width=58, height=3)
        self.status.pack(fill="x", padx=18)
        actions = surface(self.window)
        actions.pack(fill="x", padx=18, pady=(7, 15))
        self.check_button = button(actions, "Check for updates", self.check, True)
        self.check_button.pack(side="left", padx=(0, 6))
        self.install_button = button(actions, "Install and restart" if self.target else "Open release", self.install)
        self.install_button.pack(side="left", padx=6)
        self.install_button.configure(state="disabled")
        self.close_button = button(actions, "Close", self.close)
        self.close_button.pack(side="right")
        self.window.grab_set()

    def close(self):
        if not self.busy:
            self.window.destroy()

    def run_task(self, work, complete, status):
        self.busy = True
        self.status.configure(text=status)
        self.check_button.configure(state="disabled")
        self.install_button.configure(state="disabled")
        self.close_button.configure(state="disabled")
        result = queue.Queue()

        def run():
            try:
                result.put((True, work()))
            except (OSError, ValueError) as error:
                result.put((False, str(error)))

        def poll():
            try:
                success, value = result.get_nowait()
            except queue.Empty:
                self.window.after(85, poll)
                return
            self.busy = False
            self.check_button.configure(state="normal")
            self.close_button.configure(state="normal")
            if success:
                complete(value)
            else:
                self.status.configure(text=value)
                if self.release:
                    self.install_button.configure(state="normal")

        threading.Thread(target=run, daemon=True).start()
        self.window.after(85, poll)

    def check(self):
        self.release = None
        self.run_task(updates.check_for_update, self.display, "Checking GitHub Releases…")

    def display(self, release):
        self.release = release
        if release is None:
            self.status.configure(text="No newer stable version is available.")
        else:
            note = "This installation can update and restart here." if self.target else "Open the release to download the packaged app."
            self.status.configure(text=f"Version {release.version} is available.\n{note}")
            self.install_button.configure(state="normal")

    def install(self):
        if not self.target:
            webbrowser.open(self.release.page)
            return
        editor = self.app.workflow_editor
        draft = bool(editor and editor.dirty) or bool(self.app.prompt.get("1.0", "end-1c").strip())
        message = "Install this update and restart Agentrick? Local runs can be resumed after the restart."
        if draft:
            message += "\n\nUnsaved prompts or workflow edits will be discarded."
        if not messagebox.askokcancel("Install update", message, parent=self.window):
            return
        self.run_task(lambda: updates.download_update(self.release, self.target), self.restart,
                      f"Downloading and verifying version {self.release.version}…")

    def restart(self, folder):
        try:
            self.app.update_process = updates.start_install(
                self.target, folder, self.release, self.app.local.directory, self.app.local.pool_size,
            )
        except OSError as error:
            shutil.rmtree(folder, ignore_errors=True)
            self.status.configure(text=f"Could not start the installer: {error}")
            self.install_button.configure(state="normal")
            return
        self.app.shutdown()

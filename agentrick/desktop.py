import json
import queue
import threading
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from . import graph, vault
from .runtime import ACTIVE
from .worker import Remote

BG = "#10151c"
SIDE = "#141b24"
PANEL = "#1a2430"
FIELD = "#111923"
LINE = "#2b394a"
INK = "#edf3f6"
MUTED = "#9bafc1"
GREEN = "#8ff0c2"
TEAL = "#31594e"
BLUE = "#83b6f6"
YELLOW = "#f3c485"
RED = "#f4a2a1"
UI = ("Segoe UI", 10)
MONO = ("Consolas", 10)
NODE_LABELS = {
    "read": "Read file", "write": "Write file", "test": "Test", "condition": "Condition",
    "parallel": "Parallel", "join": "Join", "agent": "Agent", "save": "Save result",
}


def dump(value):
    return json.dumps(value, indent=2, ensure_ascii=False)


def surface(parent, color=BG, **options):
    return tk.Frame(parent, bg=color, **options)


def label(parent, text, fg=INK, bg=BG, size=10, bold=False, **options):
    return tk.Label(parent, text=text, fg=fg, bg=bg,
                    font=("Segoe UI", size, "bold" if bold else "normal"), **options)


def button(parent, text, command, primary=False):
    return ttk.Button(parent, text=text, command=command, style="Primary.TButton" if primary else "TButton")


def editor(parent, **options):
    return tk.Text(parent, bg=FIELD, fg=INK, insertbackground=GREEN, selectbackground=TEAL,
                   relief="flat", borderwidth=0, font=MONO, padx=12, pady=9,
                   highlightthickness=1, highlightbackground=LINE, highlightcolor=GREEN, **options)


def text_dialog(parent, title, hint, initial, accept):
    window = tk.Toplevel(parent, bg=BG)
    window.title(title)
    window.transient(parent.winfo_toplevel())
    window.geometry("660x460")
    window.minsize(470, 290)
    label(window, hint, MUTED, wraplength=600, justify="left").pack(anchor="w", padx=20, pady=(18, 10))
    area = editor(window, wrap="word", undo=True)
    area.pack(fill="both", expand=True, padx=20)
    area.insert("1.0", initial)

    def apply():
        try:
            accept(area.get("1.0", "end-1c"))
        except (ValueError, OSError, KeyError, TypeError) as error:
            messagebox.showerror(title, str(error), parent=window)
            return
        window.destroy()

    footer = surface(window)
    footer.pack(fill="x", padx=20, pady=15)
    button(footer, "Apply", apply, True).pack(side="right")
    button(footer, "Cancel", window.destroy).pack(side="right", padx=8)
    window.bind("<Escape>", lambda _: window.destroy())
    window.grab_set()
    area.focus_set()


class Desktop(tk.Tk):
    def __init__(self, runtime):
        super().__init__()
        self.title("Agentrick")
        self.geometry("1200x790")
        self.minsize(900, 600)
        self.configure(bg=BG)
        self.protocol("WM_DELETE_WINDOW", self.shutdown)
        self.local = runtime
        self.client = runtime
        self.cloud_url = "http://127.0.0.1:8765"
        self.mode = "sessions"
        self.session_id = None
        self.data = {}
        self.session_data = {}
        self.runs = []
        self.event_cursor = 0
        self.log_queue = queue.Queue()
        self.fetching = False
        self.poll_thread = None
        self.run_id = None
        self.log_detail = {}
        self.session_rows = []
        self.run_rows = []
        self.workflow_editor = None
        self.update_process = None
        self.connection_generation = 0
        self.styles()
        self.layout()
        self.refresh_overview()
        self.show_session(self.data.get("selected"))
        self.poll_timer = self.after(50, self.tick)

    def styles(self):
        s = ttk.Style(self)
        s.theme_use("clam")
        s.configure(".", background=BG, foreground=INK, font=UI)
        s.configure("TButton", background=PANEL, foreground=INK, bordercolor=LINE,
                    padding=(10, 6), lightcolor=PANEL, darkcolor=PANEL)
        s.map("TButton", background=[("active", LINE)], foreground=[("disabled", MUTED)])
        s.configure("Primary.TButton", background=GREEN, foreground=BG, bordercolor=GREEN,
                    lightcolor=GREEN, darkcolor=GREEN, font=("Segoe UI", 10, "bold"))
        s.map("Primary.TButton", background=[("disabled", PANEL), ("active", "#b7f7da")],
              foreground=[("disabled", MUTED)])
        s.configure("TCombobox", fieldbackground=FIELD, foreground=INK, background=PANEL,
                    arrowcolor=MUTED, bordercolor=LINE, padding=4)
        s.map("TCombobox", fieldbackground=[("readonly", FIELD)], foreground=[("readonly", INK)])
        s.configure("TScrollbar", background=PANEL, troughcolor=FIELD, bordercolor=LINE, arrowcolor=MUTED)
        s.configure("Treeview", background=FIELD, fieldbackground=FIELD, foreground=INK,
                    bordercolor=LINE, rowheight=28)
        s.configure("Treeview.Heading", background=PANEL, foreground=MUTED, bordercolor=LINE)
        s.map("Treeview", background=[("selected", TEAL)])
        self.option_add("*TCombobox*Listbox.background", PANEL)
        self.option_add("*TCombobox*Listbox.foreground", INK)
        self.option_add("*TCombobox*Listbox.selectBackground", TEAL)

    def layout(self):
        header = surface(self, SIDE, height=61, highlightbackground=LINE, highlightthickness=1)
        header.pack(fill="x")
        header.pack_propagate(False)
        mark = label(header, ">_", GREEN, TEAL, 15, True, padx=8, pady=3)
        mark.pack(side="left", padx=(18, 9))
        label(header, "Agentrick", INK, SIDE, 17, True).pack(side="left", padx=(0, 25))
        button(header, "Sessions", self.to_sessions).pack(side="left", padx=3)
        button(header, "Workflows", self.to_workflows).pack(side="left", padx=3)
        button(header, "Updates", self.show_updates).pack(side="right", padx=(3, 16))
        button(header, "Profiles", self.show_profiles).pack(side="right", padx=3)
        button(header, "Worker", self.connect).pack(side="right", padx=3)
        self.location = label(header, "●  Local", GREEN, SIDE)
        self.location.pack(side="right", padx=12)

        self.body = surface(self)
        self.body.pack(fill="both", expand=True)
        self.session_page = surface(self.body)
        self.session_page.pack(fill="both", expand=True)
        self.session_page.columnconfigure(1, weight=1)
        self.session_page.rowconfigure(0, weight=1)

        side = surface(self.session_page, SIDE, width=216, highlightbackground=LINE, highlightthickness=1)
        side.grid(row=0, column=0, sticky="nsew")
        side.pack_propagate(False)
        label(side, "SESSIONS", MUTED, SIDE, 9, True).pack(anchor="w", padx=17, pady=(20, 11))
        button(side, "+  New session", self.new_session, True).pack(fill="x", padx=14, pady=(0, 12))
        self.sessions = self.listbox(side)
        self.sessions.pack(fill="both", expand=True, padx=9)
        self.sessions.bind("<<ListboxSelect>>", self.pick_session)
        button(side, "Approve folder…", self.approve_folder).pack(fill="x", padx=14, pady=(8, 14))

        middle = surface(self.session_page)
        middle.grid(row=0, column=1, sticky="nsew")
        title_bar = surface(middle)
        title_bar.pack(fill="x", padx=22, pady=(19, 12))
        self.session_label = label(title_bar, "New session", size=19, bold=True)
        self.session_label.pack(side="left")
        button(title_bar, "Session settings", self.session_settings).pack(side="right")
        self.context_label = label(middle, "", MUTED)
        self.context_label.pack(anchor="w", padx=23, pady=(0, 12))
        self.log = editor(middle, wrap="word", state="disabled")
        self.log.configure(bg=BG, highlightthickness=0, font=("Segoe UI", 11), padx=8, pady=8,
                           spacing1=3, spacing3=5)
        log_box = surface(middle)
        log_box.pack(fill="both", expand=True, padx=14, pady=(0, 10))
        self.log.pack(in_=log_box, side="left", fill="both", expand=True)
        scrollbar = ttk.Scrollbar(log_box, command=self.log.yview)
        scrollbar.pack(side="right", fill="y")
        self.log.configure(yscrollcommand=scrollbar.set)
        self.log.tag_configure("user", foreground=BLUE, font=("Segoe UI", 11, "bold"), spacing1=12)
        self.log.tag_configure("assistant", foreground=INK)
        self.log.tag_configure("meta", foreground=MUTED, font=MONO)
        self.log.tag_configure("alert", foreground=YELLOW, font=MONO)
        self.log.tag_configure("detail", foreground=GREEN, font=MONO)
        self.log.bind("<Double-Button-1>", self.open_log_detail)

        compose = surface(middle, SIDE, highlightbackground=LINE, highlightthickness=1)
        compose.pack(fill="x", padx=19, pady=(0, 17))
        self.prompt = editor(compose, height=4, wrap="word")
        self.prompt.configure(highlightthickness=0, bg=SIDE)
        self.prompt.pack(fill="x", padx=3, pady=3)
        self.prompt.bind("<Control-Return>", self.send_shortcut)
        actions = surface(compose, SIDE)
        actions.pack(fill="x", padx=9, pady=(2, 8))
        button(actions, "Run workflow…", self.run_workflow).pack(side="left")
        label(actions, "Ctrl+Enter", MUTED, SIDE, 9).pack(side="right", padx=9)
        self.send_button = button(actions, "Send", self.send, True)
        self.send_button.pack(side="right")
        self.stop_button = button(actions, "Stop", lambda: self.control("cancel", active=True))
        self.stop_button.pack(side="right", padx=5)

        inspect = surface(self.session_page, SIDE, width=265, highlightbackground=LINE, highlightthickness=1)
        inspect.grid(row=0, column=2, sticky="nsew")
        inspect.pack_propagate(False)
        label(inspect, "RUN HISTORY", MUTED, SIDE, 9, True).pack(anchor="w", padx=15, pady=(20, 11))
        self.run_list = self.listbox(inspect, height=8)
        self.run_list.pack(fill="x", padx=9)
        self.run_list.bind("<<ListboxSelect>>", self.pick_run)
        run_controls = surface(inspect, SIDE)
        run_controls.pack(fill="x", padx=10, pady=9)
        button(run_controls, "Pause", lambda: self.control("pause")).pack(side="left")
        button(run_controls, "Resume", lambda: self.control("resume")).pack(side="left", padx=5)
        button(run_controls, "Details", self.run_details).pack(side="left")
        label(inspect, "NODES / ATTEMPTS", MUTED, SIDE, 9, True).pack(anchor="w", padx=15, pady=(10, 8))
        self.node_list = ttk.Treeview(inspect, columns=("state",), show="tree headings", height=6)
        self.node_list.heading("#0", text="Node")
        self.node_list.heading("state", text="State")
        self.node_list.column("#0", width=110, stretch=True)
        self.node_list.column("state", width=92, stretch=False)
        self.node_list.pack(fill="both", expand=True, padx=10)
        self.node_list.bind("<Double-Button-1>", self.run_details)
        button(inspect, "Selected node…", self.node_controls).pack(fill="x", padx=10, pady=(9, 14))

    @staticmethod
    def listbox(parent, **options):
        return tk.Listbox(parent, bg=SIDE, fg=INK, selectbackground=TEAL, selectforeground=INK,
                          highlightthickness=0, relief="flat", borderwidth=0,
                          exportselection=False, activestyle="none", font=UI, **options)

    def report(self, title, call):
        try:
            return call()
        except (ValueError, OSError, KeyError, AttributeError, TypeError) as error:
            messagebox.showerror(title, str(error), parent=self)
            return None

    def refresh_overview(self):
        new_data = self.report("Agentrick", self.client.overview)
        if new_data is None:
            return
        self.data = new_data
        self.refresh_sessions()

    def refresh_sessions(self):
        self.session_rows = self.data.get("sessions", [])
        self.sessions.delete(0, "end")
        for index, item in enumerate(self.session_rows):
            self.sessions.insert("end", "  " + item["name"])
            if item["id"] == self.session_id:
                self.sessions.selection_set(index)

    def new_session(self):
        session = self.report("New session", self.client.new_session)
        if session:
            self.refresh_overview()
            self.show_session(session["id"])

    def pick_session(self, _event):
        selected = self.sessions.curselection()
        if not selected:
            return
        key = self.session_rows[selected[0]]["id"]
        if key != self.session_id:
            if self.report("Open session", lambda: self.client.select_session(key)):
                self.show_session(key)

    def show_session(self, key):
        self.session_id = key
        self.event_cursor = 0
        self.run_id = None
        self.runs = []
        self.session_data = {}
        self.log_detail.clear()
        self.log.configure(state="normal")
        self.log.delete("1.0", "end")
        self.log.configure(state="disabled")
        self.refresh_sessions()
        self.refresh_runs()
        self.prompt.focus_set()

    def to_sessions(self):
        if self.workflow_editor:
            self.workflow_editor.pack_forget()
        self.mode = "sessions"
        self.session_page.pack(fill="both", expand=True)

    def to_workflows(self):
        self.session_page.pack_forget()
        self.mode = "workflows"
        if self.workflow_editor is None:
            from .workflow_editor import WorkflowEditor
            self.workflow_editor = WorkflowEditor(self.body, self)
        self.workflow_editor.pack(fill="both", expand=True)

    def enqueue_poll(self):
        client, session, generation, cursor = self.client, self.session_id, self.connection_generation, self.event_cursor
        self.fetching = True

        def poll():
            try:
                data = client.session(session, cursor)
            except (OSError, ValueError) as error:
                data = error
            self.log_queue.put((session, generation, data))

        self.poll_thread = threading.Thread(target=poll, daemon=True)
        self.poll_thread.start()

    def tick(self):
        while True:
            try:
                session, generation, data = self.log_queue.get_nowait()
            except queue.Empty:
                break
            self.fetching = False
            if session == self.session_id and generation == self.connection_generation:
                if isinstance(data, Exception):
                    self.location.configure(text="●  Worker disconnected", fg=YELLOW)
                else:
                    self.location.configure(text="●  Cloud worker" if self.client is not self.local else "●  Local",
                                            fg=GREEN)
                    self.update_session(data)
        if self.session_id and not self.fetching:
            self.enqueue_poll()
        self.poll_timer = self.after(125, self.tick)

    def update_session(self, data):
        session = data["session"]
        if session != self.session_data:
            self.session_data = session
            self.session_label.configure(text=session["name"])
            model = session["profiles"]["order"][0]
            name = self.data.get("catalog", {}).get(model, {}).get("name", model)
            resource = next((item["name"] for item in self.data.get("resources", [])
                             if item["id"] == session["resource"]), session["resource"])
            self.context_label.configure(text=f"{name}   /   {resource}")
            for item in self.data.get("sessions", []):
                if item["id"] == session["id"] and item != session:
                    item.update(session)
                    self.refresh_sessions()
                    break
        if self.runs != data["runs"]:
            self.runs = data["runs"]
            self.refresh_runs()
        if data["events"]:
            self.log.configure(state="normal")
            follow = self.log.yview()[1] >= 0.97
            for event in data["events"]:
                self.event_cursor = event["seq"]
                self.append_event(event)
            self.log.configure(state="disabled")
            if follow:
                self.log.see("end")

    def append_event(self, event):
        body, kind = event["body"], event["kind"]
        node = body.get("node", "")
        if kind == "user":
            self.log.insert("end", "\nYou\n" + body["text"] + "\n", "user")
        elif kind == "stream":
            tag = "attempt_" + body["attempt"]
            ranges = self.log.tag_ranges(tag)
            if not ranges:
                self.log.insert("end", "\n" + body["profile"] + "\n", "detail")
                self.log.insert("end", body["text"], ("assistant", tag))
            elif self.log.compare(ranges[-1], "==", "end-1c"):
                self.log.insert("end", body["text"], ("assistant", tag))
            else:
                self.log.insert(ranges[-1], body["text"], ("assistant", tag))
        else:
            if kind == "tool":
                text = f"▶ {node} · {body['operation']} · {body['attempt'][:8]}"
            elif kind == "file":
                text = f"↳ {body['change']} {body['path']} · open diff"
            elif kind == "test":
                text = body["summary"]
            elif kind == "workflow":
                text = f"▶ {body['name']} · revision {body['revision'][:8]}"
            elif kind == "status":
                text = body["state"] + (f" · {body['message']}" if body.get("message") else "")
            elif kind == "profile_skip":
                text = f"↳ {body['profile']} skipped · shared quota group"
            elif kind == "profile":
                text = f"↳ {body['profile']} · {body['state']}" + (f" · {body['message']}" if body["message"] else "")
            elif kind == "handoff":
                text = f"↳ Handoff to {body['profile']} · {len(body['changes'])} change(s)"
            elif kind == "result":
                if node == "message":
                    return
                text = f"✓ {node} · {body.get('path', body.get('state', 'complete'))}"
            else:
                text = " · ".join(str(value) for value in (node, body.get("state"), body.get("message") or body.get("path"))
                                  if value)
            if not text:
                return
            tag = "event_" + str(event["seq"])
            self.log_detail[tag] = (kind, body)
            color = "detail" if kind in {"file", "test", "handoff", "result"} else "meta"
            if body.get("state") in {"quota", "failed", "attention", "waiting", "policy", "temporary"}:
                color = "alert"
            self.log.insert("end", "\n" + text, (color, tag))

    def open_log_detail(self, event):
        tags = self.log.tag_names(f"@{event.x},{event.y}")
        for tag in tags:
            if tag in self.log_detail:
                kind, data = self.log_detail[tag]
                detail = data.get("diff") if kind == "file" else dump(data)
                self.inspect(kind.title(), detail)
                break

    def inspect(self, title, text):
        window = tk.Toplevel(self, bg=BG)
        window.title(title)
        window.geometry("760x520")
        area = editor(window, wrap="word")
        area.pack(fill="both", expand=True, padx=16, pady=16)
        area.insert("1.0", text)
        area.configure(state="disabled")
        window.bind("<Escape>", lambda _: window.destroy())

    def refresh_runs(self):
        self.run_rows = self.runs
        if self.run_id not in {run["id"] for run in self.runs}:
            self.run_id = self.runs[0]["id"] if self.runs else None
        self.run_list.delete(0, "end")
        for index, run in enumerate(self.runs):
            self.run_list.insert("end", f"  {run['state']} · {run['name'][:19]}")
            if run["id"] == self.run_id:
                self.run_list.selection_set(index)
        self.refresh_nodes()
        active = any(run["state"] in ACTIVE for run in self.runs)
        blocked = active or any(run["state"] == "attention" for run in self.runs)
        self.send_button.configure(state="disabled" if blocked else "normal")
        self.stop_button.configure(state="normal" if active else "disabled")

    def pick_run(self, _event):
        selected = self.run_list.curselection()
        if selected:
            self.run_id = self.run_rows[selected[0]]["id"]
            self.refresh_nodes()

    def current_run(self):
        return next((run for run in self.runs if run["id"] == self.run_id), None)

    def refresh_nodes(self):
        selected = self.node_list.selection()
        self.node_list.delete(*self.node_list.get_children())
        run = self.current_run()
        if run:
            for key, step in run["steps"].items():
                self.node_list.insert("", "end", iid=key, text=key, values=(step["state"],))
            if selected and selected[0] in run["steps"]:
                self.node_list.selection_set(selected[0])

    def run_details(self, _event=None):
        run = self.current_run()
        if run:
            self.inspect("Run details", dump(run))

    def control(self, action, active=False):
        run = next((item for item in self.runs if item["state"] in ACTIVE), None) if active else self.current_run()
        if run:
            self.report("Run control", lambda: self.client.control(run["id"], action))

    def node_controls(self):
        run = self.current_run()
        selected = self.node_list.selection()
        if not run or not selected:
            return
        node = selected[0]
        step = run["steps"][node]
        if step["state"] in {"failed", "uncertain", "waiting"}:
            self.retry()
            return
        window = tk.Toplevel(self, bg=BG)
        window.title(f"Node: {node}")
        window.transient(self)
        label(window, f"{node} · {step['state']}", size=14, bold=True).pack(padx=16, pady=12)
        actions = surface(window)
        actions.pack(padx=16, pady=(0, 12))

        def apply(action):
            if self.report("Node control", lambda: self.client.control(run["id"], action, node)):
                window.destroy()

        for state, title, action in (
            ({"pending", "running"}, "Pause node", "pause_node"),
            ({"paused"}, "Resume node", "resume_node"),
            ({"pending", "running", "paused"}, "Cancel node", "cancel_node"),
        ):
            if step["state"] in state:
                button(actions, title, lambda operation=action: apply(operation)).pack(side="left", padx=3)
        button(actions, "Close", window.destroy).pack(side="right", padx=3)
        window.grab_set()

    def retry(self):
        run = self.current_run()
        selected = self.node_list.selection()
        if not run or not selected:
            return
        node = selected[0]
        step = run["steps"][node]
        if step["state"] == "uncertain":
            choice = messagebox.askyesnocancel(
                "Confirm interrupted write",
                f"Inspect {step['effect']['path']} in the approved folder.\n\n"
                "Yes: the expected write is present.\nNo: retry the operation.\nCancel: keep waiting.",
                parent=self,
            )
            if choice is None:
                return
            action = "confirm_complete" if choice else "confirm_retry"
        else:
            action = "retry"
        self.report("Node control", lambda: self.client.control(run["id"], action, node))

    def send_shortcut(self, _event):
        self.send()
        return "break"

    def send(self):
        if not self.session_id:
            return
        prompt = self.prompt.get("1.0", "end-1c")
        if self.report("Send prompt", lambda: self.client.send(self.session_id, prompt)):
            self.prompt.delete("1.0", "end")
            self.run_id = None

    def approve_folder(self):
        if self.client is not self.local:
            messagebox.showinfo("Remote folders", "Approve folders on the worker host.", parent=self)
            return
        folder = filedialog.askdirectory(parent=self, mustexist=True)
        if not folder:
            return
        writable = messagebox.askyesnocancel(
            "Folder permission", f"Approve access to {folder}?\n\n"
            "Yes: read and write.\nNo: read only.\nCancel: leave unapproved.", parent=self,
        )
        if writable is None:
            return
        if self.report("Approve folder", lambda: self.client.register_folder(folder, Path(folder).name, writable)):
            self.refresh_overview()

    def session_settings(self):
        if not self.session_data:
            return
        data = self.session_data
        window = tk.Toplevel(self, bg=BG)
        window.title("Session settings")
        window.transient(self)
        window.geometry("640x510")
        form = surface(window)
        form.pack(fill="both", expand=True, padx=18, pady=14)
        form.columnconfigure(1, weight=1)
        folders = {f"{item['name']} · {'read and write' if item['write'] else 'read only'} [{item['id'][:8]}]":
                   item["id"] for item in self.data["resources"]}
        models = {f"{item['name']} [{key}]": key for key, item in self.data["catalog"].items() if not item["reason"]}
        display = {key: name for name, key in models.items()}
        order = list(data["profiles"]["order"])

        def field(title, row):
            label(form, title, MUTED, anchor="w").grid(row=row, column=0, sticky="nw", padx=(0, 12), pady=7)

        field("Approved folder", 0)
        folder = ttk.Combobox(form, values=list(folders), state="readonly")
        folder.set(next(name for name, key in folders.items() if key == data["resource"]))
        folder.grid(row=0, column=1, sticky="ew", pady=6)
        field("Working files", 1)
        files = editor(form, height=3)
        files.grid(row=1, column=1, sticky="ew", pady=6)
        files.insert("1.0", "\n".join(data["files"]))
        label(form, "Enter one relative path per line.", MUTED).grid(row=2, column=1, sticky="w")
        field("Profile order", 3)
        listing = self.listbox(form, height=5)
        listing.grid(row=3, column=1, sticky="ew", pady=6)

        def repaint(selected=None):
            listing.delete(0, "end")
            for index, profile in enumerate(order):
                prefix = "Primary" if index == 0 else f"Fallback {index}"
                listing.insert("end", f"  {prefix} · {display[profile]}")
            if selected is not None and 0 <= selected < len(order):
                listing.selection_set(selected)

        def move(offset):
            selected = listing.curselection()
            if selected:
                source = selected[0]
                target = source + offset
                if 0 <= target < len(order):
                    order[source], order[target] = order[target], order[source]
                    repaint(target)

        def remove():
            selected = listing.curselection()
            if selected:
                order.pop(selected[0])
                repaint(min(selected[0], len(order) - 1))

        controls = surface(form)
        controls.grid(row=4, column=1, sticky="ew")
        choice = ttk.Combobox(controls, values=list(models), state="readonly", width=27)
        choice.current(0)
        choice.pack(side="left", fill="x", expand=True)

        def add():
            profile = models[choice.get()]
            if profile not in order:
                order.append(profile)
                repaint(len(order) - 1)

        for title, action in (("Add", add), ("↑", lambda: move(-1)), ("↓", lambda: move(1)), ("Remove", remove)):
            button(controls, title, action).pack(side="left", padx=(3, 0))
        field("Temporary limits", 5)
        retry_box = surface(form)
        retry_box.grid(row=5, column=1, sticky="ew", pady=6)
        retries = tk.StringVar(value=data["profiles"]["retries"])
        delay = tk.StringVar(value=data["profiles"]["delay_ms"])
        ttk.Spinbox(retry_box, from_=0, to=6, width=5, textvariable=retries).pack(side="left")
        label(retry_box, "retries", MUTED).pack(side="left", padx=(4, 12))
        ttk.Spinbox(retry_box, from_=0, to=10000, increment=50, width=7, textvariable=delay).pack(side="left")
        label(retry_box, "ms between tries", MUTED).pack(side="left", padx=4)

        def demo():
            files.delete("1.0", "end")
            files.insert("1.0", "sample.txt\nnew.txt")
            folder.set(next(name for name, key in folders.items() if key == "demo"))
            order[:] = ["mock-a", "mock-shared", "mock-b"]
            repaint(0)

        def save():
            def apply():
                profiles = {"order": order, "retries": int(retries.get()), "delay_ms": int(delay.get())}
                paths = [line.strip() for line in files.get("1.0", "end-1c").splitlines() if line.strip()]
                return self.client.configure_session(data["id"], folders[folder.get()], paths, profiles)

            if self.report("Session settings", apply):
                window.destroy()

        actions = surface(window)
        actions.pack(fill="x", padx=18, pady=(0, 15))
        button(actions, "Use handoff example", demo).pack(side="left")
        button(actions, "Save settings", save, True).pack(side="right")
        repaint(0)
        window.grab_set()

    def run_workflow(self):
        if not self.session_id:
            return
        self.refresh_overview()
        names = {f"{entry['name']} · {entry['id'][:8]}": entry["id"] for entry in self.data["workflows"]}
        if not names:
            return
        select = tk.Toplevel(self, bg=BG)
        select.title("Run workflow")
        select.transient(self)
        label(select, "Choose a saved workflow", size=14, bold=True).pack(anchor="w", padx=16, pady=13)
        combo = ttk.Combobox(select, values=list(names), state="readonly", width=41)
        combo.current(0)
        combo.pack(fill="x", padx=16, pady=(0, 12))

        def stage():
            key = names[combo.get()]
            select.destroy()
            item = self.report("Open workflow", lambda: self.client.workflow(key))
            if item:
                values = {key: spec.get("default") for key, spec in item["graph"]["inputs"].items()}
                session = self.session_id

                def launch(text):
                    self.client.start_workflow(session, key, graph.decode(text))
                    self.run_id = None

                text_dialog(self, "Workflow inputs", "Review the input values for this run.", dump(values), launch)

        button(select, "Continue", stage, True).pack(anchor="e", padx=16, pady=(0, 15))
        select.grab_set()

    def show_updates(self):
        from .updates_ui import UpdateDialog

        UpdateDialog(self)

    def show_profiles(self):
        rows = []
        for key, item in self.data.get("catalog", {}).items():
            rows.append(f"{item['name']}  [{key}]\n" + (item["reason"] or f"Quota group: {item['group']}"))
        self.inspect("Profiles", "\n\n".join(rows))

    def connect(self):
        window = tk.Toplevel(self, bg=BG)
        window.title("Execution worker")
        window.transient(self)
        label(window, "Cloud worker via SSH tunnel", size=15, bold=True).pack(anchor="w", padx=18, pady=14)
        label(window, "Local tunnel URL", MUTED).pack(anchor="w", padx=18)
        url = ttk.Entry(window, width=55)
        url.insert(0, self.cloud_url)
        url.pack(fill="x", padx=18, pady=(2, 10))
        label(window, "Worker token", MUTED).pack(anchor="w", padx=18)
        token = ttk.Entry(window, show="•", width=55)
        token.pack(fill="x", padx=18, pady=(2, 10))

        def use_remote():
            target = url.get().strip()
            secret = token.get().strip() or vault.credential(target) or ""
            client = Remote(target, secret)
            data = client.overview()
            vault.credential(target, secret)
            self.cloud_url = target
            self.switch(client, data)
            window.destroy()

        actions = surface(window)
        actions.pack(fill="x", padx=18, pady=(3, 16))
        button(actions, "Connect", lambda: self.report("Cloud worker", use_remote), True).pack(side="right")
        button(actions, "Use local worker", lambda: (self.switch(self.local, self.local.overview()), window.destroy()
                                                    )).pack(side="left")
        window.grab_set()

    def switch(self, client, data):
        self.connection_generation += 1
        self.client = client
        self.data = data
        if self.workflow_editor:
            self.workflow_editor.destroy()
            self.workflow_editor = None
        self.to_sessions()
        self.show_session(data["selected"])

    def shutdown(self):
        self.after_cancel(self.poll_timer)
        self.local.pause_for_exit()
        if self.client is self.local and self.poll_thread:
            self.poll_thread.join()
        self.destroy()
        self.local.close()

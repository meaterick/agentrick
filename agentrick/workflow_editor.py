import copy
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from . import graph
from .desktop import (BG, BLUE, FIELD, GREEN, INK, LINE, MUTED, NODE_LABELS, PANEL, RED, SIDE, TEAL,
                      YELLOW, button, dump, label, surface, text_dialog)
from .store import uid


class WorkflowEditor(tk.Frame):
    def __init__(self, parent, desktop):
        super().__init__(parent, bg=BG)
        self.desktop = desktop
        self.document = graph.blank()
        self.links = {}
        self.node_profiles = {}
        self.workflow_id = None
        self.selected = None
        self.undo_stack = []
        self.redo_stack = []
        self.zoom = 1.0
        self.drag = None
        self.dirty = False
        self.layout()
        self.refresh_picker()
        self.open_document("example")

    def layout(self):
        toolbar = surface(self, SIDE)
        toolbar.pack(fill="x", padx=12, pady=12)
        self.workflow_picker = ttk.Combobox(toolbar, state="readonly", width=28)
        self.workflow_picker.pack(side="left", padx=(8, 5))
        self.workflow_picker.bind("<<ComboboxSelected>>", self.pick_document)
        for name, action in (
            ("New", self.new), ("Clone", self.clone), ("Import", self.import_json), ("Export", self.export_json),
            ("Undo", self.undo), ("Redo", self.redo), ("Validate", self.check), ("Save", self.save),
        ):
            button(toolbar, name, action, name == "Save").pack(side="left", padx=3, pady=7)

        body = surface(self)
        body.pack(fill="both", expand=True, padx=12)
        body.columnconfigure(0, weight=1)
        body.rowconfigure(0, weight=1)
        stage = surface(body, FIELD, highlightbackground=LINE, highlightthickness=1)
        stage.grid(row=0, column=0, sticky="nsew")
        stage.columnconfigure(0, weight=1)
        stage.rowconfigure(1, weight=1)
        controls = surface(stage, SIDE)
        controls.grid(row=0, column=0, columnspan=2, sticky="ew")
        self.node_type = ttk.Combobox(controls, values=list(NODE_LABELS.values()), state="readonly", width=15)
        self.node_type.current(0)
        self.node_type.pack(side="left", padx=8, pady=6)
        button(controls, "+ Node", self.add).pack(side="left")
        button(controls, "−", lambda: self.zoom_by(1 / 1.15)).pack(side="right", padx=(2, 8))
        self.scale_label = label(controls, "100%", MUTED, SIDE)
        self.scale_label.pack(side="right", padx=5)
        button(controls, "+", lambda: self.zoom_by(1.15)).pack(side="right", padx=2)

        self.canvas = tk.Canvas(stage, bg=FIELD, highlightthickness=0, xscrollincrement=12, yscrollincrement=12)
        self.canvas.grid(row=1, column=0, sticky="nsew")
        horizontal = ttk.Scrollbar(stage, orient="horizontal", command=self.canvas.xview)
        vertical = ttk.Scrollbar(stage, command=self.canvas.yview)
        horizontal.grid(row=2, column=0, sticky="ew")
        vertical.grid(row=1, column=1, sticky="ns")
        self.canvas.configure(xscrollcommand=horizontal.set, yscrollcommand=vertical.set)
        self.canvas.bind("<ButtonPress-1>", self.press)
        self.canvas.bind("<B1-Motion>", self.move)
        self.canvas.bind("<ButtonRelease-1>", self.release)
        self.canvas.bind("<Double-Button-1>", lambda _: self.edit_node())
        self.canvas.bind("<Control-MouseWheel>", lambda e: self.zoom_by(1.15 if e.delta > 0 else 1 / 1.15))
        self.canvas.bind("<Control-Button-4>", lambda _: self.zoom_by(1.15))
        self.canvas.bind("<Control-Button-5>", lambda _: self.zoom_by(1 / 1.15))
        self.canvas.bind("<ButtonPress-2>", lambda e: self.canvas.scan_mark(e.x, e.y))
        self.canvas.bind("<B2-Motion>", lambda e: self.canvas.scan_dragto(e.x, e.y, gain=1))

        inspector = surface(body, SIDE, width=268, highlightbackground=LINE, highlightthickness=1)
        inspector.grid(row=0, column=1, sticky="ns", padx=(10, 0))
        inspector.pack_propagate(False)
        self.name = label(inspector, "", INK, SIDE, 15, True, wraplength=227, justify="left")
        self.name.pack(anchor="w", padx=14, pady=(14, 5))
        self.node_label = label(inspector, "", MUTED, SIDE, wraplength=228, justify="left")
        self.node_label.pack(anchor="w", padx=14, pady=(0, 12))
        for name, action in (
            ("Edit selected node…", self.edit_node), ("Duplicate selected node", self.duplicate),
            ("Remove selected node", self.remove), ("Set selected node as entry", self.set_entry),
        ):
            button(inspector, name, action).pack(fill="x", padx=12, pady=2)
        label(inspector, "WORKFLOW CONFIGURATION", MUTED, SIDE, 9, True).pack(anchor="w", padx=14, pady=(20, 9))
        for name, action in (
            ("Execution links…", self.edit_edges), ("Data bindings…", self.edit_bindings),
            ("Inputs and resource aliases…", self.metadata), ("Approved folder links…", self.link_folders),
            ("Per-node profile order…", self.profile_overrides), ("Run from session…", self.run),
        ):
            button(inspector, name, action).pack(fill="x", padx=12, pady=2)
        self.status = label(self, "", MUTED, anchor="w", justify="left", wraplength=880)
        self.status.pack(fill="x", padx=15, pady=10)

    def refresh_picker(self):
        self.desktop.refresh_overview()
        workflows = self.desktop.data.get("workflows", [])
        self.options = {f"{item['name']} · {item['id'][:8]}": item["id"] for item in workflows}
        self.workflow_picker["values"] = list(self.options)
        self.workflow_picker.set(next((name for name, key in self.options.items() if key == self.workflow_id), ""))

    def snapshot(self):
        return copy.deepcopy((self.document, self.links, self.node_profiles))

    def checkpoint(self, before=None):
        self.undo_stack.append(before if before is not None else self.snapshot())
        self.undo_stack = self.undo_stack[-60:]
        self.redo_stack.clear()
        self.dirty = True

    def restore(self, snapshot):
        self.document, self.links, self.node_profiles = snapshot
        self.dirty = True
        self.draw()

    def undo(self):
        if self.undo_stack:
            self.redo_stack.append(self.snapshot())
            self.restore(self.undo_stack.pop())

    def redo(self):
        if self.redo_stack:
            self.undo_stack.append(self.snapshot())
            self.restore(self.redo_stack.pop())

    def can_replace(self):
        return not self.dirty or messagebox.askyesno("Discard changes?", "Open another workflow and discard unsaved changes?",
                                                    parent=self)

    def pick_document(self, _event):
        key = self.options.get(self.workflow_picker.get())
        if key:
            if self.can_replace():
                self.open_document(key)
            else:
                self.refresh_picker()

    def open_document(self, key):
        item = self.desktop.report("Open workflow", lambda: self.desktop.client.workflow(key))
        if item:
            self.reset(item["graph"], item["links"], item.get("node_profiles", {}), key)

    def reset(self, document, links, profiles, key):
        self.document, self.links, self.node_profiles, self.workflow_id = document, links, profiles, key
        self.undo_stack.clear()
        self.redo_stack.clear()
        self.dirty = key is None
        self.selected = None
        self.refresh_picker()
        self.draw()

    def new(self):
        if self.can_replace():
            self.reset(graph.blank(), {}, {}, None)

    def clone(self):
        doc, links, overrides = self.snapshot()
        doc["name"] = (doc["name"][:92] + " copy")
        self.reset(doc, links, overrides, None)

    def check(self, alert=True):
        try:
            graph.validate(self.document)
            resources = {item["id"]: item for item in self.desktop.data["resources"]}
            for alias, permission in self.document["resources"].items():
                item = resources.get(self.links.get(alias))
                if not item:
                    raise ValueError(f"Connect an approved folder to {alias}")
                if permission == "write" and not item["write"]:
                    raise ValueError(f"{alias}: the approved folder is read-only")
        except (ValueError, TypeError, KeyError) as error:
            self.status.configure(text=str(error), fg=YELLOW)
            if alert:
                messagebox.showerror("Validate workflow", str(error), parent=self)
            return False
        self.status.configure(text="Workflow is valid.", fg=GREEN)
        return True

    def save(self):
        valid = self.desktop.report("Save workflow", lambda: graph.validate(self.document))
        if valid is None:
            return None
        item = self.desktop.report("Save workflow", lambda: self.desktop.client.save_workflow(
            self.document, self.links, self.workflow_id, self.node_profiles,
        ))
        if item:
            self.workflow_id = item["id"]
            self.dirty = False
            self.refresh_picker()
            self.check(alert=False)
        return item

    def run(self):
        if self.check() and self.save():
            self.desktop.to_sessions()
            self.desktop.run_workflow()

    def import_json(self):
        path = filedialog.askopenfilename(parent=self, filetypes=[("Workflow JSON", "*.json")])
        if not path:
            return

        def load():
            with Path(path).open(encoding="utf-8") as file:
                document = graph.decode(file.read(1024 * 1024 + 1))
            graph.validate(document)
            return document

        document = self.desktop.report("Import workflow", load)
        if document and self.can_replace():
            self.reset(document, {}, {}, None)
            self.check(alert=False)

    def export_json(self):
        if self.desktop.report("Export workflow", lambda: graph.validate(self.document)) is None:
            return
        path = filedialog.asksaveasfilename(parent=self, defaultextension=".json",
                                           filetypes=[("Workflow JSON", "*.json")])
        if path:
            self.desktop.report("Export workflow", lambda: Path(path).write_text(dump(self.document), encoding="utf-8"))

    def node(self):
        return next((item for item in self.document["nodes"] if item["id"] == self.selected), None)

    def add(self):
        kind = next(key for key, value in NODE_LABELS.items() if value == self.node_type.get())
        key = f"{kind}-{uid()[:6]}"
        position = [max(15, self.canvas.canvasx(40) / self.zoom), max(15, self.canvas.canvasy(72) / self.zoom)]
        self.checkpoint()
        item = {"id": key, "type": kind, "params": {}}
        if kind in graph.PERMISSION:
            alias = next((alias for alias, permission in self.document["resources"].items()
                          if permission == "write" or kind == "read"), "project")
            self.document["resources"].setdefault(alias, graph.PERMISSION[kind])
            if graph.PERMISSION[kind] == "write":
                self.document["resources"][alias] = "write"
            item["resource"] = alias
        self.document["nodes"].append(item)
        if not self.document["entry"]:
            self.document["entry"] = key
        self.document["layout"][key] = position
        self.selected = key
        self.draw()

    def edit_node(self):
        node = self.node()
        if node is None:
            return
        key = node["id"]
        inputs, outputs = graph.PORTS[node["type"]]
        initial = {name: value for name, value in node.items() if name not in {"id", "type"}}

        def apply(text):
            value = graph.decode(text)
            graph.fields(value, ("params",), ("resource", "delegate", "profile"))
            graph.fields(value["params"], (), inputs)
            graph.portable(value)
            self.checkpoint()
            index = self.document["nodes"].index(node)
            self.document["nodes"][index] = {"id": key, "type": node["type"], **value}
            self.draw()

        text_dialog(self, f"Edit {key}", f"Input ports {inputs}   Output ports {outputs}\n"
                    "An agent can specify the ID of a dedicated child agent in the delegate field.", dump(initial), apply)

    def duplicate(self):
        node = self.node()
        if node:
            self.checkpoint()
            duplicate = copy.deepcopy(node)
            duplicate.pop("delegate", None)
            key = f"{node['type']}-{uid()[:6]}"
            duplicate["id"] = key
            if node["id"] in self.node_profiles:
                self.node_profiles[key] = copy.deepcopy(self.node_profiles[node["id"]])
            self.document["nodes"].append(duplicate)
            x, y = self.document["layout"].get(node["id"], [35, 35])
            self.document["layout"][key] = [min(20000, x + 32), min(20000, y + 70)]
            self.selected = key
            self.draw()

    def remove(self):
        node = self.node()
        if node is None:
            return
        self.checkpoint()
        key = node["id"]
        self.document["nodes"].remove(node)
        self.document["layout"].pop(key, None)
        self.node_profiles.pop(key, None)
        for name in ("edges", "bindings"):
            self.document[name] = [item for item in self.document[name] if key not in (item["from"], item["to"])]
        for other in self.document["nodes"]:
            if other.get("delegate") == key:
                del other["delegate"]
        if self.document["entry"] == key:
            self.document["entry"] = ""
        self.selected = None
        self.draw()

    def set_entry(self):
        if self.node():
            self.checkpoint()
            self.document["entry"] = self.selected
            self.draw()

    def edit_collection(self, name, fields, hint):
        title = "Execution links" if name == "edges" else "Data bindings"
        options = ", ".join(item["id"] for item in self.document["nodes"])

        def apply(text):
            values = graph.decode(text)
            if not isinstance(values, list):
                raise ValueError("Enter a JSON list")
            for item in values:
                graph.fields(item, fields)
                if any(not isinstance(value, str) for value in item.values()):
                    raise ValueError("Connection fields must be strings")
            graph.portable(values)
            self.checkpoint()
            self.document[name] = values
            self.draw()

        text_dialog(self, title, hint + f"\nNode IDs: {options}", dump(self.document[name]), apply)

    def edit_edges(self):
        self.edit_collection("edges", ("from", "to", "when"),
                             'Fields: "from", "to", "when". Use "always", or "pass"/"fail" for a condition.')

    def edit_bindings(self):
        self.edit_collection("bindings", ("from", "out", "to", "in"),
                             'Fields: "from", "out", "to", "in". Use "$input" as the source for workflow inputs.')

    def metadata(self):
        initial = {key: self.document[key] for key in ("name", "inputs", "resources")}

        def apply(text):
            values = graph.decode(text)
            graph.fields(values, ("name", "inputs", "resources"))
            if (not isinstance(values["name"], str) or not isinstance(values["inputs"], dict)
                    or not isinstance(values["resources"], dict)):
                raise ValueError("Enter a name and objects for inputs and resources")
            graph.portable(values)
            self.checkpoint()
            self.document.update(values)
            self.links = {key: value for key, value in self.links.items() if key in values["resources"]}
            self.draw()

        text_dialog(self, "Workflow inputs and aliases",
                    'Declare inputs with "type" (text, bool, int) and optional "default". '
                    'Set each resource alias to "read" or "write".', dump(initial), apply)

    def link_folders(self):
        dialog = tk.Toplevel(self, bg=BG)
        dialog.title("Approved folder links")
        dialog.transient(self.winfo_toplevel())
        choices = {}
        for alias, permission in self.document["resources"].items():
            row = surface(dialog)
            row.pack(fill="x", padx=15, pady=7)
            label(row, f"{alias} · {permission}").pack(side="left", padx=(0, 12))
            folders = {"": ""}
            folders.update({f"{item['name']} [{item['id'][:8]}]": item["id"]
                            for item in self.desktop.data["resources"] if permission == "read" or item["write"]})
            combo = ttk.Combobox(row, values=list(folders), state="readonly", width=33)
            combo.set(next((name for name, key in folders.items() if key == self.links.get(alias)), ""))
            combo.pack(side="right")
            choices[alias] = combo, folders

        def save():
            self.checkpoint()
            self.links = {alias: folders[combo.get()] for alias, (combo, folders) in choices.items() if combo.get()}
            self.draw()
            dialog.destroy()

        button(dialog, "Apply", save, True).pack(anchor="e", padx=15, pady=10)
        dialog.grab_set()

    def profile_overrides(self):
        from .profiles import preferences

        def apply(text):
            values = graph.decode(text)
            if not isinstance(values, dict):
                raise ValueError("Enter an object keyed by agent node ID")
            agents = {node["id"] for node in self.document["nodes"] if node["type"] == "agent"}
            for key, settings in values.items():
                if key not in agents:
                    raise ValueError(f"Unknown agent node: {key}")
                preferences(settings)
            self.checkpoint()
            self.node_profiles = values
            self.draw()

        text_dialog(self, "Per-node profile order",
                    'For each agent ID set "order" to a list of mock profile IDs, plus "retries" and "delay_ms". '
                    "Profiles in the header lists available IDs.", dump(self.node_profiles), apply)

    def zoom_by(self, multiplier):
        self.zoom = max(0.45, min(2.2, self.zoom * multiplier))
        self.draw()
        return "break"

    def screen_position(self, key):
        if key in self.document["layout"]:
            x, y = self.document["layout"][key]
        else:
            index = next(i for i, node in enumerate(self.document["nodes"]) if node["id"] == key)
            x, y = 40 + index % 4 * 178, 58 + index // 4 * 95
        return x * self.zoom, y * self.zoom

    def press(self, event):
        self.canvas.focus_set()
        closest = self.canvas.find_withtag("current")
        tags = self.canvas.gettags(closest[0]) if closest else ()
        self.selected = next((tag[5:] for tag in tags if tag.startswith("node:")), None)
        if self.selected:
            x, y = self.screen_position(self.selected)
            self.drag = (self.canvas.canvasx(event.x) - x, self.canvas.canvasy(event.y) - y, self.snapshot())
        self.draw()

    def move(self, event):
        if not self.drag or not self.selected:
            return
        dx, dy, _ = self.drag
        x = min(20000, max(0, (self.canvas.canvasx(event.x) - dx) / self.zoom))
        y = min(20000, max(0, (self.canvas.canvasy(event.y) - dy) / self.zoom))
        self.document["layout"][self.selected] = [round(x), round(y)]
        self.draw()

    def release(self, _event):
        if self.drag:
            previous = self.drag[2]
            self.drag = None
            if self.document != previous[0]:
                self.checkpoint(previous)
                self.draw()

    def draw(self):
        self.canvas.delete("all")
        scale = self.zoom
        width, height = 147 * scale, 55 * scale
        positions = {item["id"]: self.screen_position(item["id"]) for item in self.document["nodes"]}
        xmax = max(880, max((x + width + 100 for x, _ in positions.values()), default=0))
        ymax = max(610, max((y + height + 100 for _, y in positions.values()), default=0))
        self.canvas.configure(scrollregion=(0, 0, xmax, ymax))
        for x in range(16, min(int(xmax), 2000), 24):
            for y in range(16, min(int(ymax), 1400), 24):
                self.canvas.create_oval(x, y, x + 1, y + 1, fill=LINE, outline="")
        for edge in self.document["edges"]:
            color = {"pass": GREEN, "fail": RED}.get(edge["when"], MUTED)
            self.draw_link(edge["from"], edge["to"], positions, width, height, color, False, edge["when"])
        for bind in self.document["bindings"]:
            self.draw_link(bind["from"], bind["to"], positions, width, height, BLUE, True, "")
        for node in self.document["nodes"]:
            if "delegate" in node:
                self.draw_link(node["id"], node["delegate"], positions, width, height, YELLOW, True, "delegate")
            key = node["id"]
            x, y = positions[key]
            tags = ("node:" + key,)
            entry = self.document["entry"] == key
            selected = key == self.selected
            color = GREEN if selected or entry else LINE
            self.canvas.create_rectangle(x, y, x + width, y + height, fill=TEAL if selected else PANEL,
                                         outline=color, width=2, tags=tags)
            self.canvas.create_text(x + 10 * scale, y + 15 * scale, text=NODE_LABELS[node["type"]],
                                    fill=INK, font=("Segoe UI", max(7, round(10 * scale)), "bold"),
                                    anchor="w", tags=tags)
            self.canvas.create_text(x + 10 * scale, y + 36 * scale, text=key[:23],
                                    fill=MUTED, font=("Consolas", max(6, round(8 * scale))), anchor="w", tags=tags)
        self.scale_label.configure(text=f"{scale:.0%}")
        self.name.configure(text=self.document["name"] + (" *" if self.dirty else ""))
        selected = self.node()
        extra = f"\nEntry: {self.document['entry']}" if self.document["entry"] else ""
        self.node_label.configure(text=(f"Selected: {selected['id']}" if selected else "Select a node") + extra)
        self.status.configure(text="Solid: execution   ·   Dashed blue: data   ·   Dashed yellow: delegation",
                              fg=MUTED)

    def draw_link(self, source, target, positions, width, height, color, dashed, branch):
        if source not in positions or target not in positions:
            return
        x1, y1 = positions[source]
        x2, y2 = positions[target]
        x1 += width
        offset = height * (0.72 if dashed else 0.46)
        y1 += offset
        y2 += offset
        middle = (x1 + x2) / 2
        self.canvas.create_line(x1, y1, middle, y1, middle, y2, x2, y2, smooth=True,
                                fill=color, width=1 if dashed else 2, arrow="last", dash=(5, 4) if dashed else ())
        if branch in {"pass", "fail", "delegate"}:
            self.canvas.create_text(middle, (y1 + y2) / 2 - 9, fill=color, text=branch,
                                    font=("Segoe UI", max(7, round(8 * self.zoom))))

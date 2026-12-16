"""Exercise the normal desktop controls on a machine with a display."""

import tempfile
import time
from pathlib import Path
from unittest.mock import patch

from agentrick.desktop import Desktop
from agentrick.runtime import Runtime
from agentrick.updates import Release
from agentrick.updates_ui import UpdateDialog

ROOT = Path(__file__).resolve().parent.parent


def pump(app, check, seconds=8):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        app.update()
        if check():
            return
        time.sleep(.015)
    raise AssertionError("Desktop state did not update")


def session_flow(directory):
    app = Desktop(Runtime(directory, slots=1))
    try:
        pump(app, lambda: app.session_data and app.log.get("1.0", "end").strip() == "")
        session = app.session_id
        app.prompt.insert("1.0", "Check streaming and stop. " * 40)
        app.send_button.invoke()
        pump(app, lambda: "Mock · Chat" in app.log.get("1.0", "end"))
        app.stop_button.invoke()
        pump(app, lambda: app.runs and app.runs[0]["state"] == "cancelled")
    finally:
        app.shutdown()
    return session


def resume_flow(directory, session):
    app = Desktop(Runtime(directory, slots=1))
    try:
        pump(app, lambda: "Check streaming and stop" in app.log.get("1.0", "end"))
        assert app.session_id == session
        app.prompt.insert("1.0", "Resume context")
        app.send_button.invoke()
        pump(app, lambda: "Previous request: Check streaming and stop" in app.log.get("1.0", "end"))
        pump(app, lambda: app.runs and app.runs[0]["state"] == "complete")
        app.to_workflows()
        workflow = app.workflow_editor
        app.update()
        assert workflow.document["entry"] == "read"
        x, y = workflow.document["layout"]["read"]
        workflow.canvas.event_generate("<Motion>", x=x + 20, y=y + 12)
        workflow.canvas.event_generate("<ButtonPress-1>", x=x + 20, y=y + 12)
        workflow.canvas.event_generate("<B1-Motion>", x=x + 90, y=y + 40)
        workflow.canvas.event_generate("<ButtonRelease-1>", x=x + 90, y=y + 40)
        app.update()
        dragged = workflow.document["layout"]["read"][:]
        assert dragged != [x, y]
        workflow.undo()
        assert workflow.document["layout"]["read"] == [x, y]
        workflow.redo()
        assert workflow.document["layout"]["read"] == dragged
        workflow.zoom_by(1.15)
        assert workflow.check(alert=False)
        workflow.clone()
        assert workflow.save()
        clone = workflow.workflow_id
        app.to_sessions()
        app.client.start_workflow(session, clone, {"expected": "missing"})
        pump(app, lambda: app.runs and app.runs[0]["type"] == "workflow" and app.runs[0]["state"] == "complete")
        pump(app, lambda: "FAIL: expected text was absent" in app.log.get("1.0", "end"))
        assert (Path(directory) / "project" / "failure.txt").exists()
        release = Release("10.12.0", 10, "0" * 64)
        with patch("agentrick.updates.check_for_update", return_value=release) as check:
            dialog = UpdateDialog(app)
            app.update()
            check.assert_not_called()
            dialog.check_button.invoke()
            pump(app, lambda: dialog.release == release)
            assert "Version 10.12.0" in dialog.status.cget("text")
            assert dialog.install_button.cget("text") == "Open release"
            dialog.close()
    finally:
        app.shutdown()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=ROOT) as workspace:
        resume_flow(workspace, session_flow(workspace))
    print("Desktop smoke passed")

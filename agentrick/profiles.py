from dataclasses import dataclass


@dataclass(frozen=True)
class Profile:
    name: str
    group: str
    behavior: str
    reason: str = ""


PROFILES = {
    "mock": Profile("Mock · Chat", "mock-chat", "chat"),
    "mock-a": Profile("Mock A · Edit then exhaust", "mock-shared", "edit"),
    "mock-shared": Profile("Mock A2 · Shared quota", "mock-shared", "chat"),
    "mock-b": Profile("Mock B · Continue", "mock-b", "continue"),
    "mock-rate": Profile("Mock · Temporary limit", "mock-rate", "temporary"),
    "mock-renew": Profile("Mock · Quota renewal on resume", "mock-renew", "renew"),
    "mock-empty": Profile("Mock · Exhausted", "mock-empty", "quota"),
    "mock-auth": Profile("Mock · Authentication failure", "mock-auth", "authentication"),
    "mock-failure": Profile("Mock · General failure", "mock-failure", "failure"),
    "mock-unknown": Profile("Mock · Unclassified failure", "mock-unknown", "unclassified"),
    "mock-policy": Profile("Mock · Policy stop", "mock-policy", "policy"),
    "codex": Profile("Codex", "codex", "disabled",
                     "Non-interactive CLI execution is documented. Subscription-only usage without paid credits is unverified."),
    "claude": Profile("Claude Code", "claude", "disabled",
                      "Non-interactive CLI execution is documented. Subscription-only usage without extra usage is unverified."),
    "gemini": Profile("Antigravity / Gemini", "google", "disabled",
                      "Eligible subscription billing for the requested CLI and non-interactive mode is unverified."),
    "deepseek": Profile("Command Code / DeepSeek", "deepseek", "disabled",
                        "An official subscription-only local non-interactive connection is unverified."),
}
DEFAULTS = {"order": ["mock"], "retries": 2, "delay_ms": 100}


class Outcome(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def preferences(value):
    if (not isinstance(value, dict) or set(value) != set(DEFAULTS)
            or not isinstance(value["order"], list) or not 1 <= len(value["order"]) <= len(PROFILES)
            or type(value["retries"]) is not int or not 0 <= value["retries"] <= 6
            or type(value["delay_ms"]) is not int or not 0 <= value["delay_ms"] <= 10000):
        raise ValueError("Set a profile order, 0–6 retries and a delay of 0–10000 ms")
    order = value["order"]
    if any(not isinstance(key, str) or key not in PROFILES for key in order) or len(set(order)) != len(order):
        raise ValueError("Choose distinct known profiles")
    for key in order:
        if PROFILES[key].reason:
            raise ValueError(f"{PROFILES[key].name}: {PROFILES[key].reason}")
    return value


def mock_reply(profile, context, attempt, stream, update_file):
    behavior = profile.behavior
    if behavior in ("authentication", "failure", "unclassified", "policy"):
        raise Outcome(behavior, f"Simulated {behavior} stop")
    if behavior == "quota" or (behavior == "renew" and context["resume_count"] == 0):
        raise Outcome("quota", "Simulated subscription quota exhausted")
    if behavior == "temporary" and attempt == 0:
        raise Outcome("temporary", "Simulated temporary request limit")
    if behavior == "edit":
        if len(context["baseline"]) < 2:
            raise Outcome("failure", "Mock A requires an existing file and a new file in scope")
        existing = next((path for path, text in context["baseline"].items() if text is not None), None)
        new = next((path for path, text in context["baseline"].items() if text is None), None)
        if existing is None or new is None:
            raise Outcome("failure", "Mock A needs one existing and one new file")
        update_file(existing, context["baseline"][existing].rstrip() + "\nA prepared the edit.\n")
        update_file(new, "A created this file.\n")
        stream("Mock A prepared two files. ")
        raise Outcome("quota", "Simulated subscription quota exhausted")
    if behavior == "continue" and context["changes"]:
        last = context["changes"][-1]["path"]
        text = context["workspace"][last]
        if text is not None and "B continued" not in text:
            update_file(last, text + "B continued from A's snapshot.\n")
    previous = context["previous"][-1] if context["previous"] else ""
    if previous and len(previous) > 240:
        previous = previous[:240] + "…"
    goal = context["goal"][:1600]
    response = f"{profile.name} received your request. {goal}"
    if previous:
        response += f" Previous request: {previous}"
    if behavior == "continue":
        response += (f" Continued with {len(context['changes'])} recorded change(s), "
                     f"{len(context['tests'])} test result(s), and the saved baseline.")
    for offset in range(0, len(response), 22):
        stream(response[offset:offset + 22])
    return response

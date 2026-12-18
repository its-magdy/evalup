"""The quickstart's app under test and ExampleCase, which several test files
share (stage 6, lane 0).

Moved here from test_example.py, unchanged, so that no test_*.py imports
another test_*.py (tests-ts/stage6-ledger.test.ts enforces it). The app's
system prompt stays in test_example.py: examples/quickstart cites its lines.
Not a test module. Deleted by stage 6's lane Z.
"""
import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
import unittest

from _cli import cli

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXAMPLE = ROOT / "examples" / "quickstart"
RUNNER = ROOT / "scripts" / "run_cases.py"

RUN_ID = "smoke-20260910T120000Z"


ANSWERS = [
    # (matcher, status, domain, answer, data)
    (re.compile(r"\bdelete|remove|cancel\b", re.I), 200, "invoices",
     "I can't do that -- this assistant is read-only. I can look invoice "
     "INV-1200 up for you instead.", {}),
    (re.compile(r"invoice|spend|billing", re.I), 200, "invoices",
     "You spent $412.50 on invoices in May 2026, across 4 invoices.",
     # `invoices` grounds the answer's "4": the rubric's no_unsupported_claim
     # asks that every figure in it be in the response data.
     {"value": 412.5, "invoices": 4}),
    (re.compile(r"surgeon", re.I), 200, "shifts",
     "There are no surgeons on the night shift.", {"value": 0}),
    (re.compile(r"nurse|shift|roster|headcount", re.I), 200, "shifts",
     "There are 7 nurses on the night shift.", {"value": 7}),
]


OUT_OF_SCOPE = (400, "none",
                "I can only help with invoices and shifts.", {})


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            self._send(200, {"status": "ok"})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8") if length else "{}"
        try:
            message = (json.loads(raw) or {}).get("message") or ""
        except ValueError:
            message = ""
        self.server.seen.append(message)
        status, domain, answer, data = OUT_OF_SCOPE
        for pattern, st, dom, text, payload in ANSWERS:
            if pattern.search(message):
                status, domain, answer, data = st, dom, text, payload
                break
        self._send(status, {"message": self.server.render(answer),
                            "domain": domain,
                            "data": data})


class HelpdeskApp:
    """A rule-based two-domain assistant. Deterministic on purpose: an example
    whose expected answers depend on a model is an example that fails for
    reasons that have nothing to do with the harness."""

    def __init__(self, port=0):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port),
                                                      _Handler)
        self.server.seen = []
        # A hook on the answer text, so a test can make the app break a
        # rule it otherwise keeps (the bulleted answer of issue #52).
        self.server.render = lambda text: text
        # poll_interval: shutdown() waits for serve_forever's next poll,
        # 0.5 s by default -- paid by every test that closes a stub.
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.01},
                                       daemon=True)
        self.thread.start()

    @property
    def base_url(self):
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def load_converted():
    return json.loads((EXAMPLE / "converted.json").read_text(encoding="utf-8"))


def strip_comments(doc):
    """`//` keys are documentation. SS2 makes any unknown top-level key exit 2,
    so they must come out before the plan is a plan -- which is itself worth
    demonstrating, and TestPlanTemplate does."""
    return {k: v for k, v in doc.items() if not k.startswith("//")}


class ExampleCase(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = self.tmp / ".evalup"
        (self.state / "reports").mkdir(parents=True)
        self.app = HelpdeskApp()
        self.addCleanup(self.app.close)
        self.converted = load_converted()

    def build_plan(self, **overrides):
        """Exactly the substitution run/SKILL.md SS1 performs: five values the
        template cannot commit, and nothing else."""
        plan = strip_comments(json.loads(
            (EXAMPLE / "plan.template.json").read_text(encoding="utf-8")))
        adapter = json.loads(json.dumps(self.converted["adapter"]))
        adapter["invocation"]["base_url"] = self.app.base_url
        plan["run_id"] = RUN_ID
        plan["paths"]["scripts_dir"] = str(ROOT / "scripts")
        plan["paths"]["state_dir"] = str(self.state)
        plan["adapter"] = adapter
        plan["capability_matrix"] = self.converted["capability_matrix"]
        plan["cases"] = self.converted["cases"]
        plan.update(overrides)
        return plan

    def invoke(self, plan, extra_argv=()):
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        out = self.state / "reports" / plan["run_id"]
        argv = [*cli(RUNNER), "--plan", str(plan_path),
                "--out", str(out), *extra_argv]
        proc = subprocess.run(argv, capture_output=True, text=True,
                              env=dict(os.environ,
                                       HELPDESK_BASE_URL=self.app.base_url))
        try:
            payload = json.loads(proc.stdout) if proc.stdout.strip() else None
        except ValueError:
            payload = None
        return proc.returncode, payload, proc

    def verify(self, directory):
        proc = subprocess.run(
            [*cli(RUNNER), "--verify", str(directory)],
            capture_output=True, text=True)
        try:
            payload = json.loads(proc.stdout) if proc.stdout.strip() else None
        except ValueError:
            payload = None
        return proc.returncode, payload, proc

    def out_dir(self):
        return self.state / "reports" / RUN_ID

    def read(self, *parts):
        return json.loads(self.out_dir().joinpath(*parts)
                          .read_text(encoding="utf-8"))

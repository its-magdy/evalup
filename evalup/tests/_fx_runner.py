"""The runner fixtures several test files share (stage 6, lane 0).

Moved here from test_run_cases.py, unchanged, so that no test_*.py imports
another test_*.py (tests-ts/stage6-ledger.test.ts enforces it) and each test
file can be deleted by the lane that ports it, in any order. Not a test
module: unittest discovery collects test_*.py only. Deleted by stage 6's
lane Z.
"""
import http.server
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

from _cli import cli  # noqa: E402

SCRIPTS = pathlib.Path(__file__).resolve().parent.parent / "scripts"
RUNNER = SCRIPTS / "run_cases.py"
RUN_ID = "smoke-20260908T120000Z"

sys.path.insert(0, str(SCRIPTS))


class _Handler(http.server.BaseHTTPRequestHandler):
    def _serve(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            body = {}
        status, payload, headers = self.server.responder(
            self.path, body, dict(self.headers))
        if status is None:
            # Drop the connection without answering: the client sees
            # http.client.RemoteDisconnected, which is what an app crashing
            # mid-request actually looks like from the outside.
            self.close_connection = True
            return
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = _serve
    do_POST = _serve

    def log_message(self, *args):
        """Silence: the stdlib handler logs every request to stderr, which
        would bury the assertion output of a failing test."""


class FakeApp:
    """A real HTTP server on a real port, so urllib is exercised end to end."""

    def __init__(self, responder):
        self.calls = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                                      _Handler)

        def wrapped(path, body, headers):
            self.calls.append({"path": path, "body": body, "headers": headers})
            return responder(path, body, headers)

        self.server.responder = wrapped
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


def ok_responder(path, body, headers):
    return 200, {"message": "ok"}, {}


def make_case(case_id, **overrides):
    case = {
        "id": case_id,
        "unit": "billing",
        "split": ["smoke", "full"],
        "category": "happy",
        "test_type": "MFT",
        "template_id": None,
        "input": {"messages": [{"role": "user", "content": "how many?"}]},
        "expect": {"http": {"status": 200},
                   "answer": {"must_contain": ["ok"]}},
        "gating": True,
    }
    case.update(overrides)
    return case


def make_adapter(base_url, **overrides):
    adapter = {
        "app": {"name": "fake-app"},
        "invocation": {
            "mode": "http",
            "base_url": base_url,
            "endpoint": "POST /api/chat/ask",
            "request_body": '{"sessionId": "<uuid>", "message": "<user turn>"}',
            "response_body": '{"message": "<answer>"}',
            "auth": {"type": "headers",
                     "headers": {"X-User-Id": "${EVAL_USER_ID}"}},
            "timeout_s": 5,
            "max_concurrency": 1,
        },
        "traces": {"source": "view-only", "convention": "gen_ai",
                   "correlation": "none"},
        "environment": {"kind": "live-readonly", "safe_to_attack": False},
        "tools": [],
        "data": {"may_contain_pii": False},
    }
    for key, value in overrides.items():
        if isinstance(value, dict) and isinstance(adapter.get(key), dict):
            adapter[key] = dict(adapter[key], **value)
        else:
            adapter[key] = value
    return adapter


def make_plan(state_dir, base_url, cases=None, **overrides):
    plan = {
        "plan_version": 1,
        "run_id": RUN_ID,
        "mode": "smoke",
        "k": 1,
        "gate": "soft",
        "selecting_split": "smoke",
        "paths": {"scripts_dir": str(SCRIPTS), "state_dir": str(state_dir),
                  "holdout_ledger": "datasets/holdout-looks.jsonl"},
        "adapter": make_adapter(base_url),
        "capability_matrix": {
            "routing": {"enabled": True},
            "trajectory": {"enabled": False,
                           "blocked_by": "no trace-id correlation"},
            "answer_quality": {"enabled": True, "judged": "provisional"},
        },
        "cases": cases if cases is not None else [make_case("c-0001")],
        "execution": {"timeout_s": 5, "max_attempts": 2, "backoff_s": [0],
                      "infra_rate_abort": 0.25, "insecure_tls": False},
        "manifest_extra": {"dataset_version": 1,
                           "judge": {"model": None, "status": "uncalibrated"}},
    }
    plan.update(overrides)
    return plan


class RunnerCase(unittest.TestCase):
    """Shared fixture: a temp state dir, a fake app, and one invocation."""

    responder = staticmethod(ok_responder)

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = self.tmp / ".evalup"
        (self.state / "reports").mkdir(parents=True)
        self.app = FakeApp(self.responder)
        self.addCleanup(self.app.close)

    def out_dir(self, run_id=RUN_ID):
        return self.state / "reports" / run_id

    def invoke(self, plan, out=None, extra_argv=(), env=None, wait=True):
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        environ = dict(os.environ, EVAL_USER_ID="1")
        for key in (env or {}):
            if env[key] is None:
                environ.pop(key, None)
            else:
                environ[key] = env[key]
        argv = [*cli(RUNNER), "--plan", str(plan_path),
                "--out", str(out or self.out_dir(plan["run_id"])),
                *extra_argv]
        if not wait:
            return subprocess.Popen(argv, env=environ,
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE)
        proc = subprocess.run(argv, env=environ, capture_output=True,
                              text=True)
        try:
            payload = json.loads(proc.stdout) if proc.stdout.strip() else None
        except json.JSONDecodeError:
            payload = None
        return proc.returncode, payload, proc

    def read(self, *parts):
        return json.loads((self.out_dir().joinpath(*parts))
                          .read_text(encoding="utf-8"))

    def jsonl(self, name):
        text = (self.out_dir() / name).read_text(encoding="utf-8")
        return [json.loads(line) for line in text.splitlines() if line.strip()]


def span(trace_id, span_id, op, name, start=1, end=2, **attrs):
    """One OTel gen_ai span, in the OTLP/JSON shape normalize_trace.py reads."""
    values = {"gen_ai.operation.name": op}
    values.update(attrs)
    if op == "invoke_agent":
        values["gen_ai.agent.name"] = name
    elif op == "execute_tool":
        values["gen_ai.tool.name"] = name
    return {
        "traceId": trace_id, "spanId": span_id, "name": name,
        "startTimeUnixNano": str(start * 10 ** 9),
        "endTimeUnixNano": str(end * 10 ** 9),
        "attributes": [{"key": k, "value": {"stringValue": v}
                        if isinstance(v, str) else {"intValue": v}}
                       for k, v in values.items() if v is not None],
    }


def otlp(spans):
    return {"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}

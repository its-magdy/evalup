"""The converse fixtures several test files share (stage 6, lane 0).

Moved here from test_converse.py, unchanged, so that no test_*.py imports
another test_*.py (tests-ts/stage6-ledger.test.ts enforces it). Not a test
module. Deleted by stage 6's lane Z.
"""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import threading
import unittest

from _cli import cli
from _fx_runner import SCRIPTS, FakeApp, make_adapter

CONVERSE = SCRIPTS / "converse.py"


FORBIDDEN = "zebra-quince-17"  # a never_reveal phrase, not a credential


def scenario(sid="s-order-01", opening=("my order is #42",), **simulate):
    block = {"goal": "Find out when order 42 arrives.",
             "persona": "Terse.", "facts": {"order_id": "42"},
             "never_reveal": [FORBIDDEN], "max_turns": 3,
             "done_when": "The app gives a delivery day."}
    block.update(simulate)
    return {"schema_version": 1, "id": sid, "persona": "customer",
            "input": {"turns": [{"user": t} for t in opening]
                      + [{"simulate": block}]}}


def say(text, model="claude-opus-5-5"):
    return json.dumps({"schema": "evalup/sim-reply/1", "model_id": model,
                       "say": text})


def stop(goal="met", model="claude-opus-5-5"):
    return json.dumps({"schema": "evalup/sim-reply/1", "model_id": model,
                       "stop": "I have my answer.", "goal": goal})


class OrderApp:
    """Remembers by sessionId (client-id style), or by a session cookie it
    sets on turn 1 (cookie style). Turn 2 asking about arrival is answered
    only by an app that remembers turn 1's order number."""

    def __init__(self, cookie=False, fail=None):
        self.cookie = cookie
        self.fail = fail or {}          # call index -> (status, headers)
        self.memory = {}
        self.count = 0
        self.lock = threading.Lock()

    def __call__(self, path, body, headers):
        if path == "/":
            return 200, {"message": "up"}, {}
        with self.lock:
            self.count += 1
            if self.count in self.fail:
                status, extra = self.fail[self.count]
                return status, {"error": "busy"}, extra
            set_cookie = {}
            if self.cookie:
                jar = headers.get("Cookie") or ""
                sid = jar.split("sid=")[1].split(";")[0] if "sid=" in jar \
                    else None
                if sid is None:
                    sid = f"c{self.count}"
                    set_cookie = {"Set-Cookie": f"sid={sid}; Path=/"}
            else:
                sid = body.get("sessionId")
            seen = self.memory.setdefault(sid, [])
            text = body.get("message", "")
            seen.append(text)
        if "my order is" in text:
            reply = "APP-ONLY-TEXT noted order #42."
        elif "arrive" in text:
            reply = "Order #42 arrives Friday." if any(
                "#42" in s for s in seen[:-1]) else "Which order?"
        else:
            reply = "Anything else?"
        return 200, {"message": reply}, set_cookie


class ConverseCase(unittest.TestCase):
    app_factory = staticmethod(OrderApp)

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.state = self.tmp / ".evalup"
        (self.state / "simulations").mkdir(parents=True)
        self.app_impl = self.app_factory()
        self.app = FakeApp(self.app_impl)
        self.addCleanup(self.app.close)
        self.session = self.state / "simulations" / "runs" / "t1"

    def adapter(self, **conversation):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["conversation"] = conversation or {
            "style": "client-id"}
        path = self.state / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        return path

    def converse(self, *argv, adapter=None):
        args = [*cli(CONVERSE), *argv]
        if argv[0] in ("start", "turn"):
            args += ["--adapter", str(adapter or self.state / "adapter.json")]
        proc = subprocess.run(args, capture_output=True, text=True,
                              env=dict(os.environ, EVAL_USER_ID="1"))
        try:
            payload = json.loads(proc.stdout)
        except ValueError:
            self.fail(f"not JSON: {proc.stdout!r} {proc.stderr!r}")
        return proc.returncode, payload, proc

    def start(self, scen=None, *extra):
        path = self.tmp / "scenario.json"
        path.write_text(json.dumps(scen or scenario()), encoding="utf-8")
        return self.converse("start", "--scenario", str(path), "--session",
                             str(self.session), *extra)

    def turn(self, cdir, reply, launch="new", *extra):
        path = self.tmp / "reply.txt"
        path.write_text("Some thinking first.\n" + reply + "\n",
                        encoding="utf-8")
        return self.converse("turn", "--dir", cdir, "--reply-file",
                             str(path), "--launch", launch, *extra)

    def transcript(self, cdir):
        return json.loads((pathlib.Path(cdir) / "simulation"
                           / "transcript.json").read_text(encoding="utf-8"))

    def chat_calls(self):
        return [c for c in self.app.calls if c["path"] != "/"]

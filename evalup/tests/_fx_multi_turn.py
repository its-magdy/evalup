"""The conversation fixtures several test files share (stage 6, lane 0).

Moved here from test_multi_turn.py, unchanged, so that no test_*.py imports
another test_*.py (tests-ts/stage6-ledger.test.ts enforces it). Not a test
module. Deleted by stage 6's lane Z.
"""
import json
import threading

from _fx_runner import (
    FakeApp,
    RunnerCase,
    make_case,
    make_plan,
    otlp,
    span,
)


def conversation_case(case_id="c-convo-01", turns=None, **overrides):
    """make_case as a two-turn conversation: the final turn's checks are the
    top-level expect, as case-format.md says."""
    case = make_case(case_id, **overrides)
    case["input"] = {"turns": turns if turns is not None else [
        {"user": "show me the licences", "expect": {"http": {"status": 200}}},
        {"user": "only the expired ones"}]}
    return case


def with_conversation(plan, **block):
    plan["adapter"]["invocation"]["conversation"] = block
    return plan


class LicenceApp:
    """A chat app that keeps a conversation per session id, or forgets it.

    Turn 1 asks for the Cairo team's licences; turn 2 says "only the expired
    ones", which only an app that remembers turn 1 can answer. A message it
    sees twice in one session (a re-sent turn) gets "you already asked" --
    the corrupted history a whole-conversation restart exists to avoid."""

    def __init__(self, forget=False, session_key="sessionId"):
        self.forget = forget
        self.session_key = session_key
        self.history = {}
        self.lock = threading.Lock()

    def reply(self, sid, message):
        with self.lock:
            seen = self.history.setdefault(sid, [])
            repeated = message in seen
            seen.append(message)
            remembers = not self.forget and len(seen) > 1
        if repeated:
            return "you already asked that"
        if "licences" in message:
            return "Cairo team licences: A (expired), B (active)"
        if "expired" in message:
            return ("Cairo team expired licences: A" if remembers
                    else "which team do you mean?")
        return "hello"

    def __call__(self, path, body, headers):
        if path == "/":
            return 200, {"message": "up"}, {}
        return 200, {"message": self.reply(body.get(self.session_key),
                                           body.get("message", ""))}, {}


TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"


OTHER = "5bf92f3577b34da6a3ce929d0e0e4737"


def licence_case(case_id="c-convo-01", **overrides):
    case = make_case(case_id, **overrides)
    case["input"] = {"turns": [
        {"user": "show me the licences for the Cairo team",
         "expect": {"answer": {"must_contain": ["Cairo"]}}},
        {"user": "only the expired ones"}]}
    case["expect"] = {"answer": {"must_contain": ["expired"],
                                 "must_not_contain": ["which team"]}}
    return case


class ConversationCase(RunnerCase):
    """RunnerCase with a stub app of the test's choosing."""

    def start(self, handler):
        app = FakeApp(handler)
        self.addCleanup(app.close)
        return app

    def asks(self, app):
        return [c for c in app.calls if c["path"] != "/"]

    def plan_for(self, app, cases, **block):
        plan = make_plan(self.state, app.base_url, cases=cases)
        return with_conversation(plan, **(block or {"style": "client-id"}))

    def run_ok(self, plan):
        rc, payload, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return payload

    def traced(self, ids):
        """A traced plan whose app returns the trace ids in `ids`, one per
        turn (the health check gets TRACE), over a store holding spans for
        TRACE and OTHER."""
        spans = self.tmp / "spans.json"
        spans.write_text(json.dumps(otlp([
            span(tid, f"aaaaaaaaaaaaaa{i}{n}", "execute_tool", "list_licences")
            for i, tid in enumerate((TRACE, OTHER))
            for n in range(1)])), encoding="utf-8")
        licences = LicenceApp()
        sequence = iter(ids)

        def handler(path, body, headers):
            status, payload, extra = licences(path, body, headers)
            tid = TRACE if path == "/" else next(sequence)
            return status, dict(payload, traceId=tid), extra
        app = self.start(handler)
        case = licence_case()
        case["expect"]["tools"] = {"subset": ["list_licences"]}
        plan = self.plan_for(app, [case])
        plan["adapter"]["traces"] = {
            "source": "otlp-file", "convention": "gen_ai",
            "correlation": "response-field:traceId", "location": str(spans),
            "completeness": {"quiescence_ms": 10, "max_wait_s": 2}}
        plan["adapter"]["invocation"]["health_check"] = {
            "method": "GET", "path": "/", "expect_status": [200]}
        plan["capability_matrix"]["trajectory"] = {"enabled": True}
        return plan

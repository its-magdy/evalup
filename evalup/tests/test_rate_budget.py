#!/usr/bin/env python3
"""Tests for the declared rate budget, adapter.invocation.rate_limit (#76).

The budget paces every app call the runner makes, retries included, so a
rate-limited app never sees more than N calls in a window. With no budget
declared, nothing the runner sends or writes changes.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
"""
import json
import pathlib
import shlex
import sys
import threading
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_run_cases import (  # noqa: E402 - the shared fixtures
    SCRIPTS,
    FakeApp,
    RunnerCase,
    make_case,
    make_plan,
)

sys.path.insert(0, str(SCRIPTS))


class FakeClock:
    """A clock that moves only when the budget sleeps or a call takes time."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        assert seconds > 0
        self.now += seconds


def most_in_any_window(times, window):
    """The largest number of `times` inside one half-open window
    [t, t + window), over every t: checking each time as a window's start is
    enough, since sliding a window's start up to its first member loses none
    of them."""
    times = sorted(times)
    return max((sum(1 for u in times if t <= u < t + window) for t in times),
               default=0)


class ArrivalLog:
    """A responder that records when each request arrived and answers 429
    to every third chat request, so retries are part of the traffic."""

    def __init__(self, every=3):
        self.arrivals, self.every, self.asks = [], every, 0
        self.lock = threading.Lock()

    def __call__(self, path, body, headers):
        with self.lock:
            self.arrivals.append(time.monotonic())
            if path == "/":
                return 200, {"message": "up"}, {}
            self.asks += 1
            if self.every and self.asks % self.every == 0:
                return 429, {"error": "slow down"}, {}
        return 200, {"message": "ok"}, {}


class TestPacedRun(RunnerCase):
    """The runner as a subprocess against a real HTTP server."""

    def run_with(self, responder, rate_limit, cases=4, extra_argv=(),
                 declare_null=False):
        app = FakeApp(responder)
        self.addCleanup(app.close)
        plan = make_plan(self.state, app.base_url,
                         cases=[make_case(f"c-{i:04d}") for i in range(cases)])
        plan["execution"]["max_attempts"] = 3
        plan["execution"]["backoff_s"] = [0, 0]
        if rate_limit is not None or declare_null:
            plan["adapter"]["invocation"]["rate_limit"] = rate_limit
        rc, payload, proc = self.invoke(plan, extra_argv=extra_argv)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return payload

    def run_log(self):
        path = self.out_dir() / "run.log"
        return [json.loads(line) for line in
                path.read_text(encoding="utf-8").splitlines()]

    def test_no_window_receives_more_than_n_retries_included(self):
        app = ArrivalLog()
        self.run_with(app, {"requests": 2, "window_s": 0.5}, cases=5)
        # Health check + 5 cases, asks 3 and 6 a 429 retried: 8 calls.
        self.assertEqual(len(app.arrivals), 1 + 5 + 2)
        self.assertLessEqual(most_in_any_window(app.arrivals, 0.5), 2)
        retries = [r for r in self.run_log() if r["event"] == "retry"]
        self.assertEqual(len(retries), 2)
        self.assertTrue(any(r["event"] == "pace" for r in self.run_log()))
        manifest = self.read("manifest.yaml")
        self.assertEqual(manifest["invocation"]["rate_limit"],
                         {"requests": 2, "window_s": 0.5})
        # Pacing is transport: the verdicts are the unpaced run's.
        self.assertEqual({v["verdict"] for v in
                          self.jsonl("verdicts_for_stats.jsonl")}, {"pass"})

    def test_a_conversation_restart_is_paced(self):
        """A 429 on a turn restarts the whole conversation (multi-turn.md
        SS3); every resent turn is an attempt the budget counts."""
        app = ArrivalLog()
        server = FakeApp(app)
        self.addCleanup(server.close)
        cases = []
        for i in range(2):
            case = make_case(f"c-convo-{i:02d}")
            case["input"] = {"turns": [{"user": "first"},
                                       {"user": "second"}]}
            cases.append(case)
        plan = make_plan(self.state, server.base_url, cases=cases)
        plan["execution"]["max_attempts"] = 3
        plan["execution"]["backoff_s"] = [0, 0]
        plan["adapter"]["invocation"]["conversation"] = {"style": "client-id"}
        plan["adapter"]["invocation"]["rate_limit"] = {"requests": 2,
                                                       "window_s": 0.5}
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        # Health check, 2 turns, then a 429 on turn 1 and both turns again.
        self.assertEqual(len(app.arrivals), 1 + 2 + 1 + 2)
        self.assertLessEqual(most_in_any_window(app.arrivals, 0.5), 2)
        self.assertTrue(any(r["event"] == "retry"
                            and r.get("restart") == "conversation"
                            for r in self.run_log()))

    def test_min_interval(self):
        app = ArrivalLog(every=0)
        self.run_with(app, {"min_interval_s": 0.2}, cases=3)
        gaps = [b - a for a, b in zip(app.arrivals, app.arrivals[1:])]
        self.assertEqual(len(gaps), 3)
        self.assertGreaterEqual(min(gaps), 0.2)

    def test_no_budget_writes_what_it_always_did(self):
        app = ArrivalLog()
        self.run_with(app, None, cases=5)
        self.assertEqual(len(app.arrivals), 8)
        self.assertFalse(any(r["event"] == "pace" for r in self.run_log()))
        manifest = self.read("manifest.yaml")
        self.assertEqual(sorted(manifest["invocation"]),
                         ["mode", "response_format", "sse", "timeout_enforced",
                          "timeout_s", "url"])

    def test_a_null_block_is_no_budget(self):
        app = ArrivalLog()
        self.run_with(app, None, cases=5, declare_null=True)
        self.assertEqual(len(app.arrivals), 8)
        self.assertNotIn("rate_limit",
                         self.read("manifest.yaml")["invocation"])

    def test_dry_run_states_the_pace(self):
        payload = self.run_with(ArrivalLog(), {"requests": 2, "window_s": 600},
                                cases=5, extra_argv=["--dry-run"])
        self.assertEqual(payload["app_calls_planned"], 5)
        self.assertEqual(payload["app_calls_max"], 15)
        self.assertEqual(payload["pace_floor_s"], 1200)    # calls 3 and 5
        self.assertEqual(payload["pace_max_s"], 7 * 600)
        self.assertEqual(payload["rate_limit"],
                         {"requests": 2, "window_s": 600})
        self.assertIn("retries included", payload["pace_note"])
        # #144: 1200 s fits under the 30-minute background cap.
        self.assertNotIn("resume_expected", payload)

    def test_a_pace_at_the_background_cap_says_a_resume_is_coming(self):
        # #144: 7 calls at 2 per 600 s is a 1800 s floor -- the cap itself,
        # and latency adds to it.
        payload = self.run_with(ArrivalLog(), {"requests": 2, "window_s": 600},
                                cases=7, extra_argv=["--dry-run"])
        self.assertEqual(payload["pace_floor_s"], 1800)
        block = payload["resume_expected"]
        self.assertEqual(block["gap_s"], 600)
        argv = shlex.split(block["command"])
        self.assertEqual(argv[:4], ["evalup", "run-cases", "--plan",
                                    str(self.tmp / "plan.json")])
        self.assertEqual(argv[4:7], ["--out", payload["out"], "--resume"])
        self.assertEqual(argv[7], "--not-before")
        self.assertNotIn("--baseline-verdicts", argv)
        self.assertIn("no new holdout look", block["note"])
        self.assertIn("600 s", block["note"])

    def test_dry_run_without_a_budget_is_unchanged(self):
        payload = self.run_with(ArrivalLog(), None, extra_argv=["--dry-run"])
        for key in ("rate_limit", "pace_floor_s", "pace_max_s", "pace_note"):
            self.assertNotIn(key, payload)

    def test_a_malformed_budget_is_exit_2_before_any_call(self):
        app = ArrivalLog()
        server = FakeApp(app)
        self.addCleanup(server.close)
        plan = make_plan(self.state, server.base_url)
        plan["adapter"]["invocation"]["rate_limit"] = {"requests": 20}
        rc, payload, proc = self.invoke(plan)
        self.assertEqual(rc, 2, proc.stdout + proc.stderr)
        self.assertIn("go together", payload["error"])
        self.assertEqual(app.arrivals, [])


if __name__ == "__main__":
    unittest.main()

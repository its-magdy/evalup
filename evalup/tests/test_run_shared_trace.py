"""#195: a single-turn case whose trace id is not its own.

docs/runner-contract.md SS7: when a response's trace id was already returned
earlier in the run -- by another repeat of the case, or by an earlier case --
every trace-dependent layer of the repeat is `unscorable`, naming the id, and
it reads no trace. The conversation rule (test_multi_turn.TestSharedTraceId)
is the one being followed. Distinct ids must leave a run byte for byte as it
was.
"""

import itertools
import json
import os
import pathlib
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from _cli import bun_argv  # noqa: E402
from test_run_cases import (  # noqa: E402 - the shared fixtures
    SCRIPTS,
    RunnerCase,
    make_case,
    make_plan,
    otlp,
    span,
)

TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
OTHER = "5bf92f3577b34da6a3ce929d0e0e4737"
THIRD = "6bf92f3577b34da6a3ce929d0e0e4738"
HEALTH = "7bf92f3577b34da6a3ce929d0e0e4739"
TRACE_LAYERS = ("trajectory", "tool_selection", "loops", "authz")


class SharedTraceCase(RunnerCase):
    """A traced run whose app answers each case request with the next id
    `use()` names (the health check gets HEALTH), over a store holding one
    list_invoices call for every id. The body carries the same call for a
    `traces.source: response` run; a store-read run ignores it."""

    def setUp(self):
        super().setUp()
        self.spans = self.tmp / "spans.json"
        self.spans.write_text(json.dumps(otlp([
            item for n, tid in enumerate((TRACE, OTHER, THIRD, HEALTH))
            for item in (
                span(tid, f"aaaaaaaaaaaaaa{n}1", "invoke_agent", "units"),
                span(tid, f"aaaaaaaaaaaaaa{n}2", "execute_tool",
                     "list_invoices"))])), encoding="utf-8")
        self.use(())

    @classmethod
    def responder(cls, path, body, headers):
        calls = [{"name": "list_invoices", "arguments": "{}"}]
        tid = HEALTH if path == "/health" else next(cls.sent)
        return 200, {"message": "ok", "traceId": tid,
                     "tool_calls": calls}, {}

    def use(self, ids):
        type(self).sent = iter(ids)

    def traced_plan(self, cases, k=1):
        for case in cases:
            case["expect"]["tools"] = {"subset": ["list_invoices"]}
            case["expect"]["route"] = "units"
        plan = make_plan(self.state, self.app.base_url, cases=cases, k=k)
        plan["adapter"]["traces"] = {
            "source": "otlp-file", "convention": "gen_ai",
            "correlation": "response-field:traceId",
            "location": str(self.spans),
            "completeness": {"quiescence_ms": 10, "max_wait_s": 2}}
        plan["adapter"]["invocation"]["health_check"] = {
            "method": "POST", "path": "/health", "expect_status": [200]}
        plan["capability_matrix"]["trajectory"] = {"enabled": True}
        return plan

    def run_ok(self, plan, **kwargs):
        rc, payload, proc = self.invoke(plan, **kwargs)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return payload

    def assert_shared(self, layers, *needles):
        for name in TRACE_LAYERS:
            if name == "authz" or name == "tool_selection":
                # Not asserted by these cases: n/a stays n/a.
                self.assertEqual(layers[name]["verdict"], "n/a", name)
                continue
            self.assertEqual(layers[name]["verdict"], "unscorable", name)
            for needle in ("same trace id",) + needles:
                self.assertIn(needle, layers[name]["blocked_by"], name)


class TestRepeatsShareOneId(SharedTraceCase):
    """(a) k = 3, one id for all three: the one wait read every repeat's
    spans under it, so no repeat -- the first included -- is attributable."""

    def test_every_repeat_is_unscorable_and_reads_no_trace(self):
        self.use([TRACE] * 3)
        self.run_ok(self.traced_plan([make_case("c-0001")], k=3))
        verdict = self.read("cases", "c-0001", "verdict.json")
        for repeat in verdict["repeats"]:
            with self.subTest(repeat=repeat["n"]):
                self.assert_shared(repeat["layers"], TRACE, "repeats 1, 2, 3")
                # The answer still scores: honest degradation, not a lost
                # case. Routing read no trace, and nothing else declares a
                # route, so it is unscored with the shared reason.
                self.assertEqual(repeat["layers"]["answer"]["verdict"],
                                 "pass")
                self.assertEqual(repeat["layers"]["routing"]["verdict"],
                                 "unscored")
                self.assertIn("same trace id",
                              repeat["layers"]["routing"]["reason"])
                self.assertEqual(repeat["verdict"], "pass")
        self.assertFalse(verdict["trace"]["collected"])
        self.assertIn("same trace id", verdict["trace"]["reason"])
        self.assertFalse((self.out_dir() / "cases" / "c-0001"
                          / "trace.json").exists())

    def test_only_the_repeats_holding_the_repeated_id_are_marked(self):
        self.use([TRACE, OTHER, TRACE])
        self.run_ok(self.traced_plan([make_case("c-0001")], k=3))
        repeats = self.read("cases", "c-0001", "verdict.json")["repeats"]
        self.assert_shared(repeats[0]["layers"], "repeats 1, 3")
        self.assert_shared(repeats[2]["layers"], "repeats 1, 3")
        self.assertEqual(repeats[1]["layers"]["trajectory"]["verdict"], "pass")
        self.assertEqual(repeats[1]["layers"]["loops"]["verdict"], "pass")
        self.assertEqual(repeats[1]["layers"]["routing"]["observed_from"],
                         "trace")


class TestCasesShareOneId(SharedTraceCase):
    """(b) k = 1, a later case returns an earlier case's id."""

    def test_the_later_case_is_unscorable_and_the_first_keeps_its_scores(self):
        self.use([TRACE, OTHER, TRACE])
        self.run_ok(self.traced_plan(
            [make_case("c-0001"), make_case("c-0002"), make_case("c-0003")]))
        first = self.read("cases", "c-0001", "verdict.json")
        # The first holder read the store before the later case was sent:
        # its verdict is final, and it was its own spans it read.
        self.assertEqual(first["layers"]["trajectory"]["verdict"], "pass")
        self.assertTrue(first["trace"]["collected"])
        self.assertEqual(self.read("cases", "c-0002", "verdict.json")[
            "layers"]["trajectory"]["verdict"], "pass")
        third = self.read("cases", "c-0003", "verdict.json")
        self.assert_shared(third["layers"], TRACE, "case c-0001")
        self.assertEqual(third["verdict"], "pass")
        self.assertFalse(third["trace"]["collected"])

    def test_a_resumed_run_catches_an_id_an_adopted_case_returned(self):
        """SS8: a resume reaches the verdicts a straight run would. c-0002's
        verdict.json is removed, so --resume adopts c-0001 and sends
        c-0002 again, in a process that never saw c-0001's response."""
        self.use([TRACE, TRACE])
        plan = self.traced_plan([make_case("c-0001"), make_case("c-0002")])
        self.run_ok(plan)
        (self.out_dir() / "cases" / "c-0002" / "verdict.json").unlink()
        self.use([TRACE])
        self.run_ok(plan, extra_argv=["--resume"])
        self.assertEqual(self.read("cases", "c-0001", "verdict.json")[
            "layers"]["trajectory"]["verdict"], "pass")
        self.assert_shared(self.read("cases", "c-0002", "verdict.json")[
            "layers"], TRACE, "case c-0001")


class TestDistinctIdsUnchanged(SharedTraceCase):
    """(c) Distinct ids: the run tree is byte for byte what it was with
    the rule switched off, the per-run fields in VOLATILE aside."""

    # What differs between two runs of one plan anyway: the client id
    # minted per request, and the clock.
    VOLATILE = {"sessionId", "latency_s", "sent_at", "started_at"}

    def scripts_without_the_rule(self):
        """A copy of scripts/ whose runner never finds a shared id: the
        behaviour before #195, by construction."""
        plugin = self.tmp / "plugin-before"
        copy = plugin / "scripts"
        shutil.copytree(SCRIPTS, copy,
                        ignore=shutil.ignore_patterns("__pycache__"))
        # A script starts the next with its plugin's own bunfig.toml and
        # tsconfig.json, beside scripts/ (CONTRIBUTING.md, "How a script is
        # started").
        for name in ("bunfig.toml", "tsconfig.json"):
            shutil.copy2(SCRIPTS.parent / name, plugin / name)
        runner = copy / "run_cases.ts"
        text = runner.read_text(encoding="utf-8")
        call = "const shared = this.sharedTraceReasons(records);"
        self.assertEqual(text.count(call), 1)
        runner.write_text(
            text.replace(call, "const shared = records.map(() => null);"),
            encoding="utf-8")
        return copy

    def strip(self, value):
        if isinstance(value, dict):
            return {key: self.strip(item) for key, item in value.items()
                    if key not in self.VOLATILE}
        if isinstance(value, list):
            return [self.strip(item) for item in value]
        return value

    def tree(self, root):
        out = {}
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.name == "run.log":
                continue
            raw = path.read_bytes()
            key = str(path.relative_to(root))
            if path.suffix in (".json", ".yaml"):
                out[key] = self.strip(json.loads(raw))
            elif path.suffix == ".jsonl":
                out[key] = [self.strip(json.loads(line))
                            for line in raw.splitlines() if line.strip()]
            else:
                out[key] = raw
        return out

    def cases(self):
        return [make_case("c-0001"), make_case("c-0002")], 1

    def run_tree(self, out, scripts_dir=SCRIPTS):
        """One run of the same plan; only the runner executed differs (the
        scorers it calls are the plan's, so the plan hash is one)."""
        self.use([TRACE, OTHER, THIRD])
        cases, k = self.cases()
        plan = self.traced_plan(cases, k=k)
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        out = out / plan["run_id"]
        proc = subprocess.run(
            [*bun_argv(scripts_dir / "run_cases.ts"),
             "--plan", str(plan_path), "--out", str(out)],
            capture_output=True, text=True,
            env=dict(os.environ, EVAL_USER_ID="1"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return self.tree(out)

    def test_a_distinct_id_run_matches_the_run_without_the_rule(self):
        before = self.run_tree(self.tmp / "before",
                               self.scripts_without_the_rule())
        after = self.run_tree(self.tmp / "after")
        # The trajectory layer really ran, so the comparison covers it.
        verdict = after["cases/c-0001/verdict.json"]
        self.assertEqual(verdict["layers"]["trajectory"]["verdict"], "pass")
        self.assertEqual(sorted(before), sorted(after))
        for key in before:
            with self.subTest(file=key):
                self.assertEqual(before[key], after[key])


class TestDistinctIdsUnchangedAtK3(TestDistinctIdsUnchanged):
    """(c) again with k = 3: three repeats, three ids, one wait."""

    def cases(self):
        return [make_case("c-0001")], 3


class TestNotCollected(SharedTraceCase):
    """(d) The rule needs a collected trace: trace-less runs and
    `traces.source: response` never meet it."""

    def test_a_trace_less_run_is_untouched_by_a_reused_id(self):
        self.use([TRACE] * 4)
        plan = make_plan(self.state, self.app.base_url,
                         cases=[make_case("c-0001"), make_case("c-0002")],
                         k=2)
        plan["adapter"]["invocation"]["health_check"] = {
            "method": "POST", "path": "/health", "expect_status": [200]}
        self.run_ok(plan)
        for case_id in ("c-0001", "c-0002"):
            verdict = self.read("cases", case_id, "verdict.json")
            self.assertEqual(verdict["verdict"], "pass")
            self.assertFalse(verdict["trace"]["expected"])
        tree = "".join(path.read_text(encoding="utf-8")
                       for path in self.out_dir().rglob("*.json"))
        self.assertNotIn("same trace id", tree)

    def test_a_response_trace_is_its_own_whatever_id_the_body_carries(self):
        """Its spans are built from the response itself, under an id the
        runner mints per response, so a constant id field shares nothing."""
        # Every request, whatever the run sends before the cases, too.
        self.use(itertools.repeat(TRACE))
        cases = [make_case("c-0001"), make_case("c-0002")]
        for case in cases:
            case["expect"]["tools"] = {"subset": ["list_invoices"]}
        plan = make_plan(self.state, self.app.base_url, cases=cases, k=2)
        plan["adapter"]["traces"] = {"source": "response"}
        plan["capability_matrix"]["trajectory"] = {"enabled": True}
        self.run_ok(plan)
        for case_id in ("c-0001", "c-0002"):
            verdict = self.read("cases", case_id, "verdict.json")
            for repeat in verdict["repeats"]:
                self.assertEqual(repeat["layers"]["trajectory"]["verdict"],
                                 "pass", (case_id, repeat["n"]))
            self.assertTrue(verdict["trace"]["collected"])


if __name__ == "__main__":
    unittest.main()

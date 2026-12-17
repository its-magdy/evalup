"""gate.py, convert_suite.py and make_plan.py: the steps that used to be the
model's.

Both exist because of the same finding (2026-09 audit): a mechanical step left
to prose. The CI gate was a bash snippet needing jq and yq, so at the shell a
red suite and a green one were both rc 0 with nothing printed; and the
YAML -> JSON conversion was the model re-typing the suite on every run.
"""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
QUICKSTART = ROOT / "examples" / "quickstart"


def run(script, *argv):
    proc = subprocess.run([sys.executable, str(SCRIPTS / script), *argv],
                          capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout, proc.stderr


class TempDirTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)


class TestGate(TempDirTest):
    def write_run(self, run_id="regression-20260901T120000Z", exit_code=0,
                  **summary):
        base = {"status": "ok", "n": 6, "attempted": 6, "passes": 6,
                "failures": 0, "gating_failures": 0, "unscored": 0,
                "skipped": 0, "infra_errors": 0, "infra_rate": 0.0,
                "crash_rate": 0.0, "scorer_errors": 0,
                "unscorable_layers": ["trajectory"], "unjudged": "mode: smoke",
                "canaries": {"n": 2, "passed": 2}, "holdout": None,
                "missing_artifacts": []}
        base.update(summary)
        out = self.tmp / "reports" / run_id
        out.mkdir(parents=True, exist_ok=True)      # subtests rewrite one run
        (out / "results.json").write_text(json.dumps(
            {"run_id": run_id, "mode": run_id.split("-")[0], "cases": [],
             "summary": base, "exit_code": exit_code}), encoding="utf-8")
        return str(out)

    # write_run() fabricates a results.json with no run directory around it,
    # so these tests gate it with --no-verify; TestGateVerifiesTheRunDirectory
    # below covers the default.
    def test_a_green_run_is_0_and_says_what_it_could_not_see(self):
        rc, out, err = run("gate.py", "--no-verify", self.write_run())
        self.assertEqual(rc, 0, out + err)
        self.assertIn("PASS", out)
        self.assertIn("NOT scored this run: trajectory", out)

    def test_non_gating_failures_are_named_on_the_verdict_line(self):
        # F-024 (field test 2026-09-25): "PASS" over 2 of 4 failing, because
        # none gated, was read as green. Still 0 -- nothing gating failed --
        # but the first line says what it did not count.
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            n=4, passes=2, failures=2, gating_failures=0))
        self.assertEqual(rc, 0)
        first = out.splitlines()[0]
        self.assertIn("PASS (2 failure(s) on non-gating cases", first)
        rc, out, _ = run("gate.py", "--no-verify", self.write_run())
        self.assertEqual(out.splitlines()[0].split(": ", 1)[1], "PASS")

    def test_a_red_run_is_1(self):
        # The whole point: run_cases.py exits 0 on this, by design.
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            passes=0, failures=6, gating_failures=6))
        self.assertEqual(rc, 1)
        self.assertIn("6 gating failure(s)", out)

    def test_every_closing_reason_is_listed_not_the_first(self):
        rc, out, _ = run("gate.py", "--json", "--no-verify", self.write_run(
            exit_code=7, status="incomplete", gating_failures=1,
            infra_rate=0.5, missing_artifacts=["verdicts.jsonl"],
            holdout={"n": 2, "passes": 1, "gating_failures": 1}))
        self.assertEqual(rc, 1)
        payload = json.loads(out)
        self.assertEqual(payload["gate"], "closed")
        self.assertEqual(len(payload["reasons"]), 5)
        self.assertEqual(payload["gating_failures"], 1)

    def test_a_sealed_gating_failure_is_counted_once(self):
        """SS10: holdout cases are inside summary.gating_failures, and
        summary.holdout is their aggregate. The gate added the two, so one
        sealed failure read "1 fail (2 gating)" with two reasons."""
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            passes=1, failures=1, gating_failures=1,
            holdout={"n": 2, "passes": 1, "failures": 1,
                     "gating_failures": 1}))
        self.assertEqual(rc, 1)
        self.assertIn("1 fail (1 gating)", out)
        self.assertIn("1 gating failure(s) (1 of them in the sealed holdout",
                      out)
        self.assertEqual(out.count("gating failure(s)"), 1)

    def test_a_holdout_count_above_its_total_closes(self):
        rc, out, _ = run("gate.py", "--json", "--no-verify", self.write_run(
            passes=1, failures=0, gating_failures=0,
            holdout={"n": 1, "passes": 0, "failures": 1,
                     "gating_failures": 1}))
        self.assertEqual(rc, 1)
        self.assertIn("exceeds summary.gating_failures",
                      " ".join(json.loads(out)["reasons"]))

    def test_a_holdout_look_says_the_gate_does_not_decide_it(self):
        # #145: "PASS" with "3 fail (0 gating)" beside stats' keep: false.
        # Exit code and verdict unchanged; the first line says whose call
        # the look is.
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            run_id="holdout-20260901T120000Z", n=3, passes=0, failures=3,
            gating_failures=0, canaries=None,
            holdout={"n": 3, "passes": 0, "failures": 3,
                     "gating_failures": 0}))
        self.assertEqual(rc, 0, out)
        first = out.splitlines()[0]
        self.assertTrue(first.startswith(
            "holdout-20260901T120000Z: PASS (3 failure(s)"), first)
        self.assertIn("this gate does not decide it", first)
        self.assertIn("evalup stats", first)
        rc, out, _ = run("gate.py", "--json", "--no-verify", self.write_run(
            run_id="holdout-20260901T120000Z", canaries=None,
            holdout={"n": 6, "passes": 6, "failures": 0,
                     "gating_failures": 0}))
        self.assertEqual((rc, json.loads(out)["gate"]), (0, "open"))
        # Not on a closed gate, and never on a run outside the seal.
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            passes=1, failures=1, gating_failures=1,
            holdout={"n": 2, "passes": 1, "failures": 1,
                     "gating_failures": 1}))
        self.assertEqual(rc, 1)
        self.assertNotIn("does not decide it", out)
        rc, out, _ = run("gate.py", "--no-verify", self.write_run())
        self.assertNotIn("holdout look", out)

    def test_zero_failures_from_an_aborted_run_is_not_a_pass(self):
        rc, _, _ = run("gate.py", "--no-verify",
                       self.write_run(status="aborted_infra", exit_code=5))
        self.assertEqual(rc, 1)

    def test_unverified_counts_make_no_claim_about_a_canary(self):
        """A canary short of a pass does not close the gate: with no verdict
        it is provider noise or a disabled layer, not drift. But "NOT
        VERIFIED" is a claim that it did not FAIL, and that rests on --verify
        having refused `ok` beside a failed canary -- so under --no-verify,
        and on an aborted run, the counts stand alone. (The verified half is
        TestCanariesAndRepeats in test_run_cases.py: it needs a real run.)"""
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            canaries={"n": 2, "passed": 1}))
        self.assertEqual(rc, 0, out)
        self.assertIn("canaries 1/2 pass", out)
        self.assertNotIn("NOT VERIFIED", out)
        rc, out, _ = run("gate.py", "--no-verify", self.write_run(
            status="aborted_canary", exit_code=4,
            canaries={"n": 1, "passed": 0}))
        self.assertEqual(rc, 1)
        self.assertIn("canaries 0/1 pass", out)
        self.assertNotIn("NOT VERIFIED", out)

    def test_require_canaries_is_the_strict_form(self):
        """No verified canary, no pass -- opt-in, because a suite may
        legitimately have none and a holdout run never does."""
        for label, canaries, want in (
                ("all passed", {"n": 2, "passed": 2}, 0),
                ("one without a verdict", {"n": 2, "passed": 1}, 1),
                ("none in the run", {"n": 0, "passed": 0}, 1),
                ("no block at all", None, 1),
                ("a count that is not one", {"n": "2", "passed": "2"}, 1),
                ("a flag that is not one", {"n": True, "passed": True}, 1),
                ("negative counts", {"n": -1, "passed": -1}, 1),
                ("more passed than ran", {"n": 1, "passed": 2}, 1)):
            with self.subTest(label):
                path = self.write_run(canaries=canaries)
                rc, out, err = run("gate.py", "--no-verify", path)
                self.assertEqual(rc, 0, out)
                self.assertNotIn("Traceback", err)
                rc, out, err = run("gate.py", "--no-verify",
                                   "--require-canaries", path)
                self.assertEqual(rc, want, out)
                self.assertNotIn("Traceback", err)
                if want:
                    self.assertIn("gate closed: harness not verified", out)
        # --json says whether the strict form was applied: an open gate reads
        # differently with and without it.
        rc, out, _ = run("gate.py", "--no-verify", "--json",
                         "--require-canaries", self.write_run())
        self.assertIs(json.loads(out)["require_canaries"], True)

    def test_the_infra_threshold_is_a_flag(self):
        path = self.write_run(infra_rate=0.2)
        self.assertEqual(run("gate.py", "--no-verify", path)[0], 1)
        self.assertEqual(run("gate.py", "--no-verify", path,
                             "--max-infra-rate", "0.25")[0], 0)

    def test_latest_is_by_the_run_ids_timestamp_never_mtime(self):
        self.write_run("regression-20260902T120000Z", gating_failures=3)
        older = self.write_run("regression-20260901T120000Z")
        self.write_run("smoke-20260903T120000Z")
        # Touch the OLDER run last: an mtime pick would choose it and pass.
        pathlib.Path(older, "results.json").touch()
        reports = str(self.tmp / "reports")
        rc, out, _ = run("gate.py", "--no-verify", reports, "--latest",
                         "--mode", "regression")
        self.assertEqual(rc, 1)
        self.assertIn("regression-20260902T120000Z", out)
        rc, out, _ = run("gate.py", "--no-verify", reports, "--latest")
        self.assertIn("smoke-20260903T120000Z", out)

    def test_mode_with_a_run_directory_checks_the_runs_mode(self):
        # F-133: a matching --mode is a check that passes, not a refusal.
        path = self.write_run()
        rc, out, err = run("gate.py", "--no-verify", path,
                           "--mode", "regression")
        self.assertEqual(rc, 0, out + err)
        rc, out, _ = run("gate.py", "--no-verify", path, "--mode", "smoke")
        self.assertEqual(rc, 2)
        self.assertIn("'regression' run", json.loads(out)["error"])

    def test_bad_input_is_the_shared_error_contract(self):
        for argv in ([str(self.tmp)], [str(self.tmp), "--latest"],
                     [self.write_run(), "--mode", "smoke"],
                     [self.write_run("smoke-20260901T120000Z"),
                      "--max-infra-rate", "7"]):
            with self.subTest(argv=argv[1:]):
                rc, out, err = run("gate.py", *argv)
                self.assertEqual(rc, 2, out + err)
                self.assertIn("error", json.loads(out))
                self.assertNotIn("Traceback", err)

    def test_nothing_measured_is_not_a_pass(self):
        # 2026-09-21 audit: a suite of multi-turn cases is skipped whole, by
        # design, and gated green forever. skipped/unscored are never a
        # failure -- which is why only they cannot be a pass either.
        for label, summary in (
                ("all skipped", {"passes": 0, "skipped": 6}),
                ("all unscored", {"passes": 0, "unscored": 6}),
                ("no cases", {"n": 0, "passes": 0})):
            with self.subTest(label):
                rc, out, _ = run("gate.py", "--no-verify",
                                 self.write_run(**summary))
                self.assertEqual(rc, 1, out)
                self.assertIn("nothing was measured", out)

    def test_a_count_that_is_not_an_int_closes_the_gate(self):
        # `"gating_failures": "10"` used to read as 0: ten failures, PASS.
        for value in ("10", 10.0, None, True, -1):
            with self.subTest(value=value):
                rc, out, _ = run("gate.py", "--no-verify", self.write_run(
                    passes=0, failures=10, gating_failures=value))
                self.assertEqual(rc, 1, out)
                self.assertIn("summary.gating_failures", out)

    def test_a_two_key_results_json_is_not_a_pass(self):
        out_dir = self.tmp / "reports" / "regression-20260901T120000Z"
        out_dir.mkdir(parents=True)
        (out_dir / "results.json").write_text(json.dumps(
            {"run_id": out_dir.name, "summary": {"status": "ok"}}),
            encoding="utf-8")
        self.assertEqual(run("gate.py", "--no-verify", str(out_dir))[0], 1)

    def test_a_closed_gate_names_the_failing_cases(self):
        path = self.write_run(passes=5, failures=1, gating_failures=1)
        results = json.loads(
            pathlib.Path(path, "results.json").read_text(encoding="utf-8"))
        results["cases"] = [
            {"case_id": "c-aaaaaaaa", "verdict": "pass", "gating": True,
             "layers": {"answer": "pass"}},
            {"case_id": "c-bbbbbbbb", "verdict": "fail", "gating": True,
             "layers": {"routing": "pass", "answer": "fail"}},
            {"case_id": "c-cccccccc", "verdict": "fail", "gating": False,
             "layers": {"answer": "fail"}}]
        pathlib.Path(path, "results.json").write_text(json.dumps(results),
                                                      encoding="utf-8")
        rc, out, _ = run("gate.py", "--no-verify", path)
        self.assertEqual(rc, 1)
        self.assertIn("c-bbbbbbbb (answer)", out)
        self.assertNotIn("c-cccccccc", out)

    def test_no_verify_says_so(self):
        _, out, _ = run("gate.py", "--no-verify", self.write_run())
        self.assertIn("artifacts NOT verified", out)


class TestBaselineGate(TempDirTest):
    """#40: `--baseline` gates on regressions, not on every pass^k failure.

    The seeded fixture is a k = 3 baseline holding one case of each standing:
    `steady` passed 3/3 (reliable), `flaky` passed 2/3, `broken` passed 0/3.
    """

    BASELINE = "regression-20260901T120000Z"
    CURRENT = "regression-20260902T120000Z"
    SEEDED = {"steady": ["pass"] * 3, "flaky": ["pass", "fail", "pass"],
              "broken": ["fail"] * 3}

    def write_run(self, run_id, verdicts, k=3, **extra):
        """A fabricated run directory: results.json plus, at k > 1, each
        case's verdict.json with its repeats. `verdicts` maps a case id to a
        list of repeat verdicts -- "pass", "infra_error", "fail" (on
        `answer`) or "fail:<layer>" -- and the case verdict is their pass^k
        fold."""
        out = self.tmp / "reports" / run_id
        out.mkdir(parents=True, exist_ok=True)
        rows = []

        def plain(value):
            return value if value in ("pass", "infra_error") else "fail"

        def layers_of(value):
            layer = value.split(":", 1)[1] if ":" in value else "answer"
            return {"answer": "pass", "routing": "pass", "http": "pass",
                    **({layer: "fail"} if plain(value) == "fail" else {})}

        for case_id, repeats in verdicts.items():
            folded = [plain(v) for v in repeats]
            verdict = ("fail" if "fail" in folded else "pass"
                       if all(v == "pass" for v in folded) else "infra_error")
            chosen = next((v for v in repeats if plain(v) == verdict),
                          "pass")
            rows.append({"case_id": case_id, "verdict": verdict,
                         "gating": True, "layers": layers_of(chosen)})
            case_dir = out / "cases" / case_id
            case_dir.mkdir(parents=True, exist_ok=True)
            (case_dir / "verdict.json").write_text(json.dumps(
                {"case_id": case_id, "verdict": verdict, "k": k,
                 "repeats": [{"n": i + 1,
                              "verdict": plain(v),
                              "layers": {name: {"verdict": value}
                                         for name, value
                                         in layers_of(v).items()}}
                             for i, v in enumerate(repeats)]
                 if k > 1 else None}), encoding="utf-8")
        passes = sum(1 for r in rows if r["verdict"] == "pass")
        failures = sum(1 for r in rows if r["verdict"] == "fail")
        summary = {"status": "ok", "n": len(rows), "attempted": len(rows),
                   "passes": passes, "failures": failures,
                   "gating_failures": failures, "unscored": 0,
                   "skipped": 0, "infra_errors": 0, "infra_rate": 0.0,
                   "crash_rate": 0.0, "scorer_errors": 0,
                   "unscorable_layers": [], "unjudged": None,
                   "canaries": None, "holdout": None,
                   "missing_artifacts": []}
        summary.update(extra.pop("summary", {}))
        doc = {"run_id": run_id, "mode": run_id.split("-")[0],
               "scoring_version": 3, "harness_version": "0.1.0",
               "dataset_version": 1, "cases": rows, "summary": summary,
               "exit_code": 0}
        doc.update(extra)
        (out / "results.json").write_text(json.dumps(doc), encoding="utf-8")
        return str(out)

    def gate(self, current, *baselines, extra=()):
        argv = ["--no-verify", "--json", current, *extra]
        for baseline in baselines:
            argv += ["--baseline", baseline]
        rc, out, err = run("gate.py", *argv)
        return rc, (json.loads(out) if out.startswith("{") else out), err

    def seeded(self):
        return self.write_run(self.BASELINE, self.SEEDED)

    def test_green_on_the_seeded_flaky_fixture_when_nothing_regressed(self):
        baseline = self.seeded()
        # The flaky case fails this time and the broken one still fails:
        # the default rule closes on both, the relative rule on neither.
        current = self.write_run(self.CURRENT, {
            "steady": ["pass"] * 3, "flaky": ["pass", "pass", "fail"],
            "broken": ["fail"] * 3})
        self.assertEqual(self.gate(current)[0], 1)
        rc, payload, err = self.gate(current, baseline)
        self.assertEqual(rc, 0, f"{payload} {err}")
        self.assertEqual(payload["gate"], "open")
        self.assertEqual(payload["gating_failures"], 2)
        facts = payload["baseline"]
        self.assertEqual(facts["runs"], [self.BASELINE])
        self.assertEqual(facts["regressions"], [])
        self.assertEqual(len(facts["flaky_excused"]), 1)
        self.assertIn("flaky (answer) [2/3 baseline trials passed]",
                      facts["flaky_excused"][0])
        self.assertIn("broken", facts["failing_excused"][0])
        # Excused is not hidden: the text verdict line says it.
        rc, out, _ = run("gate.py", "--no-verify", current,
                         "--baseline", baseline)
        self.assertIn("PASS (2 gating failure(s) excused by the baseline",
                      out.splitlines()[0])
        self.assertIn("flaky in the baseline, not gating: flaky", out)

    def test_red_on_a_real_regression(self):
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, {
            "steady": ["pass", "fail", "pass"], "flaky": ["pass"] * 3,
            "broken": ["fail"] * 3})
        rc, payload, _ = self.gate(current, baseline)
        self.assertEqual(rc, 1)
        self.assertEqual(len(payload["reasons"]), 1)
        self.assertIn("1 regression(s)", payload["reasons"][0])
        self.assertIn("steady (answer) [3/3 baseline trials passed]",
                      payload["reasons"][0])

    def test_a_failing_case_the_baseline_never_saw_closes(self):
        # No evidence it is flaky is not evidence that it is: fail closed.
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, dict(
            self.SEEDED, steady=["pass"] * 3, fresh=["fail"] * 3))
        rc, payload, _ = self.gate(current, baseline)
        self.assertEqual(rc, 1)
        self.assertEqual(len(payload["baseline"]["no_baseline_verdict"]), 1)
        self.assertIn("fresh (answer) [0/0", payload["reasons"][0])

    def test_trials_add_up_across_k1_baselines(self):
        # Two k = 1 runs that disagree make a case flaky; one alone made it
        # look reliable, and the output says how thin that is.
        one = self.write_run("regression-20260901T120000Z",
                             {"c": ["pass"]}, k=1)
        two = self.write_run("regression-20260901T130000Z",
                             {"c": ["fail"]}, k=1)
        current = self.write_run(self.CURRENT, {"c": ["fail"]}, k=1)
        rc, payload, _ = self.gate(current, one)
        self.assertEqual(rc, 1)
        self.assertEqual(payload["baseline"]["min_trials"], 1)
        _, out, _ = run("gate.py", "--no-verify", current, "--baseline", one)
        self.assertIn("baseline rests on 1 trial(s)", out)
        rc, payload, _ = self.gate(current, one, two)
        self.assertEqual(rc, 0, payload)
        self.assertEqual(len(payload["baseline"]["flaky_excused"]), 1)

    def test_a_flaky_case_failing_a_new_layer_closes(self):
        # Flaky on `answer` in the baseline excuses `answer`, not `authz`.
        # The new layer may fail on a repeat other than the row's.
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, dict(
            self.SEEDED, flaky=["fail", "pass", "fail:authz"]))
        rc, payload, _ = self.gate(current, baseline)
        self.assertEqual(rc, 1, payload)
        self.assertEqual(len(payload["reasons"]), 1)
        self.assertIn("never failed authz there", payload["reasons"][0])
        self.assertEqual(len(payload["baseline"]["flaky_excused"]), 0)

    def test_k3_baselines_add_up_and_infra_repeats_are_no_trial(self):
        one = self.seeded()
        two = self.write_run("regression-20260901T130000Z",
                             {"steady": ["pass", "fail", "pass"],
                              "flaky": ["pass"] * 3, "broken": ["fail"] * 3,
                              "dark": ["infra_error"] * 3})
        current = self.write_run(self.CURRENT, {
            "steady": ["fail"] * 3, "flaky": ["fail"] * 3,
            "broken": ["fail"] * 3})
        rc, payload, _ = self.gate(current, one, two)
        self.assertEqual(rc, 0, payload)          # steady: 5/6 is flaky
        self.assertIn("steady (answer) [5/6",
                      " ".join(payload["baseline"]["flaky_excused"]))
        # A case whose every baseline repeat was infra has no trial: closes.
        current = self.write_run(self.CURRENT, dict(
            self.SEEDED, flaky=["pass"] * 3, dark=["fail"] * 3))
        rc, payload, _ = self.gate(current, two)
        self.assertEqual(rc, 1)
        self.assertIn("dark (answer) [0/0",
                      " ".join(payload["reasons"]))

    def test_a_malformed_case_id_is_unknown_not_a_crash(self):
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, self.SEEDED)
        doc = json.loads((pathlib.Path(current) / "results.json").read_text(
            encoding="utf-8"))
        doc["cases"][1]["case_id"] = ["flaky"]
        (pathlib.Path(current) / "results.json").write_text(
            json.dumps(doc), encoding="utf-8")
        rc, payload, err = self.gate(current, baseline)
        self.assertEqual(rc, 1, err)
        self.assertEqual(len(payload["baseline"]["no_baseline_verdict"]), 1)

    def test_every_other_closing_rule_still_applies(self):
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, self.SEEDED,
                                 summary={"infra_rate": 0.5})
        rc, payload, _ = self.gate(current, baseline)
        self.assertEqual(rc, 1)
        self.assertEqual(len(payload["reasons"]), 1)
        self.assertIn("infra rate", payload["reasons"][0])

    def test_rows_that_disagree_with_the_count_close(self):
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, self.SEEDED,
                                 summary={"gating_failures": 5})
        rc, payload, _ = self.gate(current, baseline)
        self.assertEqual(rc, 1)
        self.assertIn("summary.gating_failures says 5",
                      " ".join(payload["reasons"]))

    def test_the_baseline_json_pointer_resolves_to_its_run(self):
        self.seeded()
        pointer = self.tmp / "reports" / "baseline.json"
        pointer.write_text(json.dumps({"run_id": self.BASELINE}),
                           encoding="utf-8")
        current = self.write_run(self.CURRENT, self.SEEDED)
        rc, payload, _ = self.gate(current, str(pointer))
        self.assertEqual(rc, 0, payload)
        self.assertEqual(payload["baseline"]["runs"], [self.BASELINE])

    def test_the_absolute_floor(self):
        current = self.write_run(self.CURRENT, self.SEEDED)   # 1/3 pass
        baseline = self.seeded()
        rc, payload, _ = self.gate(current, baseline,
                                   extra=("--min-pass-rate", "0.5"))
        self.assertEqual(rc, 1)
        self.assertIn("below the --min-pass-rate floor 50.0%",
                      payload["reasons"][0])
        rc, payload, _ = self.gate(current, baseline,
                                   extra=("--min-pass-rate", "0.3"))
        self.assertEqual(rc, 0, payload)
        self.assertEqual(run("gate.py", "--no-verify", current,
                             "--min-pass-rate", "1.5")[0], 2)
        # Without --baseline too: the floor is in either mode.
        green = self.write_run("regression-20260903T120000Z",
                               {"a": ["pass"], "b": ["pass"]}, k=1)
        self.assertEqual(self.gate(green, extra=("--min-pass-rate", "1"))[0],
                         0)
        rc, payload, _ = self.gate(green, extra=("--min-pass-rate", "1",
                                                 "--max-infra-rate", "0"))
        self.assertEqual(rc, 0, payload)

    def test_a_baseline_that_cannot_be_one_is_bad_input(self):
        current = self.write_run(self.CURRENT, self.SEEDED)
        cases = {
            "not ok": {"summary": {"status": "incomplete"}},
            "scoring version": {"scoring_version": 99},
            "dataset version": {"dataset_version": 2},
            "sealed": {"summary": {"holdout": {"n": 1, "passes": 1,
                                               "failures": 0,
                                               "gating_failures": 0}}},
        }
        for label, extra in cases.items():
            with self.subTest(label):
                baseline = self.write_run(self.BASELINE, self.SEEDED, **extra)
                rc, out, _ = self.gate(current, baseline)
                self.assertEqual(rc, 2, out)
                self.assertIn("--baseline", out["error"])
        self.assertEqual(self.gate(current, current)[0], 2)
        pointer = self.tmp / "reports" / "baseline.json"
        pointer.write_text(json.dumps({"run_id": "../elsewhere"}),
                           encoding="utf-8")
        self.assertEqual(self.gate(current, str(pointer))[0], 2)
        missing = str(self.tmp / "nowhere")
        self.assertEqual(self.gate(current, missing)[0], 2)

    def test_a_sealed_run_cannot_be_gated_relatively(self):
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, self.SEEDED, summary={
            "holdout": {"n": 1, "passes": 0, "failures": 1,
                        "gating_failures": 1}})
        rc, out, _ = self.gate(current, baseline)
        self.assertEqual(rc, 2)
        self.assertIn("sealed holdout", out["error"])

    def test_the_baseline_directory_is_verified(self):
        # Without --no-verify a fabricated baseline is refused before the
        # gate reads a trial from it.
        baseline = self.seeded()
        current = self.write_run(self.CURRENT, self.SEEDED)
        rc, out, _ = run("gate.py", current, "--baseline", baseline)
        self.assertEqual(rc, 2, out)
        self.assertIn("fails run_cases.py --verify", out)


class TestGateVerifiesTheRunDirectory(TempDirTest):
    """results.json is the file under audit, so its own `missing_artifacts: []`
    is not evidence. The gate recounts from cases/*/verdict.json by calling
    run_cases.py --verify (2026-09-21 audit: --verify caught a doctored run and
    gate.py said PASS over the same directory)."""

    @classmethod
    def setUpClass(cls):
        # One demo run serves the class (it is a whole quickstart run); the
        # test that doctors it works on a copy.
        super().setUpClass()
        proc = subprocess.run(
            [sys.executable, str(QUICKSTART / "demo.py"), "--keep"],
            capture_output=True, text=True, timeout=120)
        assert proc.returncode == 0, proc.stdout + proc.stderr
        line = next(ln for ln in proc.stdout.splitlines()
                    if ln.startswith("run directory:"))
        cls.run_dir = pathlib.Path(line.split(":", 1)[1].strip())
        cls.addClassCleanup(shutil.rmtree, cls.run_dir.parents[2], True)

    def test_a_real_run_gates_green_with_verification_on(self):
        rc, out, err = run("gate.py", str(self.run_dir))
        self.assertEqual(rc, 0, out + err)
        self.assertNotIn("NOT verified", out)

    def test_a_verdict_that_disagrees_with_results_json_closes_the_gate(self):
        run_dir = self.tmp / self.run_dir.name
        shutil.copytree(self.run_dir, run_dir)
        verdict_path = next((run_dir / "cases").iterdir()) / "verdict.json"
        verdict = json.loads(verdict_path.read_text(encoding="utf-8"))
        verdict["verdict"] = "fail"
        verdict_path.write_text(json.dumps(verdict), encoding="utf-8")
        rc, out, _ = run("gate.py", str(run_dir))
        self.assertEqual(rc, 1, out)
        self.assertIn("fails run_cases.py --verify", out)

    def test_a_fabricated_results_json_does_not_verify(self):
        out_dir = self.tmp / "reports" / "regression-20260901T120000Z"
        out_dir.mkdir(parents=True)
        (out_dir / "results.json").write_text(json.dumps(
            {"run_id": out_dir.name, "mode": "regression", "cases": [],
             "exit_code": 0,
             "summary": {"status": "ok", "n": 6, "passes": 6, "failures": 0,
                         "gating_failures": 0, "missing_artifacts": []}}),
            encoding="utf-8")
        self.assertEqual(run("gate.py", str(out_dir))[0], 1)


class TestMakePlan(TempDirTest):
    """The plan was the last artifact a model assembled by hand: in the first
    live session (2026-09-21) about half of 75 tool calls were ad-hoc scripts
    and failed runner starts on plan.json. Runs off the committed
    converted.json, so it needs no PyYAML."""

    def setUp(self):
        super().setUp()
        self.state = self.tmp / ".evalup"
        self.state.mkdir()
        self.converted = str(QUICKSTART / "converted.json")

    def plan(self, *argv, converted=None):
        rc, out, err = run("make_plan.py", converted or self.converted,
                           "--state-dir", str(self.state), *argv)
        self.assertNotIn("Traceback", err)
        return rc, json.loads(out)

    def with_cases(self, mutate):
        doc = json.loads(pathlib.Path(self.converted).read_text("utf-8"))
        doc.pop("//", None)
        mutate(doc["cases"])
        path = self.tmp / "converted.json"
        path.write_text(json.dumps(doc), encoding="utf-8")
        return str(path)

    def test_the_smoke_plan_is_one_the_runner_accepts(self):
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none")
        self.assertEqual(rc, 0)
        self.assertEqual((plan["mode"], plan["k"], plan["gate"],
                          plan["selecting_split"]), ("smoke", 1, "soft", "smoke"))
        self.assertEqual(len(plan["cases"]), 6)
        self.assertEqual(plan["paths"]["scripts_dir"], str(SCRIPTS))
        self.assertIsNone(plan["paths"]["holdout_ledger"])
        # A secret must not reach the plan file: refs stay as written.
        self.assertEqual(plan["adapter"]["invocation"]["base_url"],
                         "${HELPDESK_BASE_URL}")
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "run_cases.py"), "--plan",
             str(plan_path), "--out",
             str(self.state / "reports" / plan["run_id"]), "--dry-run"],
            capture_output=True, text=True, timeout=60,
            env=dict(os.environ,
                     HELPDESK_BASE_URL="http://127.0.0.1:9"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_insecure_tls_is_a_flag_not_a_hand_edit(self):
        # The field test (2026-09-24) hit a self-signed dev host, saw exit 3
        # CERTIFICATE_VERIFY_FAILED, and hand-edited plan.json twice because
        # the flag did not exist. Absent -> no execution block at all, so the
        # runner's defaults (insecure_tls false) apply untouched.
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none")
        self.assertEqual(rc, 0)
        self.assertNotIn("execution", plan)
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--insecure-tls")
        self.assertEqual(rc, 0)
        self.assertEqual(plan["execution"], {"insecure_tls": True})
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--insecure-tls", "--timeout-s", "150")
        self.assertEqual(plan["execution"],
                         {"timeout_s": 150.0, "insecure_tls": True})
        # The runner accepts the plan and reports the field back on --dry-run.
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "run_cases.py"), "--plan",
             str(plan_path), "--out",
             str(self.state / "reports" / plan["run_id"]), "--dry-run"],
            capture_output=True, text=True, timeout=60,
            env=dict(os.environ, HELPDESK_BASE_URL="http://127.0.0.1:9"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIs(json.loads(proc.stdout)["execution"]["insecure_tls"],
                      True)

    def test_max_turns_is_written_only_for_a_conversation(self):
        """docs/multi-turn.md SS3: the plan carries the conversation cap it
        runs under, and a single-turn plan is unchanged by the feature."""
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none")
        self.assertNotIn("execution", plan)

        def converse(cases):
            for case in cases:
                if "smoke" in case["split"]:
                    case["input"] = {"turns": [{"user": "a"}, {"user": "b"}]}
                    break
        converted = self.with_cases(converse)
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             converted=converted)
        self.assertEqual(rc, 0)
        self.assertEqual(plan["execution"], {"max_turns": 12})
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--max-turns", "6", converted=converted)
        self.assertEqual(plan["execution"], {"max_turns": 6})
        rc, _ = self.plan("--mode", "smoke", "--oos-route", "none",
                          "--max-turns", "1", converted=converted)
        self.assertEqual(rc, 2)

    def test_single_turn_leaves_conversations_out(self):
        """docs/multi-turn.md SS8: optimize's inner loop runs single-turn
        cases unless told otherwise; the holdout gate always runs them."""
        def converse(cases):
            for case in cases:
                if "full" in case["split"]:
                    case["input"] = {"turns": [{"user": "a"}, {"user": "b"}]}
                    break
        converted = self.with_cases(converse)
        rc, everything = self.plan("--mode", "regression", "--oos-route",
                                   "none", converted=converted)
        self.assertEqual(rc, 0)
        rc, plan = self.plan("--mode", "regression", "--oos-route", "none",
                             "--single-turn", converted=converted)
        self.assertEqual(rc, 0)
        self.assertEqual(len(plan["cases"]), len(everything["cases"]) - 1)
        self.assertFalse(any("turns" in (c.get("input") or {})
                             for c in plan["cases"]))
        self.assertNotIn("max_turns", plan.get("execution") or {})
        rc, refused = self.plan("--mode", "holdout", "--oos-route", "none",
                                "--single-turn", converted=converted)
        self.assertEqual(rc, 2)
        self.assertIn("always runs conversations", refused["error"])

    def test_retry_schedule_is_a_flag_not_a_hand_edit(self):
        # F-027 (field test 2026-09-25): a throttled provider behind an app
        # that already retries wanted fewer, longer waits, and the only way
        # was to edit plan.json. The runner wants max_attempts-1 waits, so
        # each flag implies the other and both together must agree.
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--max-attempts", "2", "--backoff-s", "30")
        self.assertEqual(rc, 0)
        self.assertEqual(plan["execution"],
                         {"max_attempts": 2, "backoff_s": [30]})
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--backoff-s", "5,30.5")
        self.assertEqual(plan["execution"],
                         {"max_attempts": 3, "backoff_s": [5, 30.5]})
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--max-attempts", "4")
        self.assertEqual(plan["execution"],
                         {"max_attempts": 4, "backoff_s": [1, 4, 16]})
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--max-attempts", "1")
        self.assertEqual(plan["execution"],
                         {"max_attempts": 1, "backoff_s": []})
        plan_path = self.tmp / "plan.json"
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "run_cases.py"), "--plan",
             str(plan_path), "--out",
             str(self.state / "reports" / plan["run_id"]), "--dry-run"],
            capture_output=True, text=True, timeout=60,
            env=dict(os.environ, HELPDESK_BASE_URL="http://127.0.0.1:9"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for argv, fragment in (
                (("--max-attempts", "3", "--backoff-s", "5"), "exactly"),
                (("--max-attempts", "0"), ">= 1"),
                (("--backoff-s", "5,x"), "seconds"),
                (("--backoff-s", "-1"), ">= 0"),
                (("--backoff-s", "nan"), "finite"),
                (("--backoff-s", "5,inf"), "finite")):
            with self.subTest(argv=argv):
                rc, err = self.plan("--mode", "smoke", "--oos-route", "none",
                                    *argv)
                self.assertEqual(rc, 2)
                self.assertIn(fragment, err["error"])

    def test_manifest_extra_merges_under_the_computed_provenance(self):
        # F-032 (field test 2026-09-25): `app: {model: ...}` -- the shape the
        # runner contract SS2 shows -- replaced the whole computed `app`
        # block, and the pinned baseline recorded no git SHA.
        extra = self.tmp / "extra.json"
        extra.write_text(json.dumps({
            "app": {"model": {"classifier": "m1"}, "git_sha": "deadbeef"},
            "dataset_version": 99, "prompt_hash": "abc"}), encoding="utf-8")
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--manifest-extra", str(extra))
        self.assertEqual(rc, 0)
        app = plan["manifest_extra"]["app"]
        self.assertEqual(app["model"], {"classifier": "m1"})
        self.assertEqual((app["name"], app["repo"], app["git_tree"]),
                         ("helpdesk-demo", ".", "n/a"))
        # The computed provenance wins over a caller value, both levels.
        self.assertIsNone(app["git_sha"])
        self.assertEqual(plan["manifest_extra"]["dataset_version"], 1)
        self.assertEqual(plan["manifest_extra"]["prompt_hash"], "abc")
        out_path = self.tmp / "plan.json"
        rc, summary = self.plan("--mode", "smoke", "--oos-route", "none",
                                "--manifest-extra", str(extra), "-o",
                                str(out_path))
        self.assertEqual(rc, 0)
        self.assertTrue(any("app.git_sha" in n for n in summary["notes"]))
        self.assertTrue(any("dataset_version" in n for n in summary["notes"]))
        # A scalar where the computed block is an object cannot merge.
        extra.write_text(json.dumps({"app": 3}), encoding="utf-8")
        rc, err = self.plan("--mode", "smoke", "--oos-route", "none",
                            "--manifest-extra", str(extra))
        self.assertEqual(rc, 2)
        self.assertIn("'app' must be an object", err["error"])

    def test_the_profile_app_model_reaches_the_manifest(self):
        """#104: judge_run.py's same-family check reads manifest app.model,
        which only a hand-written --manifest-extra filled, though discover
        had already recorded the model. profile app_model now carries it;
        --manifest-extra still overrides it."""
        def with_model(model):
            doc = json.loads(pathlib.Path(self.converted).read_text("utf-8"))
            doc.pop("//", None)
            doc.setdefault("profile", {})["app_model"] = model
            path = self.tmp / "converted-model.json"
            path.write_text(json.dumps(doc), encoding="utf-8")
            return str(path)
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none")
        self.assertEqual(rc, 0)
        self.assertNotIn("model", plan["manifest_extra"]["app"])
        for model in ("claude-sonnet-5-5",
                      {"router": "gpt-x-mini", "agent": "claude-sonnet-5-5"}):
            with self.subTest(model=model):
                rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                                     converted=with_model(model))
                self.assertEqual(rc, 0)
                app = plan["manifest_extra"]["app"]
                self.assertEqual(app["model"], model)
                self.assertEqual(app["name"], "helpdesk-demo")
        extra = self.tmp / "extra.json"
        extra.write_text(json.dumps({"app": {"model": "gpt-y"}}),
                         encoding="utf-8")
        rc, plan = self.plan("--mode", "smoke", "--oos-route", "none",
                             "--manifest-extra", str(extra),
                             converted=with_model("claude-sonnet-5-5"))
        self.assertEqual(plan["manifest_extra"]["app"]["model"], "gpt-y")
        # A malformed value is left out and said, never passed on.
        out_path = self.tmp / "plan.json"
        rc, summary = self.plan("--mode", "smoke", "--oos-route", "none",
                                "-o", str(out_path),
                                converted=with_model(["claude"]))
        self.assertEqual(rc, 0)
        self.assertTrue(any("app_model" in n for n in summary["notes"]))
        plan = json.loads(out_path.read_text("utf-8"))
        self.assertNotIn("model", plan["manifest_extra"]["app"])

    def test_manifest_extra_warns_on_a_key_the_runner_drops(self):
        """#111: the runner records seven manifest_extra keys; anything else
        vanished silently, and a run's manifest ended with a null prompt
        hash. Each is now named on stderr and in notes, with a hint."""
        extra = self.tmp / "extra.json"
        extra.write_text(json.dumps({
            "prompt_snapshot_hash": {"sys": "ab12"}, "app_model": "m",
            "app": {"modle": "claude-x"},
            "environment_kind": "live", "temperature": 0,
            "prompt_snapshot_hashes": {"sys": "ab12"}}), encoding="utf-8")
        out_path = self.tmp / "plan.json"
        rc, out, err = run("make_plan.py", self.converted, "--state-dir",
                           str(self.state), "--mode", "smoke", "--oos-route",
                           "none", "--manifest-extra", str(extra), "-o",
                           str(out_path))
        self.assertEqual(rc, 0, out + err)
        notes = json.loads(out)["notes"]
        self.assertTrue(any("app.modle" in n and "did you mean app.model"
                            in n for n in notes), notes)
        self.assertIn("app.modle", err)
        flagged = [n for n in notes if "not a key run_cases.py records" in n]
        self.assertEqual(len(flagged), 3, notes)
        joined = "\n".join(flagged)
        self.assertIn("did you mean 'prompt_snapshot_hashes'", joined)
        self.assertIn("app.model", joined)
        self.assertIn("environment.kind", joined)
        self.assertNotIn("'temperature'", joined)
        for note in flagged:
            self.assertIn(note, err)

    def test_every_recorded_extra_key_is_one_the_runner_reads(self):
        """RECORDED_EXTRA is make_plan's copy of the runner's manifest
        builder: a key the runner stops reading must leave the list."""
        sys.path.insert(0, str(SCRIPTS))
        self.addCleanup(sys.path.remove, str(SCRIPTS))
        import make_plan
        source = (SCRIPTS / "run_cases.py").read_text("utf-8")
        for key in make_plan.RECORDED_EXTRA:
            with self.subTest(key=key):
                self.assertIn(f'extra.get("{key}")', source)

    @unittest.skipUnless(shutil.which("git"), "git not installed")
    def test_git_tree_ignores_evalups_own_state(self):
        """#101 fixed discover's edit gate to leave `.evalup/` out; the
        manifest's git_tree had the same bare `status --porcelain`, so every
        run of an app with in-tree state read `dirty`."""
        sys.path.insert(0, str(SCRIPTS))
        self.addCleanup(sys.path.remove, str(SCRIPTS))
        import make_plan
        repo = self.tmp / "app"
        (repo / "src").mkdir(parents=True)

        def git(*argv):
            subprocess.run(["git", "-C", str(repo), *argv], check=True,
                           capture_output=True)
        git("init", "-q")
        (repo / "src" / "app.py").write_text("x = 1\n", encoding="utf-8")
        git("add", ".")
        git("-c", "user.name=t", "-c", "user.email=t@example.invalid",
            "commit", "-qm", "init")
        state = repo / ".evalup"
        (state / "reports").mkdir(parents=True)
        (state / "profile.yaml").write_text("x: 1\n", encoding="utf-8")
        # The adapter's repo may be a subdirectory: the check still spans
        # the whole checkout, as before.
        for where in (repo, repo / "src"):
            with self.subTest(repo=where.name):
                self.assertEqual(make_plan.git_state(str(where), str(state))[1],
                                 "clean")
                # Without the state dir it is the old, whole-tree check.
                self.assertEqual(make_plan.git_state(str(where))[1], "dirty")
        (repo / "src" / "app.py").write_text("x = 2\n", encoding="utf-8")
        for where in (repo, repo / "src"):
            with self.subTest(repo=where.name, edited=True):
                self.assertEqual(make_plan.git_state(str(where), str(state))[1],
                                 "dirty")
        # A state dir outside the checkout excludes nothing.
        outside = self.tmp / "elsewhere"
        outside.mkdir()
        self.assertEqual(make_plan.git_state(str(repo), str(outside))[1],
                         "dirty")

    def test_dash_o_prints_the_command_to_run_next(self):
        out_path = self.tmp / "plan.json"
        rc, summary = self.plan("--mode", "regression", "-o", str(out_path))
        self.assertEqual(rc, 0)
        self.assertEqual((summary["k"], summary["gate"]), (3, "hard"))
        self.assertIn("run_cases.py", summary["run"])
        self.assertTrue(summary["out"].endswith(summary["run_id"]))
        self.assertEqual(json.loads(out_path.read_text("utf-8"))["run_id"],
                         summary["run_id"])

    def test_targeted_selects_on_unit_or_route_never_on_id(self):
        rc, plan = self.plan("--mode", "targeted", "--tag", "shifts")
        self.assertEqual(rc, 0)
        self.assertTrue(plan["cases"])
        for case in plan["cases"]:
            self.assertIn("shifts", (case.get("unit"),
                                     case["expect"].get("route")))
        rc, payload = self.plan("--mode", "targeted")
        self.assertEqual(rc, 2)
        self.assertIn("--tag", payload["error"])

    def test_holdout_gets_the_ledger_and_regression_does_not(self):
        def seal_one(cases):
            cases[0]["split"] = ["holdout"]
        converted = self.with_cases(seal_one)
        rc, plan = self.plan("--mode", "holdout", converted=converted)
        self.assertEqual(rc, 0)
        self.assertEqual(len(plan["cases"]), 1)
        self.assertEqual(plan["gate"], "decision")
        self.assertEqual(plan["paths"]["holdout_ledger"],
                         "datasets/holdout-looks.jsonl")
        rc, plan = self.plan("--mode", "regression", converted=converted)
        self.assertEqual(len(plan["cases"]), 5)       # the sealed one is out
        self.assertIsNone(plan["paths"]["holdout_ledger"])
        # --holdout-ledger overrides the default path (#20).
        rc, plan = self.plan("--mode", "holdout", "--holdout-ledger",
                             "elsewhere/looks.jsonl", converted=converted)
        self.assertEqual(rc, 0)
        self.assertEqual(plan["paths"]["holdout_ledger"],
                         "elsewhere/looks.jsonl")

    def test_run_id_is_taken_as_given_and_its_shape_is_checked(self):
        """#20: --run-id names the run directory; a malformed one would
        break run_history.py's timestamp ordering, so it is refused."""
        rc, plan = self.plan("--mode", "smoke", "--run-id",
                             "smoke-20261119T120000Z")
        self.assertEqual(rc, 0)
        self.assertEqual(plan["run_id"], "smoke-20261119T120000Z")
        rc, payload = self.plan("--mode", "smoke", "--run-id", "my-run")
        self.assertEqual(rc, 2)
        self.assertIn("--run-id must match", payload["error"])
        # #173: kept strict, and the error says why.
        for reader in ("run_cases.py", "gate.py --latest", "judge_run.py"):
            self.assertIn(reader, payload["error"])

    def test_judge_calibration_defaults_to_the_sidecar_when_it_exists(self):
        """#20: the judged gate's sidecar path (runner-contract SS5.4)."""
        rc, plan = self.plan("--mode", "regression")
        self.assertIsNone(plan["paths"]["judge_calibration"])
        (self.state / "judge").mkdir()
        (self.state / "judge" / "calibration.json").write_text(
            "{}", encoding="utf-8")
        rc, plan = self.plan("--mode", "regression")
        self.assertEqual(plan["paths"]["judge_calibration"],
                         "judge/calibration.json")
        rc, plan = self.plan("--mode", "regression", "--judge-calibration",
                             "judge/other.json")
        self.assertEqual(rc, 0)
        self.assertEqual(plan["paths"]["judge_calibration"],
                         "judge/other.json")

    def test_dataset_version_overrides_the_manifest(self):
        """#20: the version the run is labelled with, which baselines and
        --failing-in compare against."""
        rc, plan = self.plan("--mode", "smoke")
        self.assertEqual(plan["manifest_extra"]["dataset_version"], 1)
        rc, plan = self.plan("--mode", "smoke", "--dataset-version", "7")
        self.assertEqual(rc, 0)
        self.assertEqual(plan["manifest_extra"]["dataset_version"], 7)

    def test_layer_disables_the_others_with_a_reason(self):
        rc, plan = self.plan("--mode", "smoke", "--layer", "routing")
        self.assertEqual(rc, 0)
        for name, body in plan["capability_matrix"].items():
            if name != "routing":
                self.assertEqual(body, {"enabled": False,
                                        "blocked_by": "--layer routing"})

    def test_layer_takes_the_runners_name_for_a_matrix_key(self):
        """A report row reads `answer`; the profile spells its capability
        `answer_quality`. `--layer answer` used to die on the difference."""
        for spelling in ("answer", "rules", "judged", "answer_quality"):
            with self.subTest(spelling):
                rc, plan = self.plan("--mode", "smoke", "--layer", spelling)
                self.assertEqual(rc, 0, plan)
                matrix = plan["capability_matrix"]
                self.assertIs(matrix["answer_quality"]["enabled"], True)
                for name, body in matrix.items():
                    if name != "answer_quality":
                        self.assertEqual(
                            body, {"enabled": False,
                                   "blocked_by": f"--layer {spelling}"})

    def test_layer_names_the_canary_it_leaves_unscored(self):
        """A canary that asserts only a layer --layer just disabled rolls up
        `unscored`, and gate.py then reports the harness as not verified. It
        is a fact about the plan, so the plan step says it."""
        def one_canary(cases):
            cases[0]["split"] = ["smoke", "full", "canary"]
            cases[0]["expect"] = {"http": {"status": 200},
                                  "answer": {"must_contain": ["x"]}}
        converted = self.with_cases(one_canary)
        canary_id = json.loads(
            pathlib.Path(converted).read_text("utf-8"))["cases"][0]["id"]
        plan_path = str(self.tmp / "plan.json")
        rc, out, err = run("make_plan.py", converted, "--state-dir",
                           str(self.state), "--mode", "smoke", "--layer",
                           "routing", "-o", plan_path)
        self.assertEqual(rc, 0, out + err)
        notes = json.loads(out)["notes"]
        self.assertEqual(len(notes), 1, notes)
        self.assertIn(f"leaves canary {canary_id} with no enabled layer",
                      notes[0])
        self.assertIn(notes[0], err)
        # Kept: the canary's own layer is the one that stays on.
        rc, out, err = run("make_plan.py", converted, "--state-dir",
                           str(self.state), "--mode", "smoke", "--layer",
                           "answer", "-o", plan_path)
        self.assertEqual((rc, json.loads(out)["notes"], err), (0, [], ""))

        # "Asserts" is the linter's notion: an empty `answer: {}` asserts
        # nothing, so this canary rests on routing alone.
        def empty_answer(cases):
            one_canary(cases)
            cases[0]["expect"] = {"route": "billing", "answer": {}}
        rc, out, err = run("make_plan.py", self.with_cases(empty_answer),
                           "--state-dir", str(self.state), "--mode", "smoke",
                           "--layer", "answer", "-o", plan_path)
        self.assertEqual(rc, 0, out + err)
        self.assertEqual(len(json.loads(out)["notes"]), 1, out)

    def test_what_it_refuses(self):
        def no_smoke(cases):
            for case in cases:
                case["split"] = ["full"]
        for label, argv, needle, converted in (
                ("full is removed", ["--mode", "full"],
                 "regression, then --mode holdout", None),
                ("unknown mode", ["--mode", "nightly"], "--mode", None),
                ("k under smoke", ["--mode", "smoke", "--k", "3"], "--k", None),
                ("unknown layer", ["--mode", "smoke", "--layer", "vibes"],
                 "capability matrix", None),
                ("a row no matrix key switches",
                 ["--mode", "smoke", "--layer", "http"], "not a capability",
                 None),
                ("the other one", ["--mode", "smoke", "--layer", "loops"],
                 "whenever a trace is collected", None),
                ("tag outside targeted", ["--mode", "smoke", "--tag", "x"],
                 "targeted", None),
                ("nothing selected", ["--mode", "smoke"], "no case selected",
                 self.with_cases(no_smoke)),
                ("not a converted document", ["--mode", "smoke"], "cases",
                 str(QUICKSTART / "plan.template.json"))):
            with self.subTest(label):
                rc, payload = self.plan(*argv, converted=converted)
                self.assertEqual(rc, 2, payload)
                self.assertIn(needle, payload["error"])


def have_yaml():
    try:
        import yaml  # noqa: F401
    except ImportError:
        return False
    return True


def ts_convert_suite():
    """True when the port's oracle (tests/ts_oracle, EVALUP_IMPL=ts) starts
    convert_suite.ts in the .py's place. Until the cutover's switch (stage
    5-B), when the TypeScript is the only answer and the Python branches
    below go (handoff doc §11)."""
    if os.environ.get("EVALUP_IMPL") != "ts":
        return False
    only = os.environ.get("EVALUP_TS_ONLY")
    return not only or "convert_suite" in only.replace(" ", "").split(",")


class TestConvertSuiteSelfCheck(TempDirTest):
    """#11: /evalup:start and the README's install check run --self-check so
    a missing PyYAML shows in minute one, not at generate's conversion."""

    def assert_ts_answer(self, rc, out, err, log=None):
        """The TypeScript's answer: it reads YAML with its own _yaml11, so
        --self-check always succeeds, names Bun, and never starts uv."""
        self.assertEqual(rc, 0, out + err)
        doc = json.loads(out)
        self.assertEqual(sorted(doc), ["ok", "python", "pyyaml"])
        self.assertEqual((doc["ok"], doc["pyyaml"]), (True, "_yaml11"))
        self.assertTrue(os.path.isabs(doc["python"]), doc)
        self.assertTrue(os.access(doc["python"], os.X_OK), doc)
        if log is not None:
            self.assertEqual(self.calls(log), [])

    def self_check(self, hide_yaml, path=None, **extra_env):
        env = dict(os.environ)
        # No uv on PATH unless a test puts its fake there: the real one
        # would fetch PyYAML from the network.
        env["PATH"] = path if path is not None else str(self.tmp / "no-bin")
        env.pop("EVALUP_NO_UV", None)
        env.pop("EVALUP_PYYAML_VIA_UV", None)
        env.update(extra_env)
        if hide_yaml:
            # A `yaml` package ahead of site-packages whose import fails is
            # what a Python without PyYAML looks like to the script.
            shadow = self.tmp / "shadow" / "yaml"
            shadow.mkdir(parents=True)
            (shadow / "__init__.py").write_text(
                "raise ImportError('PyYAML hidden by the test')\n",
                encoding="utf-8")
            env["PYTHONPATH"] = str(shadow.parent)
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "convert_suite.py"), "--self-check"],
            capture_output=True, text=True, timeout=60, env=env)
        return proc.returncode, proc.stdout, proc.stderr

    def test_without_pyyaml_it_fails_with_the_install_hint(self):
        rc, out, err = self.self_check(hide_yaml=True)
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err)
        self.assertEqual(rc, 2, out + err)
        message = json.loads(out)["error"]
        self.assertIn("needs PyYAML", message)
        self.assertIn("pip install --user pyyaml", message)
        self.assertNotIn("Traceback", err)

    @unittest.skipUnless(have_yaml(), "PyYAML not installed")
    def test_with_pyyaml_it_reports_the_version_and_reads_nothing(self):
        rc, out, err = self.self_check(hide_yaml=False)
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err)
        self.assertEqual(rc, 0, out + err)
        doc = json.loads(out)
        self.assertIs(doc["ok"], True)
        self.assertTrue(doc["pyyaml"])
        self.assertEqual(doc["python"], sys.executable)

    def fake_uv(self, probe_fails=False, rerun_has_yaml=True):
        """A `uv` on PATH that logs its argv and runs `python ...` on this
        interpreter. "Providing PyYAML" is a stub `yaml` put ahead of the
        test's shadow, so no test needs the network or a real PyYAML."""
        bin_dir = self.tmp / "bin"
        stub = self.tmp / "stub"
        (stub / "yaml").mkdir(parents=True, exist_ok=True)
        (stub / "yaml" / "__init__.py").write_text("__version__ = 'stub'\n",
                                                   encoding="utf-8")
        bin_dir.mkdir(exist_ok=True)
        log = self.tmp / "uv.log"
        uv = bin_dir / "uv"
        # A /bin/sh wrapper, because a shebang cannot hold a path with a
        # space in it (a checkout under "Open Source/", say).
        uv.write_text(f'#!/bin/sh\nexec "{sys.executable}" '
                      f'"{bin_dir / "fake_uv.py"}" "$@"\n', encoding="utf-8")
        (bin_dir / "fake_uv.py").write_text(
            "import json, os, sys\n"
            f"with open({str(log)!r}, 'a') as fh:\n"
            "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "args = sys.argv[1:]\n"
            "rest = args[args.index('python') + 1:]\n"
            "probe = rest[:1] == ['-c']\n"
            f"if probe and {probe_fails!r}:\n"
            "    sys.stderr.write('error: no network\\n'); sys.exit(1)\n"
            f"if probe or {rerun_has_yaml!r}:\n"
            f"    os.environ['PYTHONPATH'] = {str(stub)!r}\n"
            f"os.execv({sys.executable!r}, [{sys.executable!r}] + rest)\n",
            encoding="utf-8")
        uv.chmod(0o755)
        return str(bin_dir), log

    def calls(self, log):
        if not log.exists():
            return []
        return [json.loads(line) for line in
                log.read_text(encoding="utf-8").splitlines()]

    def test_without_pyyaml_it_reruns_itself_under_uv(self):
        path, log = self.fake_uv()
        rc, out, err = self.self_check(hide_yaml=True, path=path)
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err, log)
        self.assertEqual(rc, 0, out + err)
        doc = json.loads(out)
        self.assertEqual((doc["ok"], doc["pyyaml"], doc["via"]),
                         (True, "stub", "uv"))
        probe, rerun = self.calls(log)
        script = str(SCRIPTS / "convert_suite.py")
        head = ["run", "--no-project", "--quiet", "--python", sys.executable,
                "--with", "pyyaml", "python"]
        self.assertEqual(probe, head + ["-c", "import yaml"])
        self.assertEqual(rerun, head + [script, "--self-check"])

    def test_a_uv_that_cannot_provide_pyyaml_is_the_hint_plus_its_error(self):
        path, log = self.fake_uv(probe_fails=True)
        rc, out, err = self.self_check(hide_yaml=True, path=path)
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err, log)
        self.assertEqual(rc, 2, out + err)
        message = json.loads(out)["error"]
        self.assertIn("pip install --user pyyaml", message)
        self.assertIn("could not provide PyYAML: error: no network", message)
        self.assertEqual(len(self.calls(log)), 1)

    def test_a_rerun_that_still_lacks_pyyaml_stops_instead_of_looping(self):
        path, log = self.fake_uv(rerun_has_yaml=False)
        rc, out, err = self.self_check(hide_yaml=True, path=path)
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err, log)
        self.assertEqual(rc, 2, out + err)
        self.assertIn("Already re-run under uv", json.loads(out)["error"])
        self.assertEqual(len(self.calls(log)), 2)  # one probe, one re-run

    def test_evalup_no_uv_turns_the_fallback_off(self):
        path, log = self.fake_uv()
        rc, out, err = self.self_check(hide_yaml=True, path=path,
                                       EVALUP_NO_UV="1")
        if ts_convert_suite():
            return self.assert_ts_answer(rc, out, err, log)
        self.assertEqual(rc, 2, out + err)
        self.assertIn("needs PyYAML", json.loads(out)["error"])
        self.assertEqual(self.calls(log), [])

    def test_no_state_dir_and_no_self_check_is_a_usage_error(self):
        rc, _, err = run("convert_suite.py")
        self.assertEqual(rc, 2)
        self.assertIn("--self-check", err)


@unittest.skipUnless(have_yaml(), "PyYAML not installed; convert_suite.py is "
                                  "the one script that needs it")
class TestConvertSuite(TempDirTest):
    def state(self):
        state = self.tmp / "state"
        shutil.copytree(QUICKSTART / ".evalup", state)
        return state

    def test_it_reproduces_the_committed_conversion_exactly(self):
        """converted.json was maintained by a README one-liner; this script is
        that step, owned. Same cases, same order, same adapter, same matrix."""
        rc, out, err = run("convert_suite.py", str(self.state()))
        self.assertEqual(rc, 0, err)
        new = json.loads(out)
        committed = json.loads(
            (QUICKSTART / "converted.json").read_text(encoding="utf-8"))
        for key in ("adapter", "capability_matrix", "profile", "cases",
                    "rubrics"):
            self.assertEqual(new[key], committed[key], key)
        self.assertEqual(sorted(new["sources"]),
                         [case["id"] for case in committed["cases"]])

    def test_the_split_dir_feeds_the_linter_clean(self):
        split = self.tmp / "split"
        rc, _, err = run("convert_suite.py", str(self.state()),
                         "-o", str(self.tmp / "c.json"),
                         "--split-dir", str(split))
        self.assertEqual(rc, 0, err)
        rc, out, err = run("validate_cases.py", "--strict",
                           "--cases", str(split / "suite.json"),
                           "--capabilities", str(split / "capabilities.json"),
                           "--adapter", str(split / "adapter.json"),
                           "--profile", str(split / "profile.json"),
                           "--rubrics", str(split / "rubrics.json"))
        self.assertEqual(rc, 0, out + err)
        # Zero findings includes #38's schema_version on every state file.
        self.assertEqual(json.loads(out)["findings"], [])

    def test_rubrics_convert_with_their_sha256_and_lint_clean(self):
        """docs/judge-run.md SS2/SS5: rubric frontmatter goes through this
        script, the one with a YAML parser, for the linter and the pass."""
        state = self.state()
        split = self.tmp / "split"
        rc, _, err = run("convert_suite.py", str(state),
                         "-o", str(self.tmp / "c.json"),
                         "--split-dir", str(split))
        self.assertEqual(rc, 0, err)
        rubrics = json.loads((split / "rubrics.json").read_text("utf-8"))
        entry = rubrics["rubrics"][0]
        raw = (state / "rubrics" / "grounded-answer.md").read_bytes()
        self.assertEqual(entry["file"], "rubrics/grounded-answer.md")
        self.assertEqual(entry["sha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(entry["frontmatter"]["form"], "criteria")
        rc, out, err = run("convert_suite.py", "--rubrics-dir",
                           str(state / "rubrics"))
        self.assertEqual((rc, json.loads(out)), (0, rubrics), err)
        rc, out, err = run("validate_cases.py", "--strict",
                           "--cases", str(split / "suite.json"),
                           "--capabilities", str(split / "capabilities.json"),
                           "--profile", str(split / "profile.json"),
                           "--rubrics", str(split / "rubrics.json"))
        self.assertEqual(rc, 0, out + err)
        self.assertEqual(json.loads(out)["findings"], [])

    def test_a_rubric_without_frontmatter_is_exit_2(self):
        state = self.state()
        (state / "rubrics" / "broken.md").write_text("no frontmatter\n",
                                                     encoding="utf-8")
        rc, out, _ = run("convert_suite.py", "--rubrics-dir",
                         str(state / "rubrics"))
        self.assertEqual(rc, 2)
        self.assertIn("no frontmatter", json.loads(out)["error"])

    def test_no_rubrics_folder_adds_no_key(self):
        state = self.state()
        shutil.rmtree(state / "rubrics")
        rc, out, err = run("convert_suite.py", str(state),
                           "--split-dir", str(self.tmp / "split"))
        self.assertEqual(rc, 0, err)
        self.assertNotIn("rubrics", json.loads(out))
        self.assertFalse((self.tmp / "split" / "rubrics.json").exists())

    def test_a_state_with_no_case_file_is_refused(self):
        state = self.state()
        shutil.rmtree(state / "datasets")
        rc, out, _ = run("convert_suite.py", str(state))
        self.assertEqual(rc, 2)
        self.assertIn("no case files", json.loads(out)["error"])

    def test_a_state_with_only_simulations_converts_with_no_cases(self):
        """#192: a first session that only simulated has no datasets/;
        sim_replay.py plan reads this document. Its empty suite still
        runs nothing: make_plan.py selects no case."""
        state = self.state()
        shutil.rmtree(state / "datasets")
        (state / "simulations").mkdir()
        rc, out, err = run("convert_suite.py", str(state),
                           "--split-dir", str(self.tmp / "split"))
        self.assertEqual(rc, 0, out + err)
        self.assertIn("only simulations/", err)
        self.assertIn("generate writes them", err)
        doc = json.loads(out)
        self.assertEqual((doc["cases"], doc["sources"], doc["manifest"]),
                         ([], {}, None))
        full = json.loads(run("convert_suite.py",
                              str(QUICKSTART / ".evalup"))[1])
        for key in ("adapter", "capability_matrix", "scoring", "profile"):
            self.assertEqual(doc[key], full[key], key)
        self.assertEqual(json.loads((self.tmp / "split" / "suite.json")
                                    .read_text("utf-8")), [])
        path = self.tmp / "c.json"
        path.write_text(out, encoding="utf-8")
        rc, out, err = run("make_plan.py", str(path), "--mode", "smoke",
                           "--state-dir", str(state),
                           "-o", str(self.tmp / "plan.json"))
        self.assertEqual(rc, 2, out + err)
        self.assertIn("no case selected", out + err)

    def test_templates_alone_beside_simulations_are_no_cases(self):
        state = self.state()
        shutil.rmtree(state / "datasets")
        (state / "datasets" / "templates").mkdir(parents=True)
        (state / "datasets" / "templates" / "t-1.yaml").write_text(
            "id: t-1\n", encoding="utf-8")
        rc, out, _ = run("convert_suite.py", str(state))
        self.assertEqual(rc, 2)
        (state / "simulations").mkdir()
        rc, out, err = run("convert_suite.py", str(state))
        self.assertEqual((rc, json.loads(out)["cases"]), (0, []), err)

    def test_judge_run_plan_reads_a_rubrics_directory(self):
        state = self.state()
        run_dir = self.tmp / "reports" / "smoke-20261121T100000Z"
        run_dir.mkdir(parents=True)
        (run_dir / "manifest.yaml").write_text(json.dumps(
            {"run_id": run_dir.name, "mode": "smoke", "cases": []}),
            encoding="utf-8")
        rc, out, err = run("judge_run.py", "plan", str(run_dir),
                           "--rubrics", str(state / "rubrics"))
        self.assertEqual(rc, 0, out + err)

    def test_output_parent_is_created_like_split_dir(self):
        """F-161 (user test round 2): `-o <dir>/converted.json` exited 2 on
        a missing <dir> while `--split-dir` creates its own."""
        out = self.tmp / "new" / "deeper" / "converted.json"
        rc, _, err = run("convert_suite.py", str(self.state()), "-o", str(out))
        self.assertEqual(rc, 0, err)
        self.assertTrue(out.is_file())

    def test_env_refs_are_left_unresolved(self):
        state = self.state()
        adapter = state / "adapter.yaml"
        adapter.write_text(adapter.read_text(encoding="utf-8")
                           + '\nnote: "${CONVERT_SUITE_SECRET}"\n',
                           encoding="utf-8")
        rc, out, err = run("convert_suite.py", str(state))
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["adapter"]["note"],
                         "${CONVERT_SUITE_SECRET}")

    def test_a_duplicate_key_is_an_error_not_the_last_value(self):
        state = self.state()
        (state / "datasets" / "dup.yaml").write_text(
            "id: c-aaaa0001\nsplit: [full]\nid: c-aaaa0002\n", encoding="utf-8")
        rc, out, err = run("convert_suite.py", str(state))
        self.assertEqual(rc, 2, err)
        error = json.loads(out)["error"]
        self.assertIn("dup.yaml: a duplicate key at line 3", error)
        self.assertNotIn("c-aaaa000", error)

    def test_a_case_files_parse_error_withholds_its_text(self):
        """A case can be sealed, and the parser quotes the line: the error
        names the file and the place only (as --templates does)."""
        state = self.state()
        (state / "datasets" / "broken.yaml").write_text(
            'id: c-aaaa0001\nnotes: "SEALED-MARKER\n', encoding="utf-8")
        rc, out, _ = run("convert_suite.py", str(state))
        self.assertEqual(rc, 2)
        error = json.loads(out)["error"]
        self.assertIn("broken.yaml: not valid YAML at line", error)
        self.assertNotIn("SEALED-MARKER", error)
        (state / "adapter.yaml").write_text('a: "ADAPTER-TEXT\n',
                                            encoding="utf-8")
        rc, out, _ = run("convert_suite.py", str(state))
        self.assertIn("ADAPTER-TEXT", json.loads(out)["error"])

    def test_one_id_in_two_files_is_an_error(self):
        state = self.state()
        first = sorted((state / "datasets").glob("c-*.yaml"))[0]
        (state / "datasets" / "nested").mkdir()
        shutil.copy(first, state / "datasets" / "nested" / "copy.yaml")
        rc, out, _ = run("convert_suite.py", str(state))
        self.assertEqual(rc, 2)
        self.assertIn("is in both", json.loads(out)["error"])

    def test_the_manifest_and_templates_are_not_cases(self):
        state = self.state()
        (state / "datasets" / "dataset.yaml").write_text(
            "dataset_version: 3\nas_of: 2026-09-01\n", encoding="utf-8")
        (state / "datasets" / "templates").mkdir()
        (state / "datasets" / "templates" / "t.yaml").write_text(
            "dimensions: [a]\n", encoding="utf-8")
        rc, out, err = run("convert_suite.py", str(state))
        self.assertEqual(rc, 0, err)
        doc = json.loads(out)
        self.assertEqual(len(doc["cases"]), 6)
        # A YAML date is written as the ISO string the file spelled.
        self.assertEqual(doc["manifest"],
                         {"dataset_version": 3, "as_of": "2026-09-01"})

    def test_bad_input_is_the_shared_error_contract(self):
        empty = self.tmp / "empty"
        empty.mkdir()
        broken = self.state()
        (broken / "adapter.yaml").write_text("a: [unclosed\n", encoding="utf-8")
        for path in (self.tmp / "missing", empty, broken):
            with self.subTest(path=path.name):
                rc, out, err = run("convert_suite.py", str(path))
                self.assertEqual(rc, 2, out + err)
                self.assertIn("error", json.loads(out))
                self.assertNotIn("Traceback", err)


if __name__ == "__main__":
    unittest.main()

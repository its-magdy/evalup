#!/usr/bin/env python3
"""Tests for sim_replay.py (#33 phase 2a: replay gates).

A transcript converse.py recorded becomes a draft scripted case, runs at
k = 3 through the ordinary runner, and is checked for reproduction; the
validator then refuses an accepted replay with no check, or one edited
after it. Everything runs as subprocesses against a real HTTP server.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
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

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_converse import ConverseCase, say, scenario, stop  # noqa: E402
from test_run_cases import RUNNER, SCRIPTS  # noqa: E402

sys.path.insert(0, str(SCRIPTS))
import sim_replay  # noqa: E402
from _common import replay_sha256, replay_sha256_before_hashed  # noqa: E402

REPLAY = SCRIPTS / "sim_replay.py"
VALIDATE = SCRIPTS / "validate_cases.py"


def lint_argv(path):
    return [sys.executable, str(VALIDATE), "--cases", str(path),
            "--no-capabilities"]


def needs_yaml(test):
    try:
        import yaml  # noqa: F401
    except ImportError:
        return unittest.skip("needs PyYAML: drafts are YAML")(test)
    return test


class ReplayCase(ConverseCase):
    def setUp(self):
        super().setUp()
        self.adapter()

    def replay(self, *argv):
        proc = subprocess.run([sys.executable, str(REPLAY), *argv],
                              capture_output=True, text=True,
                              env=dict(os.environ, EVAL_USER_ID="1"))
        try:
            return proc.returncode, json.loads(proc.stdout), proc
        except ValueError:
            self.fail(f"not JSON: {proc.stdout!r} {proc.stderr!r}")

    def transcript_dir(self, lines=("when does it arrive?",), end=None):
        rc, out, _ = self.start()
        cdir = out["dir"]
        for line in lines:
            self.turn(cdir, say(line))
        self.turn(cdir, end or stop())
        return cdir

    def draft(self, cdir, *extra):
        out = self.state / "simulations" / "replays" / "r.yaml"
        rc, payload, proc = self.replay("write", "--dir", cdir, "--out",
                                        str(out), *extra)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return out, payload

    def converted(self):
        adapter = json.loads((self.state / "adapter.json")
                             .read_text(encoding="utf-8"))
        doc = {"adapter": adapter, "capability_matrix": {
            "routing": {"enabled": False, "blocked_by": "none"},
            "answer_quality": {"enabled": True, "judged": "uncalibrated"},
            "multi_turn": {"enabled": True}},
            "profile": {}, "cases": []}
        path = self.tmp / "converted.json"
        path.write_text(json.dumps(doc), encoding="utf-8")
        return path

    def as_json(self, draft):
        proc = subprocess.run([sys.executable,
                               str(SCRIPTS / "convert_suite.py"),
                               "--replay-file", str(draft)],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        return json.loads(proc.stdout)

    def review(self, draft, final, checkpoint=None):
        """What the review writes: a checkpoint on turn 1 and the final
        expect, as Edits to the YAML."""
        text = draft.read_text(encoding="utf-8")
        text = text.replace("expect: {}", f"expect: {final}")
        if checkpoint:
            text = text.replace('    - user: "my order is #42"',
                                '    - user: "my order is #42"\n'
                                f"      expect: {checkpoint}", 1)
        draft.write_text(text, encoding="utf-8")


@needs_yaml
class TestWrite(ReplayCase):
    def test_the_draft_is_a_phase_one_case_of_the_recorded_lines(self):
        cdir = self.transcript_dir()
        draft, payload = self.draft(cdir)
        case = self.as_json(draft)
        self.assertEqual([t["user"] for t in case["input"]["turns"]],
                         ["my order is #42", "when does it arrive?"])
        self.assertNotIn("simulate", json.dumps(case["input"]))
        self.assertEqual(case["gating"], False)
        self.assertEqual(case["split"], ["full"])
        self.assertEqual(case["category"], "multistep")
        self.assertEqual(case["review"]["status"], "pending")
        self.assertEqual(case["provenance"]["replay_of"], "s-order-01-a1")
        self.assertEqual(case["id"], "r-t1-s-order-01-a1")
        self.assertEqual(case["provenance"]["simulator"]["model_id"],
                         "claude-opus-5-5")
        self.assertEqual(case["expect"], {})
        # The app's replies are not in it: only their paths, in comments.
        self.assertNotIn("Friday", draft.read_text(encoding="utf-8"))
        self.assertIn("answer.txt", draft.read_text(encoding="utf-8"))

    def test_through_ends_the_replay_early(self):
        cdir = self.transcript_dir(lines=("when does it arrive?", "thanks"))
        draft, payload = self.draft(cdir, "--through", "2")
        self.assertEqual(len(self.as_json(draft)["input"]["turns"]), 2)

    def test_through_zero_is_refused_not_read_as_absent(self):
        cdir = self.transcript_dir(lines=("when does it arrive?", "thanks"))
        out = self.tmp / "zero.yaml"
        rc, payload, _ = self.replay("write", "--dir", cdir, "--out",
                                     str(out), "--through", "0")
        self.assertEqual(rc, 2)
        self.assertIn("--through 0", payload["error"])
        self.assertFalse(out.exists())

    def test_a_void_is_not_replayed(self):
        rc, out, _ = self.start()
        self.turn(out["dir"], "not json")
        rc, payload, _ = self.replay("write", "--dir", out["dir"], "--out",
                                     str(self.tmp / "x.yaml"))
        self.assertEqual(rc, 2)
        self.assertIn("unscored", payload["error"])

    def test_a_draft_is_never_overwritten(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        rc, payload, _ = self.replay("write", "--dir", cdir, "--out",
                                     str(draft))
        self.assertEqual(rc, 2)
        self.assertIn("exists", payload["error"])


@needs_yaml
class TestReproduce(ReplayCase):
    def run_check(self, draft):
        rc, plan, proc = self.replay(
            "plan", "--draft", str(draft), "--converted",
            str(self.converted()), "--state-dir", str(self.state))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertIn(str(self.state / "simulations" / "checks"),
                      plan["run_dir"])
        proc = subprocess.run(
            [sys.executable, str(RUNNER), "--plan", plan["plan"], "--out",
             plan["run_dir"]], capture_output=True, text=True,
            env=dict(os.environ, EVAL_USER_ID="1"))
        self.assertIn(proc.returncode, (0, 1, 6), proc.stdout + proc.stderr)
        rc, check, proc = self.replay("check", "--draft", str(draft),
                                      "--run", plan["run_dir"])
        return rc, check

    def test_a_stable_replay_reproduces_and_validates_once_accepted(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}',
                    '{answer: {must_contain: ["#42"]}}')
        rc, check = self.run_check(draft)
        self.assertEqual(rc, 0, check)
        self.assertTrue(check["reproduced"])
        self.assertEqual(check["final_verdict"], "pass")
        self.assertEqual(check["k"], 3)
        # plan's wording check, carried to the human who accepts.
        self.assertEqual(check["wording"]["wording_check"], "done")
        self.assertEqual(check["wording"]["warnings"], [])
        self.assertNotIn("wording", check["provenance_check_line"])
        self.assertFalse((self.state / "reports").exists()
                         and any((self.state / "reports").iterdir()))
        # Accepting without the check line: refused.
        text = draft.read_text(encoding="utf-8").replace(
            "review: { status: pending, by: null, at: null }",
            "review: { status: accepted, by: Pat Owner, at: 2026-11-29 }")
        draft.write_text(text, encoding="utf-8")
        self.assertIn("replay_unchecked", self.validate(draft))
        # With it: clean of replay findings.
        text = text.replace("  replay_of:",
                            check["provenance_check_line"] + "\n  replay_of:",
                            1)
        draft.write_text(text, encoding="utf-8")
        self.assertNotIn("replay_unchecked", self.validate(draft))
        # Edited after the check: refused again.
        draft.write_text(text.replace('"#42"]', '"42"]'), encoding="utf-8")
        self.assertIn("replay_unchecked", self.validate(draft))

    def test_plan_reads_the_state_when_no_converted_is_given(self):
        """A state that only simulated has no datasets/; the combined
        conversion takes it (#192), so the reproduce run is planned from
        the document an ordinary run is: the profile's scoring fields
        too, which an adapter-and-profile-only document used to drop
        (JSON is YAML)."""
        converted = json.loads(self.converted().read_text(encoding="utf-8"))
        (self.state / "adapter.yaml").write_text(
            json.dumps(converted["adapter"]), encoding="utf-8")
        (self.state / "profile.yaml").write_text(json.dumps(
            {"schema_version": 1, "record_id_pattern": "ORD-[0-9]+",
             "app_model": "model-x",
             "capability_matrix": converted["capability_matrix"]}),
            encoding="utf-8")
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        rc, plan, proc = self.replay("plan", "--draft", str(draft),
                                     "--state-dir", str(self.state))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        doc = json.loads((pathlib.Path(plan["plan"]).parent
                          / "converted.json").read_text(encoding="utf-8"))
        self.assertEqual([c["id"] for c in doc["cases"]], [plan["case_id"]])
        self.assertIn("multi_turn", doc["capability_matrix"])
        self.assertEqual(doc["scoring"], {"record_id_pattern": "ORD-[0-9]+"})
        self.assertEqual(doc["profile"]["app_model"], "model-x")
        made = json.loads(pathlib.Path(plan["plan"]).read_text("utf-8"))
        self.assertEqual(made["scoring"]["id_pattern"], "ORD-[0-9]+")

    def test_a_consistent_final_fail_reproduces(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Saturday"]}}')
        rc, check = self.run_check(draft)
        self.assertEqual(rc, 0, check)
        self.assertEqual(check["final_verdict"], "fail")

    def test_a_failing_checkpoint_does_not_reproduce(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}',
                    '{answer: {must_contain: ["order number please"]}}')
        rc, check = self.run_check(draft)
        self.assertEqual(rc, 3, check)
        self.assertFalse(check["reproduced"])
        self.assertIsNone(check["provenance_check_line"])

    def test_a_draft_edited_after_its_plan_is_refused(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        rc, plan, _ = self.replay(
            "plan", "--draft", str(draft), "--converted",
            str(self.converted()), "--state-dir", str(self.state))
        draft.write_text(draft.read_text(encoding="utf-8").replace(
            "Friday", "Fri"), encoding="utf-8")
        rc, check, _ = self.replay("check", "--draft", str(draft), "--run",
                                   plan["run_dir"])
        self.assertEqual(rc, 2)
        self.assertIn("changed since", check["error"])

    def test_a_plan_record_bound_to_the_old_hash_is_named(self):
        """#189: a plan record made before REPLAY_HASHED, of a draft that
        has not changed since, is named as such with the current hash; the
        draft is still refused until the record is migrated."""
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        rc, plan, _ = self.replay(
            "plan", "--draft", str(draft), "--converted",
            str(self.converted()), "--state-dir", str(self.state))
        record = pathlib.Path(plan["plan"]).parent / "draft.json"
        planned = json.loads(record.read_text(encoding="utf-8"))
        case = sim_replay.load_draft(str(draft))
        planned["case_sha256"] = replay_sha256_before_hashed(case)
        record.write_text(json.dumps(planned), encoding="utf-8")
        rc, check, _ = self.replay("check", "--draft", str(draft), "--run",
                                   plan["run_dir"])
        self.assertEqual(rc, 2)
        self.assertIn("before REPLAY_HASHED", check["error"])
        self.assertIn(replay_sha256(case), check["error"])

    def test_yield(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        self.run_check(draft)
        rc, out, _ = self.start(scenario(sid="s-void"))
        self.turn(out["dir"], "garbage")
        rc, y, _ = self.replay("yield", "--session", str(self.session),
                               "--state-dir", str(self.state))
        groups = y["by_simulator_key"]
        # A reply that never parsed reported no model id: unpooled.
        self.assertEqual(groups["unpooled"]["voided"], 1)
        (group,) = [g for k, g in groups.items() if k != "unpooled"]
        self.assertEqual(group["transcripts"], 1)
        self.assertEqual(group["replays_reproduced"], 1)
        self.assertEqual(group["yield"], 1.0)
        # Another session's transcripts share directory names: its yield
        # does not count this session's check.
        self.session = self.state / "simulations" / "runs" / "t2"
        rc, out, _ = self.start()
        self.turn(out["dir"], stop())
        rc, y, _ = self.replay("yield", "--session", str(self.session),
                               "--state-dir", str(self.state))
        (group,) = y["by_simulator_key"].values()
        self.assertEqual(group["transcripts"], 1)
        self.assertEqual(group["replays_checked"], 0)
        self.assertEqual(group["yield"], 0.0)

    def test_an_empty_final_expect_is_refused_at_plan(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        rc, out, _ = self.replay(
            "plan", "--draft", str(draft), "--converted",
            str(self.converted()), "--state-dir", str(self.state))
        self.assertEqual(rc, 2)
        self.assertIn("final expect is empty", out["error"])

    def test_a_final_turn_that_certifies_nothing_does_not_reproduce(self):
        """Routing is disabled in the matrix, so a final `route` check is
        not graded: the runner's case verdict is not pass, and neither is
        the check's."""
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, "{route: orders}")
        rc, check = self.run_check(draft)
        self.assertEqual(rc, 3, check)
        self.assertFalse(check["reproduced"])

    def test_only_the_planned_run_is_checked(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        rc, check = self.run_check(draft)
        self.assertEqual(rc, 0, check)
        old_run = pathlib.Path(check["run"])
        # A later plan names another run (as a re-plan does): the old run is
        # no longer the one this draft's check may read.
        record = old_run.parent / "draft.json"
        planned = json.loads(record.read_text(encoding="utf-8"))
        planned["run_id"] = "regression-20000101T000000Z"
        record.write_text(json.dumps(planned), encoding="utf-8")
        rc, again, _ = self.replay("check", "--draft", str(draft), "--run",
                                   str(old_run))
        self.assertEqual(rc, 2)
        self.assertIn("is not the run", again["error"])
        # And a run made from another plan is refused by its plan_sha256.
        planned["run_id"] = old_run.name
        planned["plan_sha256"] = "0" * 64
        record.write_text(json.dumps(planned), encoding="utf-8")
        rc, again, _ = self.replay("check", "--draft", str(draft), "--run",
                                   str(old_run))
        self.assertEqual(rc, 2)
        self.assertIn("plan_sha256", again["error"])

    def validate(self, draft):
        case = self.as_json(draft)
        path = self.tmp / "suite.json"
        path.write_text(json.dumps({"cases": [case]}), encoding="utf-8")
        proc = subprocess.run(lint_argv(path),
                              capture_output=True, text=True)
        return proc.stdout + proc.stderr


@needs_yaml
class TestReplayReviewFindings(ReplayCase):
    def test_an_edit_after_the_check_leaves_the_yield(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        TestReproduce.run_check(self, draft)
        draft.write_text(draft.read_text(encoding="utf-8").replace(
            "Friday", "Fri"), encoding="utf-8")
        rc, y, _ = self.replay("yield", "--session", str(self.session),
                               "--state-dir", str(self.state))
        (group,) = y["by_simulator_key"].values()
        self.assertEqual(group["replays_reproduced"], 0)
        self.assertEqual(y["stale_checks"], 1)

    def test_a_one_turn_app_error_replays_as_a_single_turn_case(self):
        self.app_impl.fail = {1: (400, {})}
        rc, out, _ = self.start()
        self.assertEqual(out["status"], "app_error")
        draft, _ = self.draft(out["dir"])
        case = self.as_json(draft)
        self.assertEqual(case["input"]["messages"],
                         [{"role": "user", "content": "my order is #42"}])
        self.assertIsNone(case["provenance"]["simulator"]["model_id"])

    def test_a_run_that_did_not_finish_does_not_reproduce(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        rc, check = TestReproduce.run_check(self, draft)
        self.assertEqual(rc, 0, check)
        (pathlib.Path(check["run"]) / "cases" / case_id(draft) / "repeats"
         / "3" / "verdict.json").unlink()
        rc, check, _ = self.replay("check", "--draft", str(draft), "--run",
                                   check["run"])
        self.assertEqual(rc, 3, check)
        self.assertIn("did not finish", " ".join(check["reasons"]))


@needs_yaml
class TestWordingWarnings(ReplayCase):
    """#188: plan warns, never refuses, when a check the review wrote
    matched the app's own wording, or digits inside a longer token, in the
    reply the app gave at that turn of the transcript. The stub's replies:
    turn 1 "APP-ONLY-TEXT noted order #42.", turn 2 "Order #42 arrives
    Friday."."""

    def plan(self, final, checkpoint=None, *extra):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, final, checkpoint)
        rc, plan, proc = self.replay("plan", "--draft", str(draft),
                                     "--converted", str(self.converted()),
                                     "--state-dir", str(self.state), *extra)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertTrue(pathlib.Path(plan["plan"]).is_file())
        return plan

    def codes(self, plan):
        return [(w["turn"], w["check"], w["code"], w["entry"])
                for w in plan["warnings"]]

    def test_a_fact_check_is_not_warned_on(self):
        plan = self.plan('{answer: {must_contain: ["Friday", "/\\\\b42\\\\b/"]}}',
                         '{answer: {must_contain: ["/(?i)order #42/"]}}')
        self.assertEqual(plan["wording_check"], "done")
        self.assertEqual(plan["warnings"], [])
        self.assertNotIn("warning", plan["next"])

    def test_a_checkpoint_on_the_apps_phrase_is_warned_on(self):
        plan = self.plan('{answer: {must_contain: ["Friday"]}}',
                         '{answer: {must_contain: ["/(?i)NOTED order/"]}}')
        self.assertEqual(self.codes(plan), [
            (1, "checkpoint", "app_wording", "/(?i)NOTED order/")])
        warning = plan["warnings"][0]
        self.assertEqual(warning["matched"], "noted order")
        self.assertTrue(warning["answer_path"].endswith(
            os.path.join("turns", "1", "answer.txt")))
        self.assertIn("1 warning(s)", plan["next"])
        self.assertIn("run-cases", plan["next"])

    def test_a_final_expect_on_the_apps_phrase_is_warned_on(self):
        plan = self.plan('{answer: {must_contain: ["arrives Friday"]}}')
        self.assertEqual(self.codes(plan), [
            (2, "final", "app_wording", "arrives Friday")])

    def test_digits_inside_a_longer_token_are_warned_on(self):
        plan = self.plan('{answer: {must_contain: ["4", "Friday"]}}')
        self.assertEqual(self.codes(plan), [
            (2, "final", "digits_in_token", "4")])
        self.assertIn("/\\b4\\b/", plan["warnings"][0]["message"])

    def test_without_its_transcript_the_check_is_skipped_not_refused(self):
        other = self.tmp / "elsewhere"
        other.mkdir()
        plan = self.plan('{answer: {must_contain: ["arrives Friday"]}}', None,
                         "--dir", str(other))
        self.assertTrue(plan["wording_check"].startswith("skipped"))
        self.assertEqual(plan["warnings"], [])
        self.assertTrue(plan["next"].startswith(
            "the wording check was skipped"))

    def test_a_final_miss_is_listed_not_warned(self):
        """A failure replay's final expect holds what a right answer
        would: the recorded reply misses it by design."""
        plan = self.plan('{answer: {must_contain: ["Saturday", "Friday"]}}')
        self.assertEqual(plan["warnings"], [])
        self.assertEqual(
            [m["entry"] for m in plan["final_on_recorded_reply"]["missed"]],
            ["Saturday"])
        recorded = json.loads((pathlib.Path(plan["plan"]).parent
                               / "wording.json").read_text("utf-8"))
        self.assertEqual(recorded["case_sha256"], plan["case_sha256"])
        self.assertEqual(recorded["final_on_recorded_reply"]["missed"],
                         plan["final_on_recorded_reply"]["missed"])

    def test_a_reply_changed_after_recording_makes_the_check_partial(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["arrives Friday"]}}')
        (pathlib.Path(cdir) / "turns" / "2" / "answer.txt").write_text(
            "edited", encoding="utf-8")
        rc, plan, _ = self.replay("plan", "--draft", str(draft),
                                  "--converted", str(self.converted()),
                                  "--state-dir", str(self.state))
        self.assertEqual(rc, 0)
        self.assertTrue(plan["wording_check"].startswith(
            "partial: not read: turn 2: answer.txt changed"))
        self.assertEqual(plan["warnings"], [])
        self.assertTrue(plan["next"].startswith(
            "the wording check was partial"))

    def test_two_sessions_with_one_dir_name_are_told_apart_by_sha(self):
        first = self.transcript_dir()
        self.session = self.state / "simulations" / "runs" / "t2"
        second = self.transcript_dir(lines=("thanks",))
        self.assertEqual(os.path.basename(first), os.path.basename(second))
        draft, _ = self.draft(second)
        self.review(draft, '{answer: {must_contain: ["Anything else"]}}')
        rc, plan, _ = self.replay("plan", "--draft", str(draft),
                                  "--converted", str(self.converted()),
                                  "--state-dir", str(self.state))
        self.assertEqual((rc, plan["wording_check"]), (0, "done"))
        self.assertEqual([(w["code"], w["matched"])
                          for w in plan["warnings"]],
                         [("app_wording", "Anything else")])

    def test_wording_json_carries_an_approval_interrupt(self):
        cdir = pathlib.Path(self.transcript_dir())
        draft, _ = self.draft(str(cdir))
        self.review(draft, '{answer: {must_contain: ["Friday"]}}')
        tpath = cdir / "simulation" / "transcript.json"
        before = hashlib.sha256(tpath.read_bytes()).hexdigest()
        doc = json.loads(tpath.read_text("utf-8"))
        # #186's text-less interrupt (#212: one after text is a reply).
        doc["turns"][1].update(interrupted=True, answered=False)
        tpath.write_text(json.dumps(doc), encoding="utf-8")
        after = hashlib.sha256(tpath.read_bytes()).hexdigest()
        draft.write_text(draft.read_text("utf-8").replace(before, after),
                         encoding="utf-8")
        rc, plan, proc = self.replay("plan", "--draft", str(draft),
                                     "--converted", str(self.converted()),
                                     "--state-dir", str(self.state))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual([w["code"] for w in plan["warnings"]],
                         ["approval_interrupt"])
        self.assertEqual(plan["final_on_recorded_reply"]["missed"], [])
        recorded = json.loads((pathlib.Path(plan["plan"]).parent
                               / "wording.json").read_text("utf-8"))
        self.assertEqual([w["code"] for w in recorded["warnings"]],
                         ["approval_interrupt"])

    def test_a_named_dir_is_read(self):
        cdir = self.transcript_dir()
        draft, _ = self.draft(cdir)
        self.review(draft, '{answer: {must_contain: ["arrives Friday"]}}')
        moved = self.tmp / "moved"
        os.rename(cdir, moved)
        rc, plan, _ = self.replay("plan", "--draft", str(draft),
                                  "--converted", str(self.converted()),
                                  "--state-dir", str(self.state))
        self.assertEqual(rc, 0)
        self.assertTrue(plan["wording_check"].startswith("skipped"))
        rc, plan, _ = self.replay("plan", "--draft", str(draft),
                                  "--converted", str(self.converted()),
                                  "--state-dir", str(self.state),
                                  "--dir", str(moved))
        self.assertEqual((rc, plan["wording_check"]), (0, "done"))
        self.assertEqual([w["code"] for w in plan["warnings"]],
                         ["app_wording"])


class TestWordingHeuristic(unittest.TestCase):
    """wording_warnings in-process (no YAML): the shapes #188's warning
    must see, and the ones it must leave alone."""

    def setUp(self):
        self.cdir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.cdir, True)
        self.replies = {}

    def reply(self, n, text):
        path = self.cdir / "turns" / str(n) / "answer.txt"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        self.replies[n] = text

    def transcript(self, case):
        turns = (case.get("input") or {}).get("turns")
        lines = [t["user"] for t in turns] if turns else ["hi"]
        return {"turns": [
            {"turn": n, "user": lines[n - 1] if n <= len(lines) else None,
             "answer_sha256": hashlib.sha256(
                 (self.cdir / "turns" / str(n) / "answer.txt")
                 .read_bytes()).hexdigest()} for n in sorted(self.replies)]}

    def warn(self, case, full=False):
        out, unread, missed = sim_replay.wording_warnings(
            case, str(self.cdir), self.transcript(case))
        if full:
            return out, unread, missed
        return [(w["turn"], w["check"], w["code"]) for w in out], unread

    @staticmethod
    def final(*entries, turns=None):
        case = {"expect": {"answer": {"must_contain": list(entries)}}}
        case["input"] = {"turns": turns} if turns else {"messages": [
            {"role": "user", "content": "hi"}]}
        return case

    def test_a_pattern_that_matches_more_than_the_phrase_is_seen(self):
        self.reply(1, "We noted order #42 today.")
        for entry in ("/(?i)NOTED order.*/", "noted order #42",
                      "/noted order #\\d+/"):
            self.assertEqual(self.warn(self.final(entry)),
                             ([(1, "final", "app_wording")], []), entry)

    def test_facts_are_left_alone(self):
        self.reply(1, "Seat 35 is free; order #42 arrives on December 10.")
        for entry in ("/(?i)seat 35\\b/", "December 10", "/\\b42\\b/",
                      "35"):
            self.assertEqual(self.warn(self.final(entry))[0], [], entry)

    def test_digits_inside_a_token_with_an_underscore_are_seen(self):
        self.reply(1, "Ask user_35 or id-35, or the guest 035.")
        self.assertEqual(self.warn(self.final("35"))[0],
                         [(1, "final", "digits_in_token")])
        self.reply(1, "Ask id-35.")
        self.assertEqual(self.warn(self.final("35"))[0], [])

    def test_a_last_turns_own_expect_is_not_a_checkpoint(self):
        """The runner reads the case's expect on the last turn
        (final_turn_expect): the turn's own is not a check that runs."""
        self.reply(1, "Which one do you mean?")
        self.reply(2, "Which one do you mean?")
        own = {"answer": {"must_contain": ["Which one"]}}
        case = self.final("/(?i)\\bone\\b/", turns=[
            {"user": "a", "expect": dict(own)},
            {"user": "b", "expect": dict(own)}])
        self.assertEqual(self.warn(case),
                         ([(1, "checkpoint", "app_wording")], []))

    def test_a_check_that_misses_the_reply_is_said(self):
        self.reply(1, "Which one do you mean?")
        self.reply(2, "It is free.")
        case = self.final("busy", turns=[
            {"user": "a", "expect": {"answer": {"must_contain": ["two"]}}},
            {"user": "b"}])
        out, unread, missed = self.warn(case, full=True)
        self.assertEqual([(w["turn"], w["check"], w["code"]) for w in out],
                         [(1, "checkpoint", "not_in_reply")])
        self.assertIn("will not reproduce", out[0]["message"])
        # A final miss is how a failure replay looks: listed, not warned.
        self.assertEqual([(m["turn"], m["entry"]) for m in missed],
                         [(2, "busy")])

    def test_an_approval_interrupt_turn_is_said_unscored_not_a_failure(
            self):
        """#186 with #188: an interrupted turn's answer.txt is empty, but
        the replay leaves its answer unscored, so the case is unscored:
        not the failure not_in_reply would predict."""
        self.reply(1, "Which one do you mean?")
        self.reply(2, "")
        case = self.final("approved", turns=[{"user": "a"}, {"user": "b"}])
        transcript = self.transcript(case)
        transcript["turns"][1]["interrupted"] = True
        out, unread, missed = sim_replay.wording_warnings(
            case, str(self.cdir), transcript)
        self.assertEqual([(w["turn"], w["check"], w["code"]) for w in out],
                         [(2, "final", "approval_interrupt")])
        # Unscored, not a failure: no final miss either.
        self.assertEqual((unread, missed), ([], []))
        self.assertIn("--through 1", out[0]["message"])
        self.assertNotIn("as a failure", out[0]["message"])

    def test_an_interrupt_after_text_is_checked_as_any_reply(self):
        """#212: the runner scores the text before an interrupt as the
        answer, so the wording check reads that turn as any reply."""
        self.reply(1, "Which one do you mean?")
        self.reply(2, "Moved to Friday? Approve the card.")
        case = self.final("approved", turns=[{"user": "a"}, {"user": "b"}])
        transcript = self.transcript(case)
        transcript["turns"][1].update(interrupted=True, answered=True)
        out, unread, missed = sim_replay.wording_warnings(
            case, str(self.cdir), transcript)
        self.assertEqual(out, [])
        self.assertEqual([(m["turn"], m["entry"]) for m in missed],
                         [(2, "approved")])

    def test_an_interrupted_checkpoint_is_said_unscored_not_a_miss(self):
        self.reply(1, "")
        self.reply(2, "It is free.")
        case = self.final("free", turns=[
            {"user": "a", "expect": {"answer": {"must_contain": ["two"]}}},
            {"user": "b"}])
        transcript = self.transcript(case)
        transcript["turns"][0]["interrupted"] = True
        out, unread, missed = sim_replay.wording_warnings(
            case, str(self.cdir), transcript)
        self.assertEqual([(w["turn"], w["check"], w["code"]) for w in out],
                         [(1, "checkpoint", "approval_interrupt")])
        self.assertEqual((unread, missed), ([], []))

    def test_digits_joined_to_a_unit_are_not_told_to_take_a_word_boundary(
            self):
        """A word boundary matches nothing in "35kg": the advice names the
        unit instead."""
        self.reply(1, "The box weighs 35kg.")
        out, _, _ = self.warn(self.final("35"), full=True)
        self.assertEqual([w["code"] for w in out], ["digits_in_token"])
        self.assertIn("unit", out[0]["message"])
        self.assertNotIn("b35", out[0]["message"])

    def test_an_edited_line_is_not_paired_with_another_reply(self):
        self.reply(1, "We noted order #42.")
        self.reply(2, "Which one do you mean?")
        case = self.final("Which one", turns=[{"user": "a"}, {"user": "b"}])
        transcript = self.transcript(case)
        transcript["turns"][1]["user"] = "something else"
        out, unread, _ = sim_replay.wording_warnings(case, str(self.cdir),
                                                  transcript)
        self.assertEqual(out, [])
        self.assertIn("not the transcript's", unread[0])

    def test_a_pattern_the_engine_refuses_warns_nothing_and_does_not_crash(
            self):
        self.reply(1, "x")
        for entry in ("/a{99999999999}/", "/(?a)(?u)x/", "/(/"):
            out, unread, missed = self.warn(self.final(entry), full=True)
            self.assertEqual((out, unread, len(missed)), ([], [], 1), entry)

    def test_a_reply_changed_since_it_was_recorded_is_not_read(self):
        self.reply(1, "We noted order #42.")
        transcript = {"turns": [{"turn": 1, "user": "hi",
                                 "answer_sha256": "0" * 64}]}
        out, unread, _ = sim_replay.wording_warnings(
            self.final("noted order"), str(self.cdir), transcript)
        self.assertEqual(out, [])
        self.assertEqual(len(unread), 1)
        self.assertIn("changed", unread[0])
        out, unread, _ = sim_replay.wording_warnings(
            self.final("noted order"), str(self.cdir), {"turns": []})
        self.assertIn("no recorded reply", unread[0])


def case_id(draft):
    for line in draft.read_text(encoding="utf-8").splitlines():
        if line.startswith("id: "):
            return json.loads(line[4:])
    raise AssertionError("no id")


class TestValidatorRules(unittest.TestCase):
    def lint(self, case):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "suite.json"
            path.write_text(json.dumps({"cases": [case]}), encoding="utf-8")
            proc = subprocess.run(lint_argv(path),
                                  capture_output=True, text=True)
        return proc.stdout + proc.stderr

    def base(self, **over):
        case = {"id": "r-x", "split": ["full"], "gating": False,
                "test_type": "MFT", "template_id": None,
                "review": {"status": "pending"},
                "provenance": {"replay_of": "s-a1"},
                "input": {"turns": [{"user": "a"}, {"user": "b"}]},
                "expect": {"answer": {"must_contain": ["x"]}}}
        case.update(over)
        return case

    def test_a_replay_is_never_sealed(self):
        out = self.lint(self.base(split=["holdout"]))
        self.assertIn("replay_sealed", out)
        self.assertNotIn("replay_sealed", self.lint(self.base()))

    def test_the_check_is_bound_to_the_case(self):
        case = self.base(review={"status": "accepted", "by": "Pat"})
        self.assertIn("replay_unchecked", self.lint(case))
        case["provenance"]["check"] = {"reproduced": True,
                                       "case_sha256": replay_sha256(case)}
        self.assertNotIn("replay_unchecked", self.lint(case))
        # The acceptance edit itself (review, gating) and a label do not
        # break it: the check is bound to what the run executed.
        case["gating"] = True
        case["category"] = "ambiguous"
        case["notes"] = "edited after the check"
        self.assertNotIn("replay_unchecked", self.lint(case))
        case["expect"] = {"answer": {"must_contain": ["y"]}}
        self.assertIn("replay_unchecked", self.lint(case))
        del case["expect"]["answer"]
        case["expect"] = {"answer": {"must_contain": ["x"]}}
        case["input"]["turns"][1]["user"] = "c"
        self.assertIn("replay_unchecked", self.lint(case))

    def test_a_check_bound_to_the_old_hash_is_named(self):
        """#189: still replay_unchecked, but the message names the old
        binding and the current hash; a changed case gets the old one."""
        case = self.base(review={"status": "accepted", "by": "Pat"})
        case["provenance"]["check"] = {
            "reproduced": True,
            "case_sha256": replay_sha256_before_hashed(case)}
        out = self.lint(case)
        self.assertIn("replay_unchecked", out)
        self.assertIn("before REPLAY_HASHED", out)
        self.assertIn(replay_sha256(case), out)
        case["input"]["turns"][1]["user"] = "c"
        out = self.lint(case)
        self.assertIn("replay_unchecked", out)
        self.assertNotIn("before REPLAY_HASHED", out)
        self.assertIn("changed after its reproduce check", out)

    def test_a_case_that_is_not_a_replay_is_untouched(self):
        case = self.base(review={"status": "accepted", "by": "Pat"})
        del case["provenance"]
        self.assertNotIn("replay_", self.lint(case))


if __name__ == "__main__":
    unittest.main()

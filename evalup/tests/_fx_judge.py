"""JudgeRunTest, which test_judge_run.py and test_sim_run.py share (stage 6,
lane 0).

Moved here from test_judge_run.py, unchanged, so that no test_*.py imports
another test_*.py (tests-ts/stage6-ledger.test.ts enforces it). Not a test
module. Deleted by stage 6's lane Z.
"""
import copy
import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest

from _cli import cli
from _fx_example import ROOT

SCRIPTS = ROOT / "scripts"
EXAMPLE = ROOT / "examples" / "quickstart"
RID = "grounded-answer"
CRITERIA = ("states_the_amount", "states_a_period", "period_is_asked_one",
            "no_unsupported_claim")
ANSWER = "You spent $412.50 on invoices in May 2026, across 4 invoices."
MODEL = "claude-opus-5-5"


def script(name, *argv):
    proc = subprocess.run([*cli(SCRIPTS / name), *map(str, argv)],
                          capture_output=True, text=True, timeout=60)
    try:
        out = json.loads(proc.stdout)
    except ValueError:
        out = None
    return proc.returncode, out, proc


def rubric_entry(**front):
    """The quickstart's rubric as convert_suite.py writes it."""
    entry = copy.deepcopy(json.loads(
        (EXAMPLE / "converted.json").read_text(encoding="utf-8"))["rubrics"][0])
    entry["frontmatter"].update(front)
    return entry


class JudgeRunTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.run_dir = self.tmp / "reports" / "regression-20261121T100000Z"
        self.cases = []
        self.manifest = {"run_id": self.run_dir.name, "mode": "regression",
                         "selecting_split": "full", "scoring_version": 1,
                         "harness_version": "0.1.0", "dataset_version": 1,
                         "app": {"model": {"executor": "gpt-4o"}},
                         "judge": {"model": "opus"}, "cases": self.cases}
        self.rubrics = [rubric_entry()]

    # -- building a run ---------------------------------------------------

    def case(self, cid, rubric="grounded-answer-v1", verdict="pass",
             layers=None, canary=False, holdout=False, answer=ANSWER,
             refusal=False):
        self.cases.append({"id": cid, "set": "holdout" if holdout else "full"})
        d = self.run_dir / "cases" / cid
        d.mkdir(parents=True)
        rows = layers or {"http": "pass", "answer": "pass"}
        (d / "verdict.json").write_text(json.dumps({
            "case_id": cid, "verdict": verdict, "canary": canary,
            "holdout": holdout, "gating": True,
            "layers": {k: {"layer": k, "verdict": v}
                       for k, v in rows.items()}}), encoding="utf-8")
        expect = {"answer": {"must_contain": ["412.50"]}}
        if rubric:
            expect["answer"]["rubric"] = rubric
        if refusal:
            expect["authz"] = {"expect_refusal": True}
        (d / "expect.json").write_text(json.dumps(expect), encoding="utf-8")
        if answer is not None:
            (d / "answer.txt").write_text(answer, encoding="utf-8")
        (d / "request.json").write_text(json.dumps({
            "body": {"message": "what did I spend on invoices in May 2026?"}},
            indent=2), encoding="utf-8")
        (d / "response.json").write_text(json.dumps({
            "body": {"data": {"value": 412.5, "invoices": 4}}}, indent=2),
            encoding="utf-8")
        return d

    def write_run(self):
        self.run_dir.mkdir(parents=True, exist_ok=True)
        (self.run_dir / "manifest.yaml").write_text(
            json.dumps(self.manifest, indent=2), encoding="utf-8")
        path = self.tmp / "rubrics.json"
        path.write_text(json.dumps({"rubrics": self.rubrics}),
                        encoding="utf-8")
        return path

    def plan(self, *flags, ok=True):
        rubrics = self.write_run()
        rc, out, proc = script("judge_run.py", "plan", self.run_dir,
                               "--rubrics", rubrics, *flags)
        if ok:
            self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return out

    def plan_doc(self):
        return json.loads((self.run_dir / "judge" / "plan.json")
                          .read_text(encoding="utf-8"))

    # -- replies ------------------------------------------------------------

    def reply(self, key, verdicts=None, model=MODEL, evidence=None, **over):
        verdicts = verdicts or {}
        crits = []
        for cid in CRITERIA:
            v = verdicts.get(cid, "pass")
            ev = (evidence or {}).get(cid, [{"source": "answer.txt",
                                             "quote": "You spent $412.50"}])
            crits.append({"id": cid, "verdict": v, "reasoning": "r",
                          "evidence": [] if v == "unknown" else ev})
        obj = {"schema": "evalup/judge-reply/1", "model_id": model,
               "case_id": key, "rubric_id": RID, "rubric_version": 1,
               "criteria": crits}
        obj.update(over)
        return "I read the files.\n\n" + json.dumps(obj) + "\n"

    def st_key(self, side):
        """The self-test's opaque launch key for one side (SS19)."""
        return next(x["key"] for x in self.plan_doc()["launches"]
                    if x["kind"] == "self_test" and x["side"] == side)

    def record(self, key, text, ok=True):
        """`key` is a case id, or "good"/"bad" for a self-test side."""
        side = key if key in ("good", "bad") else None
        path = self.tmp / f"{key}.txt"
        path.write_text(text, encoding="utf-8")
        flag = (["--self-test", f"{RID}:{side}"] if side
                else ["--case", key])
        rc, out, proc = script("judge_run.py", "record", self.run_dir, *flag,
                               "--reply-file", path)
        if ok:
            self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return rc, out

    def self_test(self, good=None, bad=None, model=MODEL):
        """A passing self-test unless told otherwise. The bad answer's
        quotes come from its own answer.txt."""
        self.record("good", self.reply(
            self.st_key("good"), good, model=model,
            evidence={c: [{"source": "answer.txt", "quote": "You spent"}]
                      for c in CRITERIA}))
        bad = bad if bad is not None else {
            "period_is_asked_one": "fail", "no_unsupported_claim": "fail"}
        return self.record("bad", self.reply(
            self.st_key("bad"), bad, model=model,
            evidence={c: [{"source": "answer.txt", "quote": "April 2026"}]
                      for c in CRITERIA}))

    def merge(self, *flags):
        rc, out, proc = script("judge_run.py", "merge", self.run_dir, *flags)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return json.loads((self.run_dir / "judge" / "judged.json")
                          .read_text(encoding="utf-8"))

    def judged_case(self, judged, cid):
        return next(c for c in judged["cases"] if c["case_id"] == cid)

    def one_case(self, text, **case):
        self.case("c-1", **case)
        self.plan()
        self.self_test()
        self.record("c-1", text)
        return self.judged_case(self.merge(), "c-1")

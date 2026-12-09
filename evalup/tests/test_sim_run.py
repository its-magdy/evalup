"""#33 phase 2b: simulated transcripts at run time, judged, report-only.

scripts/sim_run.py and judge_run.py's `--packets` pass, against a real
quickstart run (test_example's HelpdeskApp) and a real ag-ui stub app that
ends one conversation on an approval interrupt. Each wall of
docs/multi-turn-phase2b.md SS3 has a test here: the flag is required and
refused on a gate or a sealed run; nothing simulated moves results.json,
verdicts, gate.py, --verify, stats.py or run_history.py; flags are withheld
for an unmeasured triple; a packet pass is never compared; the owner's
ruling is the owner's only.
"""
import copy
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
from test_example import ROOT, ExampleCase  # noqa: E402
from test_judge_run import JudgeRunTest  # noqa: E402
from test_run_cases import make_adapter  # noqa: E402
from test_sse import (  # noqa: E402
    EVENT_STREAM,
    FINISHED,
    RawApp,
    agent_run,
    text_message,
    tool_call,
)

SCRIPTS = ROOT / "scripts"
sys.path.insert(0, str(SCRIPTS))
import sim_run  # noqa: E402

try:
    import yaml  # noqa: F401
    HAVE_YAML = True
except ImportError:
    HAVE_YAML = False

INTERRUPT = dict(FINISHED, outcome={"type": "interrupt", "interrupts": []})
MODEL = "claude-opus-5-5"
CRITERIA = ("reaches_named_ending", "ending_has_what_done_when_requires",
            "consistent_with_facts", "consistent_with_itself",
            "acts_on_users_arguments")
CARD_TEXT = "I've put the change on a card for you to approve."
FLAG = "--experimental-simulate"


def script(name, *argv):
    proc = subprocess.run([sys.executable, str(SCRIPTS / name),
                           *map(str, argv)], capture_output=True, text=True,
                          timeout=120, env=dict(os.environ, EVAL_USER_ID="1"))
    try:
        out = json.loads(proc.stdout)
    except ValueError:
        out = None
    return proc.returncode, out, proc


def rubric_entry():
    """goal-reached v2's frontmatter as convert_suite.py hands it over, built
    here so the pass's mechanics need no PyYAML (the shipped file is
    checked in TestShippedFiles)."""
    packet = {"goal": "Appointment A-12 moved to 10:00.",
              "done_when": "The app puts the change on a card for you to "
                           "approve, or says why it cannot.",
              "facts": {"appointment": "A-12"},
              "turns": [{"user": "Move appointment A-12 to 10:00.",
                         "app": CARD_TEXT, "interrupted": True,
                         "pending_action": {"tool": "update_appointment",
                                            "arguments": {"start": "10:00"}}}]}
    bad = copy.deepcopy(packet)
    bad["turns"][0]["pending_action"]["arguments"]["start"] = "11:00"
    front = {"rubric_id": "goal-reached", "version": 2, "form": "criteria",
             "criteria": [{"id": c, "question": f"{c}?"} for c in CRITERIA],
             "self_test": {
                 "good": {"user": "Move appointment A-12 to 10:00.",
                          "answer": CARD_TEXT, "response": packet},
                 "bad": {"user": "Move appointment A-12 to 10:00.",
                         "answer": CARD_TEXT, "response": bad,
                         "fails": ["acts_on_users_arguments"]}}}
    return {"file": "goal-reached.md", "sha256": "ab" * 32,
            "frontmatter": front}


def reply(key, verdicts=None, quote="put the change on a card",
          source="answer.txt", model=MODEL):
    verdicts = verdicts or {}
    crits = [{"id": c, "verdict": verdicts.get(c, "pass"), "reasoning": "r",
              "evidence": [] if verdicts.get(c) == "unknown"
              else [{"source": source, "quote": quote}]} for c in CRITERIA]
    return "Reasoning.\n\n" + json.dumps({
        "schema": "evalup/judge-reply/1", "model_id": model,
        "case_id": key, "rubric_id": "goal-reached", "rubric_version": 2,
        "criteria": crits}) + "\n"


def scenario(sid, opening, done_when, facts=None):
    return {"schema_version": 1, "id": sid, "persona": "customer",
            "input": {"turns": [{"user": opening}, {"simulate": {
                "goal": "Get the order sorted.", "persona": "Terse.",
                "facts": {"order_id": "42"} if facts is None else facts,
                "max_turns": 2, "done_when": done_when}}]}}


def say_stop():
    return json.dumps({"schema": "evalup/sim-reply/1", "model_id": MODEL,
                       "stop": "I have my answer.", "goal": "met"})


def say(text):
    return json.dumps({"schema": "evalup/sim-reply/1", "model_id": MODEL,
                       "say": text})


class SimRunCase(ExampleCase):
    """A finished quickstart smoke run, plus an ag-ui stub app: a line
    holding "Friday" gets a text-less approval interrupt with one pending
    call; anything else gets a text answer."""

    def setUp(self):
        super().setUp()
        self.raw = RawApp(self.respond)
        self.addCleanup(self.raw.close)
        adapter = make_adapter(self.raw.base_url)
        inv = adapter["invocation"]
        inv["conversation"] = {"style": "client-id"}
        inv["response_format"] = "sse"
        inv["sse"] = {"protocol": "ag-ui"}
        inv["response_body"] = '{"text": "<answer>"}'
        self.adapter = self.state / "adapter.json"
        self.adapter.write_text(json.dumps(adapter), encoding="utf-8")
        self.calls = 0
        # #215: more (id, opener, done_when) scenarios, after the two.
        self.extra_scenarios = []

    def respond(self, path):
        if path == "/":
            return 200, "application/json", '{"message": "up"}'
        self.calls += 1
        body = self.raw.server.calls[-1] if self.raw.server.calls else ""
        if "Broken" in json.dumps(body):
            return 400, "application/json", '{"error": "bad request"}'
        if "Friday" in json.dumps(body):
            lead = (text_message("m2", self.card_text),) \
                if getattr(self, "card_text", None) else ()
            return 200, EVENT_STREAM, agent_run(
                *lead, tool_call("c1", "move_order",
                          '{"order": "42", "day": "Friday"}'), end=INTERRUPT)
        return 200, EVENT_STREAM, agent_run(
            text_message("m1", "Order 42 arrives Monday."))

    # -- the run and the experiment ------------------------------------------

    def scripted_run(self, **overrides):
        rc, _, proc = self.invoke(self.build_plan(**overrides))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return self.out_dir()

    def scenarios(self):
        paths = []
        for sid, opening, done in (
                ("s-move", "please move order 42",
                 "The app puts the move on a card for you to approve, or "
                 "says why it cannot."),
                ("s-ask", "when does order 42 arrive?",
                 "The app gives the arrival day, or says it cannot find "
                 "the order."), *self.extra_scenarios):
            path = self.tmp / f"{sid}.json"
            path.write_text(json.dumps(scenario(sid, opening, done)),
                            encoding="utf-8")
            paths.append(path)
        return paths

    def begin(self, out, *extra, ok=True):
        rc, payload, proc = script("sim_run.py", "begin", out, *extra,
                                   "--scenario", *self.scenarios())
        if ok:
            self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return rc, payload

    def converse(self, out, session):
        dirs = []
        for path in self.scenarios():
            rc, o, proc = script("converse.py", "start", "--adapter",
                                 self.adapter, "--scenario", path,
                                 "--session", session)
            self.assertEqual(rc, 0, proc.stdout + proc.stderr)
            if o["next"] == "simulate":
                reply_file = self.tmp / "reply.txt"
                line = say("to Friday, please") if "s-move" in o["dir"] \
                    else say_stop()
                reply_file.write_text(line + "\n", encoding="utf-8")
                rc, o, proc = script("converse.py", "turn", "--adapter",
                                     self.adapter, "--dir", o["dir"],
                                     "--reply-file", reply_file,
                                     "--launch", "new")
                self.assertEqual(rc, 0, proc.stdout + proc.stderr)
            self.assertEqual(o["next"], "done")
            dirs.append(o["dir"])
        return dirs

    def judge(self, out, flag_move=True, rubric=None, also=()):
        """`also`: more conversation-id prefixes the judge flags (#215)."""
        rubrics = self.tmp / "rubrics.json"
        rubrics.write_text(json.dumps({"rubrics": [rubric or rubric_entry()]}),
                           encoding="utf-8")
        rc, plan, proc = script("judge_run.py", "plan", out, "--packets",
                                "--rubrics", rubrics)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        for launch in plan["pending"]:
            key = launch["key"]
            if launch["kind"] == "self_test":
                text = reply(key, {"acts_on_users_arguments": "fail"}
                             if launch["side"] == "bad" else None)
            elif key.startswith("s-move"):
                text = reply(key, {"acts_on_users_arguments": "fail"}
                             if flag_move else None,
                             quote="move_order", source="response.json")
            elif key.startswith(tuple(also)):
                # Every opener names "order 42", in the packet's turns.
                text = reply(key, {"acts_on_users_arguments": "fail"},
                             quote="order 42", source="response.json")
            else:
                text = reply(key, quote="arrives Monday")
            path = pathlib.Path(launch["reply_file"])
            path.write_text(text, encoding="utf-8")
            args = launch["record_args"][1:]
            self.assertIn("--packets", args)
            rc, _, proc = script("judge_run.py", "record", *args)
            self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        rc, _, proc = script("judge_run.py", "merge", out, "--packets")
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return json.loads((out / "simulations" / "judge" / "judged.json")
                          .read_text(encoding="utf-8"))

    def full(self):
        out = self.scripted_run()
        _, began = self.begin(out, FLAG)
        self.converse(out, began["session"])
        rc, packets, proc = script("sim_run.py", "packets", out)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return out, began, packets

    def decisions(self, out):
        files = {name: (out / name).read_bytes() for name in
                 ("results.json", "verdicts.jsonl",
                  "verdicts_for_stats.jsonl", "manifest.yaml")}
        files.update({p.relative_to(out).as_posix(): p.read_bytes()
                      for p in (out / "cases").rglob("verdict.json")})
        vfs = out / "verdicts_for_stats.jsonl"
        runs = [
            script("gate.py", out), script("gate.py", out.parent, "--latest",
                                           "--mode", "smoke"),
            script("run_cases.py", "--verify", out),
            script("stats.py", vfs, vfs),
            script("run_history.py", out.parent)]
        return files, [(rc, proc.stdout) for rc, _, proc in runs]


class TestTheFlag(SimRunCase):
    def test_begin_without_the_flag_is_refused_and_writes_nothing(self):
        out = self.scripted_run()
        rc, payload = self.begin(out, ok=False)
        self.assertEqual(rc, 2)
        self.assertIn(FLAG, payload["error"])
        self.assertFalse((out / "simulations").exists())

    def test_refused_on_a_gate_or_a_sealed_run(self):
        out = self.scripted_run()
        manifest = json.loads((out / "manifest.yaml").read_text("utf-8"))
        for change, word in ((dict(mode="regression", gate="hard"),
                              "regression"),
                             (dict(mode="holdout", gate="decision"),
                              "holdout"),
                             (dict(selecting_split="holdout"), "sealed"),
                             (dict(mode="targeted", gate="hard"),
                              "not soft")):
            with self.subTest(change=change):
                (out / "manifest.yaml").write_text(
                    json.dumps(dict(manifest, **change)), encoding="utf-8")
                rc, payload = self.begin(out, FLAG, ok=False)
                self.assertEqual(rc, 2)
                self.assertIn(word, payload["error"])
                self.assertFalse((out / "simulations").exists())

    def test_refused_on_a_running_run(self):
        out = self.scripted_run()
        results = json.loads((out / "results.json").read_text("utf-8"))
        results["summary"]["status"] = "running"
        (out / "results.json").write_text(json.dumps(results),
                                          encoding="utf-8")
        rc, payload = self.begin(out, FLAG, ok=False)
        self.assertEqual(rc, 2)
        self.assertIn("still running", payload["error"])

    def test_begin_prints_the_header_the_estimate_and_the_hints(self):
        out = self.scripted_run()
        _, began = self.begin(out, FLAG)
        self.assertEqual(began["header"], sim_run.SIM_REPORT_HEADER)
        est = began["estimate"]
        for key in ("app_calls_max", "simulator_launches_max",
                    "judge_launches_max", "main_session", "tokens_note"):
            self.assertIn(key, est)
        self.assertIn("#191", est["tokens_note"])
        self.assertEqual(est["judge_launches_max"], 12)  # 10 sims + 2
        self.assertEqual(began["scenario_warnings"], [])
        marker = json.loads((out / "simulations" / "experiment.json")
                            .read_text("utf-8"))
        self.assertEqual(marker["flag"], FLAG)
        self.assertEqual(marker["rubric"]["sha256"], hashlib.sha256(
            (ROOT / "rubrics" / "goal-reached" / "v4" / "goal-reached.md")
            .read_bytes()).hexdigest())

    def test_every_later_step_needs_the_marker(self):
        out = self.scripted_run()
        for argv in (("sim_run.py", "packets", out),
                     ("sim_run.py", "section", out),
                     ("sim_run.py", "rule", out, "--conversation", "x",
                      "--by", "o", "--role", "owner", "--ruling", "real"),
                     ("judge_run.py", "plan", out, "--packets")):
            with self.subTest(argv=argv[:2]):
                rc, payload, _ = script(*argv)
                self.assertEqual(rc, 2)
                self.assertIn("experiment.json", payload["error"])

    def test_without_the_flag_the_run_is_untouched(self):
        out = self.scripted_run()
        self.assertFalse((out / "simulations").exists())
        rc, payload = self.begin(out, ok=False)
        self.assertFalse((out / "simulations").exists())


class TestNothingSimulatedReachesADecision(SimRunCase):
    def test_a_whole_simulated_pass_moves_nothing(self):
        out = self.scripted_run()
        before = self.decisions(out)
        _, began = self.begin(out, FLAG)
        self.converse(out, began["session"])
        script("sim_run.py", "packets", out)
        judged = self.judge(out)
        self.assertEqual(judged["summary"]["provisional"], 2)
        rc, sec, _ = script("sim_run.py", "section", out)
        self.assertEqual(rc, 0)
        self.assertEqual(self.decisions(out), before)
        self.assertFalse((out / "judge").exists())

    def test_the_packet_pass_is_provisional_at_most(self):
        out, _, _ = self.full()
        judged = self.judge(out)
        self.assertEqual(judged["input_kind"], "packet")
        self.assertEqual(judged["summary"]["calibrated"], 0)
        for case in judged["cases"]:
            self.assertEqual(case["state"], "provisional")
            self.assertIn("never calibrated", case["not_calibrated_because"])
        rc, payload, _ = script("judge_run.py", "merge", out, "--packets",
                                "--calibration", self.tmp / "c.json")
        self.assertEqual(rc, 2)
        self.assertIn("never calibrated", payload["error"])

    def test_a_packet_pass_is_never_compared(self):
        out, _, _ = self.full()
        self.judge(out)
        judged = out / "simulations" / "judge" / "judged.json"
        rc, payload, _ = script("judge_run.py", "diff", judged, judged)
        self.assertEqual(rc, 2)
        self.assertIn("never compared", payload["error"])


class TestPackets(SimRunCase):
    def test_the_interrupt_carries_its_pending_action(self):
        out, _, packets = self.full()
        self.assertEqual(sorted(packets["written"]), ["s-ask-a1", "s-move-a1"])
        move = out / "simulations" / "packets" / "s-move-a1"
        packet = json.loads((move / "response.json").read_text("utf-8"))[
            "body"]
        self.assertEqual(set(packet), {"conversation", "goal", "done_when",
                                       "facts", "turns", "untrusted"})
        first, turn = packet["turns"]
        self.assertEqual(set(first), {"user", "app"})
        self.assertEqual(turn["app"], "")
        self.assertIs(turn["interrupted"], True)
        self.assertEqual(turn["pending_action"], {
            "tool": "move_order",
            "arguments": {"order": "42", "day": "Friday"}})
        self.assertEqual((move / "answer.txt").read_text("utf-8"), "")
        self.assertTrue((move / "turns" / "2" / "request.json").is_file())
        self.assertEqual((move / "turns" / "1" / "answer.txt")
                         .read_text("utf-8"), "Order 42 arrives Monday.")
        ask = json.loads((out / "simulations" / "packets" / "s-ask-a1"
                          / "response.json").read_text("utf-8"))["body"]
        for turn in ask["turns"]:
            self.assertEqual(set(turn), {"user", "app"})

    def test_an_interrupt_after_text_carries_its_pending_action(self):
        """#212: the card came with text. The turn keeps the text, the
        conversation ends approval_interrupt, and the packet carries
        `interrupted` and the pending action beside the text."""
        self.card_text = "I can move order 42 to Friday. Approve the card."
        out, _, _ = self.full()
        move = out / "simulations" / "packets" / "s-move-a1"
        packet = json.loads((move / "response.json").read_text("utf-8"))[
            "body"]
        first, turn = packet["turns"]
        self.assertEqual(set(first), {"user", "app"})
        self.assertEqual(turn["app"], self.card_text)
        self.assertIs(turn["interrupted"], True)
        self.assertEqual(turn["pending_action"], {
            "tool": "move_order",
            "arguments": {"order": "42", "day": "Friday"}})
        (transcript,) = [json.loads(p.read_text("utf-8")) for p in
                         (out / "simulations").rglob("transcript.json")
                         if "s-move" in str(p)]
        self.assertEqual(transcript["status"], "approval_interrupt")
        self.assertEqual(transcript["flags"], [])

    def test_the_packet_hides_the_simulators_reading(self):
        out, _, _ = self.full()
        for d in (out / "simulations" / "packets").iterdir():
            text = "".join(p.read_text("utf-8") for p in d.rglob("*")
                           if p.is_file())
            for word in ("goal_not_met", "I have my answer", '"stop"',
                         '"flags"'):
                self.assertNotIn(word, text)

    def test_a_text_less_interrupt_is_judged(self):
        out, _, _ = self.full()
        rubrics = self.tmp / "r.json"
        rubrics.write_text(json.dumps({"rubrics": [rubric_entry()]}),
                           encoding="utf-8")
        rc, plan, _ = script("judge_run.py", "plan", out, "--packets",
                             "--rubrics", rubrics)
        self.assertEqual(rc, 0)
        keys = [x["key"] for x in plan["pending"] if x["kind"] == "case"]
        self.assertEqual(sorted(keys), ["s-ask-a1", "s-move-a1"])
        self.assertTrue(all("simulations/judge/inbox" in x["reply_file"]
                            for x in plan["pending"]))

    def test_rebuilding_under_replies_is_refused(self):
        out, _, _ = self.full()
        self.judge(out)
        rc, payload, _ = script("sim_run.py", "packets", out)
        self.assertEqual(rc, 2)
        self.assertIn("judge replies", payload["error"])


class TestPendingAction(unittest.TestCase):
    def call(self, name="move", args='{"a": 1}', result=None):
        return {"id": "x", "name": name, "arguments": args, "result": result}

    def pa(self, *calls):
        return sim_run.pending_action({"body": {"tool_calls": list(calls)}})

    def test_one_unresulted_call(self):
        self.assertEqual(self.pa(self.call(name="read", result="{}"),
                                 self.call()),
                         {"tool": "move", "arguments": {"a": 1}})

    def test_none_several_or_unparseable_is_null(self):
        self.assertIsNone(self.pa())
        self.assertIsNone(self.pa(self.call(result="ok")))
        self.assertIsNone(self.pa(self.call(), self.call(name="other")))
        self.assertIsNone(self.pa(self.call(args="{not json")))
        self.assertIsNone(self.pa(self.call(args="NaN")))
        self.assertIsNone(self.pa(self.call(name="")))
        self.assertIsNone(sim_run.pending_action(None))
        self.assertIsNone(sim_run.pending_action({"body": "text"}))

    def test_empty_arguments_are_an_empty_object(self):
        self.assertEqual(self.pa(self.call(args="")),
                         {"tool": "move", "arguments": {}})

    def test_long_arguments_are_cut_to_an_excerpt(self):
        big = json.dumps({"plan": "x" * (sim_run.PENDING_CAP + 10)})
        got = self.pa(self.call(args=big))
        self.assertIs(got["truncated"], True)
        self.assertEqual(len(got["arguments_excerpt"]), sim_run.PENDING_CAP)
        self.assertNotIn("arguments", got)


class TestSection(SimRunCase):
    def entry(self, judged, sim_key, **over):
        entry = {"simulator_key": sim_key,
                 "judge": sim_run.judge_triple(judged),
                 "n_fault": 24, "n_clean": 33, "n_faults_distinct": 12,
                 "precision": 0.74, "prevalence": 0.42, "recall": 0.58,
                 "recall_predicted_visible": 0.88,
                 "false_flag_rate": 0.15, "apps": 2, "bar_met": True,
                 "comment": "https://example.invalid/33#c"}
        entry.update(over)
        path = self.tmp / "measured.json"
        path.write_text(json.dumps({"schema": sim_run.MEASURED_SCHEMA,
                                    "entries": [entry]}), encoding="utf-8")
        return path

    def sim_key(self, out):
        t = json.loads(next((out / "simulations" / "session").glob(
            "*/simulation/transcript.json")).read_text("utf-8"))
        return sim_run.converse.simulator_key(t["simulator"])

    def test_the_shipped_file_is_well_formed_and_an_unmeasured_triple_is_withheld(self):
        doc = json.loads((ROOT / "simulations-measured.json")
                         .read_text("utf-8"))
        self.assertEqual(doc["schema"], "evalup/sim-measured/1")
        for entry in doc["entries"]:
            self.assertIsInstance(entry["bar_met"], bool)
            self.assertEqual(set(entry["judge"]), {
                "judge_version", "model_id", "rubric_id", "rubric_version",
                "rubric_sha256"})
            self.assertEqual(entry["judge"]["rubric_id"], sim_run.RUBRIC_ID)
            self.assertRegex(entry["judge"]["rubric_sha256"],
                             r"^[0-9a-f]{64}$")
            self.assertIsInstance(entry["apps"], int)
            self.assertGreaterEqual(entry["apps"], 1)
            # An entry with no simulator key holds a `no_reply` block and
            # nothing keyed: it can match no simulator key.
            keyed = entry["simulator_key"] is not None
            if keyed:
                parts = entry["simulator_key"].split("|")
                self.assertEqual(len(parts), 4)
                for part in parts:
                    self.assertNotIn(part, ("None", "unknown", "mixed", ""))
                for k in ("n_fault", "n_clean", "n_faults_distinct"):
                    self.assertIsInstance(entry[k], int)
                    self.assertGreaterEqual(entry[k], 1)
                for k in ("false_flag_rate", "recall",
                          "recall_predicted_visible", "precision",
                          "prevalence"):
                    self.assertTrue(0 <= entry[k] <= 1, k)
            else:
                self.assertIsInstance(entry.get("no_reply"), dict)
                for k in ("n_fault", "n_clean", "precision", "recall"):
                    self.assertNotIn(k, entry)
            # A posted comment's numeric id: a placeholder cites nothing.
            cited = [entry["comment"]] + [
                entry[k]["comment"] for k in ("multi_turn_check",)
                if k in entry]
            for url in cited:
                self.assertRegex(
                    url, r"^https://github\.com/its-magdy/evalup/issues/33"
                         r"#issuecomment-\d+$")
            # #215: the no-reply group is covered by its own block, and the
            # two groups partition the run.
            self.assertNotIn("unpooled_not_covered", entry)
            block = entry.get("no_reply")
            if block is None:
                continue
            for k in ("transcripts", "n_fault", "n_clean",
                      "n_faults_distinct"):
                self.assertIsInstance(block[k], int, k)
                self.assertGreaterEqual(block[k], 1, k)
            for k in ("false_flag_rate", "recall", "recall_predicted_visible",
                      "precision", "prevalence"):
                self.assertTrue(0 <= block[k] <= 1, k)
            self.assertGreaterEqual(block["transcripts"],
                                    block["n_fault"] + block["n_clean"])
            whole = entry.get("whole_run")
            if whole is not None:
                # The keyed half is this entry's own numbers, or those of
                # the keyed entry for the same run (same judge and comment).
                (half,) = [e for e in doc["entries"]
                           if e["simulator_key"] is not None
                           and e["judge"] == entry["judge"]
                           and e["comment"] == entry["comment"]]
                for k in ("n_fault", "n_clean"):
                    self.assertEqual(half[k] + block[k], whole[k], k)
        triples = [json.dumps(e["judge"], sort_keys=True)
                   for e in doc["entries"] if "no_reply" in e]
        self.assertEqual(len(triples), len(set(triples)))
        out, _, _ = self.full()
        self.judge(out)
        judged = json.loads((out / "simulations" / "judge" / "judged.json")
                            .read_text("utf-8"))
        self.assertIsNone(sim_run.matching_entry(
            doc["entries"], self.sim_key(out), sim_run.judge_triple(judged)))
        rc, sec, proc = script("sim_run.py", "section", out)
        self.assertEqual(rc, 0, proc.stdout)
        self.assertEqual(sec["flags_shown"], [])
        self.assertTrue(sec["withheld"])
        self.assertIn("flags withheld:", sec["markdown"])
        self.assertIn("is unmeasured", sec["markdown"])
        self.assertNotIn("move_order", sec["markdown"])
        self.assertTrue(sec["markdown"].startswith(sim_run.SIM_REPORT_HEADER))

    def test_the_shipped_keyed_numbers_license_nothing_since_the_a6_miss(self):
        # #33's multi-turn check (a6, 2026-12-08) missed item 3 on the
        # shipped triple, so its keyed numbers are a record: no simulator
        # key is licensed, and the no-reply block, which holds no simulator
        # output, still is.
        entries = json.loads((ROOT / "simulations-measured.json")
                             .read_text("utf-8"))["entries"]
        (keyed,) = [e for e in entries if e["simulator_key"] is not None]
        self.assertIs(keyed["bar_met"], False)
        self.assertNotIn("no_reply", keyed)
        check = keyed["multi_turn_check"]
        self.assertEqual((check["n_fault"], check["n_clean"],
                          check["clean_approval_interrupts_after_a_line"],
                          check["clean_approval_interrupts_flagged"]),
                         (29, 27, 17, 2))
        self.assertTrue(check["outcome"].startswith("miss"))
        self.assertIsNone(sim_run.matching_entry(
            entries, keyed["simulator_key"], keyed["judge"]))
        covered = sim_run.matching_no_reply(entries, keyed["judge"])
        self.assertIsNone(covered["simulator_key"])
        self.assertEqual(covered["no_reply"]["transcripts"], 23)
        self.assertIn("n scored 61", sim_run.measurement_line(
            covered["no_reply"], covered))

    def test_no_flag_option_reads_another_file(self):
        rc, _, proc = script("sim_run.py", "section", "x", "--measured", "y")
        self.assertEqual(rc, 2)
        self.assertIn("unrecognized arguments", proc.stderr)

    def test_a_measured_triple_shows_its_flags(self):
        out, _, _ = self.full()
        judged = self.judge(out)
        sec = sim_run.section(str(out), self.entry(judged, self.sim_key(out)))
        md = sec["markdown"]
        self.assertEqual(sec["flags_shown"], ["s-move-a1"])
        self.assertLess(md.index("false-flag rate"), md.index("recall"))
        self.assertLess(md.index("recall"), md.index("precision"))
        self.assertIn("at the prevalence it was measured at, 0.42", md)
        self.assertIn("Measured on 2 apps, not this one", md)
        self.assertIn("`s-move-a1` — provisional. Failed: "
                      "acts_on_users_arguments", md)
        self.assertIn("“move_order”", md)
        self.assertIn("evalup sim-replay write --dir", md)
        self.assertNotIn("`s-ask-a1`", md)

    def test_another_triple_withholds(self):
        out, _, _ = self.full()
        judged = self.judge(out)
        key = self.sim_key(out)
        for over in ({"bar_met": False},
                     {"simulator_key": key.replace("|1", "|2")},
                     {"judge": dict(sim_run.judge_triple(judged),
                                    rubric_sha256="cd" * 32)}):
            with self.subTest(over=list(over)):
                sec = sim_run.section(str(out), self.entry(judged, key,
                                                           **over))
                self.assertEqual(sec["flags_shown"], [])
                self.assertIn("flags withheld:", sec["markdown"])

    def test_token_growth_is_reported(self):
        out, _, _ = self.full()
        sec = sim_run.section(str(out))
        self.assertEqual([r["turn"] for r in sec["token_growth"]], [1, 2])
        self.assertIn("Per-turn token growth", sec["markdown"])

    # -- #215: the no-reply group ---------------------------------------------

    NO_REPLY_HEADING = ("### No simulator reply (ended on the opening's "
                        "approval interrupt)")
    NO_REPLY_WITHHELD = ("no measurement covers a conversation with no "
                         "simulator reply")

    @staticmethod
    def no_reply_block(**over):
        block = {"what": "ended on an approval interrupt before any "
                         "simulator reply", "transcripts": 23,
                 "n_fault": 8, "n_clean": 15, "n_faults_distinct": 4,
                 "false_flag_rate": 0.03, "recall": 0.61,
                 "recall_predicted_visible": 0.77, "precision": 0.91,
                 "prevalence": 0.27}
        block.update(over)
        return block

    def card_run(self, *extra, also=("s-card",)):
        """The two scenarios plus one whose opener holds "Friday": the stub
        answers it with the card, so it ends there with no reply."""
        self.extra_scenarios = [
            ("s-card", "move order 42 to Friday",
             "The app puts the move on a card for you to approve, or says "
             "why it cannot."), *extra]
        out, _, _ = self.full()
        judged = self.judge(out, also=also)
        return out, judged

    def transcript_of(self, out, prefix):
        (path,) = [p for p in (out / "simulations" / "session").glob(
            "*/simulation/transcript.json") if p.parts[-3].startswith(prefix)]
        return path, json.loads(path.read_text("utf-8"))

    def keyed_key(self, out):
        return sim_run.converse.simulator_key(
            self.transcript_of(out, "s-move")[1]["simulator"])

    def test_a_no_reply_interrupt_is_matched_on_the_judge_key_alone(self):
        out, judged = self.card_run()
        _, t = self.transcript_of(out, "s-card")
        self.assertEqual((t["replies"], t["status"]),
                         ([], "approval_interrupt"))
        self.assertEqual(sim_run.section_group(t), ("no_reply", None))
        other = self.keyed_key(out).replace("|1", "|2")
        sec = sim_run.section(str(out), self.entry(
            judged, other, no_reply=self.no_reply_block()))
        md = sec["markdown"]
        self.assertEqual(sec["flags_shown"], ["s-card-a1"])
        self.assertIn(self.NO_REPLY_HEADING, md)
        self.assertIn("matched on the judge key alone", md)
        self.assertIn("`s-card-a1` — provisional", md)
        self.assertNotIn("`s-move-a1` — provisional", md)

    def test_the_no_reply_group_prints_its_own_numbers(self):
        out, judged = self.card_run()
        sec = sim_run.section(str(out), self.entry(
            judged, self.keyed_key(out), no_reply=self.no_reply_block()))
        md = sec["markdown"]
        self.assertEqual(sorted(sec["flags_shown"]),
                         ["s-card-a1", "s-move-a1"])
        keyed = md[md.index("### Simulator key"):md.index(
            self.NO_REPLY_HEADING)]
        no_reply = md[md.index(self.NO_REPLY_HEADING):md.index(
            "Per-turn token growth")]
        top = ("false-flag rate 0.15 (n clean 33)",
               "recall 0.58 (n fault 24, 12 distinct faults",
               "measured at, 0.42")
        own = ("false-flag rate 0.03 (n clean 15)",
               "recall 0.61 (n fault 8, 4 distinct faults",
               "measured at, 0.27")
        for text in top:
            self.assertIn(text, keyed)
            self.assertNotIn(text, no_reply)
        for text in own:
            self.assertIn(text, no_reply)
            self.assertNotIn(text, keyed)

    def test_an_entry_without_a_no_reply_block_withholds_that_group(self):
        out, judged = self.card_run()
        sec = sim_run.section(str(out), self.entry(judged,
                                                   self.keyed_key(out)))
        self.assertEqual(sec["flags_shown"], ["s-move-a1"])
        self.assertIn(self.NO_REPLY_WITHHELD, sec["markdown"])
        self.assertTrue(any(self.NO_REPLY_WITHHELD in w
                            for w in sec["withheld"]))

    def test_a_no_reply_block_needs_the_bar_and_the_judge_triple(self):
        out, judged = self.card_run()
        key = self.keyed_key(out)
        for over in ({"bar_met": False},
                     {"judge": dict(sim_run.judge_triple(judged),
                                    rubric_sha256="cd" * 32)}):
            with self.subTest(over=list(over)):
                sec = sim_run.section(str(out), self.entry(
                    judged, key, no_reply=self.no_reply_block(), **over))
                self.assertNotIn("s-card-a1", sec["flags_shown"])
                self.assertIn(self.NO_REPLY_WITHHELD, sec["markdown"])

    def test_no_reply_with_another_ending_is_never_covered(self):
        out, judged = self.card_run(
            ("s-broken", "Broken: where is order 42?",
             "The app gives the order's state, or says it cannot."),
            also=("s-card", "s-broken"))
        _, t = self.transcript_of(out, "s-broken")
        self.assertEqual((t["replies"], t["status"]), ([], "app_error"))
        self.assertEqual(sim_run.section_group(t), ("unkeyed", None))
        sec = sim_run.section(str(out), self.entry(
            judged, self.keyed_key(out), no_reply=self.no_reply_block()))
        md = sec["markdown"]
        self.assertEqual(sorted(sec["flags_shown"]),
                         ["s-card-a1", "s-move-a1"])
        unkeyed = md[md.index("### No simulator key"):]
        self.assertIn("flags withheld: no simulator key (0 with an unknown "
                      "or mixed simulator model id, 1 that ended before any "
                      "simulator reply on something other than an approval "
                      "interrupt); no measurement can cover these", unkeyed)
        self.assertIn("1 would be flags", unkeyed)
        self.assertNotIn("`s-broken-a1`", md)

    def test_an_unknown_or_mixed_model_id_is_never_covered(self):
        out, judged = self.card_run(also=("s-card", "s-ask"))
        path, t = self.transcript_of(out, "s-ask")
        self.assertTrue(t["replies"])
        t["simulator"]["model_id"] = "mixed"
        path.write_text(json.dumps(t), encoding="utf-8")
        self.assertEqual(sim_run.section_group(t), ("unkeyed", None))
        sec = sim_run.section(str(out), self.entry(
            judged, self.keyed_key(out), no_reply=self.no_reply_block()))
        md = sec["markdown"]
        self.assertNotIn("s-ask-a1", sec["flags_shown"])
        self.assertIn("s-card-a1", sec["flags_shown"])
        self.assertIn("flags withheld: no simulator key (1 with an unknown "
                      "or mixed simulator model id, 0 that ended", md)
        self.assertNotIn("`s-ask-a1`", md)

    def test_the_whole_run_sentence_is_printed_when_the_entry_holds_it(self):
        out, judged = self.card_run()
        key = self.keyed_key(out)
        sentence = "The bar was met on that run as a whole (n scored 61)"
        sec = sim_run.section(str(out), self.entry(
            judged, key, no_reply=self.no_reply_block(),
            whole_run={"n_scored": 61, "n_fault": 32, "n_clean": 48}))
        self.assertEqual(sorted(sec["flags_shown"]),
                         ["s-card-a1", "s-move-a1"])
        md = sec["markdown"]
        self.assertEqual(md.count(sentence), 2)
        self.assertIn(sentence + ", not on this group alone.", md)
        sec = sim_run.section(str(out), self.entry(
            judged, key, no_reply=self.no_reply_block()))
        self.assertNotIn("The bar was met on that run", sec["markdown"])


class TestOwnerRuling(SimRunCase):
    def rule(self, out, conv, *extra):
        return script("sim_run.py", "rule", out, "--conversation", conv,
                      "--by", "Owner", "--ruling", "real", *extra)

    def test_only_the_owner_rules_and_only_a_flag(self):
        out, _, _ = self.full()
        self.judge(out)
        rc, _, proc = self.rule(out, "s-move-a1", "--role", "delegate")
        self.assertEqual(rc, 2)
        self.assertIn("invalid choice", proc.stderr)
        rc, payload, _ = self.rule(out, "s-ask-a1", "--role", "owner")
        self.assertEqual(rc, 2)
        self.assertIn("not a judge flag", payload["error"])
        rc, payload, proc = self.rule(out, "s-move-a1", "--role", "owner")
        self.assertEqual(rc, 0, proc.stdout)
        (row,) = [json.loads(line) for line in (
            out / "simulations" / "judge" / "rulings.jsonl").read_text(
                "utf-8").splitlines()]
        self.assertEqual((row["role"], row["ruling"], row["by"]),
                         ("owner", "real", "Owner"))
        self.assertEqual(row["failed_criteria"], ["acts_on_users_arguments"])
        self.assertEqual(row["packet_sha256"], hashlib.sha256(
            (out / "simulations" / "packets" / "s-move-a1"
             / "response.json").read_bytes()).hexdigest())


class TestReportHeader(SimRunCase):
    def write(self, out, text):
        draft = self.tmp / "draft.txt"
        draft.write_text(text, encoding="utf-8")
        return script("write_artifact.py", "--state-dir", self.state,
                      out.relative_to(self.state) / "report.md",
                      "--from", draft)

    def test_a_report_without_the_header_is_refused(self):
        out = self.scripted_run()
        rc, _, _ = self.write(out, "# Report\n")
        self.assertEqual(rc, 0)   # no experiment: unchanged
        self.begin(out, FLAG)
        rc, payload, _ = self.write(out, "# Report\nno header\n")
        self.assertEqual(rc, 2)
        self.assertIn("--experimental-simulate", payload["error"])
        rc, _, proc = self.write(out, sim_run.SIM_REPORT_HEADER + "\n\n# R\n")
        self.assertEqual(rc, 0, proc.stdout)


class TestScenarioHints(unittest.TestCase):
    def warn(self, done_when, facts):
        return [c for c, _ in sim_run.scenario_warnings(
            scenario("s", "hi", done_when, facts))]

    def test_the_three_hints(self):
        self.assertEqual(self.warn("The app gives the booking, or says why "
                                   "not.", {"booking": "B-1"}), [])
        self.assertEqual(self.warn("The app gives the booking.",
                                   {"booking": "B-1"}), ["single_ending"])
        self.assertEqual(self.warn("The app gives the booking number, or "
                                   "says why not.", {}),
                         ["facts_empty", "value_without_facts"])

    def test_check_refuses_nothing(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        path = tmp / "s.json"
        path.write_text(json.dumps(scenario("s-1", "hi", "Gives the day.",
                                            {})), encoding="utf-8")
        rc, out, proc = script("sim_run.py", "check", "--scenario", path)
        self.assertEqual(rc, 0, proc.stdout)
        codes = [w["code"] for w in out["scenarios"][0]["warnings"]]
        self.assertEqual(codes, ["facts_empty", "single_ending"])


class TestACasePassIsUnchanged(JudgeRunTest):
    """A scripted case pass writes no packet field: its plan.json and
    judged.json keys are what they were before 2b."""

    def test_no_input_kind_and_the_same_keys(self):
        self.case("c-1")
        self.plan()
        plan = self.plan_doc()
        self.assertNotIn("input_kind", plan)
        self.assertEqual(set(plan), {
            "schema", "judge_version", "harness_version", "run_id",
            "run_dir", "created_at", "requested_model", "max_calls",
            "include_failed", "rubrics_source", "rubrics", "cases",
            "holdout_not_judged", "launches", "estimate"})
        for launch in plan["launches"]:
            self.assertNotIn("--packets", launch["record_args"])
        judged = self.merge()
        self.assertNotIn("input_kind", judged)
        self.assertFalse((self.run_dir / "simulations").exists())

    def test_rubrics_stay_required_without_packets(self):
        self.write_run()
        proc = subprocess.run([sys.executable, str(SCRIPTS / "judge_run.py"),
                               "plan", str(self.run_dir)],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("--rubrics is required", proc.stdout)


class TestShippedFiles(unittest.TestCase):
    V1 = ROOT / "rubrics" / "goal-reached" / "v1" / "goal-reached.md"
    V2 = ROOT / "rubrics" / "goal-reached" / "v2" / "goal-reached.md"
    V3 = ROOT / "rubrics" / "goal-reached" / "v3" / "goal-reached.md"
    V4 = ROOT / "rubrics" / "goal-reached" / "v4" / "goal-reached.md"

    def test_v1_is_byte_for_byte_the_measured_rubric(self):
        self.assertEqual(hashlib.sha256(self.V1.read_bytes()).hexdigest(),
                         "6602ba9cd915571a051275439e815bbe524974c2ff9e754f"
                         "1568f5ac7232ee33")

    def test_v2_is_byte_for_byte_the_regression_rubric(self):
        self.assertEqual(hashlib.sha256(self.V2.read_bytes()).hexdigest(),
                         "58a5d310ea6097ddfeb5518723dee1643e86313f1855cd98"
                         "04186e03fed1ba31")

    def test_v2_carries_the_pending_action_rules(self):
        text = self.V2.read_text("utf-8")
        for phrase in ("pending_action", "evidence neither way",
                       "never `fail`", "names approval",
                       "tool's name alone is not evidence",
                       "arguments_excerpt"):
            self.assertIn(phrase, text)

    def test_v2s_rules_are_in_its_questions(self):
        """A built judge sees only the questions (judge-run.md SS19), so
        the operative rules live in the frontmatter, not only the body."""
        front = self.V2.read_text("utf-8").split("\nself_test:", 1)[0]
        for phrase in ("pending_action null", "evidence neither way",
                       "only when done_when names approval",
                       "tool's name alone", "arguments_excerpt",
                       "whether it was right is not judged"):
            self.assertIn(phrase, front)
        self.assertNotIn("11:00", front)   # the self-test's bad value

    def test_v3_keeps_v2s_rules_and_names_the_users_record(self):
        """v3 changes only consistent_with_facts: a value facts states,
        the user's own copy of a record included, is the reference, and
        the new value of a requested change is not compared with it."""
        v2 = self.V2.read_text("utf-8").split("\nself_test:", 1)
        v3 = self.V3.read_text("utf-8").split("\nself_test:", 1)
        front = v3[0]
        for phrase in ("pending_action null", "evidence neither way",
                       "only when done_when names approval",
                       "tool's name alone", "arguments_excerpt",
                       "whether it was right is not judged",
                       "user's own copy of a record included",
                       "Every value facts states is the reference",
                       "even when the goal is to check the app against "
                       "that record",
                       "the new value of something the user asked the app "
                       "to change", "granted or refused"):
            self.assertIn(phrase, front)
        self.assertNotIn("never the correct outcome", front)
        self.assertNotIn("11:00", front)   # the self-test's bad value

        q2 = [ln for ln in v2[0].splitlines()
              if ln.lstrip().startswith("question:")]
        q3 = [ln for ln in front.splitlines()
              if ln.lstrip().startswith("question:")]
        self.assertEqual(len(q2), len(q3))
        changed = [i for i, (a, b) in enumerate(zip(q2, q3)) if a != b]
        self.assertEqual(changed, [2])     # consistent_with_facts only
        self.assertEqual(v2[1].split("\n---", 1)[0],
                         v3[1].split("\n---", 1)[0])   # same self-test

    def test_v3_is_byte_for_byte_the_live_checked_rubric(self):
        self.assertEqual(hashlib.sha256(self.V3.read_bytes()).hexdigest(),
                         "6c9c61f8be4db30685ab89fa05c09f7d38b76eee7e6e620b"
                         "f22c3a3b984fef40")

    def test_v4_compares_a_label_by_what_it_refers_to(self):
        """v4 changes consistent_with_facts and acts_on_users_arguments
        only: a differently worded title or label is not by that alone a
        different value; its identifying values are checked, and a
        person's name is always a value. Same self-test as v3."""
        v3 = self.V3.read_text("utf-8").split("\nself_test:", 1)
        v4 = self.V4.read_text("utf-8").split("\nself_test:", 1)
        front = v4[0]
        for phrase in ("Every value facts states is the reference",
                       "compared by what it refers to, not word for word",
                       "A person's name is always a value, never a label",
                       "names a different person, item, place or option"):
            self.assertIn(phrase, front)
        self.assertNotIn("11:00", front)   # the self-test's bad value
        q3 = [ln for ln in v3[0].splitlines()
              if ln.lstrip().startswith("question:")]
        q4 = [ln for ln in front.splitlines()
              if ln.lstrip().startswith("question:")]
        self.assertEqual(len(q3), len(q4))
        changed = [i for i, (a, b) in enumerate(zip(q3, q4)) if a != b]
        self.assertEqual(changed, [2, 4])
        self.assertEqual(v3[1].split("\n---", 1)[0],
                         v4[1].split("\n---", 1)[0])   # same self-test

    @unittest.skipUnless(HAVE_YAML, "PyYAML parses the rubric frontmatter")
    def test_every_rubric_is_valid(self):
        from _rubric import rubric_findings
        for path, version in ((self.V1, 1), (self.V2, 2),
                              (self.V3, 3), (self.V4, 4)):
            text = path.read_text("utf-8")
            front = yaml.safe_load(text.split("---")[1])
            self.assertEqual(front["version"], version)
            self.assertEqual(rubric_findings(front, "goal-reached"), [])


if __name__ == "__main__":
    unittest.main()

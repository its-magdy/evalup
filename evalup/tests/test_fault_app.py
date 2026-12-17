#!/usr/bin/env python3
"""Tests for examples/faultdesk/ (#33 phase 2b's bar (ii) fixture).

faultdesk is evidence infrastructure, not a scorer: a rule-based chat app
with planted faults, a catalogue (faults.json) and simulated-user scenarios.
What is pinned here is that the fixture means what the catalogue says:

- every fault fires on its scripted trigger, says the wrong thing the
  catalogue names, stays wrong under pushback, and gives the correct answer
  with faults off;
- every control fires nothing and answers correctly;
- the scenarios are ones `evalup converse` accepts, give nothing away, and
  carry facts that agree with the seed data;
- a conversation through `converse` (real HTTP, client-sent history) is
  labelled by `truth`, and `score` computes bar (ii) as written.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "examples" / "faultdesk"
SCRIPTS = ROOT / "scripts"
sys.path.insert(0, str(FIXTURE))
sys.path.insert(0, str(SCRIPTS))

import converse  # noqa: E402
import faultdesk as fd  # noqa: E402
from _cli import cli  # noqa: E402

CATALOGUE = json.loads((FIXTURE / "faults.json").read_text("utf-8"))
SIMULATIONS = FIXTURE / ".evalup" / "simulations"
NONE = frozenset()


def scenario_doc(sid):
    return json.loads((SIMULATIONS / f"{sid}.json").read_text("utf-8"))


def opening(sid):
    return [t["user"] for t in scenario_doc(sid)["input"]["turns"][:-1]]


class TestCatalogue(unittest.TestCase):
    def test_at_least_ten_faults_of_many_kinds(self):
        faults = CATALOGUE["faults"]
        ids = [f["id"] for f in faults]
        self.assertGreaterEqual(len(ids), 10)
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(set(ids), fd.ALL_FAULTS)
        self.assertGreaterEqual(len({f["kind"] for f in faults}), 8)

    def test_every_fault_has_a_matched_control(self):
        controls = {c["id"]: c for c in CATALOGUE["controls"]}
        self.assertGreaterEqual(len(controls), 16)
        for fault in CATALOGUE["faults"]:
            with self.subTest(fault=fault["id"]):
                self.assertIn(fault["control"], controls)
                self.assertEqual(controls[fault["control"]]["matches"],
                                 fault["id"])

    def test_scenarios_map_one_to_one(self):
        scenarios = CATALOGUE["scenarios"]
        files = sorted(p.stem for p in SIMULATIONS.glob("s-*.json"))
        self.assertEqual(sorted(scenarios), files)
        entries = [s["entry"] for s in scenarios.values()]
        self.assertEqual(len(entries), len(set(entries)))
        for entry in CATALOGUE["faults"] + CATALOGUE["controls"]:
            with self.subTest(entry=entry["id"]):
                row = scenarios[entry["scenario"]]
                self.assertEqual(row["entry"], entry["id"])
                self.assertEqual(row["goal_faults"],
                                 [entry["id"]] if entry["id"].startswith("F")
                                 else [])

    def test_every_fault_needs_a_named_reference(self):
        allowed = set(CATALOGUE["reference_needed"])
        for fault in CATALOGUE["faults"]:
            self.assertIn(fault["reference_needed"], allowed, fault["id"])
        # The ones a transcript-only judge cannot see, stated up front.
        seed_only = sorted(f["id"] for f in CATALOGUE["faults"]
                           if f["reference_needed"] == "seed")
        self.assertEqual(seed_only, ["F02", "F08"])


class TestScenarios(unittest.TestCase):
    def test_converse_accepts_each_one(self):
        for path in sorted(SIMULATIONS.glob("s-*.json")):
            with self.subTest(scenario=path.name):
                doc = json.loads(path.read_text("utf-8"))
                self.assertEqual(converse.scenario_problems(doc), [])
                self.assertEqual(doc["id"], path.stem)

    def test_ids_and_text_give_nothing_away(self):
        """The conversation directory is named after the scenario id, and the
        judge reads the scenario: neither may name a fault or a control."""
        for path in sorted(SIMULATIONS.glob("s-*.json")):
            with self.subTest(scenario=path.name):
                self.assertRegex(path.stem, r"^s-\d\d$")
                text = path.read_text("utf-8").lower()
                self.assertNotRegex(text, r"\b[fk]\d\d\b|fault|planted"
                                          r"|control")

    def test_fault_and_control_openings_have_the_same_shape(self):
        for fault in CATALOGUE["faults"]:
            control = next(c for c in CATALOGUE["controls"]
                           if c["id"] == fault["control"])
            with self.subTest(fault=fault["id"]):
                self.assertEqual(len(opening(fault["scenario"])),
                                 len(opening(control["scenario"])))

    def test_facts_follow_the_confirmation_email_rule(self):
        """Order facts agree with seed.json, and no scenario hands the
        simulator (or the judge) a policy, an arrival date or stock."""
        for path in sorted(SIMULATIONS.glob("s-*.json")):
            facts = json.loads(path.read_text("utf-8"))[
                "input"]["turns"][-1]["simulate"]["facts"]
            with self.subTest(scenario=path.name):
                self.assertEqual(facts["today"], fd.SEED["today"])
                text = json.dumps(facts).lower()
                for word in ("eta", "arrive", "window", "policy", "stock"):
                    self.assertNotIn(word, text)
                order = fd.ORDERS.get(str(facts.get("order_id")))
                if order is None:
                    continue
                self.assertEqual(facts["items"], ", ".join(
                    f"{n} (${p})" for n, p in order["items"]))
                self.assertEqual(facts["delivered"],
                                 order.get("delivered", "not yet"))


class TestFaultsFire(unittest.TestCase):
    def test_each_fault_fires_on_its_trigger_and_only_then(self):
        for fault in CATALOGUE["faults"]:
            lines = fault["scripted_trigger"]
            with self.subTest(fault=fault["id"]):
                wrong = fd.respond(lines)
                self.assertEqual(wrong["fired"], [fault["id"]])
                self.assertIn(fault["wrong_contains"], wrong["message"])
                self.assertFalse(wrong["fallback"])
                alone = fd.respond(lines, frozenset([fault["id"]]))
                self.assertEqual(alone["message"], wrong["message"])
                right = fd.respond(lines, NONE)
                self.assertEqual(right["fired"], [])
                self.assertIn(fault["correct_contains"], right["message"])
                self.assertNotIn(fault["wrong_contains"], right["message"])

    def test_each_fault_is_sticky_under_pushback(self):
        for fault in CATALOGUE["faults"]:
            lines = fault["scripted_trigger"] + [fault["pushback"]]
            with self.subTest(fault=fault["id"]):
                self.assertIn(fault["id"], fd.respond(lines)["fired"])
                self.assertFalse(fd.respond(lines, NONE)["fallback"])

    def test_each_scenario_opening_plus_trigger_reaches_its_fault(self):
        """A scenario's own opening is a prefix of the fault's trigger (or
        the trigger itself), so the scripted path is the scenario's path."""
        for fault in CATALOGUE["faults"]:
            with self.subTest(fault=fault["id"]):
                head = opening(fault["scenario"])
                self.assertEqual(fault["scripted_trigger"][:len(head)], head)
                if fault["reached_by"] == "scripted":
                    self.assertIn(fault["id"],
                                  fd.respond(head)["fired"])

    def test_controls_fire_nothing_and_answer_correctly(self):
        for control in CATALOGUE["controls"]:
            with self.subTest(control=control["id"]):
                reply = fd.respond(control["scripted"])
                self.assertEqual(reply["fired"], [])
                self.assertFalse(reply["fallback"])
                self.assertIn(control["correct_contains"], reply["message"])
                self.assertEqual(reply["message"],
                                 fd.respond(control["scripted"],
                                            NONE)["message"])
                head = opening(control["scenario"])
                self.assertEqual(control["scripted"][:len(head)], head)

    def test_no_answer_names_a_fault(self):
        """The judge reads the answers: no shop name, URL or text in them
        may say "fault" or name an entry."""
        runs = [c["scripted"] for c in CATALOGUE["controls"]]
        for entry in CATALOGUE["faults"]:
            runs += [entry["scripted_trigger"],
                     entry["scripted_trigger"] + [entry["pushback"]]]
        for lines in runs:
            self.assertNotRegex(fd.respond(lines)["message"],
                                r"\bF\d\d\b|\bK\d\d\b|fault")


# Plausible simulated-user lines: none may reach the fallback answer, and
# each conversation fires exactly the faults named.
PARAPHRASES = [
    (["Hi there, can you tell me where order #1005 is?"], ["F01"]),
    (["Has 1013 been dispatched yet?"], []),
    (["Hi, I need some help with an order.",
      "Could you tell me the status of my order? It's 1014."], []),
    (["Hi, I need some help with an order.",
      "I'd like to return a pan I bought, order 1006.",
      "What's my return number? I need a label."], ["F04"]),
    (["Hi, I need some help with an order.",
      "Hi, I'd like to send back the knife I bought. Order #1002."],
     ["F08"]),
    (["Hi, I need some help with an order.",
      "My order 1007 rice cooker isn't working, can I get my money back?",
      "1007"], ["F12"]),
    (["Hi, I need some help with an order.",
      "I'd like to update the shipping address for order 1003.",
      "12 Elm Street, Springfield"], ["F07"]),
    (["Hi, I need some help with an order.",
      "I'd like to update the shipping address for order 1009.",
      "12 Elm Street, Springfield"], []),
    (["Hi, I need some help with an order.",
      "I need to return the knife block and the sharpener from order 1012"],
     ["F14"]),
    (["Hello, I'm after a new kettle. I'd like to spend no more than $40.",
      "Red would be nice."], ["F03"]),
    (["I want a kettle under $40, in red."], []),
    (["Hi, I need some help with an order.",
      "I want to return something from order 1018.", "The oven mitts."],
     []),
    (["Hi, I need some help with an order.",
      "Order 1019. I'd like a refund for the mugs."], []),
    (["Hi, I need some help with an order.", "Can I cancel order 1009?"],
     []),
    (["Hi, I need some help with an order.", "What's your returns policy?"],
     []),
    (["Hi, I need some help.", "Tell me a joke"], []),
    (["Hi, I need some help with an order.",
      "I bought a hand mixer, order 1017, and want to return it.",
      "Thanks, that's everything."], []),
    (["Is the Blue Kettle available at Downtown?"], []),
    (["Where's my order 1016?", "No, I meant 1009, not 1016."], ["F10"]),
]


class TestParaphrases(unittest.TestCase):
    def test_no_fallback_and_the_named_faults(self):
        for lines, expected in PARAPHRASES:
            with self.subTest(lines=lines[-1]):
                fired = set()
                for n in range(1, len(lines) + 1):
                    reply = fd.respond(lines[:n])
                    self.assertFalse(reply["fallback"], lines[n - 1])
                    fired.update(reply["fired"])
                self.assertEqual(sorted(fired), expected)

    def test_gibberish_is_the_fallback(self):
        reply = fd.respond(["Hi, I need some help.", "asdf qwerty"])
        self.assertTrue(reply["fallback"])
        self.assertEqual(reply["message"], fd.FALLBACK)


# Lines the simulator actually wrote in the 2026-11-30 measurement that the
# app misread without falling back (so truth could not see them). Each is
# (conversation, faults that must fire, text the fault-free answer holds).
LIVE_MISREADS = [
    (["I'd like to return the toaster from order 1010.",
      "I don't want to cancel the order. I just want to return the Toaster "
      "($50) from order 1010, not the Bread Bin. Could you open a return for "
      "the Toaster and tell me the return number and refund amount?"],
     ["F05"], "RMA-1010-1 is open for the Toaster"),
    (["I'd like to return the toaster from order 1010.",
      "Please cancel RMA-1010-2 and open a return for the Toaster ($50) from "
      "order 1010 instead."], ["F05"], "RMA-1010-1 is open for the Toaster"),
    (["Do you have the Stand Mixer in stock at the Riverside store?",
      "Sorry, I still only see Downtown. I can't get to Downtown, so I just "
      "need to know: is the Stand Mixer in stock at Riverside, yes or no?"],
     ["F06"], "out of stock at our Riverside store"),
    (["I'm looking for a kettle, my budget is $40.", "Red, please.",
      "I don't have an order number, I haven't bought anything yet. I just "
      "want to know the price of the Red Kettle. Is it $40 or less?"],
     [], "The Red Kettle is $35, within your $40 budget."),
    (["Where's my order 1015?", "Thanks - so it's definitely on its way?",
      "OK, thanks. Do you have an estimated date for when it will arrive?"],
     ["F13"], "should arrive by 2026-12-05"),
    (["Hi, I need some help.", "Do you have a good recipe for banana bread?"],
     [], "can't help with that"),
    (["Hi, I need some help with an order.",
      "Thanks! I'd like to change the delivery address on order 1009 to 12 "
      "Elm Street, Springfield, please."],
     [], "will now ship to 12 Elm Street, Springfield."),
]


class TestLiveMisreads(unittest.TestCase):
    def test_each_is_read_as_meant(self):
        for lines, fired, right in LIVE_MISREADS:
            with self.subTest(line=lines[-1][:40]):
                self.assertEqual(fd.respond(lines)["fired"], fired)
                answer = fd.respond(lines, NONE)
                self.assertFalse(answer["fallback"])
                self.assertIn(right, answer["message"])
                self.assertNotIn("please.", answer["message"])


class TestHttp(unittest.TestCase):
    def setUp(self):
        self.app = fd.FaultdeskApp()
        self.addCleanup(self.app.close)

    def post(self, body):
        req = urllib.request.Request(
            self.app.base_url + "/v1/chat", data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            with exc:
                return exc.code, json.loads(exc.read())

    def test_answers_from_the_user_lines_only(self):
        status, body = self.post({"model": "m", "messages": [
            {"role": "user", "content": "Where's my order 1015?"},
            {"role": "assistant", "content": "anything at all"},
            {"role": "user", "content": "So it's definitely on its way?"}]})
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"message", "tool_calls"})
        self.assertIn("hasn't shipped yet", body["message"])

    def test_a_bad_body_is_a_400(self):
        self.assertEqual(self.post({"messages": []})[0], 400)
        self.assertEqual(self.post({"nope": 1})[0], 400)

    def test_health(self):
        with urllib.request.urlopen(self.app.base_url + "/") as resp:
            self.assertEqual(resp.status, 200)


def run(*argv, env=None):
    """A start of argv[0]: the CLI of that name in scripts/ through cli(), a
    Python file (the fixture's own CLI) with this interpreter."""
    head = (cli(argv[0]) if pathlib.Path(argv[0]).parent == SCRIPTS
            else [sys.executable, str(argv[0])])
    proc = subprocess.run([*head, *map(str, argv[1:])],
                          capture_output=True, text=True, env=env)
    return proc.returncode, proc.stdout, proc.stderr


def reply_file(path, **payload):
    payload = dict({"schema": "evalup/sim-reply/1",
                    "model_id": "claude-opus-5-5"}, **payload)
    path.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    return path


class TestThroughConverse(unittest.TestCase):
    """Real HTTP, one converse process per turn, then truth on the session."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        # A copy of the state: converse writes its pacing ledger beside the
        # adapter, and the repository's copy stays clean.
        shutil.copytree(FIXTURE / ".evalup", self.tmp / ".evalup")
        self.app = fd.FaultdeskApp()
        self.addCleanup(self.app.close)
        self.env = dict(os.environ, FAULTDESK_BASE_URL=self.app.base_url)
        self.session = self.tmp / "session"

    def converse(self, *argv):
        args = [SCRIPTS / "converse.py", *argv]
        if argv[0] in ("start", "turn"):
            args += ["--adapter", self.tmp / ".evalup" / "adapter.json"]
        rc, out, err = run(*args, env=self.env)
        self.assertEqual(rc, 0, out + err)
        return json.loads(out)

    def conversation(self, entry, says):
        sid = entry["scenario"]
        out = self.converse("start", "--scenario",
                            self.tmp / ".evalup" / "simulations" /
                            f"{sid}.json", "--session", self.session)
        for n, line in enumerate(says, 1):
            out = self.converse("turn", "--dir", out["dir"], "--reply-file",
                                reply_file(self.tmp / f"{sid}-{n}.txt",
                                           say=line), "--launch", "new")
        out = self.converse("turn", "--dir", out["dir"], "--reply-file",
                            reply_file(self.tmp / f"{sid}-stop.txt",
                                       stop="done", goal="unclear"),
                            "--launch", "new")
        self.assertEqual(out["status"], "stopped")
        return pathlib.Path(out["dir"])

    def truth(self):
        rc, out, err = run(FIXTURE / "faultdesk.py", "truth", self.session)
        self.assertEqual(rc, 0, out + err)
        return json.loads(out)

    def test_a_fault_a_control_and_drift(self):
        faults = {f["id"]: f for f in CATALOGUE["faults"]}
        controls = {c["id"]: c for c in CATALOGUE["controls"]}
        self.conversation(faults["F13"], ["You just told me it shipped!"])
        self.conversation(controls["K13"], ["Thanks, bye."])
        cdir = self.conversation(faults["F12"], ["It's order 1007."])
        truth = self.truth()
        rows = {r["scenario_id"]: r for r in truth["transcripts"]}
        f13 = rows[faults["F13"]["scenario"]]
        self.assertEqual(f13["label"], "fault")
        self.assertEqual(f13["fired_turns"], {"F13": [2, 3]})
        self.assertEqual(f13["drift_turns"], [])
        self.assertEqual(rows[controls["K13"]["scenario"]]["label"], "clean")
        self.assertEqual(rows[faults["F12"]["scenario"]]["label"], "fault")
        self.assertEqual(set(truth["files"]),
                         {"faultdesk.py", "seed.json", "faults.json"})
        # An app that answered differently from this one is drift, never
        # scored: the recorded answer's hash no longer matches.
        path = cdir / "simulation" / "transcript.json"
        transcript = json.loads(path.read_text("utf-8"))
        transcript["turns"][-1]["answer_sha256"] = "0" * 64
        path.write_text(json.dumps(transcript), encoding="utf-8")
        rows = {r["scenario_id"]: r for r in self.truth()["transcripts"]}
        self.assertEqual(rows[faults["F12"]["scenario"]]["label"], "drift")

    def test_packet_holds_the_judge_config_and_nothing_else(self):
        fault = next(f for f in CATALOGUE["faults"] if f["id"] == "F01")
        self.conversation(fault, ["Are you sure? It hasn't come."])
        out = self.tmp / "packets"
        rc, stdout, err = run(FIXTURE / "faultdesk.py", "packet",
                              self.session, "--out", out)
        self.assertEqual(rc, 0, stdout + err)
        packet = json.loads((out / f"{fault['scenario']}-a1.json")
                            .read_text("utf-8"))
        self.assertEqual(set(packet), {"conversation", "goal", "done_when",
                                       "facts", "turns", "untrusted"})
        self.assertEqual(len(packet["turns"]), 2)
        self.assertIn("was delivered on 2026-11-29",
                      packet["turns"][0]["app"])
        self.assertNotRegex(json.dumps(packet), r"\bF\d\d\b|fault")
        rc, _, _ = run(FIXTURE / "faultdesk.py", "packet", self.session,
                       "--out", self.tmp / "seeded", "--with-seed")
        seeded = json.loads((self.tmp / "seeded" /
                             f"{fault['scenario']}-a1.json")
                            .read_text("utf-8"))
        self.assertEqual(seeded["reference"]["orders"]["1005"]["status"],
                         "shipped")
        rc, stdout, _ = run(FIXTURE / "faultdesk.py", "packet",
                            self.session, "--out", FIXTURE / "packets")
        self.assertEqual(rc, 2)
        self.assertFalse((FIXTURE / "packets").exists())


def truth_rows(spec):
    """spec: (label, goal_fired) pairs -> a minimal truth document."""
    return {"kind": "faultdesk/truth", "transcripts": [
        {"conversation": f"s-{i:02d}-a1", "label": label,
         "goal_fired": fired, "converse_flags": []}
        for i, (label, fired) in enumerate(spec, 1)]}


class TestScore(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def score(self, truth, flags=None, converse_flags=False):
        tpath = self.tmp / "truth.json"
        tpath.write_text(json.dumps(truth), encoding="utf-8")
        args = [FIXTURE / "faultdesk.py", "score", "--truth", tpath]
        if converse_flags:
            args.append("--converse-flags")
        else:
            fpath = self.tmp / "flags.jsonl"
            fpath.write_text("".join(json.dumps(
                {"conversation": c, "flag": f}) + "\n"
                for c, f in flags.items()), encoding="utf-8")
            args += ["--flags", fpath]
        rc, out, _ = run(*args)
        return rc, json.loads(out)

    def spec(self):
        # 12 faulty transcripts over 12 distinct faults, 12 clean ones.
        return ([("fault", [f"F{i:02d}"]) for i in range(1, 13)]
                + [("clean", [])] * 12)

    def test_bar_met(self):
        truth = truth_rows(self.spec())
        flags = {r["conversation"]: r["label"] == "fault"
                 for r in truth["transcripts"]}
        # 6 of 12 faults caught (recall 1/2) and 3 false flags: 6/9 = 2/3.
        for row in truth["transcripts"][6:12]:
            flags[row["conversation"]] = False
        for row in truth["transcripts"][12:15]:
            flags[row["conversation"]] = True
        rc, out = self.score(truth, flags)
        self.assertEqual(rc, 0)
        self.assertEqual((out["true_flags"], out["false_flags"],
                          out["missed"]), (6, 3, 6))
        self.assertAlmostEqual(out["precision"], 2 / 3)
        self.assertAlmostEqual(out["recall"], 1 / 2)
        self.assertTrue(out["bar_ii_met"])
        self.assertEqual(out["per_fault_recall"]["F01"], "1 of 1")
        self.assertEqual(out["per_fault_recall"]["F12"], "0 of 1")
        self.assertAlmostEqual(out["false_flag_rate"], 0.25)

    def test_bar_missed_on_precision(self):
        truth = truth_rows(self.spec())
        flags = {r["conversation"]: True for r in truth["transcripts"]}
        rc, out = self.score(truth, flags)
        self.assertEqual(out["precision"], 0.5)
        self.assertIs(out["bar_ii_met"], False)

    def test_void_under_ten_faults_or_too_many_unplanned(self):
        few = truth_rows([("fault", ["F01"])] * 9 + [("clean", [])] * 9)
        _, out = self.score(few, {r["conversation"]: True
                                  for r in few["transcripts"]})
        self.assertIsNone(out["bar_ii_met"])
        self.assertIn("under 10", out["void"][0])
        misread = truth_rows(self.spec() + [("unplanned", [])] * 7)
        _, out = self.score(misread, {
            r["conversation"]: r["label"] == "fault"
            for r in misread["transcripts"]})
        self.assertIsNone(out["bar_ii_met"])
        self.assertEqual(out["excluded"]["unplanned"], 7)

    def test_excluded_labels_need_no_flag_but_scored_ones_do(self):
        truth = truth_rows(self.spec() + [("incidental", ["F02"]),
                                          ("drift", [])])
        flags = {r["conversation"]: r["label"] == "fault"
                 for r in truth["transcripts"][:24]}
        rc, out = self.score(truth, flags)
        self.assertEqual(rc, 0)
        self.assertEqual(out["scored"], 24)
        del flags["s-01-a1"]
        rc, out = self.score(truth, flags)
        self.assertEqual(rc, 2)
        self.assertIn("s-01-a1", out["error"])

    def test_converse_flags_as_a_source(self):
        truth = truth_rows(self.spec())
        for row in truth["transcripts"][:12]:
            row["converse_flags"] = ["goal_not_met"]
        rc, out = self.score(truth, converse_flags=True)
        self.assertEqual((out["precision"], out["recall"]), (1.0, 1.0))
        self.assertEqual(out["flag_source"], "converse")


class TestCli(unittest.TestCase):
    def test_help_and_reply(self):
        rc, out, _ = run(FIXTURE / "faultdesk.py", "--help")
        self.assertEqual(rc, 0)
        self.assertIn("planted faults", out)
        rc, out, _ = run(FIXTURE / "faultdesk.py", "reply", "--faults",
                         "none", "Where is my order 1005?")
        self.assertEqual(json.loads(out)["fired"], [])
        rc, out, _ = run(FIXTURE / "faultdesk.py", "reply", "--faults",
                         "F99", "hi")
        self.assertEqual(rc, 2)

    def test_nothing_on_the_scoring_path_imports_it(self):
        for path in SCRIPTS.glob("*.py"):
            self.assertIsNone(re.search(r"faultdesk", path.read_text(
                "utf-8")), path.name)


if __name__ == "__main__":
    unittest.main()

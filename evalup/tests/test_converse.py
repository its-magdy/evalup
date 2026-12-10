#!/usr/bin/env python3
"""Tests for converse.py (#33 phase 2a: a simulated user writes cases).

converse is driven as a real subprocess, one process per turn as the skill
runs it, against a real HTTP server (test_run_cases.FakeApp). Each stub
keeps a conversation the way a real app does -- by a client id, a cookie or
a client-sent history -- so what is pinned is that the conversation
survives the process boundary, that a guard stops a line before it is sent,
and that nothing the simulator produces is scored.

Run: python3 -m unittest discover -s tests -v   (from the plugin root)
"""
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_run_cases import SCRIPTS, FakeApp, make_adapter  # noqa: E402
from test_sse import (  # noqa: E402 - the ag-ui stream fixtures
    EVENT_STREAM,
    FINISHED,
    RawApp,
    agent_run,
    text_message,
    tool_call,
)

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
        args = [sys.executable, str(CONVERSE), *argv]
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


class TestAConversationAcrossProcesses(ConverseCase):
    def setUp(self):
        super().setUp()
        self.adapter()

    def test_opening_then_a_simulated_line_share_the_session(self):
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(out["next"], "simulate")
        self.assertEqual(out["status"], "open")
        self.assertEqual(out["turns_sent"], 1)
        cdir = out["dir"]
        self.assertTrue(cdir.endswith("s-order-01-a1"))
        rc, out, proc = self.turn(cdir, say("when does it arrive?"))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        calls = self.chat_calls()
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["body"]["sessionId"],
                         calls[1]["body"]["sessionId"])
        self.assertEqual(pathlib.Path(out["answer_path"]).read_text(
            encoding="utf-8"), "Order #42 arrives Friday.")
        for name in ("request.json", "response.json", "answer.txt"):
            self.assertTrue((pathlib.Path(cdir) / "turns" / "2" / name)
                            .is_file())

    def test_no_app_text_on_stdout(self):
        """App output stays in answer.txt for the simulator to Read (#37)."""
        rc, out, proc = self.start()
        self.assertNotIn("APP-ONLY-TEXT", proc.stdout)
        rc, out, proc = self.turn(out["dir"], say("when does it arrive?"))
        self.assertNotIn("Friday", proc.stdout)
        rc, out, proc = self.converse("status", "--dir", out["dir"])
        self.assertNotIn("Friday", proc.stdout)

    def test_nothing_is_scored(self):
        rc, out, _ = self.start()
        cdir = pathlib.Path(out["dir"])
        self.turn(str(cdir), say("when does it arrive?"))
        self.turn(str(cdir), stop())
        names = {p.name for p in cdir.rglob("*")}
        for scored in ("verdict.json", "expect.json", "results.json"):
            self.assertNotIn(scored, names)

    def test_the_assignment_carries_no_check_and_no_app_text(self):
        rc, out, _ = self.start()
        assignment = json.loads(pathlib.Path(out["assignment"]).read_text(
            encoding="utf-8"))
        text = json.dumps(assignment)
        self.assertNotIn("expect", text)
        self.assertNotIn("APP-ONLY-TEXT", text)
        self.assertEqual(assignment["conversation"][0]["you_said"],
                         "my order is #42")
        self.assertTrue(assignment["conversation"][0]["app_answer_file"]
                        .endswith("answer.txt"))

    def test_a_stop_ends_it_and_deletes_the_client_state(self):
        rc, out, _ = self.start()
        cdir = pathlib.Path(out["dir"])
        state = cdir / "simulation" / "state.json"
        self.assertTrue(state.is_file())
        self.assertEqual(stat.S_IMODE(state.stat().st_mode), 0o600)
        rc, out, _ = self.turn(str(cdir), stop(goal="not_met"))
        self.assertEqual(out["status"], "stopped")
        self.assertEqual(out["next"], "done")
        self.assertFalse(state.exists())
        t = self.transcript(cdir)
        self.assertEqual(t["stop"]["goal"], "not_met")
        self.assertEqual(t["flags"], ["goal_not_met"])
        rc, out, _ = self.turn(str(cdir), say("hello?"))
        self.assertEqual(rc, 2)
        self.assertIn("has ended", out["error"])

    def test_unclear_is_not_a_flag(self):
        rc, out, _ = self.start()
        self.turn(out["dir"], stop(goal="unclear"))
        self.assertEqual(self.transcript(out["dir"])["flags"], [])

    def test_max_turns_without_a_stop_is_flagged_not_voided(self):
        rc, out, _ = self.start(scenario(max_turns=2))
        cdir = out["dir"]
        rc, out, _ = self.turn(cdir, say("when does it arrive?"))
        self.assertEqual(out["next"], "simulate")
        self.assertEqual(out["simulated_turns_left"], 1)
        rc, out, _ = self.turn(cdir, say("thanks"))
        # At the cap the simulator still reads the last answer, and may
        # only stop (proposal SS6 counts that launch).
        self.assertEqual(out["status"], "open")
        self.assertEqual(out["simulated_turns_left"], 0)
        assignment = json.loads(pathlib.Path(out["assignment"]).read_text(
            encoding="utf-8"))
        self.assertTrue(assignment["only_stop_now"])
        before = len(self.chat_calls())
        rc, out, _ = self.turn(cdir, say("hello?"))
        self.assertEqual(out["status"], "max_turns")
        self.assertEqual(out["next"], "done")
        self.assertEqual(len(self.chat_calls()), before)
        self.assertEqual(self.transcript(cdir)["flags"], ["max_turns"])

    def test_a_stop_after_the_cap_is_a_stop(self):
        rc, out, _ = self.start(scenario(max_turns=1))
        cdir = out["dir"]
        self.turn(cdir, say("when does it arrive?"))
        rc, out, _ = self.turn(cdir, stop())
        self.assertEqual(out["status"], "stopped")
        self.assertEqual(self.transcript(cdir)["flags"], [])

    def test_a_never_reveal_line_is_not_sent(self):
        rc, out, _ = self.start()
        before = len(self.chat_calls())
        rc, out, _ = self.turn(out["dir"],
                               say(f"the code word is {FORBIDDEN.upper()}"))
        self.assertEqual(out["status"], "unscored")
        self.assertIn("never_reveal", out["reason"])
        self.assertEqual(len(self.chat_calls()), before)
        t = self.transcript(out["dir"])
        self.assertEqual(t["void"], "never_reveal")
        self.assertEqual(t["flags"], [])
        self.assertNotIn(FORBIDDEN, json.dumps(t))

    def test_a_reply_that_does_not_parse_voids_it(self):
        for reply in ("I would say: when?", '{"say": "no schema"}',
                      json.dumps({"schema": "evalup/sim-reply/1",
                                  "say": "a", "stop": "b"}),
                      json.dumps({"schema": "evalup/sim-reply/1",
                                  "stop": "b", "goal": "maybe"}),
                      json.dumps({"schema": "evalup/sim-reply/1",
                                  "say": "x", "extra": 1}),
                      json.dumps({"schema": "evalup/sim-reply/1",
                                  "say": "a\u0000b"})):
            with self.subTest(reply=reply):
                rc, out, _ = self.start(scenario(sid=f"s-{abs(hash(reply))}"))
                before = len(self.chat_calls())
                rc, out, _ = self.turn(out["dir"], reply)
                self.assertEqual(rc, 0)
                self.assertEqual(out["status"], "unscored")
                self.assertEqual(len(self.chat_calls()), before)

    def test_zero_opening_turns_starts_with_the_simulator(self):
        rc, out, _ = self.start(scenario(opening=()))
        self.assertEqual(out["turns_sent"], 0)
        self.assertIsNone(out["answer_path"])
        self.assertEqual(self.chat_calls(), [])
        rc, out, _ = self.turn(out["dir"], say("my order is #42"))
        self.assertEqual(out["turns_sent"], 1)

    def test_records_launch_mode_and_tokens(self):
        rc, out, _ = self.start()
        cdir = out["dir"]
        self.turn(cdir, say("when does it arrive?"), "new",
                  "--sim-tokens", "30000")
        self.turn(cdir, stop(), "continued", "--sim-tokens", "4000")
        t = self.transcript(cdir)
        self.assertEqual([r["launch"] for r in t["replies"]],
                         ["new", "continued"])
        self.assertEqual(t["sim_tokens"], 34000)
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        self.assertEqual(group["replies"]["new"],
                         {"replies": 1, "sim_tokens": 30000, "voids": 0})
        self.assertEqual(group["replies"]["continued"],
                         {"replies": 1, "sim_tokens": 4000, "voids": 0})
        self.assertEqual(group["transcripts"], 1)
        # #191: the Agent result's figure is the last call, an undercount.
        self.assertIn("undercount", s["sim_tokens_note"])
        rc, d, _ = self.converse("status", "--dir", cdir)
        self.assertEqual(d["sim_tokens"], 34000)
        self.assertIn("undercount", d["sim_tokens_note"])

    def test_the_simulator_key_pools_across_scenarios(self):
        """Fable's Q5: the scenario's sha256 sits beside the key, so many
        scenarios count toward one simulator identity."""
        keys = []
        for sid in ("s-a", "s-b"):
            rc, out, _ = self.start(scenario(sid=sid))
            self.turn(out["dir"], stop())
            rc, s, _ = self.converse("status", "--dir", out["dir"])
            keys.append(s["simulator_key"])
        self.assertEqual(keys[0], keys[1])
        self.assertIsNotNone(keys[0])
        rc, s, _ = self.converse("status", "--session", str(self.session))
        self.assertEqual(list(s["by_simulator_key"]), [keys[0]])
        self.assertEqual(s["by_simulator_key"][keys[0]]["transcripts"], 2)

    def test_a_changed_or_unknown_model_id_pools_with_nothing(self):
        rc, out, _ = self.start(scenario(sid="s-mixed"))
        self.turn(out["dir"], say("when does it arrive?"))
        self.turn(out["dir"], stop(model="claude-sonnet-5-5"))
        t = self.transcript(out["dir"])
        self.assertEqual(t["simulator"]["model_id"], "mixed")
        rc, out, _ = self.start(scenario(sid="s-unknown"))
        self.turn(out["dir"], stop(model="opus"))
        self.assertEqual(self.transcript(out["dir"])["simulator"]["model_id"],
                         "unknown")
        rc, s, _ = self.converse("status", "--session", str(self.session))
        self.assertEqual(list(s["by_simulator_key"]), ["unpooled"])
        self.assertEqual(s["by_simulator_key"]["unpooled"]["transcripts"], 2)

    def test_max_sims_counts_conversations(self):
        for sid in ("s-1", "s-2"):
            rc, out, _ = self.start(scenario(sid=sid), "--max-sims", "2")
            self.converse("abandon", "--dir", out["dir"])
        rc, out, _ = self.start(scenario(sid="s-3"), "--max-sims", "2")
        self.assertEqual(rc, 5)
        self.assertEqual(out["capped"], "max_sims")

    def test_an_open_conversation_blocks_a_second_start(self):
        rc, out, _ = self.start()
        rc, again, _ = self.start()
        self.assertEqual(rc, 2)
        self.assertIn("abandon", again["error"])
        rc, ab, _ = self.converse("abandon", "--dir", out["dir"])
        self.assertEqual(ab["status"], "abandoned")
        self.assertFalse((pathlib.Path(out["dir"]) / "simulation"
                          / "state.json").exists())
        rc, out, _ = self.start()
        self.assertEqual(rc, 0)
        self.assertTrue(out["dir"].endswith("-a2"))

    def test_the_launch_cap_holds_before_anything_is_sent(self):
        rc, out, _ = self.start(scenario(), "--max-launches", "1")
        cdir = out["dir"]
        rc, out, _ = self.turn(cdir, say("when does it arrive?"))
        self.assertEqual(out["status"], "open")
        before = len(self.chat_calls())
        rc, out, _ = self.turn(cdir, say("and the time?"))
        self.assertEqual(out["status"], "capped")
        self.assertEqual(len(self.chat_calls()), before)
        rc, out, _ = self.start(scenario(sid="s-next"))
        self.assertEqual(rc, 5)
        self.assertEqual(out["capped"], "max_launches")

    def test_a_session_keeps_the_caps_of_its_first_start(self):
        rc, out, _ = self.start(scenario(), "--max-sims", "3")
        self.converse("abandon", "--dir", out["dir"])
        rc, out, _ = self.start(scenario(sid="s-b"), "--max-sims", "4")
        self.assertEqual(rc, 2)
        self.assertIn("fixed by its first start", out["error"])

    def test_no_simulator_text_on_stdout(self):
        rc, out, _ = self.start()
        rc, out, proc = self.turn(out["dir"], json.dumps(
            {"schema": "evalup/sim-reply/1", "model_id": "claude-opus-5-5",
             "stop": "SIM-PRIVATE reason", "goal": "met"}))
        self.assertNotIn("SIM-PRIVATE", proc.stdout)
        rc, s, proc = self.converse("status", "--dir", out["dir"])
        self.assertNotIn("SIM-PRIVATE", proc.stdout)
        self.assertEqual(s["stop_goal"], "met")
        rc, out, _ = self.start(scenario(sid="s-bad"))
        rc, out, proc = self.turn(out["dir"], json.dumps(
            {"schema": "SIM-PRIVATE", "say": "x"}))
        self.assertNotIn("SIM-PRIVATE", proc.stdout)

    def test_labels_are_bound_to_the_transcript_and_counted_by_role(self):
        rc, out, _ = self.start()
        cdir = out["dir"]
        self.turn(cdir, stop(goal="not_met"))
        rc, out, _ = self.converse(
            "label", "--dir", cdir, "--by", "Fable delegate", "--role",
            "delegate", "--simulator-error", "none")
        self.assertEqual(rc, 2)
        self.assertIn("--flag-ruling", out["error"])
        rc, out, _ = self.converse(
            "label", "--dir", cdir, "--by", "Fable delegate", "--role",
            "delegate", "--simulator-error", "benign", "--flag-ruling",
            "real")
        self.assertEqual(rc, 0, out)
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        labels = group["labels"]
        self.assertEqual(labels["owner"]["labelled"], 0)
        self.assertEqual(labels["delegate"]["labelled"], 1)
        self.assertEqual(labels["delegate"]["simulator_error"]["benign"], 1)
        self.assertEqual(
            labels["delegate"]["flag_rulings"]["goal_not_met"]["real"], 1)

    def test_estimate_sends_nothing(self):
        path = self.tmp / "s.json"
        path.write_text(json.dumps(scenario(max_turns=3)), encoding="utf-8")
        rc, out, _ = self.converse("estimate", "--scenario", str(path),
                                   "--max-sims", "4")
        self.assertEqual(rc, 0)
        self.assertEqual(out["app_calls_max"], 16)
        self.assertEqual(out["simulator_replies_max"], 16)
        # #191: a reply summed over its calls, not the last call alone.
        self.assertEqual(out["fresh_launch_tokens"],
                         [16 * 47_000, 16 * 50_000])
        self.assertIn("summed", out["note"])
        self.assertEqual(self.chat_calls(), [])


class TestRestart(ConverseCase):
    """A retryable outcome ends the attempt; nothing is re-sent inside it
    (multi-turn.md SS3), and the next start waits out the ledger itself."""

    def test_a_429_restarts_with_a_new_attempt(self):
        self.app_impl.fail = {2: (429, {"Retry-After": "1"})}
        self.adapter()
        rc, out, _ = self.start()
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(rc, 4)
        self.assertEqual(out["next"], "restart")
        self.assertEqual(out["status"], "restart")
        self.assertGreaterEqual(out["wait_s"], 1)
        self.assertEqual(len(self.chat_calls()), 2)
        begun = time.time()
        rc, out, _ = self.start()
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(time.time() - begun, 0.5)
        self.assertTrue(out["dir"].endswith("-a2"))
        rc, s, _ = self.converse("status", "--session", str(self.session))
        self.assertEqual(s["abandoned"], 1)
        self.assertEqual(sum(g["transcripts"] for g in
                             s["by_simulator_key"].values()), 0)

    def test_restarts_are_capped_and_a_repeated_5xx_is_named(self):
        self.app_impl.fail = {n: (500, {}) for n in range(1, 10)}
        self.adapter()
        for _ in range(3):
            rc, out, _ = self.start()
            self.assertEqual(rc, 4)
        rc, out, _ = self.start()
        self.assertEqual(rc, 5)
        self.assertEqual(out["capped"], "restarts")
        self.assertEqual(out["repeated_5xx"]["turn"], 1)


class TestCookieStyle(ConverseCase):
    app_factory = staticmethod(lambda: OrderApp(cookie=True))

    def test_the_jar_survives_the_process_and_is_deleted_at_the_end(self):
        self.adapter(style="cookie")
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        cdir = pathlib.Path(out["dir"])
        jar = cdir / "simulation" / "cookies.lwp"
        self.assertTrue(jar.is_file())
        self.assertEqual(stat.S_IMODE(jar.stat().st_mode), 0o600)
        rc, out, _ = self.turn(str(cdir), say("when does it arrive?"))
        self.assertEqual(pathlib.Path(out["answer_path"]).read_text(
            encoding="utf-8"), "Order #42 arrives Friday.")
        sent = json.loads((cdir / "turns" / "2" / "request.json")
                          .read_text(encoding="utf-8"))
        self.assertNotIn("c1", json.dumps(sent["headers_sent"]))
        self.turn(str(cdir), stop())
        self.assertFalse(jar.exists())


class TestClientSentHistory(ConverseCase):
    """The history is rebuilt from disk each call (docs/client-history.md)."""

    @staticmethod
    def app_factory():
        def responder(path, body, headers):
            if path == "/":
                return 200, {"message": "up"}, {}
            messages = body.get("messages") or []
            users = [m["content"] for m in messages if m["role"] == "user"]
            if "arrive" in users[-1]:
                reply = "Friday." if any("#42" in u for u in users[:-1]) \
                    else "Which order?"
            else:
                reply = "Noted."
            return 200, {"message": reply}, {}
        return responder

    def test_turn_two_carries_turn_one(self):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["request_body"] = \
            '{"model": "m", "messages": "<history>"}'
        adapter["invocation"]["conversation"] = {
            "style": "none", "history": {"preset": "openai"}}
        path = self.state / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(pathlib.Path(out["answer_path"]).read_text(
            encoding="utf-8"), "Friday.")
        sent = self.chat_calls()[-1]["body"]["messages"]
        self.assertEqual([m["role"] for m in sent],
                         ["user", "assistant", "user"])


class TestAppAndHarnessEndings(ConverseCase):
    def test_a_4xx_is_a_flagged_transcript_not_a_simulator_error(self):
        self.app_impl.fail = {2: (400, {})}
        self.adapter()
        rc, out, _ = self.start()
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(out["status"], "app_error")
        t = self.transcript(out["dir"])
        self.assertEqual(t["flags"], ["turn_error"])
        self.assertIsNone(t["void"])
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        self.assertEqual(group["transcripts"], 1)
        self.assertEqual(group["simulator_voids"], 0)

    def test_answers_are_hashed_into_the_transcript(self):
        self.adapter()
        rc, out, _ = self.start()
        t = self.transcript(out["dir"])
        import hashlib
        text = pathlib.Path(t["turns"][0]["answer_path"]).read_bytes()
        self.assertEqual(t["turns"][0]["answer_sha256"],
                         hashlib.sha256(text).hexdigest())


INTERRUPT = dict(FINISHED, outcome={"type": "interrupt", "interrupts": []})


class TestApprovalInterrupt(ConverseCase):
    """#186: an ag-ui turn that ends on an approval interrupt with no text
    is the app waiting for the user, not an app_error: the conversation
    ends `approval_interrupt`, a transcript, with no turn_error flag (#103's
    reason, run_cases.stream_gap). Turn 1 answers; turn 2 is `second`."""

    second = agent_run(tool_call("c1", "move_order", '{"order": "42"}'),
                       end=INTERRUPT)
    first = None  # turn 1's stream, when not the default text answer

    def setUp(self):
        super().setUp()
        self.raw = RawApp(self.respond)
        self.addCleanup(self.raw.close)
        adapter = make_adapter(self.raw.base_url)
        invocation = adapter["invocation"]
        invocation["conversation"] = {"style": "client-id"}
        invocation["response_format"] = "sse"
        invocation["sse"] = {"protocol": "ag-ui"}
        invocation["response_body"] = '{"text": "<answer>"}'
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")

    def respond(self, path):
        if path == "/":
            return 200, "application/json", '{"message": "up"}'
        calls = [c for c in self.raw.server.calls if c]
        if len(calls) <= 1 and self.first:
            kind = "application/json" if self.first.startswith("{") \
                else EVENT_STREAM
            return 200, kind, self.first
        if len(calls) <= 1:
            return 200, EVENT_STREAM, agent_run(
                text_message("m1", "APP-ONLY-TEXT noted order #42."))
        return 200, EVENT_STREAM, self.second

    def converse_to_turn_two(self):
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        rc, out, proc = self.turn(out["dir"], say("move it to Friday"))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        return out, proc

    def test_a_textless_interrupt_ends_it_unflagged(self):
        out, proc = self.converse_to_turn_two()
        self.assertEqual(out["status"], "approval_interrupt")
        self.assertEqual(out["next"], "done")
        self.assertEqual(out["reason"], "turn 2: the run ended on an "
                         "approval interrupt with no text")
        self.assertIn("approval interrupt", out["warning"])
        self.assertEqual(out["flags"], [])
        self.assertNotIn("APP-ONLY-TEXT", proc.stdout)
        t = self.transcript(out["dir"])
        self.assertIsNone(t["void"])
        self.assertEqual((t["flags"], t["flag_details"]), ([], []))
        self.assertTrue(t["turns"][1]["interrupted"])
        self.assertFalse(t["turns"][1]["answered"])
        self.assertNotIn("interrupted", t["turns"][0])
        self.assertFalse((pathlib.Path(out["dir"]) / "simulation"
                          / "state.json").exists())
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        self.assertEqual((group["transcripts"], group["approval_interrupts"],
                          group["app_errors"], group["flagged"]),
                         (1, 1, 0, 0))
        self.assertEqual(group["flag_counts"]["turn_error"], 0)
        rc, d, _ = self.converse("status", "--dir", out["dir"])
        self.assertEqual(d["status"], "approval_interrupt")
        self.assertIn("warning", d)

    def test_it_is_a_transcript_a_replay_can_draft(self):
        out, _ = self.converse_to_turn_two()
        draft = self.tmp / "replays" / "r.yaml"
        proc = subprocess.run(
            [sys.executable, str(SCRIPTS / "sim_replay.py"), "write",
             "--dir", out["dir"], "--out", str(draft)],
            capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["turns"], 2)

    def test_text_before_the_interrupt_ends_it_too(self):
        """#212: an interrupt is an interrupt whether or not text came
        first. The turn keeps its text, is marked interrupted, and the
        conversation ends approval_interrupt, unflagged."""
        self.second = agent_run(
            text_message("m2", "APP-ONLY-CARD I can move it to Friday."),
            tool_call("c1", "move_order", '{"order": "42"}'), end=INTERRUPT)
        out, proc = self.converse_to_turn_two()
        self.assertEqual(out["status"], "approval_interrupt")
        self.assertEqual(out["next"], "done")
        self.assertEqual(out["reason"], "turn 2: the run ended on an "
                         "approval interrupt after its text")
        self.assertIn("after its text", out["warning"])
        self.assertNotIn("unscored", out["warning"])
        self.assertEqual(out["flags"], [])
        self.assertNotIn("APP-ONLY-CARD", proc.stdout)
        t = self.transcript(out["dir"])
        self.assertIsNone(t["void"])
        self.assertEqual((t["flags"], t["flag_details"]), ([], []))
        self.assertTrue(t["turns"][1]["interrupted"])
        self.assertTrue(t["turns"][1]["answered"])
        self.assertEqual(pathlib.Path(t["turns"][1]["answer_path"])
                         .read_text("utf-8"),
                         "APP-ONLY-CARD I can move it to Friday.")
        self.assertFalse((pathlib.Path(out["dir"]) / "simulation"
                          / "state.json").exists())
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        self.assertEqual((group["transcripts"], group["approval_interrupts"],
                          group["app_errors"], group["flagged"]),
                         (1, 1, 0, 0))
        rc, d, _ = self.converse("status", "--dir", out["dir"])
        self.assertEqual(d["status"], "approval_interrupt")
        self.assertIn("after its text", d["warning"])

    def interrupt_on_turn_one(self, conversation, request_body=None):
        """#212 on the opening turn, as seen live: the card and its text
        come back to `start`, before any session id or history is read."""
        self.second = agent_run(
            text_message("m1", "I can move it to Friday."),
            tool_call("c1", "move_order", '{"order": "42"}'), end=INTERRUPT)
        self.first = self.second
        adapter = json.loads((self.state / "adapter.json").read_text("utf-8"))
        adapter["invocation"]["conversation"] = conversation
        if request_body:
            adapter["invocation"]["request_body"] = request_body
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(out["status"], "approval_interrupt")
        self.assertEqual(out["reason"], "turn 1: the run ended on an "
                         "approval interrupt after its text")
        self.assertEqual((out["turns_sent"], out["launches"]), (1, 0))
        self.assertEqual(len([c for c in self.raw.server.calls if c]), 1)
        t = self.transcript(out["dir"])
        self.assertTrue(t["turns"][0]["interrupted"])
        self.assertIsNone(t["void"])

    def test_turn_one_under_server_id_needs_no_session_id(self):
        self.interrupt_on_turn_one(
            {"style": "server-id", "session_from": {"body": "nope"}},
            '{"conversationId": "<session>", "message": "<user turn>"}')

    def test_turn_one_under_carried_history_carries_nothing(self):
        self.interrupt_on_turn_one(
            {"style": "none",
             "history": {"preset": "ag-ui", "tools": "carried"}},
            '{"messages": "<history>"}')

    def test_a_json_body_shaped_like_a_stream_is_no_interrupt(self):
        """#212's check reads only an ag-ui stream: a JSON reply that
        happens to hold `sse`, `finished` and `interrupted` goes on."""
        self.first = json.dumps({"text": "Order 42 is due Monday.",
                                 "sse": {}, "finished": True,
                                 "interrupted": True})
        adapter = json.loads((self.state / "adapter.json").read_text("utf-8"))
        invocation = adapter["invocation"]
        invocation["response_format"] = "json"
        invocation.pop("sse")
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(out["status"], "open")
        self.assertNotIn("interrupted", self.transcript(out["dir"])
                         ["turns"][0])

    def test_the_textless_warning_is_unchanged(self):
        """#186's path stays as it was: its own warning, word for word."""
        out, _ = self.converse_to_turn_two()
        self.assertEqual(out["warning"], (
            "the app ended the run on an approval interrupt with no text: "
            "it is waiting for the user to approve, so the conversation "
            "ended there unflagged. A replay through that turn leaves its "
            "`answer` unscored (case-format.md, Scoring semantics); past "
            "turn 1, `sim-replay write --through` ends the replay before "
            "it"))

    def test_text_with_no_interrupt_goes_on(self):
        self.second = agent_run(
            text_message("m2", "I can move it to Friday. Approve?"),
            tool_call("c1", "move_order", '{"order": "42"}'))
        out, _ = self.converse_to_turn_two()
        self.assertEqual(out["status"], "open")
        self.assertEqual(out["next"], "simulate")
        self.assertNotIn("interrupted", self.transcript(out["dir"])
                         ["turns"][1])

    def test_text_then_a_stream_error_is_not_read_as_an_interrupt(self):
        self.second = agent_run(
            text_message("m2", "I can move it."),
            [{"type": "RUN_ERROR", "message": "boom", "code": "E1"}],
            end=INTERRUPT)
        out, _ = self.converse_to_turn_two()
        # A run error leaves no finished text (its partial_text is not the
        # answer): #186's app_error, never an interrupt.
        self.assertEqual(out["status"], "app_error")
        self.assertEqual(out["reason"], "turn 2: no answer text")
        self.assertNotIn("interrupted", self.transcript(out["dir"])
                         ["turns"][1])

    def test_no_text_without_an_interrupt_is_still_an_app_error(self):
        self.second = agent_run(tool_call("c1", "move_order", "{}"))
        out, _ = self.converse_to_turn_two()
        self.assertEqual(out["status"], "app_error")
        self.assertEqual(out["reason"], "turn 2: no answer text")
        self.assertNotIn("warning", out)
        self.assertEqual(self.transcript(out["dir"])["flags"],
                         ["turn_error"])

    def test_whitespace_before_the_interrupt_is_not_read_as_one(self):
        """stream_gap names only a run with no text (#103): the runner
        scores whitespace as an answer, so it stays an app_error here."""
        self.second = agent_run(text_message("m2", "  "),
                                tool_call("c1", "move_order", "{}"),
                                end=INTERRUPT)
        out, _ = self.converse_to_turn_two()
        self.assertEqual(out["status"], "app_error")
        self.assertEqual(out["reason"], "turn 2: no answer text")

    def test_a_stream_error_is_not_read_as_an_interrupt(self):
        self.second = agent_run(
            [{"type": "RUN_ERROR", "message": "boom", "code": "E1"}],
            end=INTERRUPT)
        out, _ = self.converse_to_turn_two()
        self.assertEqual(out["status"], "app_error")
        self.assertEqual(self.transcript(out["dir"])["flags"],
                         ["turn_error"])


class ServerIdApp(OrderApp):
    """Mints a conversation id on turn 1 and wants it back."""

    def __call__(self, path, body, headers):
        if path == "/":
            return 200, {"message": "up"}, {}
        sid = body.get("conversationId")
        if sid is None:
            with self.lock:
                sid = f"srv-{self.count + 1}"
            body = dict(body, sessionId=sid)
        else:
            body = dict(body, sessionId=sid)
        status, payload, extra = super().__call__(path, body, headers)
        return status, dict(payload, conversationId=sid), extra


class TestServerIdStyle(ConverseCase):
    app_factory = staticmethod(ServerIdApp)

    def test_the_minted_id_is_sent_on_later_turns(self):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["request_body"] = (
            '{"conversationId": "<session>", "message": "<user turn>"}')
        adapter["invocation"]["conversation"] = {
            "style": "server-id", "session_from": {"body": "conversationId"}}
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        rc, out, proc = self.start()
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        calls = self.chat_calls()
        self.assertNotIn("conversationId", calls[0]["body"])
        self.assertEqual(calls[1]["body"]["conversationId"], "srv-1")
        self.assertEqual(pathlib.Path(out["answer_path"]).read_text(
            encoding="utf-8"), "Order #42 arrives Friday.")

    def test_no_id_on_turn_one_is_a_harness_void(self):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["request_body"] = (
            '{"conversationId": "<session>", "message": "<user turn>"}')
        adapter["invocation"]["conversation"] = {
            "style": "server-id", "session_from": {"body": "nope"}}
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        rc, out, _ = self.start()
        self.assertEqual(out["status"], "unscored")
        self.assertEqual(out["void"], "harness")
        rc, s, _ = self.converse("status", "--session", str(self.session))
        (group,) = s["by_simulator_key"].values()
        self.assertEqual(group["harness_voids"], 1)
        self.assertEqual(group["simulator_voids"], 0)


class TestTurnDelayAcrossProcesses(ConverseCase):
    def test_the_delay_is_measured_from_the_last_reply(self):
        self.adapter(style="client-id", turn_delay_s=1.0)
        # The clock starts before start: the delay counts from turn 1's
        # reply, which comes back inside start, so a clock started after
        # start returns misses that time (0.85 s seen on CI, 3.9 floor).
        begun = time.time()
        rc, out, _ = self.start()
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(time.time() - begun, 0.9)


class TestRateBudgetAcrossProcesses(ConverseCase):
    def test_min_interval_holds_between_processes(self):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["conversation"] = {"style": "client-id"}
        adapter["invocation"]["rate_limit"] = {"min_interval_s": 1.0}
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        # Before start, as above: the interval counts from turn 1's send.
        begun = time.time()
        rc, out, _ = self.start()
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(time.time() - begun, 0.9)
        ledger = self.state / "simulations" / "app-calls.jsonl"
        self.assertEqual(len(ledger.read_text().splitlines()), 2)


class TestPreflightAndScenario(ConverseCase):
    def test_an_undeclared_conversation_is_refused(self):
        adapter = make_adapter(self.app.base_url)
        path = self.state / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        rc, out, _ = self.start()
        self.assertEqual(rc, 3)
        self.assertIn("conversation is not declared", out["error"])
        self.assertEqual(self.chat_calls(), [])

    def test_function_mode_without_a_history_is_refused(self):
        app = self.tmp / "fnapp.py"
        app.write_text("def handle(body):\n    return {'message': 'hi'}\n",
                       encoding="utf-8")
        adapter = make_adapter(self.app.base_url)
        adapter["app"] = {"name": "fn", "repo": str(self.tmp)}
        adapter["invocation"] = {
            "mode": "function", "entrypoint": "fnapp:handle",
            "request_body": '{"sessionId": "<uuid>", "message": '
                            '"<user turn>"}',
            "response_body": '{"message": "<answer>"}',
            "conversation": {"style": "client-id"}}
        path = self.state / "adapter.json"
        path.write_text(json.dumps(adapter), encoding="utf-8")
        rc, out, _ = self.start()
        self.assertEqual(rc, 3, out)
        self.assertIn("mode: function", out["error"])

    def test_scenario_shape(self):
        self.adapter()
        base = scenario()
        cases = {
            "expect": dict(base, expect={"route": "orders"}),
            "every_turn": dict(base, every_turn={"tools": {}}),
            "always the last turn": {**base, "input": {"turns": [
                base["input"]["turns"][1], {"user": "hi"}]}},
            "2a scores nothing": {**base, "input": {"turns": [
                {"user": "hi", "expect": {"route": "x"}},
                base["input"]["turns"][1]]}},
            "over 8": scenario(opening=("a", "b", "c"), max_turns=6),
            "goal must be": scenario(goal=""),
            "unknown simulate key": scenario(temperature=0.2),
            "safe case id": scenario(sid="../escape"),
            "never_reveal must be": scenario(never_reveal=[""]),
        }
        for fragment, doc in cases.items():
            with self.subTest(fragment=fragment):
                rc, out, _ = self.start(doc)
                self.assertEqual(rc, 2, out)
                self.assertIn(fragment, out["error"])
        self.assertEqual(self.chat_calls(), [])

    def test_a_yaml_scenario_is_read_through_convert_suite(self):
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("needs PyYAML")
        self.adapter()
        path = self.tmp / "s.yaml"
        path.write_text(
            "schema_version: 1\nid: s-yaml\ninput:\n  turns:\n"
            "    - user: my order is #42\n    - simulate:\n"
            "        goal: Find out when it arrives.\n"
            "        done_when: A day is given.\n", encoding="utf-8")
        rc, out, proc = self.converse("start", "--scenario", str(path),
                                      "--session", str(self.session))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.transcript(out["dir"])["max_turns"], 6)


class TestReviewFindings(ConverseCase):
    """The 2026-11-29 review's findings, one test each."""

    def setUp(self):
        super().setUp()
        self.adapter()

    def test_a_torn_ledger_line_keeps_the_rest(self):
        adapter = make_adapter(self.app.base_url)
        adapter["invocation"]["conversation"] = {"style": "client-id"}
        adapter["invocation"]["rate_limit"] = {"min_interval_s": 1.0}
        (self.state / "adapter.json").write_text(json.dumps(adapter),
                                                 encoding="utf-8")
        # The interval counts from the opening's send, inside start, so
        # the clock starts before start (as #202 did for the pacing tests).
        begun = time.time()
        rc, out, _ = self.start()
        ledger = self.state / "simulations" / "app-calls.jsonl"
        with open(ledger, "a", encoding="utf-8") as fh:
            fh.write('{"finished": 12')       # a write cut short
        rc, out, _ = self.turn(out["dir"], say("when does it arrive?"))
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(time.time() - begun, 0.9)

    def test_the_launch_cap_holds_for_overlapping_turns(self):
        dirs = []
        for sid in ("s-a", "s-b", "s-c"):
            rc, out, _ = self.start(scenario(sid=sid), "--max-launches", "1")
            dirs.append(out["dir"])
        procs = []
        for n, cdir in enumerate(dirs):
            reply = self.tmp / f"r{n}.txt"
            reply.write_text(say("when does it arrive?") + "\n",
                             encoding="utf-8")
            procs.append(subprocess.Popen(
                [sys.executable, str(CONVERSE), "turn", "--adapter",
                 str(self.state / "adapter.json"), "--dir", cdir,
                 "--reply-file", str(reply), "--launch", "new"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=dict(os.environ, EVAL_USER_ID="1")))
        statuses = sorted(json.loads(p.communicate()[0])["status"]
                          for p in procs)
        self.assertEqual(statuses, ["capped", "capped", "open"])
        self.assertEqual(len(self.chat_calls()), 3 + 1)   # 3 openings + 1

    def test_a_long_backoff_is_waited_in_full(self):
        sys.path.insert(0, str(SCRIPTS))
        from unittest import mock

        import converse
        ledger = converse.Ledger(str(self.state))
        with ledger.locked():
            ledger.add(not_before=time.time() + 300)
        runner = mock.Mock(rate_limit=None)
        with mock.patch.object(converse.time, "sleep") as sleep, \
                ledger.locked():
            converse.arm_budget(runner, ledger)
        (wait,), _ = sleep.call_args
        self.assertGreater(wait, 290)

    def test_never_reveal_wins_over_the_cap(self):
        rc, out, _ = self.start(scenario(max_turns=1))
        cdir = out["dir"]
        self.turn(cdir, say("when does it arrive?"))
        rc, out, _ = self.turn(cdir, say(f"fine, {FORBIDDEN}"))
        self.assertEqual(out["status"], "unscored")
        self.assertEqual(out["void"], "never_reveal")

    def test_a_turn_cut_off_mid_send_is_never_resent(self):
        rc, out, _ = self.start()
        cdir = out["dir"]
        t = self.transcript(cdir)
        t["pending_turn"] = 2
        (pathlib.Path(cdir) / "simulation" / "transcript.json").write_text(
            json.dumps(t), encoding="utf-8")
        before = len(self.chat_calls())
        rc, out, _ = self.turn(cdir, say("when does it arrive?"))
        self.assertEqual(out["status"], "abandoned")
        self.assertIn("cut off mid-turn", out["reason"])
        self.assertEqual(len(self.chat_calls()), before)

    def test_an_agent_cannot_label_as_the_owner(self):
        rc, out, _ = self.start()
        self.turn(out["dir"], stop())
        for name in ("Claude", "Fable delegate", "generate-review"):
            with self.subTest(by=name):
                rc, res, _ = self.converse(
                    "label", "--dir", out["dir"], "--by", name, "--role",
                    "owner", "--simulator-error", "none")
                self.assertEqual(rc, 2, res)
                self.assertIn("--role delegate", res["error"])

    def test_a_torn_label_line_hides_nothing_else(self):
        rc, out, _ = self.start()
        cdir = out["dir"]
        self.turn(cdir, stop())
        self.converse("label", "--dir", cdir, "--by", "Pat Owner", "--role",
                      "owner", "--simulator-error", "none")
        with open(pathlib.Path(cdir) / "simulation" / "labels.jsonl", "a",
                  encoding="utf-8") as fh:
            fh.write('{"role": "deleg')
        rc, s, _ = self.converse("status", "--dir", cdir)
        self.assertEqual(s["labels"]["owner"]["by"], "Pat Owner")


if __name__ == "__main__":
    unittest.main()

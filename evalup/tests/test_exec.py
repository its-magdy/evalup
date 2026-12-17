"""invocation.mode: exec (#39, option 2): scripts/_exec.py on its own, then
the runner -- a run, a conversation, the dry run, pacing and --probe --
against tests/exec_shim.py, a stdlib stand-in for an app's own shim.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import unittest

from _cli import cli  # noqa: E402

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_multi_turn import conversation_case  # noqa: E402
from test_run_cases import (  # noqa: E402 - the shared fixtures
    RUNNER,
    SCRIPTS,
    RunnerCase,
    make_case,
    make_plan,
)

sys.path.insert(0, str(SCRIPTS))

SHIM = pathlib.Path(__file__).resolve().parent / "exec_shim.py"
SECRET = "s3cret-value-0123456789"
POSIX = os.name == "posix"


def gone(pid, within_s=5.0):
    """Has `pid` exited (and been reaped by whoever owns it)?"""
    deadline = time.monotonic() + within_s
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        time.sleep(0.05)
    return False


class ExecRunnerCase(RunnerCase):
    """A run whose app is exec_shim.py, copied into an app root."""

    def setUp(self):
        super().setUp()
        self.app_root = self.tmp / "app"
        self.app_root.mkdir()
        shutil.copy(SHIM, self.app_root / "exec_shim.py")
        self.log = self.tmp / "calls.jsonl"

    def exec_plan(self, *flags, cases=None, tools=False, env=None,
                  **invocation):
        plan = make_plan(self.state, "http://unused.invalid",
                         cases=cases or [make_case("c-0001")])
        plan["adapter"]["app"] = {"name": "shim", "repo": str(self.app_root)}
        plan["adapter"]["invocation"] = dict({
            "mode": "exec",
            # Relative to the state location (tmp/.evalup), as discover
            # writes it: the app root is a sibling here, `..` in-tree.
            "exec": {"argv": [sys.executable, "exec_shim.py",
                              "--log", str(self.log), *flags],
                     "cwd": "../app", "env": env or []},
            "request_body": '{"message": "<user turn>", '
                            '"session_id": "<uuid>"}',
            "response_body": '{"text": "<answer>"}',
            "timeout_s": 5, "max_concurrency": 1}, **invocation)
        if tools:
            plan["adapter"]["traces"] = {"source": "response"}
            plan["capability_matrix"] = {
                "routing": {"enabled": True},
                "trajectory": {"enabled": True},
                "tool_selection": {"enabled": True},
                "answer_quality": {"enabled": True,
                                   "judged": "provisional"}}
        return plan

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in
                self.log.read_text(encoding="utf-8").splitlines()]

    def refused(self, plan, fragment, env=None):
        rc, payload, proc = self.invoke(plan, env=env)
        self.assertEqual(rc, 3, proc.stdout + proc.stderr)
        self.assertIn(fragment, payload["error"])
        self.assertEqual(self.calls(), [], "pre-flight must call nothing")
        return payload


class TestEndToEnd(ExecRunnerCase):
    def test_answer_and_tool_layers_score_through_exec(self):
        case = make_case("c-0001")
        case["expect"]["answer"] = {"must_contain": ["ok: how many?"]}
        case["expect"]["tools"] = {"subset": ["list_invoices"]}
        case["expect"]["args"] = {"list_invoices": {"unit_id": "U-1"}}
        rc, _, proc = self.invoke(self.exec_plan("--tools", cases=[case],
                                                 tools=True))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        verdict = self.read("cases", "c-0001", "verdict.json")
        for name in ("http", "answer", "trajectory", "tool_selection"):
            self.assertEqual(verdict["layers"][name]["verdict"], "pass",
                             (name, verdict["layers"][name]))
        self.assertEqual(verdict["verdict"], "pass")
        trajectory = self.read("cases", "c-0001", "trajectory.json")
        self.assertEqual(trajectory["trajectory"]["tool_calls"][0]["args"],
                         {"unit_id": "U-1"})
        request = self.read("cases", "c-0001", "request.json")
        self.assertEqual(request["method"], "EXEC")
        self.assertEqual(request["headers_sent"], {})
        self.assertTrue(request["url"].startswith("exec:"))
        self.assertEqual(request["body"]["message"], "how many?")
        # What the command read on stdin is the rendered request body.
        (sent,) = self.calls()
        self.assertEqual(sent["message"], "how many?")
        self.assertEqual(len(sent["session_id"]), 36)
        manifest = self.read("manifest.yaml")
        self.assertEqual(manifest["invocation"]["mode"], "exec")
        self.assertTrue(manifest["invocation"]["timeout_enforced"])
        self.assertEqual(manifest["invocation"]["exec"]["cwd"],
                         str(self.app_root))
        self.assertEqual(manifest["traces"]["source"], "response")

    def test_a_wrong_tool_fails_and_a_wrong_answer_fails(self):
        case = make_case("c-0001")
        case["expect"]["answer"] = {"must_contain": ["nowhere"]}
        case["expect"]["tools"] = {"subset": ["get_rooms"]}
        rc, _, proc = self.invoke(self.exec_plan("--tools", cases=[case],
                                                 tools=True))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        layers = self.read("cases", "c-0001", "verdict.json")["layers"]
        self.assertEqual(layers["answer"]["verdict"], "fail")
        self.assertEqual(layers["trajectory"]["verdict"], "fail")


class TestEnvPassthrough(ExecRunnerCase):
    def test_only_listed_names_reach_the_command(self):
        rc, _, proc = self.invoke(
            self.exec_plan(env=["SHIM_TOKEN"]),
            env={"SHIM_TOKEN": "t-123", "SHOULD_NOT_LEAK": "x"})
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        seen = self.read("cases", "c-0001", "response.json")["body"]["env"]
        self.assertIn("SHIM_TOKEN", seen)
        self.assertNotIn("SHOULD_NOT_LEAK", seen)
        self.assertNotIn("EVAL_USER_ID", seen)
        manifest = self.read("manifest.yaml")
        self.assertEqual(manifest["invocation"]["exec"]["env"],
                         ["SHIM_TOKEN"])
        self.assertNotIn("t-123", json.dumps(manifest))

    def test_an_unset_listed_name_is_exit_3_naming_it(self):
        payload = self.refused(self.exec_plan(env=["SHIM_TOKEN"]),
                               "unresolved env var(s)",
                               env={"SHIM_TOKEN": None})
        self.assertEqual(payload["missing_env"], ["SHIM_TOKEN"])

    def test_a_dry_run_reports_an_unset_listed_name(self):
        # #168: exec.env is how an exec command gets its credential, and a
        # dry run starts no command.
        rc, payload, proc = self.invoke(
            self.exec_plan(env=["SHIM_TOKEN"]), env={"SHIM_TOKEN": None},
            extra_argv=["--dry-run"])
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(payload["unresolved_login"]["env"], ["SHIM_TOKEN"])
        self.assertEqual(self.calls(), [])

    def test_a_body_secret_goes_by_stdin_and_is_recorded_as_its_name(self):
        plan = self.exec_plan(request_body='{"message": "<user turn>", '
                                           '"key": "${SHIM_PLANTED}"}')
        rc, _, proc = self.invoke(plan, env={"SHIM_PLANTED": SECRET})
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.calls()[0]["key"], SECRET)
        request = self.read("cases", "c-0001", "request.json")
        self.assertEqual(request["body"]["key"], "${SHIM_PLANTED}")

    def test_stderr_quoted_in_an_error_is_scrubbed(self):
        plan = self.exec_plan("--misbehave", "echo-secret",
                              env=["SHIM_PLANTED"])
        rc, _, proc = self.invoke(plan, env={"SHIM_PLANTED": SECRET})
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        text = (self.out_dir() / "cases" / "c-0001"
                / "response.json").read_text(encoding="utf-8")
        self.assertIn("auth failed for ${SHIM_PLANTED}", text)
        self.assertNotIn(SECRET, text)


class TestFailuresAreInfra(ExecRunnerCase):
    def one(self, *flags, **execution):
        plan = self.exec_plan(*flags)
        plan["execution"].update(execution)
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        verdict = self.read("cases", "c-0001", "verdict.json")
        response = self.read("cases", "c-0001", "response.json")
        return verdict, response

    def test_a_non_zero_exit_is_infra_error_and_a_crash(self):
        verdict, response = self.one("--misbehave", "exit")
        self.assertEqual(verdict["verdict"], "infra_error")
        self.assertIn("exited 3", response["error"])
        self.assertIn("boom", response["error"])
        self.assertTrue(response["crashed"])
        self.assertEqual(response["attempts"], 2)   # retried like any infra

    def test_bad_json_is_infra_error_not_a_crash(self):
        verdict, response = self.one("--misbehave", "badjson")
        self.assertEqual(verdict["verdict"], "infra_error")
        self.assertIn("not one JSON document", response["error"])
        self.assertFalse(response["crashed"])

    @unittest.skipUnless(POSIX, "process groups")
    def test_a_timeout_is_infra_error(self):
        verdict, response = self.one("--misbehave", "sleep", timeout_s=1,
                                     max_attempts=1, backoff_s=[])
        self.assertEqual(verdict["verdict"], "infra_error")
        self.assertIn("timed out after 1s", response["error"])


class TestPreflight(ExecRunnerCase):
    def test_refusals(self):
        argv = [sys.executable, "exec_shim.py"]
        cases = [
            ({"exec": {"argv": " ".join(argv), "cwd": "../app"}},
             "never a shell string"),
            ({"exec": {"argv": [*argv, "--k", "${SHIM_PLANTED}"],
                       "cwd": "../app"}}, "holds a ${REF}"),
            ({"exec": {"argv": argv}}, "exec.cwd is required"),
            ({"exec": {"argv": argv, "cwd": "missing"}}, "is not a directory"),
            ({"exec": {"argv": ["./no-such-shim"], "cwd": "../app"}},
             "is not an executable file"),
            ({"exec": {"argv": ["no-such-command-39"], "cwd": "../app"}},
             "is not an executable file"),
            ({"auth": {"type": "bearer", "token_env": "SHIM_PLANTED"}},
             "list the credential's env var in exec.env (exec.env: "
             "[SHIM_PLANTED])"),
            ({"headers": {"Origin": "http://x"}}, "needs invocation.mode: http"),
            ({"identity_map": {"role": "X-Role"}}, "identity_map maps to"),
            ({"health_check": {"path": "/"}}, "health_check needs"),
            ({"route_from_status": {"403": "denied"}},
             "route_from_status needs invocation.mode: http"),
            ({"response_format": "sse", "sse": {"protocol": "ag-ui"}},
             "response_format applies to invocation.mode: http only"),
            ({"response_body": '{"text": "x"}'}, "must mark the answer"),
            ({"conversation": {"style": "cookie"}}, "style: cookie needs"),
        ]
        for invocation, fragment in cases:
            with self.subTest(fragment):
                self.refused(self.exec_plan(**invocation), fragment,
                             env={"SHIM_PLANTED": SECRET})

    def test_a_status_exec_cannot_report_skips_the_case(self):
        refused = make_case("c-0001", expect={"http": {"status": 403}})
        answered = make_case("c-0002")      # expect.http.status 200
        rc, _, proc = self.invoke(self.exec_plan(cases=[refused, answered]))
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        verdict = self.read("cases", "c-0001", "verdict.json")
        self.assertEqual(verdict["verdict"], "skipped")
        self.assertIn("expect.http.status 403 cannot be observed",
                      json.dumps(verdict))
        self.assertEqual(self.read("cases", "c-0002",
                                   "verdict.json")["verdict"], "pass")
        self.assertEqual(len(self.calls()), 1)

    def test_a_trace_store_is_refused_with_one_message(self):
        plan = self.exec_plan()
        plan["adapter"]["traces"] = {"source": "otlp-file",
                                     "location": "x.jsonl",
                                     "correlation": "traceparent-echo",
                                     "convention": "gen_ai"}
        payload = self.refused(plan, "traces.source 'otlp-file' cannot be "
                                     "joined in invocation.mode: exec")
        self.assertIn("traces.source: response", payload["error"])

    def test_jaeger_is_a_store_and_refused_in_exec_mode(self):
        plan = self.exec_plan()
        plan["adapter"]["traces"] = {"source": "jaeger",
                                     "location": "http://127.0.0.1:16686",
                                     "correlation": "traceparent-echo",
                                     "convention": "gen_ai"}
        self.refused(plan, "traces.source 'jaeger' cannot be joined in "
                           "invocation.mode: exec")

    def test_an_unknown_trace_source_is_named_not_called_a_store(self):
        # #181: refused by trace_branch, which names the allowed values,
        # rather than by the exec check as if it were a store.
        plan = self.exec_plan()
        plan["adapter"]["traces"] = {"source": "otlp",
                                     "correlation": "traceparent-echo",
                                     "convention": "gen_ai"}
        payload = self.refused(plan, "traces.source must be one of "
                                     "otlp-file | jaeger | response | view-only | "
                                     "none (got: 'otlp')")
        self.assertNotIn("cannot be joined", payload["error"])

    def test_cwd_is_relative_to_the_state_location_not_app_repo(self):
        # app.repo is `.` (the state dir) here, as the templates write it;
        # exec.cwd still resolves against the state location alone.
        (self.app_root / "sub").mkdir()
        shutil.move(str(self.app_root / "exec_shim.py"),
                    str(self.app_root / "sub" / "exec_shim.py"))
        plan = self.exec_plan()
        plan["adapter"]["app"]["repo"] = "."
        plan["adapter"]["invocation"]["exec"]["cwd"] = "../app/sub"
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        body = self.read("cases", "c-0001", "response.json")["body"]
        # realpath: a macOS temp dir is reached through a symlink.
        self.assertEqual(os.path.realpath(body["cwd"]),
                         os.path.realpath(self.app_root / "sub"))


class TestConversation(ExecRunnerCase):
    def test_client_id_keeps_one_session_id(self):
        plan = self.exec_plan(cases=[conversation_case()])
        plan["adapter"]["invocation"]["conversation"] = {"style": "client-id"}
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        verdict = self.read("cases", "c-convo-01", "verdict.json")
        self.assertEqual(verdict["verdict"], "pass")
        self.assertEqual(verdict["turns_sent"], 2)
        sids = [call["session_id"] for call in self.calls()]
        self.assertEqual(len(sids), 2)
        self.assertEqual(sids[0], sids[1])

    def test_server_id_reads_the_session_off_stdout(self):
        plan = self.exec_plan(
            cases=[conversation_case()],
            request_body='{"message": "<user turn>", '
                         '"conversation": "<session>"}',
            conversation={"style": "server-id",
                          "session_from": {"body": "conversationId"}})
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        first, second = self.calls()
        self.assertNotIn("conversation", first)
        self.assertEqual(second["conversation"], "conv-1")


class TestPacingAndDryRun(ExecRunnerCase):
    def test_every_call_is_paced(self):
        plan = self.exec_plan(cases=[make_case(f"c-000{i}")
                                     for i in range(1, 4)],
                              rate_limit={"min_interval_s": 0.4})
        rc, _, proc = self.invoke(plan)
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        times = [call["_t"] for call in self.calls()]
        self.assertEqual(len(times), 3)
        for earlier, later in zip(times, times[1:]):
            self.assertGreaterEqual(later - earlier, 0.4)

    def test_a_dry_run_starts_nothing_and_counts_calls(self):
        plan = self.exec_plan(cases=[make_case("c-0001"),
                                     conversation_case()],
                              conversation={"style": "client-id"})
        rc, payload, proc = self.invoke(plan, extra_argv=["--dry-run"])
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.calls(), [])
        self.assertEqual(payload["invocation"]["mode"], "exec")
        self.assertTrue(payload["invocation"]["url"].startswith("exec:"))
        self.assertEqual(payload["app_calls_planned"], 3)
        self.assertEqual(payload["app_calls_max"], 6)

    def test_a_dry_run_still_resolves_the_command(self):
        plan = self.exec_plan()
        plan["adapter"]["invocation"]["exec"]["argv"] = ["no-such-cmd-39"]
        rc, payload, _ = self.invoke(plan, extra_argv=["--dry-run"])
        self.assertEqual(rc, 3)
        self.assertIn("is not an executable file", payload["error"])


class TestProbe(ExecRunnerCase):
    def probe(self, plan, env=None):
        # In the state location, as discover writes it: exec.cwd is
        # relative to this file's directory.
        path = self.state / "adapter.json"
        path.write_text(json.dumps(plan["adapter"]), encoding="utf-8")
        proc = subprocess.run(
            [*cli(RUNNER), "--probe", "--adapter", str(path),
             "--message", "hi"],
            env=dict(os.environ, **(env or {})), capture_output=True,
            text=True, check=False)
        return proc.returncode, json.loads(proc.stdout), proc

    def test_one_call_answer_tool_calls_and_scrubbed_env(self):
        plan = self.exec_plan("--tools", "--misbehave", "leak", tools=True,
                              env=["SHIM_PLANTED"])
        rc, report, proc = self.probe(plan, env={"SHIM_PLANTED": SECRET})
        self.assertEqual(rc, 0, proc.stdout + proc.stderr)
        self.assertTrue(report["ok"], report)
        self.assertEqual(report["response"]["answer"],
                         "ok: hi (token ${SHIM_PLANTED})")
        self.assertEqual(report["response"]["tool_calls"][0]["name"],
                         "list_invoices")
        self.assertIn("SHIM_PLANTED", report["env_vars"])
        self.assertEqual(report["request"]["method"], "EXEC")
        # Where the command ran, resolved, so a wrong cwd is obvious.
        self.assertEqual(os.path.realpath(report["request"]["cwd"]),
                         os.path.realpath(self.app_root))
        self.assertNotIn(SECRET, proc.stdout + proc.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertFalse((self.state / "reports" / "probe").exists())

    def test_a_short_plain_setting_is_not_scrubbed(self):
        # exec.env carries settings too: a "1" scrubbed at any length would
        # rewrite the report's own keys and numbers.
        plan = self.exec_plan("--misbehave", "exit", env=["DEBUG"])
        rc, report, proc = self.probe(plan, env={"DEBUG": "3"})
        self.assertEqual(rc, 3, proc.stdout)
        self.assertIn("ok", report)
        self.assertIn("exited 3", report["error"])
        self.assertIn("DEBUG", report["env_vars"])

    def test_a_failing_command_is_a_named_problem(self):
        rc, report, _ = self.probe(self.exec_plan("--misbehave", "exit"))
        self.assertEqual(rc, 3)
        self.assertFalse(report["ok"])
        self.assertIn("exited 3", report["error"])


if __name__ == "__main__":
    unittest.main()

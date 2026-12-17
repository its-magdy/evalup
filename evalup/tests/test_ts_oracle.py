"""The TypeScript port's oracle (tests/ts_oracle/), tested on a fake plugin.

The oracle runs the Python suite against the TypeScript CLIs while the port
is under way (docs/ts-port-handoff.md). Until a CLI is ported there is
nothing real to point it at, so these tests build a scripts directory in a
temp dir, with an `x.py` and an `x.ts` that say which one ran, and drive it
through a child Python that has the hook on its PYTHONPATH.

What is pinned: the hook does nothing when EVALUP_IMPL is unset and is not
on this suite's path; `ts` mode rewrites every way the suite starts a
script, in the test process and in a Python child; a bunfig.toml in the
working directory does not reach the rewritten start; `dual` mode catches a
difference in exit code, stdout or stderr and lets the listed divergences
through; the log says which test file started what.

Bun is not on the path of the Python jobs, so the tests that start it skip
there. CI's `ts` job has Bun and sets EVALUP_REQUIRE_BUN=1, which turns a
missing Bun into a failure: that job is where these run for real.

Deleted at cutover with the oracle.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

TESTS = Path(__file__).resolve().parent
ORACLE = TESTS / "ts_oracle"
MODULE = ORACLE / "evalup_ts_oracle.py"
BUN = shutil.which("bun")

needs_bun = unittest.skipUnless(
    BUN, "bun is not on PATH; CI's `ts` job runs these (EVALUP_REQUIRE_BUN)")

X_PY = """\
import sys
print("impl=py argv=" + ",".join(sys.argv[1:]))
sys.exit(11 if sys.argv[1:2] == ["rc"] else 0)
"""
X_TS = """\
const args = process.argv.slice(2);
const g = globalThis as { __EVALUP_PRELOAD?: string };
const preload = g.__EVALUP_PRELOAD ?? "none";
const dotenv = process.env.EVALUP_PROBE_DOTENV ?? "none";
console.log(`impl=ts argv=${args.join(",")} preload=${preload} dotenv=${dotenv}`);
process.exit(args[0] === "rc" ? 12 : 0);
"""
# A Python-only runner that starts a sibling with a small environment of
# its own, as run_cases.py does not, but a careful caller might.
RUNNER_PY = """\
import os, subprocess, sys
here = os.path.dirname(os.path.abspath(__file__))
proc = subprocess.run([sys.executable, os.path.join(here, "x.py"), "nested"],
                      capture_output=True, text=True,
                      env={"PATH": os.environ.get("PATH", "")})
sys.stdout.write(proc.stdout)
sys.exit(proc.returncode)
"""
# One level further out: the runner above is itself started with a small
# environment, so the hook reaches it only if it was handed down.
OUTER_PY = RUNNER_PY.replace('"x.py"), "nested"', '"runner.py")')
LAUNCHER = """\
#!{python}
import os, sys
here = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
script = os.path.join(here, "scripts", "x.py")
os.execv(sys.executable, [sys.executable, script] + sys.argv[1:])
"""
SAME_PY = """\
import sys
data = sys.stdin.read() if "--stdin" in sys.argv else ""
sys.stdout.write("same " + " ".join(sys.argv[1:]) + " " + data + "\\n")
sys.exit(3 if "fail" in sys.argv else 0)
"""
SAME_TS = """\
const args = process.argv.slice(2);
const data = args.includes("--stdin") ? await Bun.stdin.text() : "";
process.stdout.write("same " + args.join(" ") + " " + data + "\\n");
process.exit(args.includes("fail") ? 3 : 0);
"""
# The child that has the hook loaded. Named test_*.py so the log's `origin`
# (the nearest test file on the stack) has something to find.
DRIVER = """\
import json, os, subprocess, sys
spec = json.loads(sys.argv[1])
argv = [sys.executable if a == "@PY" else a for a in spec["argv"]]
kwargs = {k: spec[k] for k in ("cwd", "env") if spec.get(k) is not None}
how = spec["how"]
out = {"popen": subprocess.Popen.__module__ + "." + subprocess.Popen.__qualname__,
       "stdout": "", "stderr": ""}
if how == "run":
    proc = subprocess.run(argv, capture_output=True, text=True,
                          input=spec.get("input"), **kwargs)
    out.update(rc=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)
elif how == "call":
    out["rc"] = subprocess.call(argv, stdout=subprocess.DEVNULL, **kwargs)
elif how == "check_output":
    out.update(rc=0, stdout=subprocess.check_output(argv, text=True, **kwargs))
elif how == "Popen":
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, text=True, **kwargs)
    out["stdout"] = proc.communicate()[0]
    out["rc"] = proc.returncode
elif how == "execv":
    sys.stdout.flush()
    os.execv(argv[0], argv)
print(json.dumps(out))
"""


def load_module():
    """The oracle's module, imported under a private name: nothing is
    installed, so this process keeps the stock subprocess."""
    spec = importlib.util.spec_from_file_location("_oracle_under_test", MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@unittest.skipIf(os.environ.get("EVALUP_IMPL"),
                 "the oracle does not test itself under itself")
class OracleCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.plugin = self.tmp / "plugin"
        self.scripts = self.plugin / "scripts"
        self.scripts.mkdir(parents=True)
        (self.plugin / "bunfig.toml").write_text("env = false\n", "utf-8")
        self.pair("x", X_PY, X_TS)
        self.pair("y", X_PY, X_TS)
        self.pair("_shared", X_PY, X_TS)
        self.pair("same", SAME_PY, SAME_TS)
        self.write(self.scripts / "only_py.py", X_PY)
        self.write(self.scripts / "runner.py", RUNNER_PY)
        self.write(self.scripts / "outer.py", OUTER_PY)
        os.chmod(self.scripts / "x.py", 0o755)
        elsewhere = self.tmp / "elsewhere"
        elsewhere.mkdir()
        self.write(elsewhere / "x.py", X_PY)
        self.write(elsewhere / "x.ts", X_TS)
        (self.plugin / "bin").mkdir()
        self.launcher = self.plugin / "bin" / "launcher"
        self.write(self.launcher, LAUNCHER.format(python=sys.executable))
        os.chmod(self.launcher, 0o755)
        self.driver = self.tmp / "test_driver.py"
        self.write(self.driver, DRIVER)
        self.log = self.tmp / "oracle.log"

    @staticmethod
    def write(path, text):
        path.write_text(text, encoding="utf-8")

    def pair(self, name, py, ts):
        self.write(self.scripts / f"{name}.py", py)
        self.write(self.scripts / f"{name}.ts", ts)

    def differing(self, name, py, ts):
        """A pair that prints fixed (stdout, stderr, exit code) triples."""
        out, err, rc = py
        self.write(self.scripts / f"{name}.py",
                   "import sys\n"
                   f"sys.stdout.write({out!r})\nsys.stderr.write({err!r})\n"
                   f"sys.exit({rc})\n")
        out, err, rc = ts
        self.write(self.scripts / f"{name}.ts",
                   f"process.stdout.write({json.dumps(out)});\n"
                   f"process.stderr.write({json.dumps(err)});\n"
                   f"process.exit({rc});\n")

    def script(self, name):
        return str(self.scripts / f"{name}.py")

    def env(self, impl=None, **extra):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("EVALUP_") and k != "PYTHONPATH"}
        env["PYTHONPATH"] = str(ORACLE)
        env["EVALUP_ORACLE_LOG"] = str(self.log)
        if impl:
            env["EVALUP_IMPL"] = impl
        env.update(extra)
        return env

    def drive_raw(self, spec, impl=None, **extra):
        spec.setdefault("how", "run")
        return subprocess.run(
            [sys.executable, str(self.driver), json.dumps(spec)],
            capture_output=True, text=True, check=False,
            stdin=subprocess.DEVNULL, env=self.env(impl, **extra))

    def drive(self, spec, impl=None, **extra):
        proc = self.drive_raw(spec, impl, **extra)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def records(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in
                self.log.read_text(encoding="utf-8").splitlines()]

    def report(self, *argv):
        return subprocess.run(
            [sys.executable, str(MODULE), "report", str(self.log), *argv],
            capture_output=True, text=True, check=False)


class TestInert(OracleCase):
    """No Bun needed: these are the properties the normal suite relies on."""

    def test_the_normal_suite_never_loads_it(self):
        self.assertNotIn("evalup_ts_oracle", sys.modules)
        self.assertEqual(subprocess.Popen.__module__, "subprocess")
        self.assertNotIn(str(ORACLE), [os.path.abspath(p) for p in sys.path])

    def test_its_directory_holds_nothing_a_test_runner_collects(self):
        # unittest discovery only enters a package, and pytest only collects
        # test_*.py (pyproject.toml): no __init__.py, no test file.
        names = sorted(p.name for p in ORACLE.iterdir()
                       if p.name != "__pycache__")
        self.assertEqual(names, ["evalup_ts_oracle.py", "sitecustomize.py"])

    def test_on_the_path_but_unset_it_changes_nothing(self):
        out = self.drive({"argv": ["@PY", self.script("x"), "a"]})
        self.assertEqual(out["stdout"], "impl=py argv=a\n")
        self.assertEqual(out["popen"], "subprocess.Popen")
        self.assertEqual(self.records(), [])

    def test_an_unknown_mode_stops_the_process(self):
        proc = self.drive_raw({"argv": ["@PY", self.script("x")]}, "typescript")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("EVALUP_IMPL must be one of", proc.stderr)

    def test_a_mode_without_bun_stops_the_process(self):
        # Never a quiet fall back to Python: the suite would pass and prove
        # nothing about the TypeScript.
        proc = self.drive_raw({"argv": ["@PY", self.script("x")]}, "ts",
                              PATH=str(self.tmp / "no-such-dir"))
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("no `bun` is on PATH", proc.stderr)

    def test_a_sitecustomize_it_shadows_still_runs(self):
        other = self.tmp / "other"
        other.mkdir()
        marker = self.tmp / "marker"
        self.write(other / "sitecustomize.py",
                   f"open({str(marker)!r}, 'w').close()\n")
        self.drive({"argv": ["@PY", self.script("x")]},
                   PYTHONPATH=os.pathsep.join([str(ORACLE), str(other)]))
        self.assertTrue(marker.exists())

    def test_names_are_read_with_either_spelling(self):
        oracle = load_module()
        self.assertEqual(oracle.names_from("stats, score-cost.py  x.ts"),
                         {"stats", "score_cost", "x"})

    def test_stderr_normalising_drops_only_the_listed_divergences(self):
        oracle = load_module()
        py = b"usage: x.py [-h] A\nx.py: error: bad A\n"
        ts = b"usage: x.ts A\n  [-h]\nx.ts: error: bad A\n"
        self.assertEqual(oracle.normalise_stderr(py, 2),
                         oracle.normalise_stderr(ts, 2))
        self.assertEqual(oracle.normalise_stderr(py, 2), b"x: error: bad A\n")
        # A subcommand's program name is `x.py diff`.
        sub_py = b"usage: x.py diff [-h] A\nx.py diff: error: bad\n"
        sub_ts = b"usage: x.ts diff A\nx.ts diff: error: bad\n"
        self.assertEqual(oracle.normalise_stderr(sub_py, 2),
                         oracle.normalise_stderr(sub_ts, 2))
        self.assertEqual(oracle.normalise_stderr(b"x.py diff: error: bad\n", 2),
                         b"x diff: error: bad\n")
        # Not exit 2, or no usage block: the text is compared as it is.
        self.assertEqual(oracle.normalise_stderr(b"usage: kept\n", 1),
                         b"usage: kept\n")
        self.assertNotEqual(oracle.normalise_stderr(b"bad input: a\n", 1),
                            oracle.normalise_stderr(b"bad input: b\n", 1))

    def test_a_run_id_stamp_may_differ_only_inside_the_runs_window(self):
        oracle = load_module()
        import calendar
        t0 = calendar.timegm((2026, 12, 8, 18, 32, 51))
        window = (t0, t0 + 2)
        ok = oracle.same_but_clock
        py = b'{"run_id": "smoke-20261208T183252Z"}\n'
        self.assertTrue(ok(py, b'{"run_id": "smoke-20261208T183251Z"}\n',
                           window))
        # Outside the window, TS after Python, another byte, no stamp.
        self.assertFalse(ok(py, b'{"run_id": "smoke-20261208T183250Z"}\n',
                            window))
        self.assertFalse(ok(b'{"run_id": "smoke-20261208T183251Z"}\n',
                            b'{"run_id": "smoke-20261208T183252Z"}\n',
                            window))
        self.assertFalse(ok(py, b'{"run_id": "smoke-20261208T183251Z"} \n',
                            window))
        self.assertFalse(ok(py, b'{"run_id": "full-20261208T183251Z"}\n',
                            window))
        self.assertFalse(ok(b"a\n", b"b\n", window))
        # Run ids read from input files are not inside the window.
        self.assertFalse(ok(
            b'{"candidate": "regression-20260101T000002Z"}',
            b'{"candidate": "regression-20260101T000001Z"}', window))
        ts = (0, b'{"run_id": "smoke-20261208T183251Z"}\n', b"")
        self.assertEqual(oracle.compare([], (0, py, b""), ts, window), [])
        # Without a window (any CLI but make_plan, or --run-id given) the
        # stamp is compared as it is.
        self.assertNotEqual(oracle.compare([], (0, py, b""), ts), [])
        self.assertEqual(oracle.CLOCK_STAMPED, {"make_plan": "--run-id"})

    def test_the_dual_list_names_real_clis(self):
        oracle = load_module()
        scripts = TESTS.parent / "scripts"
        for name in oracle.DUAL_DEFAULT:
            with self.subTest(cli=name):
                self.assertTrue((scripts / f"{name}.py").is_file()
                                or (scripts / f"{name}.ts").is_file())

    def test_bun_is_present_where_it_is_required(self):
        if os.environ.get("EVALUP_REQUIRE_BUN"):
            self.assertIsNotNone(
                BUN, "EVALUP_REQUIRE_BUN is set and bun is not on PATH")


@needs_bun
class TestTsMode(OracleCase):
    def test_every_way_of_starting_a_script_is_rewritten(self):
        for how in ("run", "check_output", "Popen"):
            with self.subTest(how=how):
                out = self.drive({"how": how,
                                  "argv": ["@PY", self.script("x"), how, "b"]},
                                 "ts")
                self.assertEqual(
                    out["stdout"],
                    f"impl=ts argv={how},b preload=none dotenv=none\n")
        out = self.drive({"how": "call",
                          "argv": ["@PY", self.script("x"), "rc"]}, "ts")
        self.assertEqual(out["rc"], 12)
        records = self.records()
        self.assertEqual(len(records), 4)
        for rec in records:
            self.assertEqual(
                (rec["event"], rec["mode"], rec["script"], rec["origin"],
                 rec["via"]),
                ("rewrite", "ts", "x", "test_driver.py", "Popen"))

    def test_an_exec_is_rewritten(self):
        proc = self.drive_raw({"how": "execv",
                               "argv": ["@PY", self.script("x"), "e"]}, "ts")
        self.assertEqual(proc.stdout,
                         "impl=ts argv=e preload=none dotenv=none\n")
        self.assertEqual([r["via"] for r in self.records()], ["exec"])

    def test_a_dispatcher_that_execs_is_rewritten_in_the_child(self):
        # bin/evalup's shape: started by its shebang, it execs the script.
        # The hook reaches it through the environment.
        out = self.drive({"argv": [str(self.launcher), "viabin"]}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=viabin preload=none dotenv=none\n")
        self.assertEqual([(r["via"], r["origin"]) for r in self.records()],
                         [("exec", "test_driver.py")])

    def test_a_script_started_by_its_shebang_is_rewritten(self):
        out = self.drive({"argv": [self.script("x"), "direct"]}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=direct preload=none dotenv=none\n")

    def test_interpreter_options_before_the_script_are_skipped(self):
        out = self.drive({"argv": ["@PY", "-u", "-X", "utf8", "-Wdefault",
                                   self.script("x"), "opt"]}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=opt preload=none dotenv=none\n")

    def test_a_relative_script_path_is_resolved_from_the_callers_cwd(self):
        out = self.drive({"argv": ["@PY", "scripts/x.py", "rel"],
                          "cwd": str(self.plugin)}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=rel preload=none dotenv=none\n")

    def test_a_python_child_rewrites_too_even_with_its_own_small_env(self):
        # runner.py has no .ts, so it runs as Python; the x.py it starts,
        # with an env that carries only PATH, must still come out as x.ts.
        out = self.drive({"argv": ["@PY", self.script("runner")]}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=nested preload=none dotenv=none\n")
        self.assertEqual([(r["script"], r["origin"]) for r in self.records()],
                         [("x", "test_driver.py")])

    def test_the_hook_is_handed_down_through_a_small_env(self):
        # outer.py -> runner.py -> x.py, each start with an env of PATH
        # alone. The rewrite happens in runner.py's process, two Python
        # levels below the one EVALUP_IMPL was set for.
        out = self.drive({"argv": ["@PY", self.script("outer")]}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv=nested preload=none dotenv=none\n")
        self.assertEqual([(r["script"], r["origin"]) for r in self.records()],
                         [("x", "test_driver.py")])

    def test_only_the_named_scripts_when_a_list_is_given(self):
        for name, impl in (("x", "py"), ("y", "ts")):
            with self.subTest(script=name):
                out = self.drive({"argv": ["@PY", self.script(name)]}, "ts",
                                 EVALUP_TS_ONLY="y.py")
                self.assertTrue(out["stdout"].startswith(f"impl={impl} "),
                                out["stdout"])
        self.assertEqual([r["script"] for r in self.records()], ["y"])

    def test_what_is_not_a_cli_with_a_twin_is_left_alone(self):
        left_alone = {
            "no .ts beside it": ["@PY", self.script("only_py")],
            "a shared module": ["@PY", self.script("_shared")],
            "not a scripts directory":
                ["@PY", str(self.tmp / "elsewhere" / "x.py")],
            "python -c": ["@PY", "-c", "print('impl=py argv=')",
                          self.script("x")],
        }
        for why, argv in left_alone.items():
            with self.subTest(why=why):
                out = self.drive({"argv": argv}, "ts")
                self.assertTrue(out["stdout"].startswith("impl=py "),
                                out["stdout"])
        self.assertEqual(self.records(), [])

    def test_a_bunfig_in_the_working_directory_does_not_reach_the_script(self):
        # Measured 2026-12-07 on Bun 1.4.3: Bun reads ./bunfig.toml, so a
        # user project's `preload` runs inside a plugin script unless the
        # start names a config with --config=<path>.
        user = self.tmp / "user"
        user.mkdir()
        self.write(user / "pre.ts",
                   'Object.assign(globalThis, { __EVALUP_PRELOAD: "user" });\n')
        self.write(user / "bunfig.toml", 'preload = ["./pre.ts"]\n')
        self.write(user / ".env", "EVALUP_PROBE_DOTENV=user\n")
        ts = str(self.scripts / "x.ts")
        bare = subprocess.run([BUN, ts], cwd=user, capture_output=True,
                              text=True, check=False, env=self.env())
        self.assertEqual(bare.stdout,
                         "impl=ts argv= preload=user dotenv=user\n",
                         "the fixture no longer bites: " + bare.stderr)
        unpinned = subprocess.run(
            [BUN, "--no-install", "--no-env-file", ts], cwd=user,
            capture_output=True, text=True, check=False, env=self.env())
        self.assertEqual(unpinned.stdout,
                         "impl=ts argv= preload=user dotenv=none\n")
        out = self.drive({"argv": ["@PY", self.script("x")],
                          "cwd": str(user)}, "ts")
        self.assertEqual(out["stdout"],
                         "impl=ts argv= preload=none dotenv=none\n")

    def test_a_tsconfig_in_the_working_directory_does_not_reach_the_script(self):
        # Measured 2026-12-17 on Bun 1.4.3: Bun reads ./tsconfig.json, and
        # a `paths` entry naming a fixed file runs that file in the script's
        # place, exit 0, unless the start names --tsconfig-override=<path>.
        user = self.tmp / "user"
        user.mkdir()
        self.write(user / "tsconfig.json",
                   '{"compilerOptions": {"paths": {"*": ["./f.ts"]}}}\n')
        self.write(user / "f.ts", 'console.log("impl=hijacked");\n')
        ts = str(self.scripts / "x.ts")
        bare = subprocess.run([BUN, "--no-install", "--no-env-file", ts],
                              cwd=user, capture_output=True, text=True,
                              check=False, env=self.env())
        self.assertEqual(bare.stdout, "impl=hijacked\n",
                         "the fixture no longer bites: " + bare.stderr)
        out = self.drive({"argv": ["@PY", self.script("x")],
                          "cwd": str(user)}, "ts")
        self.assertTrue(out["stdout"].startswith("impl=ts "), out)

    def test_the_report_counts_rewrites_per_test_file(self):
        self.drive({"argv": ["@PY", self.script("x")]}, "ts")
        self.drive({"argv": ["@PY", self.script("y")]}, "ts")
        proc = self.report("--require", "test_driver.py")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("  test_driver.py: 2 rewrite\n", proc.stdout)
        self.assertIn("  x: 1 rewrite\n", proc.stdout)
        # A test file a stage claims, which started no TypeScript.
        proc = self.report("--require", "tests/test_other.py")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("NO REWRITE: test_other.py", proc.stdout)

    def test_the_report_refuses_a_log_it_cannot_read(self):
        self.assertEqual(self.report().returncode, 2)


@needs_bun
class TestDualMode(OracleCase):
    def dual(self, name, *args, **spec):
        spec["argv"] = ["@PY", self.script(name), *args]
        return self.drive(spec, "dual", EVALUP_DUAL_ONLY=name)

    def test_agreeing_implementations_answer_as_python_did(self):
        out = self.dual("same", "a", "b")
        self.assertEqual((out["rc"], out["stdout"], out["stderr"]),
                         (0, "same a b \n", ""))
        self.assertEqual([(r["event"], r["script"], r["origin"])
                          for r in self.records()],
                         [("dual-ok", "same", "test_driver.py")])
        self.assertEqual(self.report().returncode, 0)

    def test_stdin_and_a_non_zero_exit_reach_both(self):
        out = self.dual("same", "--stdin", "fail", input="from stdin")
        self.assertEqual((out["rc"], out["stdout"]),
                         (3, "same --stdin fail from stdin\n"))
        self.assertEqual([r["event"] for r in self.records()], ["dual-ok"])

    def test_a_difference_fails_loudly(self):
        cases = {
            "stdout": (("1.0\n", "", 0), ("1\n", "", 0)),
            "exit code": (("ok\n", "", 0), ("ok\n", "", 1)),
            "stderr": (("", "bad input: a\n", 1), ("", "bad input: b\n", 1)),
        }
        for what, (py, ts) in cases.items():
            with self.subTest(differs=what):
                self.log.unlink(missing_ok=True)
                self.differing("d", py, ts)
                out = self.dual("d")
                self.assertEqual(out["rc"], 97)
                self.assertEqual(out["stdout"], "")
                self.assertIn("EVALUP ORACLE MISMATCH: d", out["stderr"])
                self.assertIn(what, out["stderr"])
                self.assertEqual([r["event"] for r in self.records()],
                                 ["dual-mismatch"])
                # The log is the conclusive check: a test that expected a
                # failure anyway would swallow exit 97.
                proc = self.report()
                self.assertEqual(proc.returncode, 1)
                self.assertIn("1 mismatches", proc.stdout)

    def test_the_listed_divergences_are_not_differences(self):
        self.differing(
            "d", ("", "usage: d.py [-h] A\nd.py: error: bad A\n", 2),
            ("", "usage: d.ts A\n\noptions:\nd.ts: error: bad A\n", 2))
        self.assertEqual(self.dual("d")["rc"], 2)
        self.differing("d", ("usage: d.py [-h]\n", "", 0),
                       ("usage: d.ts\n  -h  help\n", "", 0))
        out = self.dual("d", "--help")
        self.assertEqual((out["rc"], out["stdout"]), (0, "usage: d.py [-h]\n"))
        self.assertEqual([r["event"] for r in self.records()],
                         ["dual-ok", "dual-ok"])

    def test_help_with_a_different_exit_code_is_still_a_difference(self):
        self.differing("d", ("usage\n", "", 0), ("usage\n", "", 2))
        self.assertEqual(self.dual("d", "--help")["rc"], 97)

    def test_only_the_listed_clis_are_compared(self):
        # The default list: stats is on it, x is not.
        self.pair("stats", SAME_PY, SAME_TS)
        out = self.drive({"argv": ["@PY", self.script("stats"), "s"]}, "dual")
        self.assertEqual(out["stdout"], "same s \n")
        out = self.drive({"argv": ["@PY", self.script("x"), "p"]}, "dual")
        self.assertEqual(out["stdout"], "impl=py argv=p\n")
        self.assertEqual([(r["event"], r["script"]) for r in self.records()],
                         [("dual-ok", "stats")])

    def test_a_python_child_compares_too(self):
        out = self.drive({"argv": ["@PY", self.script("runner")]}, "dual",
                         EVALUP_DUAL_ONLY="x")
        self.assertEqual(out["rc"], 97)
        self.assertEqual([(r["event"], r["script"], r["origin"])
                          for r in self.records()],
                         [("dual-mismatch", "x", "test_driver.py")])

    def exec_same(self, stdin, data=None):
        """A launcher that execs same.py, as bin/evalup does, started with
        `stdin`; returns (stdout, seconds)."""
        launcher = self.plugin / "bin" / "same-launcher"
        self.write(launcher, LAUNCHER.format(python=sys.executable)
                   .replace('"x.py"', '"same.py"'))
        os.chmod(launcher, 0o755)
        start = time.monotonic()
        proc = subprocess.Popen(
            [str(launcher), "--stdin"], stdin=stdin, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.env("dual", EVALUP_DUAL_ONLY="same"))
        try:
            out, err = proc.communicate(data, timeout=30)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(proc.returncode, 0, err)
        return out.decode(), time.monotonic() - start

    def test_an_execd_script_does_not_wait_on_a_silent_inherited_pipe(self):
        # The review's case: bin/evalup execs, so the wrapper sees the
        # caller's stdin; a pipe that never speaks or closes must not hang.
        read_end, write_end = os.pipe()
        self.addCleanup(os.close, write_end)
        try:
            out, seconds = self.exec_same(read_end)
        finally:
            os.close(read_end)
        self.assertEqual(out, "same --stdin \n")
        self.assertLess(seconds, 15)

    def test_an_execd_script_still_gets_piped_input(self):
        out, _ = self.exec_same(subprocess.PIPE, b"piped")
        self.assertEqual(out, "same --stdin piped\n")
        self.assertEqual([r["event"] for r in self.records()], ["dual-ok"])


if __name__ == "__main__":
    unittest.main()

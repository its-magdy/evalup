"""bin/evalup (#41): one command on PATH for every script, no behaviour change.

Since the cutover (0.4.0) bin/evalup is POSIX sh: it checks Bun and starts
scripts/evalup.ts with the pinned flags, which runs the CLI in its process.

Claude Code puts a plugin's bin/ on the Bash tool's PATH while the plugin is
enabled, so `Bash(evalup *)` can cover every script. That only holds while
the dispatcher is a pass-through: these tests pin that each subcommand is
exactly one script, and that arguments, stdin, stdout, stderr and the exit
code reach the caller unchanged.
"""
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from _cli import cli

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "bin" / "evalup"
SCRIPTS = ROOT / "scripts"
CLIS = sorted(p for p in SCRIPTS.glob("*.ts")
              if not p.name.startswith("_") and p.name != "evalup.ts")


def run(argv, exe=BIN, **kwargs):
    return subprocess.run([str(exe), *argv],
                          capture_output=True, text=True, check=False,
                          **kwargs)


def direct(script, argv, **kwargs):
    return subprocess.run([*cli(script), *argv],
                          capture_output=True, text=True, check=False,
                          **kwargs)


class TestDispatcher(unittest.TestCase):
    def test_is_an_executable_file_with_a_posix_sh_shebang(self):
        self.assertTrue(BIN.is_file())
        if os.name == "posix":
            self.assertTrue(os.access(BIN, os.X_OK), "chmod +x bin/evalup")
        first = BIN.read_text(encoding="utf-8").split("\n", 1)[0]
        self.assertEqual(first, "#!/bin/sh")

    def test_help_lists_every_cli_and_nothing_else(self):
        proc = run(["--help"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        listed = [line.strip() for line in
                  proc.stdout.split("commands:\n", 1)[1].splitlines()
                  if line.strip()]
        self.assertEqual(listed,
                         [p.stem.replace("_", "-") for p in CLIS])

    def test_no_arguments_is_usage_on_stderr_exit_2(self):
        proc = run([])
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(proc.stdout, "")
        self.assertIn("usage: evalup", proc.stderr)

    def test_unknown_command_is_exit_2_naming_it(self):
        proc = run(["nope"])
        self.assertEqual(proc.returncode, 2)
        self.assertIn("unknown command 'nope'", proc.stderr)
        self.assertEqual(proc.stdout, "")

    def test_every_subcommand_help_is_its_scripts_help(self):
        for script in CLIS:
            name = script.stem.replace("_", "-")
            with self.subTest(command=name):
                got = run([name, "--help"])
                want = direct(script, ["--help"])
                self.assertEqual(got.returncode, 0, got.stderr)
                self.assertTrue(got.stdout.strip())
                self.assertEqual(
                    (got.returncode, got.stdout, got.stderr),
                    (want.returncode, want.stdout, want.stderr))

    def test_underscore_and_py_spellings_are_the_same_command(self):
        want = run(["run-cases", "--help"]).stdout
        for spelling in ("run_cases", "run_cases.py", "run-cases.py"):
            with self.subTest(spelling=spelling):
                self.assertEqual(run([spelling, "--help"]).stdout, want)

    def test_a_scripts_error_and_exit_code_pass_through(self):
        got = run(["gate"])
        want = direct("gate", [])
        self.assertEqual(got.returncode, 2)
        self.assertEqual((got.returncode, got.stdout, got.stderr),
                         (want.returncode, want.stdout, want.stderr))

    def test_arguments_and_stdin_reach_the_script_untouched(self):
        # One argument with spaces, a `$` and quotes arrives as one literal
        # argument: the script names it back in its error.
        odd = "no such file $HOME 'x'.json"
        argv = ["--no-capabilities", "--cases", odd]
        got = run(["validate-cases", *argv])
        self.assertEqual(got.returncode, 2)
        self.assertIn(odd, got.stdout)
        want = direct("validate_cases", argv)
        self.assertEqual((got.returncode, got.stdout, got.stderr),
                         (want.returncode, want.stdout, want.stderr))
        # stdin reaches the script: `--cases -` lints what is piped in.
        suite = '{"cases": [{"category": "happy"}]}'
        got = run(["validate-cases", "--no-capabilities", "--cases", "-"],
                  input=suite)
        want = direct("validate_cases",
                      ["--no-capabilities", "--cases", "-"], input=suite)
        self.assertEqual(got.returncode, 1)
        self.assertIn('"missing_id"', got.stdout)
        self.assertEqual((got.returncode, got.stdout, got.stderr),
                         (want.returncode, want.stdout, want.stderr))

    def test_finds_the_scripts_through_a_symlink(self):
        # A plugin may be installed by copy or linked; the dispatcher
        # resolves its own path, because CLAUDE_PLUGIN_ROOT is not set for
        # commands the Bash tool runs.
        if not hasattr(os, "symlink"):
            self.skipTest("no symlinks")
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        link = tmp / "evalup"
        try:
            os.symlink(BIN, link)
        except OSError:
            self.skipTest("cannot create a symlink here")
        env = {k: v for k, v in os.environ.items()
               if k != "CLAUDE_PLUGIN_ROOT"}
        proc = run(["stats", "--help"], exe=link, env=env, cwd=str(tmp))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("usage: stats.ts ", proc.stdout)

    def test_the_working_directory_and_bun_options_change_nothing(self):
        # Bun reads the bunfig.toml (its preload) and tsconfig.json (its
        # paths) of the directory it starts in, which is the user's project,
        # and BUN_OPTIONS from the environment; bin/evalup pins the first two
        # to the plugin's own files and unsets the third.
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / "pre.ts").write_text('console.log("PRELOADED"); process.exit(9)\n')
        (tmp / "bunfig.toml").write_text('preload = ["./pre.ts"]\n')
        (tmp / "f.ts").write_text('console.log("HIJACKED"); process.exit(8)\n')
        (tmp / "tsconfig.json").write_text(
            '{"compilerOptions": {"paths": {"*": ["./f.ts"]}}}\n')
        (tmp / ".env").write_text("EVALUP_SEEN_DOTENV=1\n")
        env = dict(os.environ, BUN_OPTIONS=f"--preload {tmp / 'pre.ts'}")
        got = run(["stats", "--help"], env=env, cwd=str(tmp))
        want = direct("stats", ["--help"])
        self.assertEqual((got.returncode, got.stdout, got.stderr),
                         (want.returncode, want.stdout, want.stderr))
        self.assertIn("usage: stats.ts ", got.stdout)

    def test_a_relative_start_with_cdpath_set_finds_the_plugin(self):
        # Stage 5-C (Sol's finding 4): `CDPATH=. bin/evalup` from evalup/
        # made `cd bin/..` print the directory into the root it computed.
        rel = os.path.relpath(BIN, ROOT)
        want = direct("stats", ["--version"])
        for cdpath in (".", str(ROOT), f"{ROOT.parent}:."):
            with self.subTest(CDPATH=cdpath):
                got = subprocess.run(
                    [rel, "stats", "--version"], capture_output=True,
                    text=True, check=False, cwd=str(ROOT),
                    env=dict(os.environ, CDPATH=cdpath))
                self.assertEqual(
                    (got.returncode, got.stdout, got.stderr),
                    (want.returncode, want.stdout, want.stderr))

    def test_no_bun_or_an_old_bun_is_named_exit_127(self):
        if os.name != "posix":
            self.skipTest("POSIX sh")
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        # PATH with the tools bin/evalup needs and no bun.
        tools = tmp / "tools"
        tools.mkdir()
        for tool in ("readlink", "dirname", "awk"):
            found = shutil.which(tool)
            self.assertIsNotNone(found, tool)
            os.symlink(found, tools / tool)
        env = dict(os.environ, PATH=str(tools))
        proc = run(["stats", "--help"], env=env)
        self.assertEqual(proc.returncode, 127)
        self.assertEqual(proc.stdout, "")
        self.assertIn("needs Bun 1.4.3 or newer, and `bun` is not on PATH",
                      proc.stderr)
        for version, ok in (("1.4.2", False), ("1.3.99", False),
                            ("0.9.9", False), ("", False),
                            ("1.4.3", True), ("1.5.0", True),
                            ("2.0.0-canary.1", True)):
            with self.subTest(version=version):
                bun = tools / "bun"
                bun.write_text(
                    "#!/bin/sh\n"
                    f'[ "$1" = --version ] && {{ echo "{version}"; exit 0; }}\n'
                    "echo RAN; exit 0\n")
                bun.chmod(0o755)
                proc = run(["stats", "--help"], env=env)
                if ok:
                    self.assertEqual((proc.returncode, proc.stdout),
                                     (0, "RAN\n"), proc.stderr)
                else:
                    self.assertEqual(proc.returncode, 127)
                    self.assertIn("needs Bun 1.4.3 or newer; `bun --version` "
                                  f"says {version or 'nothing'}.",
                                  proc.stderr)


class TestCheckBunHook(unittest.TestCase):
    """hooks/check-bun.sh, the SessionStart hook: silent when Bun is fine, one
    plain warning as hook JSON when it is missing or old, never a block."""

    HOOK = ROOT / "hooks" / "check-bun.sh"

    def test_is_registered_for_session_start(self):
        import json
        doc = json.loads((ROOT / "hooks" / "hooks.json").read_text(
            encoding="utf-8"))
        [entry] = doc["hooks"]["SessionStart"]
        [hook] = entry["hooks"]
        self.assertEqual(hook["type"], "command")
        self.assertIn("${CLAUDE_PLUGIN_ROOT}/hooks/check-bun.sh",
                      hook["command"])
        self.assertEqual(list(doc["hooks"]), ["SessionStart"])
        if os.name == "posix":
            self.assertTrue(os.access(self.HOOK, os.X_OK))

    def hook(self, version):
        """The hook's run with a PATH whose bun says `version` (None: no bun)."""
        import json
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        for tool in ("head", "tr", "awk"):
            os.symlink(shutil.which(tool), tmp / tool)
        if version is not None:
            bun = tmp / "bun"
            bun.write_text(f"#!/bin/sh\nprintf '%s\\n' {shlex.quote(version)}\n")
            bun.chmod(0o755)
        proc = subprocess.run([str(self.HOOK)], capture_output=True,
                              text=True, env={"PATH": str(tmp)},
                              stdin=subprocess.DEVNULL, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr, "")
        return json.loads(proc.stdout) if proc.stdout else None

    def test_silent_when_bun_is_new_enough(self):
        if os.name != "posix":
            self.skipTest("POSIX sh")
        for version in ("1.4.3", "1.4.10", "2.0.0-canary.3+abc"):
            with self.subTest(version=version):
                self.assertIsNone(self.hook(version))

    def test_warns_once_and_never_blocks_when_bun_is_missing_or_old(self):
        if os.name != "posix":
            self.skipTest("POSIX sh")
        for version, says in ((None, "bun is not on PATH"),
                              ("1.4.2", "bun --version says 1.4.2"),
                              ("", "bun --version says nothing"),
                              ('1.0"\\x', "bun --version says 1.0x")):
            with self.subTest(version=version):
                out = self.hook(version)
                self.assertNotIn("decision", out)
                self.assertNotIn("continue", out)
                self.assertIn(says, out["systemMessage"])
                self.assertIn("Bun 1.4.3 or newer", out["systemMessage"])
                self.assertEqual(out["hookSpecificOutput"], {
                    "hookEventName": "SessionStart",
                    "additionalContext": out["systemMessage"]})


if __name__ == "__main__":
    unittest.main()

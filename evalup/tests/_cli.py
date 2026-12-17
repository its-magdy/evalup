"""How a Python test starts one of evalup's CLIs (stage 5-B, the cutover).

The CLIs are TypeScript on Bun (scripts/*.ts). The tests stay Python until
they are ported to bun:test one file at a time, so every start that was
`[sys.executable, SCRIPTS / "x.py", ...]` is now `[*cli("x"), ...]`: the argv
bin/evalup execs, minus the dispatcher (CONTRIBUTING.md, "How a script is
started"). Bun is found as $EVALUP_BUN, else `bun` on PATH; a test run without
it fails, as it should.
"""
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
BUN = os.environ.get("EVALUP_BUN") or shutil.which("bun") or "bun"


def bun_argv(path):
    """The argv that starts the TypeScript file at `path` with the plugin's
    pinned flags (examples/quickstart/demo.ts, say)."""
    return [BUN, "--no-install", "--no-env-file",
            f"--config={ROOT / 'bunfig.toml'}",
            f"--tsconfig-override={ROOT / 'tsconfig.json'}", str(path)]


def cli(name):
    """The argv that starts the CLI `name` (`run_cases`; `run_cases.py`, the
    name the tests have always spelled, is the same CLI). The caller appends
    the arguments."""
    stem = str(name)
    for suffix in (".py", ".ts"):
        if stem.endswith(suffix):
            stem = stem[:-len(suffix)]
    return bun_argv(SCRIPTS / f"{stem}.ts")

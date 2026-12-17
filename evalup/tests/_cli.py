"""How a Python test starts one of evalup's CLIs (stage 5-B, the cutover).

The CLIs are TypeScript on Bun (scripts/*.ts). The tests stay Python until
they are ported to bun:test one file at a time, so every start that was
`[sys.executable, SCRIPTS / "x.py", ...]` is now `[*cli("x"), ...]`: the argv
bin/evalup execs, minus the dispatcher (CONTRIBUTING.md, "How a script is
started"). Bun is found as $EVALUP_BUN, else `bun` on PATH; a test run without
it fails, as it should.
"""
import functools
import json
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
BUN = os.environ.get("EVALUP_BUN") or shutil.which("bun") or "bun"


# The flags every start of plugin code carries (CONTRIBUTING.md, "How a script
# is started").
BUN_FLAGS = ["--no-install", "--no-env-file", f"--config={ROOT / 'bunfig.toml'}",
             f"--tsconfig-override={ROOT / 'tsconfig.json'}"]


def bun_argv(path):
    """The argv that starts the TypeScript file at `path` with the plugin's
    pinned flags (examples/quickstart/demo.ts, say)."""
    return [BUN, *BUN_FLAGS, str(path)]


def cli(name):
    """The argv that starts the CLI `name` (`run_cases`; `run_cases.py`, the
    name the tests have always spelled, is the same CLI). The caller appends
    the arguments."""
    stem = str(name)
    for suffix in (".py", ".ts"):
        if stem.endswith(suffix):
            stem = stem[:-len(suffix)]
    return bun_argv(SCRIPTS / f"{stem}.ts")


@functools.cache
def ts_const(name, module="run_cases"):
    """A constant the TypeScript exports, as JSON decodes it: from
    scripts/<module>.ts, else from scripts/_common.ts (Python's run_cases
    had _common's names too). For a test that compares a CLI's output with
    the table or version the code declares; a list comes back a list."""
    code = (
        f"import * as m from {json.dumps(str(SCRIPTS / (module + '.ts')))};"
        f"import * as c from {json.dumps(str(SCRIPTS / '_common.ts'))};"
        f"import {{ dumps }} from {json.dumps(str(SCRIPTS / '_pyjson.ts'))};"
        f"const n = {json.dumps(name)};"
        "const v = n in m ? m[n] : c[n];"
        "if (v === undefined) {"
        " process.stderr.write('no export ' + n); process.exit(3); }"
        "process.stdout.write(dumps(v));")
    proc = subprocess.run(
        [BUN, *BUN_FLAGS, "-e", code], capture_output=True, text=True,
        cwd=str(ROOT), check=False)
    if proc.returncode != 0:
        raise LookupError(f"{module}.ts {name}: {proc.stderr.strip()}")
    return json.loads(proc.stdout)

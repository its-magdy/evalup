#!/usr/bin/env python3
"""The TypeScript port's oracle: run the Python suite against the TS CLIs.

Dev-only, for the duration of the port (docs/ts-port-handoff.md); deleted at
cutover. Loaded by `sitecustomize.py` beside it, and only when EVALUP_IMPL is
set. Stdlib only, Python 3.9 and up.

EVALUP_IMPL=ts
    Every process start `[<python>, .../scripts/x.py, ...]` becomes
    `[bun, --no-install, --no-env-file, --config=<bunfig.toml>,
    --tsconfig-override=<tsconfig.json>, .../scripts/x.ts, ...]` when
    `x.ts` exists beside `x.py`. So does a start of `.../scripts/x.py`
    itself (its shebang). It happens in the test
    process and in every Python child, because the hook hands itself down
    through the child's environment: a Python runner then calls TS scorers.

EVALUP_IMPL=dual
    For the CLIs in DUAL_DEFAULT (or EVALUP_DUAL_ONLY) that have an `x.ts`,
    both implementations run, TS first, then Python. The caller gets
    Python's result. A difference in exit code, stdout bytes or normalised
    stderr is a mismatch: exit MISMATCH_EXIT, a report on stderr, a line in
    the log. Every other CLI runs as Python.

Other variables:
    EVALUP_TS_ONLY      names to rewrite in ts mode, e.g. "stats,score_cost";
                        default every x.ts that exists
    EVALUP_DUAL_ONLY    names to compare in dual mode; default DUAL_DEFAULT
    EVALUP_ORACLE_LOG   a file; one JSON line is appended per rewrite and per
                        comparison
    EVALUP_BUN          the bun to run; default the first `bun` on PATH

What is matched: a script in a directory named `scripts`, not an
underscore-prefixed module, behind `subprocess.Popen` (so `run`, `call`,
`check_call` and `check_output` too) or `os.execv`/`os.execve` (so every
`os.exec*`). Not matched: `python -c`, `python -m`, a shell string, and a
module a test imports in-process. Those tests are ported to bun:test with
their module.

As a command:
    python3 tests/ts_oracle/evalup_ts_oracle.py report LOG [--require FILE]...
prints the counts per test file and per script. Exit 1 on any mismatch, or
when a --require'd test file has no rewrite and no comparison; 2 when the
log cannot be read.
"""
import datetime
import json
import os
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
# evalup/bunfig.toml: the config every TS start is pinned to when the
# scripts directory has none of its own one level up.
OWN_BUNFIG = os.path.join(os.path.dirname(os.path.dirname(HERE)),
                          "bunfig.toml")
# evalup/tsconfig.json: likewise for --tsconfig-override.
OWN_TSCONFIG = os.path.join(os.path.dirname(os.path.dirname(HERE)),
                            "tsconfig.json")

MODES = ("ts", "dual")
MISMATCH_EXIT = 97
# How long dual waits for an exec'd script's inherited pipe to show data or
# EOF before treating it as not meant for the script (dual_main).
AUTO_STDIN_WAIT_S = 2.0

# Decision 4, "The oracle", item 2: the CLIs that read their inputs and
# print, so two runs of one argv can be compared.
DUAL_DEFAULT = (
    "score_answer", "score_args", "score_routing", "score_execution",
    "score_authz", "stats", "score_cost", "score_agreement",
    "validate_cases", "make_plan", "trajectory_match", "normalize_trace",
    "detect_loops", "reduce_repeats", "cluster_failures",
)

# Handed down to every Python child, so the hook loads there too.
HANDED_DOWN = ("EVALUP_IMPL", "EVALUP_TS_ONLY", "EVALUP_DUAL_ONLY",
               "EVALUP_ORACLE_LOG", "EVALUP_BUN", "EVALUP_ORACLE_ORIGIN")

PYTHON_NAME = re.compile(r"^python(\d+(\.\d+)*)?(\.exe)?$", re.IGNORECASE)
# Interpreter options that take no value, and the two that take one.
PY_FLAGS = re.compile(r"^-[bBdEiIOPqRsSuvx]+$")
PY_FLAGS_WITH_VALUE = ("-X", "-W")

_state = {}


def names_from(value):
    """`"stats, score-cost.py"` -> {"stats", "score_cost"}."""
    out = set()
    for raw in re.split(r"[,\s]+", value or ""):
        name = raw.strip()
        for suffix in (".py", ".ts"):
            if name.endswith(suffix):
                name = name[:-len(suffix)]
        if name:
            out.add(name.replace("-", "_"))
    return out


def is_python(arg0):
    if PYTHON_NAME.match(os.path.basename(arg0)):
        return True
    try:
        return os.path.samefile(arg0, sys.executable)
    except OSError:
        return False


def has_python_shebang(path):
    try:
        with open(path, "rb") as fh:
            first = fh.readline(200)
    except OSError:
        return False
    return first.startswith(b"#!") and b"python" in first


def script_index(argv):
    """Index in `argv` of the script a Python start runs, or None for
    `-c`, `-m`, stdin or an option this does not know."""
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg in PY_FLAGS_WITH_VALUE:
            i += 2
        elif arg.startswith(PY_FLAGS_WITH_VALUE) or PY_FLAGS.match(arg):
            i += 1
        elif arg.startswith("-"):
            return None
        else:
            return i
    return None


def find_script(argv, cwd=None):
    """(index, name, ts_path) when `argv` starts a script in a `scripts`
    directory that has a TypeScript twin, else None. `argv[index]` is the
    `.py` path; everything before it is the interpreter and its options."""
    if not argv:
        return None
    if argv[0].endswith(".py"):
        index = 0
    elif is_python(argv[0]):
        index = script_index(argv)
        if index is None:
            return None
    else:
        return None
    script = argv[index]
    if not script.endswith(".py"):
        return None
    full = script if os.path.isabs(script) else os.path.join(
        cwd or os.getcwd(), script)
    name = os.path.basename(full)[:-3]
    if name.startswith("_"):
        return None
    if os.path.basename(os.path.dirname(os.path.abspath(full))) != "scripts":
        return None
    if not os.path.isfile(full[:-3] + ".ts"):
        return None
    return index, name, script[:-3] + ".ts"


def bunfig_for(ts_path, cwd=None, name="bunfig.toml", own=OWN_BUNFIG):
    """The plugin's own bunfig.toml (or `name`) for a TS start: the one a
    level above the scripts directory, else evalup's."""
    full = ts_path if os.path.isabs(ts_path) else os.path.join(
        cwd or os.getcwd(), ts_path)
    beside = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(full))), name)
    return beside if os.path.isfile(beside) else own


def bun_argv(argv, index, ts_path, cwd=None):
    """The one way a plugin script is started (the handoff doc, "How a
    script is started"). Bun reads bunfig.toml from its working directory
    otherwise, which is the user's project: a `preload` there runs inside
    the script. `--config=` needs its `=`: `--config <path>` runs nothing
    and exits 0. It reads ./tsconfig.json too, whose `paths` can name a
    file to run in the script's place: hence `--tsconfig-override=`."""
    tsconfig = bunfig_for(ts_path, cwd, "tsconfig.json", OWN_TSCONFIG)
    return [_state["bun"], "--no-install", "--no-env-file",
            "--config=" + bunfig_for(ts_path, cwd),
            "--tsconfig-override=" + tsconfig, ts_path,
            *argv[index + 1:]]


def origin():
    """The test file this start belongs to: handed down by the parent, or
    the nearest `test*.py` frame on this thread's stack."""
    handed = os.environ.get("EVALUP_ORACLE_ORIGIN") or _state.get("origin")
    if handed:
        return handed
    frame = sys._getframe(1)
    while frame is not None:
        name = os.path.basename(frame.f_code.co_filename)
        if name.startswith("test") and name.endswith(".py"):
            return name
        frame = frame.f_back
    return "?"


def log(record):
    path = os.environ.get("EVALUP_ORACLE_LOG") or _state.get("log")
    if not path:
        return
    line = (json.dumps(record, sort_keys=True) + "\n").encode("utf-8")
    # One write on an O_APPEND descriptor: lines from parallel processes do
    # not interleave.
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, line)
    finally:
        os.close(fd)


def child_env(env, where):
    """The child's environment with the hook handed down. `env` is what the
    caller passed (None means inherit). A test that clears os.environ, or a
    runner that builds a small environment for a scorer, would otherwise
    drop the hook one level down."""
    out = dict(os.environ if env is None else env)
    for key in HANDED_DOWN:
        value = _state["handed"].get(key)
        if value and not out.get(key):
            out[key] = value
    if not out.get("EVALUP_ORACLE_ORIGIN"):
        out["EVALUP_ORACLE_ORIGIN"] = where
    parts = [p for p in out.get("PYTHONPATH", "").split(os.pathsep) if p]
    if HERE not in parts:
        out["PYTHONPATH"] = os.pathsep.join([HERE, *parts])
    return out


def rewrite(argv, cwd, env, via, stdin_given):
    """(argv, env, replaced) for one process start, or None to leave it
    alone. `replaced` is True when the program itself changed, so the caller
    must change `executable` or the exec path with it. `stdin_given`: True
    when the caller passed a stdin, False when the child inherits the
    caller's, None when this process is about to be replaced (exec)."""
    try:
        argv = [os.fsdecode(a) for a in argv]
    except TypeError:
        return None
    if not argv:
        return None
    found = find_script(argv, cwd)
    pythonish = is_python(argv[0]) or has_python_shebang(argv[0])
    if found is None:
        if pythonish:
            return argv, child_env(env, origin()), False
        return None
    index, name, ts_path = found
    where = origin()
    record = {"script": name, "origin": where, "via": via, "pid": os.getpid()}
    if _state["mode"] == "ts":
        only = _state["ts_only"]
        if only is not None and name not in only:
            return argv, child_env(env, where), False
        log(dict(record, event="rewrite", mode="ts"))
        return bun_argv(argv, index, ts_path, cwd), child_env(env, where), True
    if name not in _state["dual_only"]:
        return argv, child_env(env, where), False
    python = argv[:index] if index else [sys.executable]
    wrapped = [sys.executable, os.path.abspath(__file__), "dual",
               "--stdin=" + {True: "given", False: "inherit",
                             None: "auto"}[stdin_given],
               "--python-len=" + str(len(python)), "--",
               *python, *argv[index:]]
    return wrapped, child_env(env, where), True


def install():
    if _state:
        return
    mode = os.environ.get("EVALUP_IMPL", "")
    if mode not in MODES:
        sys.exit(f"evalup oracle: EVALUP_IMPL must be one of {MODES}, "
                 f"got {mode!r}")
    bun = os.environ.get("EVALUP_BUN") or shutil.which("bun")
    if not bun:
        sys.exit("evalup oracle: EVALUP_IMPL is set but no `bun` is on PATH "
                 "(set EVALUP_BUN, or unset EVALUP_IMPL)")
    only = os.environ.get("EVALUP_TS_ONLY")
    dual = os.environ.get("EVALUP_DUAL_ONLY")
    _state.update(
        mode=mode, bun=bun,
        ts_only=names_from(only) if only else None,
        dual_only=names_from(dual) if dual else set(DUAL_DEFAULT),
        log=os.environ.get("EVALUP_ORACLE_LOG"),
        origin=os.environ.get("EVALUP_ORACLE_ORIGIN"),
        handed={k: os.environ.get(k) for k in HANDED_DOWN})
    _state["handed"]["EVALUP_BUN"] = bun

    original = subprocess.Popen

    class Popen(original):
        _evalup_original = original

        def __init__(self, args, *rest, **kwargs):
            # Popen(args, bufsize, executable, stdin, ...): past `args`
            # everything in this repo is passed by keyword, and a positional
            # start is left alone rather than guessed at.
            plan = None
            if not rest and not kwargs.get("shell") and not isinstance(
                    args, (str, bytes)) and hasattr(args, "__iter__"):
                plan = rewrite(list(args), kwargs.get("cwd"),
                               kwargs.get("env"), "Popen",
                               kwargs.get("stdin") is not None)
            if plan is not None:
                args, kwargs["env"], replaced = plan
                if replaced and kwargs.get("executable") is not None:
                    kwargs["executable"] = args[0]
            super().__init__(args, *rest, **kwargs)

    Popen.__name__ = Popen.__qualname__ = "Popen"
    subprocess.Popen = Popen

    execve = os.execve

    def oracle_execve(path, argv, env):
        plan = rewrite(list(argv), None, env, "exec", None)
        if plan is not None:
            argv, env, replaced = plan
            if replaced:
                path = argv[0]
        return execve(path, argv, env)

    def oracle_execv(path, argv):
        # os.execvp and os.execl* reach here or execve through the os
        # module's globals, so two patches cover the family.
        return oracle_execve(path, argv, os.environ)

    os.execv, os.execve = oracle_execv, oracle_execve


# ---------------------------------------------------------------- dual mode

USAGE_ERROR = re.compile(rb"^(\S+?)\.(?:py|ts)((?: [\w-]+)?: error: )", re.MULTILINE)


def normalise_stderr(data, returncode):
    """stderr with the allowed divergences removed (the handoff doc's list,
    from Decision 3). Only what is listed there is dropped:

    - `--help` text and the `usage:` block argparse prints before an
      error: the block is dropped, the `error:` line is kept;
    - the program name in that line, `x.py: error:` against `x.ts: error:`,
      a subcommand's too (`x.py diff: error:`).

    OS and library error strings are on the list too, but none has a
    pattern here yet: add one with the port that first meets it, naming the
    string, so the differ never learns to ignore a class of message."""
    if returncode == 2 and data.lstrip().startswith(b"usage:"):
        match = USAGE_ERROR.search(data)
        if match:
            data = data[match.start():]
    return USAGE_ERROR.sub(rb"\1\2", data)


def first_difference(a, b):
    limit = min(len(a), len(b))
    for i in range(limit):
        if a[i] != b[i]:
            return i
    return limit


def describe(label, py, ts):
    at = first_difference(py, ts)
    lo = max(0, at - 60)
    return (f"  {label} differs at byte {at} "
            f"(python {len(py)} bytes, ts {len(ts)} bytes)\n"
            f"    python: {py[lo:at + 120]!r}\n"
            f"    ts:     {ts[lo:at + 120]!r}\n")


RUN_ID_STAMP = re.compile(rb"(?<=-)\d{8}T\d{6}Z")
# make_plan's default run id is `<mode>-<UTC now>`; no other CLI makes one.
CLOCK_STAMPED = {"make_plan": "--run-id"}


def utc_stamp(seconds):
    return datetime.datetime.fromtimestamp(
        int(seconds), datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ").encode()


def same_but_clock(py, ts, window):
    """True when two stdouts differ only in run-id stamps, and every stamp
    that differs is, on both sides, a second inside `window` (the UTC wall
    clock from just before the TypeScript run started to just after the
    Python run ended). The TypeScript side runs first, so the two can land
    in different seconds; a stamp outside that window, or any other byte,
    is still a mismatch. The caller limits this to CLOCK_STAMPED starts."""
    py_stamps, ts_stamps = RUN_ID_STAMP.findall(py), RUN_ID_STAMP.findall(ts)
    if not py_stamps or len(py_stamps) != len(ts_stamps):
        return False
    if RUN_ID_STAMP.sub(b"S", py) != RUN_ID_STAMP.sub(b"S", ts):
        return False
    lo, hi = utc_stamp(window[0]), utc_stamp(window[1])
    for p, t in zip(py_stamps, ts_stamps):
        if p != t and not (lo <= t <= p <= hi):
            return False
    return True


def compare(args, py, ts, clock_window=None):
    """The mismatches between two (returncode, stdout, stderr) results."""
    out = []
    if py[0] != ts[0]:
        out.append(f"  exit code: python {py[0]}, ts {ts[0]}\n")
    if any(a in ("-h", "--help") for a in args):
        # --help text is an allowed divergence; its exit code is not.
        return out
    if py[1] != ts[1] and not (
            clock_window is not None
            and same_but_clock(py[1], ts[1], clock_window)):
        out.append(describe("stdout", py[1], ts[1]))
    py_err, ts_err = (normalise_stderr(r[2], r[0]) for r in (py, ts))
    if py_err != ts_err:
        out.append(describe("stderr (normalised)", py_err, ts_err))
    return out


def dual_main(argv):
    """`dual --stdin=given|inherit|auto --python-len=N -- <python...> x.py args`:
    run x.ts, then x.py, compare, and answer as x.py did."""
    stdin_mode = argv[0].split("=", 1)[1]
    python_len = int(argv[1].split("=", 1)[1])
    command = argv[3:]
    python, script, args = (command[:python_len], command[python_len],
                            command[python_len + 1:])
    # The hook is loaded in this process too; starting the two sides
    # through it would wrap them again.
    popen = getattr(subprocess.Popen, "_evalup_original", subprocess.Popen)
    _state.setdefault("bun", os.environ.get("EVALUP_BUN")
                      or shutil.which("bun") or "bun")
    # An inherited stdin is the test runner's own: neither side may read it.
    # After an exec (bin/evalup) nobody knows whose it is, so it is read
    # only when it is a file, or a pipe or socket that has data or EOF
    # within AUTO_STDIN_WAIT_S -- what a caller's `input=` gives at once.
    # A pipe that stays silent (a harness's open stdin) is left alone
    # rather than waited on forever; one that sends data and then never
    # closes still blocks (handoff doc §7).
    if stdin_mode == "auto":
        kind = os.fstat(0).st_mode
        if stat.S_ISREG(kind):
            stdin_mode = "given"
        elif stat.S_ISFIFO(kind) or stat.S_ISSOCK(kind):
            ready, _, _ = select.select([0], [], [], AUTO_STDIN_WAIT_S)
            stdin_mode = "given" if ready else "inherit"
        else:
            stdin_mode = "inherit"
    data = sys.stdin.buffer.read() if stdin_mode == "given" else b""

    def run(cmd):
        proc = popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.PIPE)
        out, err = proc.communicate(data)
        return proc.returncode, out, err

    ts_path = script[:-3] + ".ts"
    started = time.time()
    ts = run(bun_argv([script, *args], 0, ts_path))
    py = run([*python, script, *args])
    ended = time.time()
    name = os.path.basename(script)[:-3]
    flag = CLOCK_STAMPED.get(name)
    clock_window = None
    if flag is not None and not any(
            a == flag or a.startswith(flag + "=") for a in args):
        clock_window = (started, ended + 1)
    record = {"script": name, "pid": os.getpid(), "mode": "dual",
              "origin": os.environ.get("EVALUP_ORACLE_ORIGIN") or "?",
              "via": "dual"}
    problems = compare(args, py, ts, clock_window)
    if problems:
        report = (f"EVALUP ORACLE MISMATCH: {name} {' '.join(args)}\n"
                  + "".join(problems))
        log(dict(record, event="dual-mismatch", argv=args, detail=report))
        sys.stderr.write(report)
        return MISMATCH_EXIT
    log(dict(record, event="dual-ok"))
    sys.stdout.buffer.write(py[1])
    sys.stdout.buffer.flush()
    sys.stderr.buffer.write(py[2])
    sys.stderr.buffer.flush()
    if py[0] < 0:
        signal.signal(-py[0], signal.SIG_DFL)
        os.kill(os.getpid(), -py[0])
    return py[0]


# ------------------------------------------------------------------- report

def report_main(argv):
    if not argv:
        sys.stderr.write("usage: evalup_ts_oracle.py report LOG "
                         "[--require TEST_FILE]...\n")
        return 2
    path, required, rest = argv[0], [], argv[1:]
    while rest:
        if rest[0] != "--require" or len(rest) < 2:
            sys.stderr.write(f"report: unexpected argument {rest[0]!r}\n")
            return 2
        required.append(os.path.basename(rest[1]))
        rest = rest[2:]
    try:
        with open(path, encoding="utf-8") as fh:
            records = [json.loads(line) for line in fh if line.strip()]
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"report: cannot read {path}: {exc}\n")
        return 2
    by_origin, by_script, mismatches = {}, {}, []
    for rec in records:
        event = rec.get("event")
        if event == "dual-mismatch":
            mismatches.append(rec)
        for table, key in ((by_origin, rec.get("origin", "?")),
                           (by_script, rec.get("script", "?"))):
            row = table.setdefault(key, {})
            row[event] = row.get(event, 0) + 1
    for title, table in (("per test file", by_origin),
                         ("per script", by_script)):
        print(f"{title}:")
        for key in sorted(table):
            counts = ", ".join(f"{n} {e}" for e, n in sorted(
                table[key].items()))
            print(f"  {key}: {counts}")
    missing = [name for name in required if not by_origin.get(name)]
    for name in missing:
        print(f"NO REWRITE: {name} started no TypeScript CLI")
    for rec in mismatches:
        print(rec.get("detail", "").rstrip())
    print(f"{len(records)} records, {len(mismatches)} mismatches, "
          f"{len(missing)} required test files without a rewrite")
    return 1 if mismatches or missing else 0


def main(argv):
    if argv and argv[0] == "dual":
        return dual_main(argv[1:])
    if argv and argv[0] == "report":
        return report_main(argv[1:])
    sys.stderr.write(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

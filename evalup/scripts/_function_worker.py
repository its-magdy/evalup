#!/usr/bin/env python3
"""invocation.mode: function's worker: the user's Python callable, run for run_cases.ts.

The TypeScript runner cannot import a Python module, so function mode keeps
Python for this one job (docs/ts-port-handoff.md SS10). The runner starts this
script once, at pre-flight, and it does what run_cases.py's load_entrypoint
and send_function did in-process:

  - load_entrypoint: sys.path gets the app root, the module is imported and
    the attribute checked callable. Any failure is reported with run_cases.py's
    exact pre-flight message, so it stays exit 3.
  - send_function: one call per case, timed with time.time() around the call
    alone. An exception is `connection` "<Type>: <message>", a str becomes
    {"text": ...}, anything but a dict is `transport`, and int(status) is
    taken here -- every Python-side conversion happens in Python.

The channel is private: requests arrive on fd 3 and replies leave on fd 4,
one JSON object per line. Fd 0, 1 and 2 are the runner's own, so whatever the
callable reads or prints goes where it went when it ran inside the runner;
stdout and stderr are flushed before each reply, so the callable's output
lands before anything the runner writes after the call. Under --probe the
runner asks for sys.stdout = sys.stderr, as run_cases.py's
contextlib.redirect_stdout(sys.stderr) did.

The result dict was used in memory by the Python runner. It crosses here as
JSON (json.dumps, ensure_ascii=False), with three things computed in Python
so the runner never has to guess at a Python value:
  key    -- run_cases.body_key(result) (json.dumps sort_keys, default=repr,
            else repr), which repeated_5xx compares;
  error  -- the TypeError/ValueError json.dumps raises on a result it cannot
            write, first for the answer (result["text"]) and then for the
            whole dict, in the order run_cases.py met them; the runner raises
            it as the Python runner did (exit 1);
  body   -- json.dumps(result) when it can be written, else null;
  printable -- for such a result, json.dumps(result, default=str): what
            --probe prints (probe_print's default=str), else null.
SystemExit from the import or the call is reported as {"exit": code}, so the
runner exits as the Python runner did. Stdlib only, Python 3.9 compatible.
This is the one .py that survives the cutover (stage 5).
"""
import contextlib
import importlib
import json
import os
import sys
import time

REQUESTS_FD = 3
REPLIES_FD = 4


def body_key(body):
    """run_cases.body_key, verbatim."""
    try:
        return json.dumps(body, sort_keys=True, ensure_ascii=False,
                          default=repr)
    except (TypeError, ValueError):
        return repr(body)


def dump_error(result):
    """The first error run_cases.py would meet writing this result: its
    answer (response_record dumps a non-str `text`), then the dict itself
    (response.json), as [where, type name, message]. None when both can be
    written."""
    answer = result.get("text") if "text" in result else None
    if answer is not None and not isinstance(answer, str):
        try:
            json.dumps(answer, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            return ["answer", type(exc).__name__, str(exc)]
    try:
        json.dumps(result, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        return ["body", type(exc).__name__, str(exc)]
    return None


def printable(result):
    """--probe's view of a body json.dumps cannot write: probe_print dumps it
    with default=str. None when even that fails (probe_print's own except)."""
    try:
        return json.dumps(result, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return None


def flush():
    for stream in (sys.stdout, sys.stderr):
        with contextlib.suppress(OSError, ValueError, AttributeError):
            stream.flush()


def load(hello):
    """load_entrypoint's work after its spec check (done by the runner)."""
    spec = hello["entrypoint"]
    app_root = hello["app_root"]
    module_name, _, attribute = spec.partition(":")
    if app_root and os.path.isdir(app_root) and app_root not in sys.path:
        sys.path.insert(0, app_root)
    try:
        module = importlib.import_module(module_name)
    except Exception as exc:  # noqa: BLE001 - any import failure is pre-flight
        return None, {"preflight": f"cannot import entrypoint module "
                                   f"{module_name!r}: "
                                   f"{type(exc).__name__}: {exc}"}
    target = getattr(module, attribute, None)
    if not callable(target):
        return None, {"preflight": f"entrypoint {spec!r} is not callable"}
    return target, {"ready": True}


def call(target, request_body):
    """send_function's work: one reply object."""
    started = time.time()
    try:
        result = target(request_body)
    except Exception as exc:  # noqa: BLE001 - the app raising IS an infra event
        return {"transport": ["connection", f"{type(exc).__name__}: {exc}"]}
    latency = round(time.time() - started, 3)
    if isinstance(result, str):
        result = {"text": result}
    if not isinstance(result, dict):
        return {"transport": [
            "transport",
            f"entrypoint returned {type(result).__name__}, expected str "
            "or dict"]}
    try:
        status = int(result.get("status", 200))
    except Exception as exc:  # noqa: BLE001 - raised in the runner, as before
        return {"raise": [type(exc).__name__, str(exc)]}
    error = dump_error(result)
    return {"status": status, "latency_s": latency,
            "body": None if error else json.dumps(result, ensure_ascii=False),
            "printable": printable(result) if error else None,
            "key": body_key(result), "error": error}


def main():
    requests = os.fdopen(REQUESTS_FD, "rb", buffering=0)
    replies = os.fdopen(REPLIES_FD, "wb", buffering=0)

    def reply(obj):
        flush()
        replies.write((json.dumps(obj) + "\n").encode("utf-8"))

    line = requests.readline()
    if not line:
        return 0
    hello = json.loads(line)
    if hello.get("stdout_to_stderr"):
        # --probe: run_cases.py ran the import and the call under
        # contextlib.redirect_stdout(sys.stderr), so stdout stays the one
        # JSON report.
        sys.stdout = sys.stderr
    try:
        target, answer = load(hello)
    except SystemExit as exc:
        reply({"exit": exc.code if isinstance(exc.code, (int, type(None)))
               else str(exc.code)})
        return 0
    reply(answer)
    if target is None:
        return 0
    while True:
        line = requests.readline()
        if not line:
            return 0
        body = json.loads(line)["body"]
        try:
            answer = call(target, body)
        except SystemExit as exc:
            reply({"exit": exc.code
                   if isinstance(exc.code, (int, type(None)))
                   else str(exc.code)})
            return 0
        reply(answer)


if __name__ == "__main__":
    sys.exit(main())

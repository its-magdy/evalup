#!/usr/bin/env python3
"""invocation.mode: function's worker: the user's Python callable, run for run_cases.ts.

The TypeScript runner cannot import a Python module, so function mode keeps
Python for this one job (docs/ts-port-handoff.md SS10). The runner starts this
script once, at pre-flight, and it does what run_cases.py's load_entrypoint
and send_function did in-process:

  - load_entrypoint: sys.argv becomes the runner's own, sys.path gets the app
    root, the module is imported and the attribute checked callable. Any
    failure is reported with run_cases.py's exact pre-flight message, so it
    stays exit 3.
  - send_function: one call per case, timed with time.time() around the call
    alone. An exception is `connection` "<Type>: <message>", a str becomes
    {"text": ...}, anything but a dict is `transport`, and int(status) is
    taken here -- every Python-side conversion happens in Python.

THE CHANNEL is private: requests arrive on fd 3 and replies leave on fd 4, one
JSON object per line; the worker moves both to high, close-on-exec fds at
once, so the callable's own fd 3 and 4 are as unopened as they were in the
runner. Fd 0, 1 and 2 are the runner's own, buffered as they were in the
runner's process: the callable's prints land when Python would have flushed
them (the runner ends the worker before it writes its own stdout). Under
--probe the runner asks for sys.stdout = sys.stderr, as run_cases.py's
contextlib.redirect_stdout(sys.stderr) did.

THE RESULT keeps Python's types across the wire (the "typed encoding"): plain
JSON for None, bool, int, float, str, list and str-keyed dicts; a marked
object {"$evalup": "tuple" | "dict" | "object", ...} for a tuple, a dict with
a key that is not a str (each key kept as its type), and any other object
(its type name, repr(), str() and bool(), or the exception each raised). So
every isinstance check the runner makes (dotted_get, response_tool_calls,
route/result/session/trace-id/clarify, the writes) sees what in-process Python
saw, and json.dumps fails where Python's did. Also computed here, in Python:
body_key(result) (repeated_5xx's comparison), or the exception it raised.

A BaseException that is not an Exception (KeyboardInterrupt, SystemExit, a
custom one) from the import or the call is reported, and the runner ends as
Python's runner ended: its exit code, SIGINT for KeyboardInterrupt, or 1 with
the traceback. A worker that dies (os._exit, a signal) ends the runner with
the same status. Stdlib only, Python 3.9 compatible. This is the one .py that
survives the cutover (stage 5).
"""
import fcntl
import importlib
import json
import os
import sys
import time
import traceback

REQUESTS_FD = 3
REPLIES_FD = 4
MARK = "$evalup"
# The runner parses the wire with a bounded recursion; a result nested deeper
# than this has the rest replaced by a placeholder (see to_wire).
MAX_WIRE_DEPTH = 8000
TUPLE_OPEN = '{"' + MARK + '": "tuple", "items": '
DICT_OPEN = '{"' + MARK + '": "dict", "items": ['
DEEP_MARK = '{"' + MARK + '": "deep"}'


def body_key(body):
    """run_cases.body_key, verbatim."""
    try:
        return json.dumps(body, sort_keys=True, ensure_ascii=False,
                          default=repr)
    except (TypeError, ValueError):
        return repr(body)


def attempt(fn, *args):
    """{"value": fn(*args)} or {"error": [type name, message]}."""
    try:
        return {"value": fn(*args)}
    except Exception as exc:  # noqa: BLE001 - raised later, where Python would
        return {"error": [type(exc).__name__, str(exc)]}


def opaque(x):
    out = {MARK: "object", "type": type(x).__name__}
    for name, fn in (("repr", repr), ("str", str), ("bool", bool)):
        out[name] = attempt(fn, x)
    return out


def scalar(x):
    return x is None or isinstance(x, (bool, int, float, str))


def to_wire(x):
    """The typed wire text of `x`, built without recursion."""
    out = []
    stack = [("v", x, 1)]
    while stack:
        entry = stack.pop()
        if entry[0] == "t":
            out.append(entry[1])
            continue
        kind, value, depth = entry
        if depth > MAX_WIRE_DEPTH:
            # Past what the runner parses: a placeholder. Nothing reads that
            # deep, and json.dumps fails long before it (~990 levels), as
            # Python's write of the whole result did.
            out.append(DEEP_MARK)
            continue
        if kind == "k" and not scalar(value) and not isinstance(value, tuple):
            out.append(json.dumps(opaque(value)))
        elif scalar(value):
            out.append(json.dumps(value))
        elif isinstance(value, list):
            push_seq(stack, out, value, depth)
        elif isinstance(value, tuple):
            out.append(TUPLE_OPEN)
            stack.append(("t", "}"))
            push_seq(stack, out, value, depth + 1, kind)
        elif isinstance(value, dict):
            pairs = list(value.items())
            if MARK not in value and all(isinstance(k, str) for k, _ in pairs):
                out.append("{")
                stack.append(("t", "}"))
                for i in range(len(pairs) - 1, -1, -1):
                    stack.append(("v", pairs[i][1], depth + 1))
                    stack.append(("t", json.dumps(pairs[i][0]) + ": "))
                    if i:
                        stack.append(("t", ", "))
            else:
                out.append(DICT_OPEN)
                stack.append(("t", "]}"))
                for i in range(len(pairs) - 1, -1, -1):
                    stack.append(("t", "]"))
                    stack.append(("v", pairs[i][1], depth + 2))
                    stack.append(("t", ", "))
                    stack.append(("k", pairs[i][0], depth + 2))
                    stack.append(("t", "["))
                    if i:
                        stack.append(("t", ", "))
        else:
            out.append(json.dumps(opaque(value)))
    return "".join(out)


def push_seq(stack, out, seq, depth, kind="v"):
    out.append("[")
    stack.append(("t", "]"))
    items = list(seq)
    for i in range(len(items) - 1, -1, -1):
        # A tuple key's items are keys too: hashable, each kept as its type.
        stack.append(("k" if kind == "k" else "v", items[i], depth + 1))
        if i:
            stack.append(("t", ", "))


def base_exception(exc):
    """A BaseException the runner re-raises as Python's runner died of it."""
    return {"base": {
        "last": "".join(
            traceback.format_exception_only(type(exc), exc)).rstrip("\n"),
        "traceback": "".join(traceback.format_exception(
            type(exc), exc, exc.__traceback__)),
        "interrupt": isinstance(exc, KeyboardInterrupt)}}


def exit_reply(exc):
    code = exc.code
    if code is None or isinstance(code, (bool, int)):
        return {"exit": code}
    return {"exit": str(code)}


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
    body = attempt(to_wire, result)
    # body_key runs user code (default=repr), so only where run_cases.py
    # ran it: a 5xx it may retry.
    key = attempt(body_key, result) if 500 <= status < 600 else None
    return {"result": {"status": status, "latency_s": latency, "body": body,
                       "key": key}}


def high_fd(fd):
    """`fd` moved past the callable's reach: duplicated close-on-exec at
    100 or above, the original closed."""
    cmd = getattr(fcntl, "F_DUPFD_CLOEXEC", fcntl.F_DUPFD)
    moved = fcntl.fcntl(fd, cmd, 100)
    os.set_inheritable(moved, False)
    os.close(fd)
    return moved


def main():
    requests = os.fdopen(high_fd(REQUESTS_FD), "rb", buffering=0)
    replies = os.fdopen(high_fd(REPLIES_FD), "wb", buffering=0)

    def reply(obj):
        replies.write((json.dumps(obj) + "\n").encode("utf-8"))

    line = requests.readline()
    if not line:
        return 0
    hello = json.loads(line)
    sys.argv = list(hello["argv"])
    if hello.get("stdout_to_stderr"):
        sys.stdout = sys.stderr
    try:
        target, answer = load(hello)
    except SystemExit as exc:
        reply(exit_reply(exc))
        return 0
    except BaseException as exc:  # noqa: BLE001 - re-raised by the runner
        reply(base_exception(exc))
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
            reply(exit_reply(exc))
            return 0
        except BaseException as exc:  # noqa: BLE001 - re-raised by the runner
            reply(base_exception(exc))
            return 0
        reply(answer)


if __name__ == "__main__":
    sys.exit(main())

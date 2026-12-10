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
--probe the import and each call run under contextlib.redirect_stdout(
sys.stderr), as run_cases.py's pre-flight and invoke_once did.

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
the same status.

SIGINT (Ctrl-C) is raised as KeyboardInterrupt only where Python's one
process raised it in the app: in app code (the import, a call, a repr, str
or bool) and in the interpreter's shutdown (the app's threads, its atexit
handlers: "Exception ignored", the runner's code kept). This process runs in
a session of its own, so a Ctrl-C at the terminal reaches only the runner,
which forwards each SIGINT it gets while either runs, one for one;
elsewhere the runner raises it -- told by a line of its own,
{"interrupt": true}, when one reached this process outside app code (the
line it was writing is finished first, whole). The handler's own frame is
left out of the traceback, as Python's C handler has none.

Stdlib only, Python 3.9 compatible. This is the one .py that survives the
cutover (stage 5).
"""
import contextlib
import fcntl
import importlib
import json
import os
import signal
import sys
import time
import traceback

REQUESTS_FD = 3
REPLIES_FD = 4
MARK = "$evalup"
# The worker's exit status when it ends as it should: its main returns this
# and the interpreter shuts down (the app's threads, its atexit handlers) and
# exits with it. Any other status -- os._exit(n) in an atexit handler or a
# thread, even os._exit(0), a signal, 120 for a stdout it could not flush --
# is the app's, and the runner ends with it, as Python's one process did. A
# status, unlike a message, is out of the app's reach (atexit._clear(),
# os.closerange()); an app that itself calls os._exit(201) is read as clean.
CLEAN_EXIT = 201
# The runner parses the wire with a bounded recursion; a result nested deeper
# than this has the rest replaced by a placeholder (see to_wire).
MAX_WIRE_DEPTH = 8000
DEEP_MARK = '{"' + MARK + '": "deep"}'
# str() of an int this large raises ValueError (sys.int_info's 4300 digits);
# hex() does not, so such an int crosses as hex.
BIG_INT = 10 ** 4300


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


# The objects JSON has no form for, by the id the runner asks about them by:
# repr(), str() and bool() run only when the runner needs one, as in-process
# code ran them. Cleared when the runner says a case is done.
OBJECTS = {}
NEXT_ID = [0]
PROBE = [False]
# converse: pre-flight, every call and every repr()/str()/bool() asked for
# ran under contextlib.redirect_stdout(sys.stderr) (its send_turn holds the
# whole exchange), with no --probe body check. atexit is not redirected.
REDIRECT = [False]


def new_id():
    NEXT_ID[0] += 1
    return NEXT_ID[0]


def scalar(x):
    return x is None or isinstance(x, (bool, int, float, str))


def ref_counts(root):
    """How many references reach each container or object, by id(): one
    reached twice (shared, or on a cycle) is sent once and referred back
    to."""
    counts = {}
    stack = [root]
    while stack:
        x = stack.pop()
        if scalar(x):
            continue
        i = id(x)
        if i in counts:
            counts[i] += 1
            continue
        counts[i] = 1
        if isinstance(x, (list, tuple)):
            stack.extend(x)
        elif isinstance(x, dict):
            for k, v in x.items():
                stack.append(k)
                stack.append(v)
    return counts


def to_wire(x):
    """The typed wire text of `x`, built without recursion: plain JSON where
    JSON keeps Python's type, a marked object where it does not (a tuple, a
    dict with a key that is not a str, an int past str()'s 4300 digits,
    another object by id), and an object reached twice sent once, then
    referred back to, so a shared or cyclic result keeps its shape."""
    counts = ref_counts(x)
    sent = {}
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
        if isinstance(value, int) and not isinstance(value, bool) \
                and abs(value) >= BIG_INT:
            out.append(json.dumps({MARK: "int", "hex": hex(value)}))
            continue
        if scalar(value):
            out.append(json.dumps(value))
            continue
        vid = id(value)
        if vid in sent:
            out.append(json.dumps({MARK: "ref", "id": sent[vid]}))
            continue
        shared = counts.get(vid, 1) > 1
        ident = ""
        if shared:
            sent[vid] = new_id()
            ident = ', "id": ' + str(sent[vid])
        if isinstance(value, list) and not shared:
            push_seq(stack, out, value, depth, kind)
        elif isinstance(value, (list, tuple)):
            tag = "tuple" if isinstance(value, tuple) else "list"
            out.append('{"' + MARK + '": "' + tag + '"' + ident + ', "items": ')
            stack.append(("t", "}"))
            push_seq(stack, out, value, depth + 1, kind)
        elif isinstance(value, dict):
            pairs = list(value.items())
            plain = not shared and MARK not in value \
                and all(isinstance(k, str) for k, _ in pairs)
            if plain:
                out.append("{")
                stack.append(("t", "}"))
            else:
                out.append('{"' + MARK + '": "dict"' + ident + ', "items": [')
                stack.append(("t", "]}"))
            for i in range(len(pairs) - 1, -1, -1):
                k, v = pairs[i]
                if plain:
                    stack.append(("v", v, depth + 1))
                    stack.append(("t", json.dumps(k) + ": "))
                else:
                    stack.append(("t", "]"))
                    stack.append(("v", v, depth + 2))
                    stack.append(("t", ", "))
                    stack.append(("v", k, depth + 2))
                    stack.append(("t", "["))
                if i:
                    stack.append(("t", ", "))
        else:
            oid = sent.get(vid) or new_id()
            sent[vid] = oid
            OBJECTS[oid] = value
            out.append(json.dumps({MARK: "object", "type": type(value).__name__,
                                   "id": oid}))
    return "".join(out)


def push_seq(stack, out, seq, depth, kind="v"):
    out.append("[")
    stack.append(("t", "]"))
    items = list(seq)
    for i in range(len(items) - 1, -1, -1):
        stack.append((kind, items[i], depth + 1))
        if i:
            stack.append(("t", ", "))


def op(name, oid):
    """repr(), str() or bool() of a sent object, when the runner needs it:
    the value, or the exception, as call() reports them."""
    fn = {"repr": repr, "str": str, "bool": bool}[name]
    try:
        return {"value": fn(OBJECTS[oid])}
    except Exception as exc:  # noqa: BLE001 - raised in the runner
        return {"raise": [type(exc).__name__, str(exc)]}


def base_exception(exc):
    """A BaseException the runner re-raises as Python's runner died of it."""
    return {"base": {
        "last": "".join(
            traceback.format_exception_only(type(exc), exc)).rstrip("\n"),
        "traceback": "".join(traceback.format_exception(
            type(exc), exc, without_handler(exc.__traceback__))),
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
    # --probe also reads it for a guard's 403/419/422 (guard_refused).
    # converse (REDIRECT) never: its send_turn reaches body_key only after
    # response.json was written, which a body holding an object fails first,
    # so body_key never ran user code there; the runner keys a plain body.
    keyed = not REDIRECT[0] and (
        500 <= status < 600 or (PROBE[0] and status in (403, 419, 422)))
    key = attempt(body_key, result) if keyed else None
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


# Where Python's one process would have raised a KeyboardInterrupt: in app
# code (the import, a call, a repr/str/bool the runner asked for) and in the
# interpreter's shutdown (the app's threads, its atexit handlers). Elsewhere
# the runner's own code was running, and the runner raises it: this process
# tells it so (INTERRUPT), at once, or after the line it is writing.
SIGINT_STATE = {"app": 0, "shutdown": False, "writing": False,
                "pending": False}
REPLIES = [None]
INTERRUPT = {"interrupt": True}


def send(obj):
    """One line to the runner, written whole: a handled signal cuts a raw
    write short, and a line cut short would leave the runner waiting."""
    data = memoryview((json.dumps(obj) + "\n").encode("utf-8"))
    SIGINT_STATE["writing"] = True
    try:
        while data:
            data = data[REPLIES[0].write(data):]
    finally:
        SIGINT_STATE["writing"] = False
    while SIGINT_STATE["pending"]:
        SIGINT_STATE["pending"] = False
        send(INTERRUPT)


def on_sigint(signum, frame):
    """A SIGINT, forwarded by the runner one for one (this process has a
    session of its own): KeyboardInterrupt in app code or in the shutdown --
    each one, as each Ctrl-C was in Python's one process. Anywhere else it
    was the runner's own code that Python interrupted: the runner is told,
    and raises it."""
    if SIGINT_STATE["app"] or SIGINT_STATE["shutdown"]:
        signal.default_int_handler(signum, frame)
    elif SIGINT_STATE["writing"]:
        SIGINT_STATE["pending"] = True
    else:
        send(INTERRUPT)


def without_handler(tb):
    """`tb` without on_sigint's frame, cut in place: Python's runner had the
    C handler (signal.default_int_handler), so its KeyboardInterrupt's
    traceback ends in the frame the signal interrupted."""
    if tb is not None and tb.tb_frame.f_code is on_sigint.__code__:
        return tb.tb_next
    entry = tb
    while entry is not None and entry.tb_next is not None:
        if entry.tb_next.tb_frame.f_code is on_sigint.__code__:
            entry.tb_next = entry.tb_next.tb_next
        else:
            entry = entry.tb_next
    return tb


def unraisable_without_handler(hook):
    """sys.unraisablehook for the interpreter's shutdown: "Exception ignored"
    for a KeyboardInterrupt in an atexit handler or in the wait for the app's
    threads, printed by `hook` (the app's, or Python's) without on_sigint."""
    def unraisable(args):
        without_handler(args.exc_traceback)
        hook(args)
    return unraisable


@contextlib.contextmanager
def app_code():
    SIGINT_STATE["app"] += 1
    try:
        yield
    finally:
        SIGINT_STATE["app"] -= 1


def ending(exc):
    """The reply for a BaseException that ends the runner."""
    if isinstance(exc, SystemExit):
        return exit_reply(exc)
    return base_exception(exc)


def probe_redirect():
    """--probe ran pre-flight (the import) and the call under
    contextlib.redirect_stdout(sys.stderr), so its stdout stays the one JSON
    report; nothing else (a str() the report needs, atexit) is redirected."""
    if PROBE[0] or REDIRECT[0]:
        return contextlib.redirect_stdout(sys.stderr)
    return contextlib.nullcontext()


def op_redirect():
    """The repr()/str()/bool() a result's object is asked for: redirected
    for converse only (--probe asked for them outside its redirect)."""
    if REDIRECT[0]:
        return contextlib.redirect_stdout(sys.stderr)
    return contextlib.nullcontext()


def flush():
    """CPython's flush_io() when the main script returns, before the
    interpreter waits for threads and runs atexit handlers."""
    for stream in (sys.stderr, sys.stdout):
        with contextlib.suppress(Exception):
            stream.flush()


def main():
    requests = os.fdopen(high_fd(REQUESTS_FD), "rb", buffering=0)
    REPLIES[0] = os.fdopen(high_fd(REPLIES_FD), "wb", buffering=0)
    signal.signal(signal.SIGINT, on_sigint)
    reply = send

    # Before any app code: a death after this line is the app's.
    reply({"started": sys.version.split()[0]})
    line = requests.readline()
    if not line:
        return CLEAN_EXIT
    hello = json.loads(line)
    sys.argv = list(hello["argv"])
    PROBE[0] = bool(hello.get("stdout_to_stderr"))
    REDIRECT[0] = bool(hello.get("redirect_stdout"))
    if hello.get("sigint_ignored"):
        # Python's runner started with SIGINT ignored keeps it so.
        signal.signal(signal.SIGINT, signal.SIG_IGN)
    target = None
    try:
        with probe_redirect(), app_code():
            target, answer = load(hello)
    except BaseException as exc:  # noqa: BLE001 - re-raised by the runner
        answer = ending(exc)
    reply(answer)
    # Served until the runner's channel closes: after an ending (a pre-flight
    # failure, SystemExit, another BaseException) only `end` comes.
    while True:
        line = requests.readline()
        if not line:
            # The interpreter's shutdown follows: a SIGINT there is the app's.
            SIGINT_STATE["shutdown"] = True
            sys.unraisablehook = unraisable_without_handler(sys.unraisablehook)
            return CLEAN_EXIT
        message = json.loads(line)
        if message.get("op") == "end":
            # The runner is done: what the app printed is flushed now, ahead
            # of the runner's own stdout (Python's one buffer, flushed when
            # its main script returned); its threads and atexit handlers run
            # after, when this process shuts down.
            flush()
            reply({"flushed": True})
            continue
        try:
            if "body" in message:
                with probe_redirect(), app_code():
                    answer = call(target, message["body"])
            elif message.get("op") == "flush":
                flush()
                answer = {"value": None}
            elif message.get("op") == "release":
                OBJECTS.clear()
                answer = {"value": None}
            else:
                with op_redirect(), app_code():
                    answer = op(message["op"], message["id"])
        except BaseException as exc:  # noqa: BLE001 - re-raised by the runner
            answer = ending(exc)
        reply(answer)


if __name__ == "__main__":
    sys.exit(main())

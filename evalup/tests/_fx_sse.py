"""The AG-UI stream builders and RawApp several test files share (stage 6, lane
0).

Moved here from test_sse.py, unchanged, so that no test_*.py imports another
test_*.py (tests-ts/stage6-ledger.test.ts enforces it). Not a test module.
Deleted by stage 6's lane Z.
"""
import http.server
import json
import threading


def stream(*events, terminate=True):
    """An event-stream body, one `data:` frame per event."""
    text = "".join(f"data: {json.dumps(e)}\n\n" for e in events)
    return text if terminate else text.rstrip("\n")


def text_message(mid, *deltas):
    return ([{"type": "TEXT_MESSAGE_START", "messageId": mid,
              "role": "assistant"}]
            + [{"type": "TEXT_MESSAGE_CONTENT", "messageId": mid,
                "delta": d} for d in deltas]
            + [{"type": "TEXT_MESSAGE_END", "messageId": mid}])


def tool_call(cid, name, *arg_deltas, result=None):
    events = [{"type": "TOOL_CALL_START", "toolCallId": cid,
               "toolCallName": name}]
    events += [{"type": "TOOL_CALL_ARGS", "toolCallId": cid, "delta": d}
               for d in arg_deltas]
    events.append({"type": "TOOL_CALL_END", "toolCallId": cid})
    if result is not None:
        events.append({"type": "TOOL_CALL_RESULT", "messageId": "r-" + cid,
                       "toolCallId": cid, "content": result})
    return events


STARTED = {"type": "RUN_STARTED", "threadId": "t", "runId": "r"}


FINISHED = {"type": "RUN_FINISHED", "threadId": "t", "runId": "r"}


def agent_run(*parts, end=FINISHED):
    events = [STARTED]
    for part in parts:
        events += part
    if end is not None:
        events.append(end)
    return stream(*events)


class _RawHandler(http.server.BaseHTTPRequestHandler):
    def _serve(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        self.server.calls.append(json.loads(raw) if raw else {})
        status, content_type, text = self.server.responder(self.path)
        data = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = _serve
    do_POST = _serve

    def log_message(self, *args):
        pass


class RawApp:
    def __init__(self, responder):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                                      _RawHandler)
        self.server.responder = responder
        self.server.calls = []
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.01},
                                       daemon=True)
        self.thread.start()

    @property
    def base_url(self):
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


EVENT_STREAM = "text/event-stream; charset=utf-8"


INTERRUPT = dict(FINISHED, outcome={"type": "interrupt", "interrupts": []})

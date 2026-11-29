"""traces.source: jaeger -- one trace, by its id, from Jaeger's query service.

The runner never searches Jaeger: it asks for the trace whose id the app's
response declared (adapter hard rule 1), so there is no time window, no
service filter and nothing to pick between. The endpoint is api_v3's HTTP
gateway, `GET <location>/api/v3/traces/<trace id>` (Jaeger v2, and v1 query
services that serve api_v3 on the HTTP port), which answers OTLP/JSON
`resourceSpans` under `result` -- the shape normalize_trace.py reads. GetTrace
is a server-streaming call, so the gateway may send one `{"result": ...}`
object per chunk, newline-delimited; every chunk's spans are kept.

The v1 `/api/traces/<id>` path is not read: Jaeger calls it internal and
its body is Jaeger's own span model, not OTLP. A host without api_v3 keeps
the collector fan-out to `otlp-file` (docs/traces-jaeger.md SS1).

Stdlib only, no CLI (a shared module, like _sse.py).
"""
import http.client
import urllib.error
import urllib.parse
import urllib.request

from _common import BadJSON, loads_strict

TIMEOUT_S = 10
# A trace is read whole on every poll; this bounds what one poll may cost.
MAX_BYTES = 64 * 1024 * 1024


class JaegerError(Exception):
    """The query service could not be read (unreachable, an error status,
    a body that is not the api_v3 shape). Never "no such trace"."""


def location_error(location):
    """Why `location` cannot be a Jaeger query base URL, or None."""
    if not isinstance(location, str) or not location.strip():
        return "is empty"
    try:
        parts = urllib.parse.urlsplit(location)
        if parts.port == 0:           # .port raises on one that is no port
            return "has port 0"
    except ValueError:
        return "is not a valid URL"
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return "is not an http(s) URL (the query service, e.g. http://localhost:16686)"
    if parts.query or parts.fragment:
        return "carries a query or fragment"
    return None


def trace_url(location, trace_id):
    return "{}/api/v3/traces/{}".format(
        location.rstrip("/"), urllib.parse.quote(trace_id, safe=""))


def not_found(error):
    """api_v3's error envelope for "no such trace": HTTP 404, or gRPC
    NOT_FOUND (5) under `grpcCode` (Jaeger v2's GRPCGatewayError) or
    `code`."""
    if not isinstance(error, dict):
        return False
    return error.get("httpCode") == 404 \
        or 5 in (error.get("grpcCode"), error.get("code"))


def parse(text):
    """The resourceSpans of an api_v3 GetTrace body; [] when Jaeger says
    the trace is not there (yet). Raises JaegerError on anything else."""
    try:
        docs = [loads_strict(text)]
    except BadJSON:
        docs = []
        for line in text.splitlines():
            if line.strip():
                try:
                    docs.append(loads_strict(line))
                except BadJSON as exc:
                    raise JaegerError(f"not api_v3 JSON: {exc}") from None
    spans = []
    for doc in docs:
        if not isinstance(doc, dict):
            raise JaegerError("not api_v3 JSON: a chunk is not an object")
        error = doc.get("error")
        if error is not None:
            if not_found(error):
                continue
            raise JaegerError(f"query service error: {str(error)[:300]}")
        result = doc.get("result", doc)
        if not isinstance(result, dict) \
                or not isinstance(result.get("resourceSpans", []), list):
            raise JaegerError("not api_v3 JSON: no resourceSpans list")
        spans.extend(result.get("resourceSpans") or [])
    return spans


def fetch(location, trace_id, timeout=TIMEOUT_S):
    """resourceSpans for `trace_id` ([] if Jaeger has none yet)."""
    request = urllib.request.Request(
        trace_url(location, trace_id), headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            # Only api_v3's own not-found answer is "not there yet". Any
            # other 404 (a host without api_v3, a location on another
            # service) fails now rather than reading as a slow trace.
            try:
                doc = loads_strict(exc.read(MAX_BYTES).decode(
                    "utf-8", errors="replace"))
            except (BadJSON, OSError, http.client.HTTPException):
                doc = None
            if isinstance(doc, dict) and not_found(doc.get("error")):
                return []
            raise JaegerError(
                "HTTP 404 that is not api_v3's not-found answer: no "
                "/api/v3 at this location (a Jaeger without api_v3, or not "
                "the query service)") from None
        raise JaegerError(f"query service answered HTTP {exc.code}") from None
    except (OSError, ValueError, http.client.HTTPException) as exc:
        # HTTPException: not HTTP at all (a gRPC port), or a reply cut short
        # (IncompleteRead) -- a failed read, never a crash.
        raise JaegerError("query service unreachable or not HTTP: "
                          f"{type(exc).__name__}: {exc}") from None
    if len(raw) > MAX_BYTES:
        raise JaegerError(f"trace body over {MAX_BYTES} bytes")
    return parse(raw.decode("utf-8", errors="replace"))


def span_count(resource_spans):
    """Spans in a resourceSpans list; any part that is not the OTLP shape
    counts as nothing (normalize_trace.py reports what it cannot read)."""
    total = 0
    for resource in resource_spans if isinstance(resource_spans, list) else []:
        scopes = resource.get("scopeSpans") if isinstance(resource, dict) \
            else None
        for scope in scopes if isinstance(scopes, list) else []:
            spans = scope.get("spans") if isinstance(scope, dict) else None
            if isinstance(spans, list):
                total += len(spans)
    return total


def traces_data(resource_spans):
    """The case's trace.json: one OTLP TracesData document."""
    return {"resourceSpans": resource_spans}

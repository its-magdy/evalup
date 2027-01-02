# Reading traces from Jaeger

`traces.source: jaeger` reads one trace, by id, from a Jaeger query service
(§2). For a store the runner cannot read (Tempo, or a Jaeger without api_v3),
feed `otlp-file` through a collector (§1). Header-based correlation (§3) is a
proposal, not built. How this came about, and its live check, is in
[design-history/traces-jaeger.md](https://github.com/its-magdy/evalup/blob/main/design-history/traces-jaeger.md).

## 1. Feeding `otlp-file` from any backend — no plugin change

The runner reads one growing file of OTLP/JSON spans (`traces.location`),
and once the case's trace id appears in it, copies that trace's spans into the
case's `trace.json` for `normalize_trace.ts` to read. An app that already
exports OTLP can feed that file through an OpenTelemetry Collector placed in
front of the backend it has:

```yaml
# otel-collector.yaml — one receiver, two exporters
receivers:
  otlp:
    protocols:
      grpc: { endpoint: 0.0.0.0:4327 }   # the app's OTEL_EXPORTER_OTLP_ENDPOINT
      http: { endpoint: 0.0.0.0:4328 }
exporters:
  file:                                  # contrib `fileexporter`
    path: /var/tmp/evalup-spans.jsonl
    format: json                         # one OTLP ExportTraceServiceRequest per line;
                                         # normalize_trace.ts reads that JSON Lines shape
    rotation: { max_megabytes: 100, max_backups: 3 }   # size it above one run:
                                         # a rotation mid-case can drop a repeat's trace
  otlp/jaeger:                           # keep the dashboard you have
    endpoint: localhost:4317             # Jaeger accepts OTLP natively since 1.35
    tls: { insecure: true }
service:
  pipelines:
    traces: { receivers: [otlp], exporters: [file, otlp/jaeger] }
```

Then, in the adapter: `traces.source: otlp-file`, `traces.location: <that
path>`, a **declared** correlation (§3), and an `invocation.health_check` —
pre-flight verifies the trace join on that call, and a queryable source with
an explicit correlation but no health check exits 3 asking for one (runner
contract §4, item 4 "Trace branch"). `discover` records these declarations in
`adapter.yaml`; the user places the collector.

Check what listens on the OTLP port before assuming spans reached Jaeger:
`:4317` can be another tool's (the Aspire dashboard, for one).

## 2. `traces.source: jaeger` — what the runner does

```yaml
traces:
  source: jaeger
  location: http://localhost:16686   # the query service, not the OTLP port
  convention: gen_ai
  correlation: traceparent-echo      # or response-field:<name>; never none
  completeness: { quiescence_ms: 6000, max_wait_s: 30 }  # above the exporter's flush delay
invocation:
  health_check: { method: POST, path: /api/chat, expect_status: [400] }  # any call the app traces; sent with `auth`, no body
```

- **API.** api_v3's HTTP gateway, `GET <location>/api/v3/traces/<trace id>`
  (`scripts/_jaeger.ts`). It answers OTLP/JSON under `result` — `{"result":
  {"resourceSpans": [...]}}` (seen on Jaeger v2.12) — which is what
  `normalize_trace.ts` reads; GetTrace streams, so several newline-delimited
  `{"result": …}` chunks are all kept. api_v3's own not-found envelope
  (`httpCode` 404, or gRPC NOT_FOUND under `grpcCode`) is "not there yet"; any
  other 404 (a host without api_v3, another service at `location`) and any
  other error is a query failure. The v1 `/api/traces` path is not read:
  Jaeger calls it internal and it is not OTLP.
- **Selection.** None. The runner asks for the one trace whose id the
  response declared (adapter hard rule 1): no service filter, no time
  window, nothing to pick between.
- **Pre-flight.** `location` must be an http(s) URL (exit 3). The health
  check's trace is fetched until it appears, up to `max_wait_s`; an
  unreachable query service, no api_v3 or an error answer is exit 3 naming
  it, and a query error while it waits is named in the refusal.
  `--dry-run` queries nothing; the probe reads the probed call's trace
  and shows its span names and attribute keys (`traces.trace`), and
  `untraced_tools_note` when the model asked for a tool and no
  `execute_tool` span is there, and `partly_unread_tools_note` when tool
  spans evalup does not read sit beside ones it does.
- **Per case.** The quiescence wait re-reads every awaited trace (all k
  repeats of a single-turn case at once, #17) and is quiet once each has
  spans and no count has changed for `quiescence_ms`; a trace with no span
  keeps it waiting, up to `max_wait_s`. So one lost trace holds its whole
  case (all k repeats) for `max_wait_s`, and a query service that goes down
  mid-run costs that per case — time, never a verdict. A failed poll is no
  observation: it neither ends nor restarts the quiet window. The case's
  `trace.json` holds that trace alone, as one OTLP document. A trace that
  never arrives, or a final read that fails, is `infra_incomplete` for the
  trace layers (the last query error in its reason). As with `otlp-file`, a
  trace whose span count was still changing at `max_wait_s` never passes a
  case: a fail on the spans that had arrived stands, anything else is
  `infra_incomplete` (#336). Of k repeats only that one; a trace that had
  settled is scored. `verdict.json`'s `trace.unsettled` marks one read
  without a whole quiet window: that one, or one never seen to change under
  a `max_wait_s` not above `quiescence_ms`.
  A span that lands after a quiet window is missed, whatever the window.
- **Extra attributes.** Jaeger may add a `@jaeger@warnings` attribute, which
  nothing reads.

## 3. Correlation

The runner joins a response to a trace only through a declared field, never by
a time window (adapter hard rule 1).

| Option | App change | Runner change |
|---|---|---|
| `traceparent-echo` | ~5-line middleware copying `Activity.Current.Id` to a response header; ASP.NET Core does **not** echo `traceparent` by default. `discover` offers the patch | none: supported |
| `response-field:<name>` | return the trace id in the body | none: supported |
| `request-header:traceparent` (**proposed, not built**: the runner does not know the value) | none | mint a W3C `traceparent` per call, send it, and correlate on the trace id the runner chose. ASP.NET Core adopts an inbound `traceparent` as the request's trace id (the default since .NET 5), so every server span joins on it. Still explicit and per call |

The third row would give an ASP.NET Core app trajectory scoring without
touching its code, from `otlp-file` as well as `jaeger`. It needs an amendment
to hard rule 1 naming it as explicit correlation.

## 4. Without traces

Routing and answer checks still score, a forbidden record id in the answer
fails `authz`, the trace-dependent layers report `unscorable` with the
`blocked_by` reason copied from the capability matrix, and `score_cost.ts`
reports the run as `status: "unpriced"` with the reason.

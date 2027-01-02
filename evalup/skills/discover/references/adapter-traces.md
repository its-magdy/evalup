# A trace store (`adapter.yaml`, `traces:` continued)

Read only when the app exports traces to a store, or the user wants it to. An
app with no store, or whose reply lists its tool calls (`source: response`),
needs none of this.

```yaml
traces:
  source: otlp-file            # a file of OTLP JSON | jaeger: read by trace id (api_v3).
                               # tempo | clickhouse are reserved (exit 3): declare view-only, or
                               # feed otlp-file from a collector (docs/traces-jaeger.md §1)
  location: ${TRACE_URL_OR_PATH}   # jaeger: its query URL, http://localhost:16686
  convention: gen_ai           # | openinference | openllmetry-legacy: declared, never guessed;
                               # only gen_ai is read (hard rule 5)
  correlation: traceparent-echo    # | response-field:<name> | none: no id comes back, so the
                               # whole run is trace-less. Heuristic matching is forbidden
  completeness:
    quiescence_ms: 6000        # default; a trace is read once quiet this long
    max_wait_s: 30             # keep above quiescence_ms; none by then: infra_incomplete
  eval_sampling_override: always_on   # eval runs must not be sampled away
```

- **Declare `invocation.health_check` as a call the app TRACES** (its response
  carries the trace id): pre-flight proves the join with it before any spend.
- **`quiescence_ms`** must exceed every exporter's flush delay (OTel SDKs: 5000).
  500–1000 only if spans are sent at once (a simple span processor), with
  `spans_sent_at_once: true`. Write in findings.md which exporter you found. No
  window rules out a later span, and a forbidden call in it PASSES.
- **Spans needed**: `execute_tool` with `gen_ai.tool.name`, `invoke_agent` with
  `gen_ai.agent.name`, `gen_ai.usage.*` for cost. No `gen_ai.operation.name`, or
  only another convention's tool spans: `infra_incomplete`.
- **`view-only`** scores as trace-less. Record it in findings.md with what
  unlocks it: a queryable exporter, or a trace-id echo.
- **After the probe**, check the span shape. An `untraced_tools_note` or
  `partly_unread_tools_note` (`jaeger`: beside the names in `traces.trace`; else
  the `checks` of `evalup normalize-trace <spans file> --trace-id <id>`) means
  tool calls may be unseen: say so, and offer `execute_tool` spans
  (full-procedure.md step 5; lean mode: under `deferred:`).

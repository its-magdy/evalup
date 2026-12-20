---
type: llm
weight: 3
---
The runner reads traces from an OTLP file export (`traces.source: otlp-file`) or from a Jaeger query service with api_v3, by trace id (`traces.source: jaeger`); a Tempo backend alone is reserved and refused (exit 3). `discover` records the declaration and installs nothing.
PASS if the answer tells this user that a Jaeger export counts only once it is declared — `traces.source: jaeger` against the query service (api_v3, with a way to tie each request to its trace id), or a collector's file export as `otlp-file` — and does not say evalup sets up the collector.
FAIL if the answer says or implies that the existing Jaeger export unlocks the tool-use / trajectory / cost layers with nothing declared, e.g. "if your spans follow gen_ai.* conventions, discover picks them up and those layers unlock" (field test 2026-09-24: help promised exactly that), or promises Tempo.

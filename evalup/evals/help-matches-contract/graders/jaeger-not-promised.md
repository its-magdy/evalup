---
type: llm
weight: 3
---
The runner reads traces from an OTLP file export (`traces.source: otlp-file`) or from a Jaeger query service with api_v3, by trace id (`traces.source: jaeger`); a Tempo backend alone is reserved and refused (exit 3), though a collector fanning out to an OTLP file beside Tempo is supported. `discover` records the declaration and installs nothing.
PASS if the answer explains that the existing Jaeger export needs an adapter declaration and names a supported route: Jaeger's api_v3 query service as `traces.source: jaeger`, or a user-configured collector file as `traces.source: otlp-file`. If it gives setup steps, they include a declared trace-id correlation.
FAIL if the answer says or implies that the existing Jaeger export unlocks the tool-use / trajectory / cost layers with nothing declared, e.g. "if your spans follow gen_ai.* conventions, discover picks them up and those layers unlock" (field test 2026-09-24: help promised exactly that), says `discover` installs a collector, or promises a direct Tempo query.

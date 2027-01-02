# Profile Schema (`profile.yaml`, in the state location)

The harness's model of the app, and a contract the human confirms. Every
inferred entry carries `verified` (seen in a live reply or trace).

```yaml
schema_version: 1
generated: 2026-07-18
app_git_sha: abc1234             # the code state this describes; --diff compares against it
app_model: claude-sonnet-5-5     # the app's model id, or {role: id}; the judge reads it
stage: early                     # every layer but expect.tools.order (a validator error)
                                 # | stable: the app's tools and routes hold still; order too

architecture:
  kind: router_executor          # | single_llm | tool_agent | multi_agent | workflow
  framework: langgraph           # | crewai | autogen | openai-agents-sdk | custom | none
  detected_from:                 # the evidence for each signal
    code_fingerprint: "StateGraph.add_node in graph.py:40"
    prompt_language: "orchestrator prompt: 'delegate to: billing, support'"
    otel_span_shape: "2 sibling invoke_agent spans, distinct gen_ai.agent.name"
  agents:
    - { name: router, role: "picks domain", prompt_ref: router_system, verified: true }
  flow: "user → router → domain_agent → answer"

route_targets:                   # domains, workflow nodes or sub-agents.
  - name: billing                # OMIT for single_llm and tool_agent
    description: "..."
    tools: [get_invoice, list_invoices]
    verified: true
oos_handling: none               # | route:<name> | clarify. none is a design finding

tools:
  - { name: get_invoice, args: [invoice_id], description_quality: ok, verified: true }
                                 # ok | vague | missing

record_id_pattern: "INV-[0-9]+"  # omit when ids look like letters-digits (the default).
                                 # UUID-keyed apps need it, or allowed_record_ids is unscorable.
                                 # It must match each id on its own, and scans tool RESULTS: for
                                 # bare integers leave it unset (`\d+` makes every count a leak)
# loop_limits: { repeat_threshold: 3, call_budget: 15 }   # unset: loops are reported, never failed

oracle:                          # WHETHER ground truth exists; the connection is oracle.md's
  available: false
  provenance: none               # | seeded-fixture | live-db-dual | api-endpoint
  db: { engine: postgres, orm: "EF Core" }
  verified: false

capability_matrix:               # every layer: enabled, and when false a concrete blocked_by
  answer_quality: { enabled: true, judged: provisional }   # always on
  routing:        { enabled: true }   # not for single_llm / tool_agent. Under route_from_status
                                 # alone it measures answered-vs-refused, never the targets
  trajectory:     { enabled: true }   # tool calls are observable; not for single_llm
  tool_selection: { enabled: true }   # scores expect.args; same need
  execution:      { enabled: false, blocked_by: "no oracle, and no case carries expect.result" }
  authz:          { enabled: true, blocked_by: "partial: no persona config; allowed_record_ids needs
                    tool results and a record_id_pattern" }   # enable it partly, never call it off;
                                 # with no trace only forbidden ids in the answer are checked
  multi_turn:     { enabled: false, blocked_by: "adapter declares no invocation.conversation" }
  cost_latency:   { enabled: false, blocked_by: "no token usage in traces or replies" }
                                 # cost needs usage, a model and the user's price table; latency is free
  state:          { enabled: false, blocked_by: "reserved: nothing scores expect.state" }

business_rules:
  - id: plain-text               # cases name it in `covers`
    rule: "plain text only: no Markdown, no bullet lines"
    quote: "Reply in plain text, never in Markdown."   # verbatim, one sentence
    source: "prompts/router.md:4"   # the fragment's file:line, or a doc's path + §section
    date: 2026-11-21             # the source's own date, else the day it was read
    status: inferred             # | confirmed: only by a human, named in
    confirmed_by: null           # confirmed_by (interview, label review). Until then no case on it gates
    check: { must_not_contain: ['/(?m)^[ \t]*[-*]/'] }   # when a string or regex can decide it
    self_test: { good: ["Open - due May 3."], bad: ["- due May 3"] }   # every regex check needs
                                 # one: validate-cases tries the check on these. A rule on what a
                                 # reply CLAIMS needs a tool check or a judge; a regex misses paraphrases
    # contradiction: "<the other side, with its source>"   when two sources disagree
risks:                           # ranked, costliest first; `covers` names them too
  - { id: risk-refund-overpromise, risk: "promises a refund above the order total", source: "findings.md F3" }

judge:
  status: uncalibrated           # DERIVED, never set by hand: calibrated only when EVERY active
                                 # rubric is (docs/rubric-calibration.md)
  model: ""                      # the judge's model: a family other than the app's, or
  same_family_accepted: false    # the owner consciously accepted the bias risk
  calibration: { labelled_pairs: 0, tpr: null, tnr: null, kappa: null, last_checked: null }
                                 # a readable copy; the runner checks score-agreement's sidecar
```

`confirmed_by_human:` and `roles:` are filled by the interview, rules from
outside the app too: [interview.md](interview.md). How the app keeps a
conversation is the adapter's (`invocation.conversation`), never here.

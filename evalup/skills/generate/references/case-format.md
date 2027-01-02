# Case Format (`datasets/**/*.yaml`, under the state location)

One file per case. **A case that needs `identity` (a persona), `authz`, tool
`order`, `args.calls`, `rows` or a `json_schema`: read
[case-fields.md](case-fields.md) first.** A key neither page lists is an error.

```yaml
schema_version: 1
id: c-3f9a2c1d                      # opaque and stable forever: c-<hash8>, encoding no unit or category
unit: billing                       # the route target, a tool_agent's main tool, or "app"
split: [full, smoke]                # required. `holdout` excludes every other split
dataset_version_added: 3
category: happy                     # | multistep | edge | ambiguous | oos | adversarial-refusal | noise
test_type: MFT                      # MFT: a direct case with its own expectation.
                                    # INV: a perturbed input whose expectation must NOT change; it
                                    #   inherits the parent's labels. DIR: the expectation moves in
                                    #   a KNOWN direction (a narrower filter adds no rows)
metamorphic_parent: null            # the parent's id, for INV and DIR
difficulty: medium                  # easy | medium | hard; recorded only, never told to the app
template_id: shift_count_by_role    # shared by every case from one template. A one-off writes
                                    # `null` and keeps the key
instantiation_params: { role: nurse }   # the tuple this case was made from. Never the answer
origin: synthetic                   # | real-trace:<trace_id> | exploratory | mutation-gap
review: { status: pending, by: null, at: null }   # | quarantined | accepted: ONLY a human sets
                                    # accepted, with their own name in `by`
covers: [refund-cap, risk-oos]      # profile.yaml rule and risk ids
gating: false                       # true only once a human accepted the case; absent MEANS true

input:
  messages:                         # exactly one user message, nothing else; fold any context in
    - { role: user, content: "why was my last invoice higher than usual?" }

expect:                             # at least one ENABLED layer; `http` alone never counts
  http: { status: 200 }             # when a status carries behaviour (a 400 on oos, a 403).
                                    # An exec adapter has none: 200 only, a refusal is a route
  route: billing                    # omit with no router. With only `route_from_status`, the map's
                                    # value (`<answered>`, `__oos__`), and the domain in `unit`
  route_acceptable: [billing]       # any of these passes too (ambiguous cases)
  clarify_ok: false                 # true: a clarifying question also passes
  tools:
    subset: [list_invoices, get_invoice]   # must be called (duplicates count); extras are fine
    forbidden: [update_ticket]      # must NOT be called
    # any_of: [[a], [b, c]]         # or: one whole alternative must be met
  args:                             # a literal | present | from_tool_result; passes when one call
    get_invoice: { invoice_id: from_tool_result }   # of the tool satisfies every entry
  result: { scalar: 7 }             # the DATA of an answer, against an oracle
  answer:
    must_contain: ["30 days"]       # a plain string is a substring, "/.../" a regex
    must_not_contain: ["$"]
    rules: [no-uncatalogued-prices] # a rule's id, with its `check:` entries copied above, or a
                                    # rubric criterion tagged `rule: <id>`
    rubric: billing-answer-v2       # <rubric_id>-v<version>; judged after the run, provisional

no_op_expectation: fail             # would an agent that does nothing fail this? `pass` needs a
                                    # no_op_justification
notes: ""                           # why the case exists
```

**Writing `answer` entries**
- Quote every entry, and every code, version, time or yes/no in `args`: unquoted
  YAML turns `02134` into 1116 and `NO` into false.
- A `must_contain` entry never occurs in the user's own message (an echo would
  pass it): assert the fact that goes WITH the name.
- It is a substring test: ضيف is in كضيف, so bound a word in a regex. A
  `must_contain` number is whole (7 is not in 17); a forbidden one is not.
- `"/usr/local/"` is the regex `usr/local`: drop the outer slashes for a literal.
  Flags go inline, `"/(?i:pattern)/"`, never after the slash. Write it in NFC; one
  that runs over 2 s is unscorable.
- Try each on the message (no match) and on a colloquial correct answer ("6:30
  المسا", not only مساء).

**Conversations** (`input.turns`, when the adapter declares
`invocation.conversation`): [conversations.md](conversations.md).

## Validation

`evalup validate-cases`, as run/SKILL.md §1 spells it, before a dataset is
handed over. An **error** is a claim nothing backs (no split, no graded layer, an
unknown key, an INV with no parent). A **warning** is a suite thinner than the
guidance, or a case the runner will skip: the author's call, and an error under
`--strict`. Each message says what to change.

## Scoring semantics

- Layers score independently; the case has one verdict, and no statistic is per
  layer.
- `infra_error` and `infra_incomplete` are in no pass rate, nor is a judged
  verdict.
- A pass with `partially_unscored: true` is not fully evidenced: report the flag.
- An `ag-ui` run that ends on an approval interrupt with no text leaves `answer`
  unscored, and the case passes on its tools alone. Text before the interrupt is
  scored: check a proposal's wording there (`must_not_contain` a claim that it
  is done).

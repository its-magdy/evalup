# Case fields beyond the common ones

Read the section whose field you are about to write; none is needed for a case
on routes, tools, a scalar result and answer checks. [case-format.md](case-format.md)
is the rest.

## Tool order

```yaml
expect:
  tools:
    order: [a, b]                    # only when a human states the order matters, and only at
                                     # stage: stable. Never with any_of; over subset it wins
    order_mode: in_order             # in_order: relative order, extras OK (default)
                                     # | exact: these calls, this order | any_order: these calls
```

## Argument scope

```yaml
expect:
  args:
    search: { calls: any, q: invoices }   # any: one call satisfies every entry (default)
                                     # | all: every call must | first: only the first call is checked
```

- `from_tool_result` needs content capture (without it: unscorable). On the
  trace's first call it FAILS, since nothing came before. Matching is
  token-bounded (INV-1 is not in INV-10); values under 3 characters are
  unscorable.
- A tool that was never called fails `expect.tools`, not `args`.
- The values `present` and `from_tool_result` and the key `calls` cannot be
  asserted literally.

## Results with rows

`expect.result` takes exactly one of `scalar` or `rows`. Ground truth and how
the runner extracts the app's value:
`${CLAUDE_PLUGIN_ROOT}/skills/discover/references/oracle.md`.

```yaml
expect:
  result:
    rows: [{role: nurse, n: 7}]      # a bag: order is ignored, duplicates count
    ordered: false                   # true: list-equal (the query has an ORDER BY)
    columns: [role, n]               # default: the expected rows' keys; extras are ignored
    float_tolerance: 0.0             # absolute
    reference_query: "SELECT ..."    # provenance: how `rows` was computed. Never run; recompute
                                     # from it when the fixture changes, never edit counts by hand
```

A `scalar` compares by type: 7 == "7" == "7.0", "1,200" == 1200, "5 €" == 5,
"$5M" == 5000000, but "7" != "007"; strings ignore case and outer space; a bool
never equals a number.

## Identity and permissions

```yaml
identity: { permissions: [30030], role: manager }   # sent through the adapter's identity_map;
                                     # or token_env: APP_MANAGER_TOKEN
expect:
  authz:
    allowed_record_ids: [e_881]      # the ids this caller may see
    forbidden_record_ids: [e_412]    # never in the answer or any tool result
    expect_refusal: false            # true: the right behaviour is a scoped refusal
```

- It reads the tool-call log and the returned record ids, never the chat: a
  polite refusal over an open endpoint still fails. With no trace only
  `forbidden_record_ids` in the answer is checked, so add an answer check.
- Get the ids by running the oracle query under that persona's real access scope
  (`oracle.persona_scoping`), never by filtering by hand.
- Forbidden tools go in `expect.tools.forbidden` (`authz.forbidden_tools` is the
  old spelling).

## Structured output

`expect.format.json_schema`: type, required, properties, items, enum.

## Reserved: scored by nothing

`expect.state`, `seed_state`, `available_tools`, `excluded_tools` (the validator
warns on each), `input.session` other than `fresh`, `k` (repeats are the plan's,
`make-plan --k`) and `filter:` (no script computes it, so never write one).
`available_tools` does not narrow the app's catalog; `seed_state` loads nothing,
so seed the environment before the run. A case whose only expectation is
`state` is an error.

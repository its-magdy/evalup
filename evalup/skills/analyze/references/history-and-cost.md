# Conversations, trends and cost

Read the one section you need.

## Conversations

A multi-turn `verdict.json` carries `failed_turn` and `stop_reason`. Read them and
`cases/<id>/turns/<t>/` (request, response, verdict, `answer.txt`) before you
cluster, and cluster by that turn's failure mode (memory, follow-up routing,
confirmation handling), not by the case.

- Before you call a failure a memory bug, compare the turns' `sent_at` in each
  `request.json`: a server-side session TTL can expire across the quiescence wait
  plus `turn_delay_s`, and reads as "forgot the context".
- Report `summary.multi_turn`'s pass rate beside the single-turn one, never only
  the blend.
- `results.json` has `memory: user`: the app's memory outlives a session. Say that
  every verdict may be contaminated.

## Trends

`evalup run-history reports/ [-o reports/history.json]` groups the runs into
comparable series and flags a monotone drift that pairwise diffs hide. Read
`excluded_runs` first: a run whose `summary.status` is not `ok` is in no series.
Quote `drift_flagged` and the journal's transitions. Never say "better" or
"worse": that is `evalup stats`' call on one pair.

## Cost

`evalup score-cost <run> [--baseline <run>] [--prices <state>/prices.json]
[-o reports/cost.json]` prices the tokens a trace recorded and summarizes latency;
`--baseline` adds exact paired tests.

- **Not a gate.** Report it beside the keep rule's verdict and let the user make
  the trade. `by_verdict_change.unchanged` is the spend that bought nothing
  measurable.
- **The price table is declared, never guessed.** With the user's figures, write
  `<state>/prices.json`: `{"schema": "evalup/price-table/1", "as_of":
  "2026-12-20", "source": "provider pricing page", "currency": "USD", "models":
  {"declared-model": {"input_per_mtok": "2.50", "output_per_mtok": "10.00"}},
  "aliases": {"model-name-seen-in-trace": "declared-model"}}`. Prices are decimal
  strings, `as_of` and `source` are required, `aliases` is optional, and
  `cache_read_per_mtok` and `cache_write_per_mtok` come as a pair or not at all.
  The name must match `gen_ai.request.model` exactly: add an alias, never hope for
  a prefix. A model it does not name withholds the dollars and keeps the tokens.
- **A trace-less app cannot be priced**; its latency is still complete.
- **Quote `declared_limits` with any figure.** At k > 1 `cost.usd` is one repeat's;
  the run's spend is `cost.all_repeats.usd` (`traces.source: response` only), and
  k × `cost.usd` overstates a cached app.
- **Sealed cases** are left out of `cost`. A holdout run's spend is
  `cost.holdout_aggregate`, totals only, `withheld` below five sealed cases with
  usage: never a per-case row.

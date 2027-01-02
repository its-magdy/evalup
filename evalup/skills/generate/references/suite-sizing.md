# Suite sizing and splits

Read for any suite but a first session's.

## Quotas: a ratio plus a floor

Compute them on the size being generated (the holdout: on the suite after it).
Note in `dataset.yaml` where a floor overrode its ratio.

| What | Ratio | Floor |
|---|---|---|
| Depth per unit | 1 case; costly or frequent units ~2× | 1 |
| `smoke` | 1/3 of full, picked for spread across units and phrasings, never at random | 5 |
| `holdout` | 20% of the suite after this addition | none under 25 cases |
| `canary` | 10% of full | 2, once cases are accepted |
| INV/DIR | at most 25% of full | one INV per template; at 12 cases, one for the riskiest case |

No category above 40%: report coverage by category and `test_type` too. At 30
cases: 10 smoke, 6 holdout, 3 canary, up to 7 INV/DIR.

## The holdout

- With E cases already there (H₀ of them sealed) and N new, seal
  ⌈0.2 × (E + N)⌉ − H₀ of the new ones, clamped to 0..N, or optimize's larger
  target when it names one. (11 + 50 seals 13: 20% of N alone would miss its
  floor.) Skip it when E + N < 25, and say so.
- **SEALED**: written once, listed only by id and hash, never shown case by case,
  never trained on. Its templates (`ho_<opaque-hex>`) and the rubrics only it
  pins are sealed too.
- Unsealing is `analyze --unseal`, logged. A reseal is due after 5 looks. Grown
  after a look: `evalup seal-record archive` (label-lifecycle.md).

## Canaries

A small fixed subset with stable answers, reused across runs to detect drift in
the harness. The owner tags them from the review's candidates; a fail aborts any
run (exit 4).

- It asserts CONTENT (`expect.result` or `expect.answer`): an app that drifted
  still answers 200.
- It also carries `smoke`, or it never runs under `--smoke`.
- It is in no pass rate, and never a conversation or on an unconfirmed rule.

## What a suite this size can claim

SE = √(p(1−p)/n), so at p ≈ 0.8 a pass rate is ±22.6 points at n = 12, ±14.3 at
30, ±7.8 at 100. At n ≈ 30 the smallest detectable change (80% power, α = 0.05)
is ~28 points unpaired, 16–28 paired.

- **Legitimate**: a paired before/after on a FIXED suite, hard regressions on
  known failures, large early effects.
- **Not**: an absolute pass rate quoted as a number, or a change under 15–20
  points.
- Report Wilson or Clopper-Pearson intervals, not Wald, and exact McNemar for
  pairs. Cases from one template are not independent, so the real n is smaller
  than the count.

## Is the suite good enough? (now and then, not per generate)

Offer mutation testing: 3–5 bugs in a COPY of a prompt (drop a constraint, invert
a condition, swap a tool name), the suite run on each. Under 80% caught, add cases
where they lived.

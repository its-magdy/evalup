# Optimize: special cases

Read the one section SKILL.md sent you to.

## Before step 1

Settle these in order, before any run, look or edit. `evalup optimize-plan
<state>` finds each and says it in `next` or `warnings`; run it again after each.

**First, has evalup's scoring version changed?** Runs of two never compare. The
seal record's is in `evalup seal-record show reports` (`scoring_version_current`),
the pin's is `reports/baseline.json`'s `scoring_version`, and this evalup's is the
`(scoring N)` any `--version` prints.
- **The seal record is older** → its noise pair and champion run are void, and the
  looks spent stay spent: a seal's first iteration again.
- **The baseline is older** → it is pinned again, last in this section.
- Either is newer → stop: update evalup first.

**Then settle a candidate that was cut off** (`settle-candidate`): a
`candidates/*/before.json` with no `reverted_at` and no `outcome.md` beside it. Its
edit may still be in the app, and the next run would measure it as the unedited
app. Finish or revert it first, whatever file it edited.
- Its `holdout-gate.json` says `keep: true`: it passed. Never revert it as
  unproven. The seal record's `champion_run` is its holdout run → the owner already
  said yes: do not ask again, finish step 5's pin and `outcome.md`. Otherwise ask
  as step 5 does.

**Then count the looks this iteration needs**: `seal`'s `looks_needed` and
`looks_left`. A whole iteration needs 3: the noise pair and a candidate. Each noise
run that is recorded, or can still finish, is one fewer.
- `wait-for-run`: wait for it; start nothing beside it.
- `record-run`: record the finished run (no new look). A run that was not on the
  unedited app is no noise run: pass `--ignore-run <run-id>` from then on.
- `can_finish`: copy each one's `plan` to `<state>/work/plan-<run-id>.json` now: the
  next plan built replaces `work/plan.json`. A warning says one may have run on an
  edit: ask, and `--ignore-run` it if it did. Never start another in its place.
  Finish it in step 4, under its own id: run `evalup wait-run reports/<run-id>
  --timeout-s 5` and launch the `resume` it prints then (no new look). A
  `cannot_resume`: its look stays spent, so run optimize-plan again; too few left →
  stop, a reseal is due.
- `spent_for_nothing`: its look stays spent. `why` is a plan file not found → find
  that plan and it can finish.
- `archive`: run the `evalup seal-record archive <state>` it gives. Only its exit 0
  gives new looks, never after an `error`.
- `reseal`: stop and say a reseal is due, with its `do`: how many new sealed cases
  earn 5 more looks (`/evalup:analyze --unseal` swaps old ones out). Spend nothing.

**Last, an older baseline is pinned again**, on the unchanged champion. Build the
plain regression plan, give `evalup optimize-plan <state> --pin-plan <plan>` (with
step 2's `--latency-s` and `--cost-from`), hold it to the rate-limit rule below and
the budget, show what `next` costs and ask "Proceed?" for this run alone (skipped
under a pre-approved budget). Say that step 2's check comes after it, since step 1's
clusters come from that run, and may still refuse. Then `/evalup:run --regression`
without `--baseline-verdicts`, then `evalup pin-baseline reports/<run-id>`.

## An undeclared rate limit

`findings.md` records L messages per W minutes, and the adapter has no
`invocation.rate_limit`: the runner does not pace to it. It sends one call at a time
as fast as the app answers, and its retries never wait a whole window. So a run that
outpaces the limit ends in `infra_error`s, and can abort after a holdout run has
spent its look.

- **A run outpaces it** when its `app_calls` > L, and W ÷ the per-request latency > L
  (no latency recorded → the first test alone). Any such run → refuse. The unlock is
  the user's: raise or lift the limit for the eval's client.
- Otherwise start each run a full window after the last one ended (time ≥ runs × W):
  `--not-before <that end + W, e.g. 2026-11-22T14:05:00Z>`, never a sleep.

E.g. 30 single-turn training cases and 10 sealed, k = 3: a training run of 90 app
calls and three holdout runs of 30 each, so 180 on the first iteration (540 worst
case), and 90 more for a keep. Against 20 per 10 minutes at a few seconds a call,
every one outpaces L: refuse.

A declared limit is paced to: `seconds` includes it, and a dry run made after the
last run ended gives `earliest_start.not_before`.

# Start: a state location exists

Read only when start found one. Run the checks **in order** and act on the
first that matches: a state dir can satisfy several rows.

| # | Check | Action |
|---|---|---|
| 0 | A `reports/<run-id>/` with a `manifest.yaml` but no `results.json`, or whose `results.json` has `summary.status: "running"` | **An interrupted run.** Say so, run `evalup wait-run <dir> --timeout-s 5`, and offer the `resume` it prints (SAME run id, run/SKILL.md §2) before anything else: a fresh run abandons the cases already paid for. Declined, or `cannot_resume` (quote it): leave the directory alone and go down the table. |
| 1 | No `profile.yaml` | A partial setup: list what is there and confirm before running `discover`. It may overwrite an `adapter.yaml`: offer to back it up first; don't promise it survives. |
| 2 | `reports/baseline.json` exists (it names the pinned run id; it holds no verdicts) | Steady state. Summarize that run's `reports/<run-id>/results.json`, dataset size, judge calibration status and stage; suggest the most valuable next action (usually `analyze` on recent failures, or labeling if the judge is PROVISIONAL). Directory missing → say the pinned run was deleted and offer a fresh pin; never read another run instead. Its `scoring_version` differs from the `(scoring N)` any script's `--version` prints (only a `harness_version` = scoring 1) → not comparable: pin afresh. Only `dataset_version` differs → changed and new cases need it. |
| 3 | Datasets exist, no baseline | No run with `summary.status: ok` and a scored case (`passes` + `failures` > 0) → the first session's step 5, no stop; if one was tried, first the fix `evalup gate <run>` or `run` §3 names. Otherwise `run --regression` pins the baseline, after the label review if no case is accepted yet (run §4 never pins an unreviewed run). |
| 4 | `profile.yaml` exists, no datasets | `generate`. With no scored run yet, that is the first session resumed at step 4: small, then step 5, no interview, no stop. |

**Before any run, name what a past session left open**: a `clusters.json`
cluster still `unconfirmed`; a `label_fixes:` entry in `dataset.yaml`; a
`candidates/<id>/before.json` with no `reverted_at` in it and no `outcome.md`
beside it (optimize was cut off and its unproven edit may still be in the app:
offer `/evalup:optimize` to finish it or, unless its `holdout-gate.json` says
`keep: true`, `evalup candidate revert`).

**`profile.yaml` looks older than the app's recent git history** → offer
`discover --diff` first: a stale profile tests an app that no longer exists.

**State the stage**, from `profile.yaml`: `early` runs every layer except
tool-order checks; `stable` runs those too. Say what is unlocked, and each lock
as "unlocks when X", never as a missing feature: the capability matrix's
`blocked_by` names each blocker (`${CLAUDE_PLUGIN_ROOT}/docs/concepts.md`
§Staged rigor, for a user who asks). Do it in your first reply, also when that
routes to a broken state, and whenever the stage changes; otherwise do not
repeat it.

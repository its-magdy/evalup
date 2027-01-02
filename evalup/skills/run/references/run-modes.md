# Run Modes

A mode is a selection, a `k` and a gate policy: `evalup run --mode <mode>`. Read
the table, your mode's section and the flags you need.

| Mode | Flag | Selection | k | Gate | When |
|---|---|---|---|---|---|
| smoke | `--smoke` | `smoke` in `split` | 1 (fixed) | soft | every prompt/code edit |
| regression | `--regression`, or no mode flag | `full` in `split` | 3 (`--k N`), pass^k | hard | pre-merge / nightly / release |
| targeted | `--targeted --tag <component>` [`--filter-failing`] | the tagged part of `full` (or `--split smoke`) | 1 (`--k N`) | soft | after changing one surface |
| holdout | `--holdout` | sealed `holdout` in `split` | 3 (`--k N`), pass^k | decision | optimize's keep/revert step |

There is no `full` mode, and no per-case `k`. Conversations are slow: 20 of five
turns at k = 3 with a trace store take about an hour (planned app calls count
turns).

## `regression`

- **Baseline.** `evalup run` compares with the run `reports/baseline.json` names,
  at its `k`, and refuses a pair that cannot be compared before spending. Not under
  `--layer` or another `--k`: it says so.
  `--no-baseline` drops the comparison (another scoring version, or the pinned run
  is gone: then pin afresh). Across `dataset_version`s only the unchanged cases
  pair: quote what it says of the rest.
- **No baseline yet**: pin, and print "baseline established (run <id>); future
  runs diff against this."
- **Pin again after a `dataset_version` bump.** A red run may be pinned if the
  user chooses: say the baseline is red. After a `--k 1` pin every diff runs
  `--k 1` until a k = 3 run is pinned. Details:
  `${CLAUDE_PLUGIN_ROOT}/skills/generate/references/label-lifecycle.md`.
- **`k` below 3** makes pass^k mean little: say so in the report.
- **A pass is not an answer checked.** One scored layer is enough to pass.
  Quote the gate's line "N of P passing case(s) had no answer check scored" (no
  line: none; "cannot tell": case files are missing) as "passed with the answer
  unchecked", with the reason from the `answer` row of `verdict.json`
  (`repeats[].layers` at k > 1): a rubric only, a reply with no text, or the
  layer off. A tool-only case passes this way with no defect.

## `targeted`

- **`--tag`** matches a case's `unit` or `expect.route`, never its id.
- **`--filter-failing`**: the cases that failed on the last comparable run for
  that tag (same `dataset_version` and scoring version); none: all the tagged
  cases. Repeat the line that says which.
- **Canaries are filtered too**, and the ones left out are named.
  With none left, say in the report that no canary checked the harness.
- **Gate**: soft: a developer's feedback, never a merge gate.
- **Did it help?** `evalup compare` (SKILL §4) concludes only between runs of the
  same `k`: pass the pin's `--k` here when the answer matters. It decides nothing:
  merging is the gate's, keeping an optimize edit is the holdout's.

## `holdout`

- **Who runs it**: `optimize`, once training looks positive, with the separate
  commands of [step-by-step.md](step-by-step.md). Never run it
  speculatively or as a release check: each run spends one of the seal's 5
  looks (so does `analyze --unseal`), and the runner refuses a sixth. A run
  already in the ledger can still `--resume`.
- **The ledger** is `datasets/holdout-looks.jsonl` (`paths.holdout_ledger`),
  never the dataset YAML. Two writers append to it, so count its lines. Report
  the running total the runner prints.
- **The decision** is optimize's `evalup candidate gate` (the keep rule over the
  noise floor), never the runner's `comparison.json`, which has no noise floor.
- **Report aggregates only**: no excerpt, no cluster, no case named. Never open
  `cases/<case-id>/` of a sealed case.
- A check fix before the seal's first look is `evalup prelook-fix`.

## Release validation: `regression` alone

Run `/evalup:run --regression` on the build you are about to release. Release only
when `evalup run`, or `evalup gate` on that run, exits 0. Without Claude, and for `--baseline`, `--rerun` and `--require-canaries`:
[ci-gate.md](ci-gate.md).

- **An open gate is not always a clean pass.** Only a `gating: true` case closes
  it, and `--baseline` or `--rerun` may excuse one. When the first line says
  `NOT GATING YET`, `OPEN`, or `PASS (…)` with excused, uncounted or skipped
  cases, look at those before you ship and name them in the report.
- **Never add a `--holdout` run**: sealed cases are unreviewed, so none gates.
- **Say what it leaves out**: no unseen-case check. The `full` cases are the
  ones you tune against; `/evalup:analyze --transcripts` or `--mine` adds new.
- **Judged dimensions never gate**: if one matters, a human checks the
  provisional verdicts before shipping.
- Adversarial and authz cases run only with `environment.safe_to_attack: true`;
  otherwise they are skipped, not failed.

## Flags

`evalup run` and `evalup make-plan` take the same ones.

- `--cases-from FILE`: exactly the ids FILE lists, in place of `--tag`, for
  `evalup gate --rerun-list` ([ci-gate.md](ci-gate.md), section Re-run).
- `--layer X` scores one layer and makes the others `unscorable`, never `pass`.
  X is a capability-matrix key or a report row; `answer`, `rules` and `judged`
  all mean `answer_quality`. `http` and `loops` still run. A canary that asserts
  only a disabled layer reads NOT VERIFIED, which is no failure.
- `--single-turn` leaves conversations out (refused under `holdout`).
  `--max-turns N` (default 12): a longer conversation is skipped.
- `--timeout-s`, `--max-attempts`, `--backoff-s`:
  [troubleshooting.md](troubleshooting.md) §Rate limits.
- `--run-id`, `--dataset-version`, `--holdout-ledger`, `--judge-calibration`:
  for a pipeline, [ci-gate.md](ci-gate.md).

**`loops`** fails a case only against the profile's `loop_limits:
{repeat_threshold: N, call_budget: N}`, either or both: N (≥ 2) identical calls
to one tool, or 2N different argument sets; more than N calls. Without a limit
it only reports (at 3 and 15). Report those as observations, and add a limit
only when the owner asks. A call whose arguments the trace lacks
(`args_unknown`) never counts as identical: only `call_budget` can catch it.

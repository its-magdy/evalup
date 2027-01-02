# Run Modes

One execution engine — `${CLAUDE_PLUGIN_ROOT}/scripts/run_cases.ts`, spec in
`${CLAUDE_PLUGIN_ROOT}/docs/runner-contract.md`. These four modes are named
selections + gate policies the skill resolves into that runner's `plan.json`
(SKILL.md §1); nothing else about the engine changes per mode.

| Mode | Flag | Selection | k | Gate | When |
|---|---|---|---|---|---|
| smoke | `--smoke` | cases with `smoke` in `split` | 1 (fixed) | soft | every prompt/code edit |
| regression | `--regression` (or no mode flag) | cases with `full` in `split` | 3 by default (`--k N`), pass^k | hard | pre-merge / nightly |
| targeted | `--targeted --tag <component>` [+ `--filter-failing`] | tag-filtered subset of the `full` (or `smoke`) split | 1 by default (`--k N`) | soft | right after optimizing one surface |
| holdout | `--holdout` | sealed `holdout` split | 3 by default (`--k N`), pass^k | decision | optimizer's keep/revert step |

No mode flag behaves as `regression` (full suite, hard gate). There is no
`--full` mode: release validation is the `regression` run alone (below).

---

## `smoke`

- **Selection**: every case whose `split` field contains `smoke` — a **durable
  tag** written once by `/evalup:generate` (see
  `${CLAUDE_PLUGIN_ROOT}/skills/generate/SKILL.md` §4 Splits:
  diversity-selected, about a third of the full set, min 5) — never recomputed
  per run. Recomputing membership on the fly would make the smoke subset a
  moving target and the run non-diffable across edits; the whole point of a
  fixed tag is that "smoke got worse" means the app changed, not that the
  sample changed.
- **k**: fixed at 1. `--k` is refused under `--smoke` (`make_plan.ts` exits 2:
  reliability isn't what this cadence buys you — speed is); pass
  `--regression --k N` instead if you want repeats.
- **Gate**: soft. The caller (a human, or the debounced PostToolUse hook —
  `${CLAUDE_PLUGIN_ROOT}/docs/hooks-example.json` +
  `${CLAUDE_PLUGIN_ROOT}/docs/smoke.sh.example`) proceeds regardless of the
  verdict; the run is advisory, meant to be looked at, not to block anything by
  itself.
- **Judged layers**: never scored by the runner, in any mode — it has no
  judge (runner-contract §5.4). Only its reason string varies: here it is
  `unjudged (mode: smoke)`, even if `judge.status: calibrated`. That is
  deliberately a different string from the uncalibrated-judge banner, so a
  calibration gap does not hide behind a cadence choice. The judge pass
  after the run ([judge-pass.md](judge-pass.md)) still runs in this mode, as
  in every mode but a holdout one: its `provisional` verdicts sit beside the
  runner's reason, in their own report section.
- **Cost**: sub-dollar, minutes — see `${CLAUDE_PLUGIN_ROOT}/docs/workflow.md`
  "Steady state."

## `regression`

- **Selection**: every case whose `split` field contains `full` — everything
  reviewed (see
  `${CLAUDE_PLUGIN_ROOT}/skills/generate/SKILL.md` §4).
- **k**: ≥3 by default so `pass^k` (all k repeats succeed — the reliability
  number; a single-run pass rate hides flakiness) is meaningful; computed by
  `${CLAUDE_PLUGIN_ROOT}/scripts/reduce_repeats.ts` over the per-case repeated
  verdicts (also emits pass@k and the pass@k−pass^k flakiness gap). `--k` may
  override with any k ≥ 1 and nothing warns; below 3, pass^k loses meaning,
  so say so in the report.
- **A pass is not an answer checked.** Each repeat rolls up on its own
  (runner-contract §10's rollup, rule 5), and one scored layer is enough: a
  repeat whose `answer` row is not scored still passes on its tools or route,
  so the case counts as a pass in pass^k. Three causes: the case pins only a
  rubric (the judge pass grades it, after the run); the reply held no text,
  as when it ended on approval cards (#103); or the layer is off. A case that
  expects no answer (a tool-only case) passes the same way, and that is no
  defect. The gate line's `unscored` counts cases whose verdict is
  `unscored`, never layer rows, so it can read 0 beside such passes;
  `evalup gate` says how many in a line of its own, "N of P passing case(s)
  had no answer check scored" (any repeat counts; canaries do not; "cannot tell"
  when case files are missing; no line means none; a holdout run prints none). Quote it in the report as "passed
  with the answer unchecked", with the reason from `verdict.json`'s `answer`
  row (`repeats[].layers` at k > 1).
- **Gate**: hard. The CI step exits nonzero on gating failures — this is the
  mode CI runs pre-merge/nightly (SKILL.md §6; the runner itself always exits 0
  on a red suite).
- **Judged layers**: the runner's row is `unjudged`, like every mode. The
  reason is `judge not calibrated` (or the sidecar gap that blocks it), and
  `deferred to skill` once a calibrated judge is backed by its sidecar. The
  judge pass after the run grades the cases ([judge-pass.md](judge-pass.md)),
  but in v1 none of its verdicts — `calibrated` included — closes the gate.

## `targeted`

- **Selection**: filter the case set by **component tag** — each case's `unit`
  field (the route target: domain / node / sub-agent; see
  `${CLAUDE_PLUGIN_ROOT}/skills/generate/references/case-format.md`) or,
  equivalently, `expect.route` — to the surface you just touched. Match on the
  field, never on the id: case ids are opaque `c-<hash8>` and deliberately
  encode neither unit nor category
  (`${CLAUDE_PLUGIN_ROOT}/skills/generate/SKILL.md` §4), because both are
  mutable classifications and a glob like `billing-*` would silently select
  nothing the day a case is reclassified. `--tag <component>` is required for
  this mode; it has no default "everything" behavior (that is what
  `regression` is for).
- **Canaries are filtered like any case**: one that does not match the tag
  (or that `--failing-in` drops, when that run is comparable and a tagged case
  failed in it) is not run. `make_plan.ts` names
  the ones left out in `notes`; with none left, `evalup gate` prints no
  canary line, so say in the report that no canary checked the harness.
- **`--filter-failing`**: add this to further restrict the (already
  tag-filtered) set to cases that scored `fail` on the most recent
  *comparable* prior run for that tag (same `dataset_version` AND same
  scoring version — stricter than the baseline diff in SKILL.md §4 and
  runner-contract §5.6, which still pairs the unchanged cases of another
  `dataset_version`). No comparable
  prior run exists → this is a variant of the first-run branch: fall back to
  the full tag-filtered set and say so ("no comparable prior run for tag
  `billing` — running all N tagged cases instead of just prior failures"),
  never error.
- **k**: 1 by default; `--k N` overrides. Targeted does not force repeats.
- **Gate**: soft. This is a developer feedback loop ("did my tool-description
  edit fix what I think it fixed?"), not a merge gate.
- **Did it help?** `evalup compare reports/<this run> [<run before>]` lists
  the fixed, broken and unchanged cases, with both answers when both runs
  declare `data.may_contain_pii: false`; without a second run it takes the
  pinned one. Quote its first line whole: it concludes only between runs of
  the same `k`, and a pinned run usually has k = 3, so pass `--k 3` here when
  the answer matters. It decides nothing: merging is `evalup gate`'s, and
  keeping an optimize edit is the holdout's.
- **When**: immediately after `optimize` (or a manual edit) touches one
  prompt/tool description/route — see
  `${CLAUDE_PLUGIN_ROOT}/skills/optimize/SKILL.md` step 4 ("Measure"), which
  runs the training split under a fresh manifest; a developer sanity-checking
  the same edit outside the optimize loop reaches for `--targeted` instead of
  paying for the full suite.

## `holdout`

- **Selection**: every case whose `split` field contains `holdout` — sealed
  (see `${CLAUDE_PLUGIN_ROOT}/skills/generate/SKILL.md` §4: written once,
  listed only by id+hash in reports, never displayed case-by-case; unsealing
  for human inspection is `analyze --unseal`, a deliberately inconvenient,
  logged, counted action — see `${CLAUDE_PLUGIN_ROOT}/skills/analyze/SKILL.md`
  §"`--unseal`"). A check fix before the seal's first look is
  `evalup prelook-fix` instead (generate §4).
- **k**: 3 by default (`--k N` overrides), pass^k per case — the keep/revert
  call reads these folded verdicts, and at k=1 one flaky retry could decide
  a keep.
- **Gate**: **decision**, not pass/fail against a fixed floor. The
  keep/revert call is the `stats.ts --noise-floor` run that
  `${CLAUDE_PLUGIN_ROOT}/skills/optimize/SKILL.md` step 5 ("Gate on holdout")
  makes itself (exact Bayesian P(improvement) ≥ 0.95 + the champion noise
  floor, exact one-sided sign test reported) — **not** the runner's
  `comparison.json`, whose `keep` has no noise floor
  (`noise_floor_applied: false`). There is no hard threshold beyond those.
  A holdout run never diffs against, or becomes, `reports/baseline.json`
  (SKILL.md §4).
- **Reporting**: aggregate only, always — no per-case trace excerpts, no
  page-one failure clusters (SKILL.md §5's holdout rule). This is the one
  place in the harness where "less detail in the report" is the correct,
  intentional behavior, not a gap. Per-case `cases/<case-id>/` folders still
  get written on disk (runner-contract §6 — that's what makes resume work), but
  their `request.json`/`response.json` content is never pulled into
  `report.md` or `results.json`'s per-case rows; only the aggregate
  stats cross the seal.
- **Holdout-look budget**: running `--holdout` counts as one look toward the
  N=5 reseal trigger (`${CLAUDE_PLUGIN_ROOT}/skills/optimize/SKILL.md`
  "Candidate pool"), the same as an `analyze --unseal`. After 5 the runner
  refuses (exit 2, nothing sent or spent) and prints the way on; a run already
  in the ledger can still `--resume`. Don't run `--holdout`
  speculatively, or as a release check (below) — it spends the same budget
  as unsealing.
- **The ledger**: the runner appends `{run_id, date, mode, reason, sealed_cases}` to the
  `.jsonl` sidecar (`paths.holdout_ledger`, default
  `datasets/holdout-looks.jsonl`) and prints the running total on stderr —
  surface that count. That sidecar, not the dataset YAML, is the ledger
  `${CLAUDE_PLUGIN_ROOT}/skills/analyze/SKILL.md` §`--unseal` and
  `${CLAUDE_PLUGIN_ROOT}/skills/optimize/SKILL.md` ("Candidate pool") read.
  Count its lines: it has two writers.
- **Who invokes it**: normally `optimize`, internally, once training looks
  positive — not a mode a developer reaches for directly in the everyday
  loop.

## Release validation: `regression` alone

Not a mode: one `/evalup:run --regression` of the build you are about to
release (the `full` split, k=3; without Claude, the commands in
[ci-gate.md](ci-gate.md)), then its hard gate:

```
evalup gate <state-dir>/reports/<run-id>
```

Exit 0 is open. On anything else (1 closed, 2 bad input), do not release.
`--require-canaries`, `--baseline` and the other reasons it closes, such as
infra errors, are as in CI ([ci-gate.md](ci-gate.md)).

- **An open gate is not always a clean pass.** A failed case closes it only
  when it is `gating: true`, which a case gets when a human accepts it, and
  `--baseline` excuses a case that was flaky or already failing there, and
  `--rerun` one that most trials of a re-run passed. So read
  the first line: `NOT GATING YET`, `OPEN`, or a `PASS (…)` that counts
  excused, uncounted or skipped cases exits 0 over cases that failed or never
  ran. Look at those before you ship, and name them in the report.
- **Never add a `--holdout` run.** Sealed cases are unreviewed, so none
  gates: that run exits 0 even with every sealed case failing, and spends one
  of `optimize`'s five looks. The holdout answers one question, whether to
  keep an edit, and `optimize` asks it.
- **What this leaves out**: a release has no unseen-case check. The `full`
  cases are the ones you tune against, so a green gate says nothing about
  inputs the suite lacks. The holdout run this section used to ask for did
  not fill that gap: it never decided anything. Adding cases from real
  conversations (`/evalup:analyze --transcripts` or `--mine`) narrows it.
- **Judged layers**: as in `regression`. No judged verdict gates in v1, so if
  judged dimensions matter to the release decision, a human checks the
  provisional ones before shipping.
- **Adversarial/authz cases**: run if the adapter's `environment.safe_to_attack`
  is true (same gate as any other red-team probe; the runner applies it at
  pre-flight, runner-contract §4 item 5 and §7); still skipped (not failed) otherwise.
- **When**: before a release to real traffic — a
  monitoring-window release habit sits on top of this, not instead of it
  (`${CLAUDE_PLUGIN_ROOT}/docs/workflow.md` "Production era").

(A `--full` mode once stood for `regression` plus `holdout`. `make_plan.ts
--mode full` and a hand-kept `plan.json` with `mode: full` exit 2 and point
here.)

---
## `make_plan.ts` flags

Every flag fills the plan; never hand-edit `plan.json` to change one
(`make_plan.ts --help` is the full list).

- `--tag <unit-or-route>` and `--failing-in <run-dir>` select for
  `targeted`; `--filter-failing` is `--failing-in reports/<last comparable
  run>`. `--cases-from FILE` takes exactly the ids FILE lists, in
  place of `--tag`: the re-run `evalup gate --rerun-list` asks for
  ([ci-gate.md](ci-gate.md), section Re-run).
- `--k N` overrides the mode's default k (refused under `smoke`).
- `--layer X` scores one layer: every other capability-matrix layer becomes
  `unscorable` with `blocked_by: "--layer X"`, never `pass`. X is a matrix
  key or a report row's name — `answer`, `rules` and `judged` all mean
  `answer_quality` — and `http` and `loops` have no matrix key, so they
  still run. A canary that asserts only a disabled layer reads `unscored`:
  `make_plan.ts` names each in `notes`, and the gate line counts it NOT
  VERIFIED, which is not a failure.
- `loops` (every case with a trace) fails a case only against a limit the
  profile sets: `loop_limits: {repeat_threshold: N, call_budget: N}`, either
  key or both. `repeat_threshold` (>= 2) fails N identical calls to one tool,
  and 2N different argument sets on one tool; `call_budget` (>= 1) fails more
  than N calls. With no limit the check measures at 3 and 15 and only
  reports: the row is `pass` and lists what it found under `report_only`,
  `summary.loops_report_only` names the cases, and the run ends with a note.
  Put those in the report as observations, never as failures, and add a
  limit only when the owner asks for one. Calls whose arguments the trace
  does not carry (`args_unknown` in the row) are never counted as identical,
  so for them only `call_budget` can catch a loop.
- `scoring.oos_route` comes from the profile's `oos_handling:
  route:<name>`; pass `--oos-route <name>` when the app's out-of-scope route
  is declared any other way, or OOS metrics go unreported.
- `--timeout-s N`, `--max-attempts N`, `--backoff-s 5,30` and
  `--insecure-tls` fill `execution`: the retry pair for a throttled provider
  or an app that already retries (the runner's default is 3 tries with 1 s
  and 4 s waits; more tries wait 16, 64, 256, then 300 s each) — under an app-side rate limit, declare `invocation.rate_limit`: the
  runner then paces every call, a retry included, so a run longer than one
  window just spans several (`pace_floor_s` planned, `pace_max_s` with every
  retry; a 429 often counts too). Paced per process: pass as `--not-before`
  the later of the probe's and the dry run's `earliest_start.not_before`
  (the dry run does not see a probe). Size `--max-attempts` to the extra time
  `pace_max_s` shows you will accept, not to fit `app_calls_max` in one
  window, which cannot hold once `app_calls_planned` alone exceeds it (36
  planned against 20 per 10 min); the last flag for a self-signed local dev host only —
  pre-flight otherwise exits 3 with `CERTIFICATE_VERIFY_FAILED`.
- `--single-turn` leaves conversations out of the selection (refused under
  `holdout`); otherwise a selection with a conversation writes
  `execution.max_turns` (default 12, `--max-turns N`) and a longer case is
  skipped.
- For a pipeline, `--run-id`, `--dataset-version`, `--holdout-ledger` and
  `--judge-calibration`: [ci-gate.md](ci-gate.md).

The headless/CI gate — the `claude -p` recipe and `gate.ts` — is
[ci-gate.md](ci-gate.md).

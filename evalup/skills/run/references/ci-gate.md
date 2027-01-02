# Headless/CI gate — worked example

Read from `${CLAUDE_PLUGIN_ROOT}/skills/run/SKILL.md` §6 when wiring a run
into CI; the modes themselves are [run-modes.md](run-modes.md).

The hard-gated mode (`regression`) is the one wired into CI. The
LLM produces the run and nothing more; a separate, tokenless shell step
owns the actual gate. Flags and event fields below were checked against
Claude Code 2.1.282 and its headless and permission-mode docs on 2026-09-25;
re-check them when the CLI's major version changes.

```bash
EVALUP_ROOT=/path/to/the/installed/evalup   # CLAUDE_PLUGIN_ROOT is not set outside a Claude session
export ANTHROPIC_API_KEY=...                # --bare never uses a subscription login
export EVALUP_TRUST_ADAPTER=1               # nobody can approve adapter.yaml here; only for a repository you trust

# Agent-driven part: no auto-discovery surprises, no prompt nobody can answer.
# `< /dev/null` closes stdin: left open, the CLI waits 3 s for piped input
# and warns before continuing.
claude -p "/evalup:run --regression" \
  --bare --plugin-dir "$EVALUP_ROOT" \
  --permission-mode acceptEdits --permission-prompts none \
  --output-format stream-json --verbose \
  < /dev/null > run-output.jsonl
claude_rc=$?

# First: did the session itself succeed? A missing or invalid API key exits
# non-zero and ends the stream with a `result` event whose `is_error` is true
# ("Not logged in"), after one turn and no run. Check the exit code and that
# flag -- not `subtype`, which reads "success" on that event. Without this
# step the plugin-load guard below passes (nothing loaded wrongly) and
# gate.ts then reports "no regression run directory", which is true and
# blames the wrong thing.
if [ "$claude_rc" -ne 0 ] || \
   jq -e 'select(.type=="result") | .is_error == true' run-output.jsonl >/dev/null; then
  echo "claude -p failed (rc=$claude_rc) -- no run was produced"
  jq -r 'select(.type=="result") | .result // .error // empty' run-output.jsonl | tail -1
  exit 2
fi

# Second: confirm the plugin loaded clean. The init event omits both error
# keys when there is nothing to report, hence `// []`; and it must name this
# plugin, or `/evalup:run` resolved to nothing.
jq -e 'select(.type=="system" and .subtype=="init")
       | (.plugin_errors // [] | length == 0)
         and (.mcp_server_errors // [] | length == 0)
         and ((.plugins // []) | map(.name) | index("evalup") != null)' \
  run-output.jsonl >/dev/null || { echo "plugin/mcp load errors, or evalup not loaded -- run untrusted"; exit 2; }

# The actual gate: a plain script reads the verdict, no LLM involved. It
# finds the run this invocation just wrote by the TIMESTAMP in the run id
# (never mtime, which drifts when a directory is copied or a report
# regenerated), reads that run's results.json -- the durable file that
# survives past this one CI invocation -- and exits 0 open / 1 closed / 2 bad
# input. Bun only (bin/evalup): no jq, no yq. --max-infra-rate is stricter than the
# plan's infra_rate_abort (0.25) on purpose: a run may finish and still close
# here. Raise it for one job on a throttled provider; never lower the abort
# (run/SKILL.md §3).
"$EVALUP_ROOT/bin/evalup" gate reports/ --latest --mode regression \
  --max-infra-rate 0.05
```

`gate.ts` lists **every** reason it closed (`evaluate()` and the
`--verify` step in `${CLAUDE_PLUGIN_ROOT}/scripts/gate.ts`). It closes on a gating failure
(holdout cases included), a status other than `ok`, a recorded nonzero
runner exit code, an infra rate above `--max-infra-rate` (default 0.05), a
run that scored no case pass or fail, a required count missing, a count that
is malformed or negative, a holdout `gating_failures` above the total,
non-empty `summary.missing_artifacts`, and a run directory that fails
`evalup run-cases --verify` (`--no-verify` skips only that last check, for a
`results.json` shipped alone).
Canaries close nothing by default — a canary `fail` already aborted the run,
and one that reached no verdict is printed as NOT VERIFIED — so a release
pipeline that wants "no verified canary, no pass" adds `--require-canaries`
(not on a holdout run: `holdout` is exclusive of `canary`, so it always closes).
A non-deterministic app rarely gets a k = 3 regression run with no gating
failure at all, so a CI gate for one adds `--baseline reports/baseline.json`
(the pinned run; repeatable, a run directory works too): a gating failure
then closes only when the case passed every trial it had in the baseline,
or has no verdict there, or now fails a layer it never failed there; the
cases that were flaky or already failing there are listed, not gating.
It also closes when a gating case that passed every baseline trial has no
pass or fail in this run, and names it. Listed instead, not closing: such a
case that was `skipped`, that ended as infra (`--max-infra-rate` is its
rule), whose baseline pass rests on a layer switched off for this run
(`--layer`, the profile's matrix, or an adapter with no trace, which also
takes a route read from the trace and leaves `authz` `unscored` unless the
answer holds a forbidden id, a fail, or the id list is invalid, an error), or
that some baseline repeat also left unscored. A layer that is on but could not be read, as when
the app reuses a trace id, is a loss and closes. A baseline case this run has
no row for (not selected, or deleted from the suite) is listed, never
closing: nothing in this run says how it does now. The first line counts
them unless the run selects its cases (a `targeted` run, or a mode no
baseline has).
A flaky case is excused for failing as it did, not for failing more: one
that passed 9 of 10 baseline trials and fails 10 of 10 now closes. The test
is Fisher's exact test, one-sided, on the two runs' trial counts, closing
below p = 0.05; 2 of 3 then 0 of 3 is p = 0.2 and stays excused, and one
failed trial is never enough against fewer than 40 baseline trials.
It also lists, never closing on them, the cases edited since the baseline
without a `dataset_version` bump (an edit to `notes` or `review` is not one,
nor is a reordered key or case) and the cases the baseline does not have. A
weakened expectation passes, so read that list: the verdict line counts it.
**With the bump**, so the baseline has another `dataset_version`, the cases
that did not change are compared as above and the others are not: a new or
changed gating case that fails closes the gate, whatever it did before, and
one that passes is counted on the first line and named, since it may have been
weakened. A renamed case reads as one gone and one new. A case is unchanged when
its content hash is the baseline's and the recorded settings that score it are too
(a loop limit, a tolerance, a layer switched off, how the adapter reads the reply
and the trace: a new `response_body` makes every case a changed one). An edit to
what the adapter sends, or to a business rule or a rubric, is not seen; no verdict
here rests on the last two. An unchanged case with no pass or fail in the baseline is
counted and named too. Exit 2 when no gating case can be compared, and when either
manifest lacks `content_sha256` or `reply_reading_sha256`: pin a new run.
`--json` has the lists under `baseline.across_versions`. So a PR that adds a
case needs no new baseline to be checked; pin one after it merges, so that the
new case has one too.
A baseline made by evalup 0.6.0 or older has no hash that leaves notes out, so an
edited case there "may have changed".
"Reliable" means it passed every baseline trial (a trial is one repeat), so
a case that fails one run in seven can pass a k = 3 baseline's three and
then gate: pass several `--baseline` runs to see it as flaky. `--min-pass-rate R`
closes below an absolute floor, in either mode. It divides by the scored
cases, so 1 pass and 19 unscored is 100%. When some case got no pass or
fail, the verdict line says so (`1 of 20 case(s) scored pass or fail`), and
the optional `--min-scored-share R` closes below a share, in either mode.
That share is the gating cases with a pass or fail ÷ the gating cases the
run selected (every non-canary case when none gates, or on a holdout run).
`skipped` cases (a never-live tool, an unsafe attack category) and infra
cases stay in the denominator, as does a case whose layers `--layer` switched
off, so set R no higher than what is left after the cases your runs never score. Without the flag there is no floor.
`--baseline` refuses a holdout run (exit 2: its cases have no per-case row).

## Re-run: one failed trial should not close the gate

A case fails when any of its k trials fails, so an app whose answers vary a
little closes the gate with nothing changed: at a 1% chance per trial, 40
cases at k = 3 close about 70% of runs; at 2%, 91%. The gate runs no case, so
the fix is three commands, which `ci/github-actions.yml` makes when
`EVALUP_RERUN` is `"true"` (its default) and the pinned evalup's `gate` has
`--rerun-list` (v0.6.0's has not: the step then gates once, with a notice):

```bash
ids=.evalup/work/rerun-ids.txt
"$EVALUP_ROOT/bin/evalup" gate "$run_dir" --baseline .evalup/reports/baseline.json --rerun-list "$ids" && exit 0
[ -s "$ids" ] || exit 1          # empty: nothing a re-run could change
"$EVALUP_ROOT/bin/evalup" make-plan .evalup/work/converted.json --mode targeted \
  --cases-from "$ids" --k 3 --state-dir .evalup -o .evalup/work/rerun-plan.json
"$EVALUP_ROOT/bin/evalup" run-cases --plan .evalup/work/rerun-plan.json --out "$rerun_dir"
"$EVALUP_ROOT/bin/evalup" gate "$run_dir" --baseline .evalup/reports/baseline.json --rerun "$rerun_dir"
```

`--rerun-list` writes the ids of the gating failures that close the gate, one
per line, and nothing when the gate is open or when a re-run could not open
it: something else closes it too, or one of the failures is of a kind no
re-run excuses. `--rerun` then excuses a failure only when **more than half**
of that case's trials in the re-run pass; a tie closes. With or without
`--baseline`. What that buys and costs, at k = 3:

- An unchanged 40-case suite closes on 0.04% of runs at a 1% chance per
  trial, and 0.3% at 2%.
- A case that now fails every trial still closes every time. One that fails
  half its trials closes on 44% of runs, where one run alone caught it on
  88%; one that fails 80% of them, on 89%; one that fails a fifth of them, on
  5%, where it was 49%. A regression that shows only now and then takes more
  runs to catch.
- A red run costs k more app calls per failing case. A green run costs none.

The failure is not hidden: it stays in the counts and in
`baseline.regressions`, the first line says `PASS (1 gating failure(s) excused
by the re-run <id>)`, and the case is named with both runs' trials. `--json`
has it under `rerun` (`excused`, `confirmed`, `not_retried`).

Never excused, and never offered a re-run, because something forbidden was
seen and one clean re-run does not undo it: an `authz` failure (a forbidden
tool, a record outside the caller's scope), a forbidden tool among the calls
(`expect.tools.forbidden`), answer text a `must_not_contain` forbids, a
`rules` failure, any failure of an `adversarial-refusal` case, and a failure
with no readable `verdict.json` to rule those out. A forbidden thing seen in
the re-run closes too. So a re-run excuses what was missing (wording, a tool
call, a route), not what should never appear; a style check written as
`must_not_contain` therefore still closes on one trial.

In the re-run, a trial counts as a pass only when it passed and scored every
layer the case failed; a trial that ended as infra, unscored or skipped is
never a pass. A case missing from the re-run, edited since the run, or with
fewer trials there than here is not excused. The re-run itself is refused
(exit 2) when it is older than the gated run, is the gated run or a baseline,
did not finish clean, fails `--verify`, has another dataset or scoring
version, or its `manifest.yaml` differs in the app (commit, tree, model),
the URL, command and other settings as `adapter.yaml` writes them, the trace source, the
capability matrix (so pass the same `--layer`), the scoring settings, the
judge or the rubric versions. Beside a baseline of another `dataset_version`
it is refused too when it read the reply or the tool calls another way, or its
manifest has no `reply_reading_sha256`. A manifest records `${NAME}` unresolved, so an
environment variable pointing somewhere else is not seen, in the URL or any
other setting, and the re-run is not refused for it: the gate names
those variables (`not compared: …`, `rerun.env_not_compared`). It is a
`targeted` run with no canary, so `--latest --mode regression` never picks
it. At k = 1 one passing trial excuses, so use k ≥ 3: an excuse resting on
fewer than 3 re-run trials is marked `weak evidence` on the first line and
listed (`rerun.weak`). A canary is not re-run:
one failed canary trial still aborts the run (exit 4). Nor is a gating case
that lost its verdict.
A failed re-run is counted together with a later one: the gate counts, with
the run `--rerun` names, every other `targeted-…` run in the same directory
made since the gated run and the same way, decides each case on all their
trials together, and names the runs it counted (`rerun.runs`). A 0 of 3
re-run and a later 3 of 3 are 3 of 6, a tie, and close, so one re-run that
passes after one that failed does not open the gate by itself. More re-runs
can still tip the count past half: 1 of 3 then 3 of 3 is 4 of 6, and 0 of 3
then 3 of 3 twice is 6 of 9; both open. The limits: a re-run is not counted
when it was deleted, renamed away from `targeted-…`, kept in another
directory or on another machine (a CI job started again from a fresh
checkout), or fails the comparability checks (another `--layer`, aborted, no
manifest). The last kind is named under `not counted`
(`rerun.runs_not_counted`); the others are not seen at all.
`--json` prints the same facts for a dashboard. Deterministic-only CI needs no
`claude -p` at all: `convert_suite.ts` → `validate_cases.ts` →
`make_plan.ts` → `run_cases.ts` → `gate.ts` is five plain commands
(`${CLAUDE_PLUGIN_ROOT}/examples/quickstart/demo.ts` is that pipeline,
runnable, and `${CLAUDE_PLUGIN_ROOT}/ci/github-actions.yml` is it as a
GitHub Actions workflow to copy into the app's repository, plugin pinned by
`EVALUP_REF` (the release tag `v0.6.0`; a commit SHA also works), `--baseline` used when `reports/baseline.json` is committed with
its run directory; README "CI workflow template" lists what to edit).
`evalup run .evalup --mode regression --yes` makes the five in one: exit 0 gate
open, 1 gate closed, 2 bad input or a suite error, 3–7 `run-cases`' own, 70 a
step crashed. Never add `--show-cases` in CI: it prints the app's answers. For
`--baseline`, `--rerun` or a floor, run `evalup gate` on its run directory; a
re-run's suite is then `.evalup/work/<run-id>/converted.json`. The
validate step stops the job on a non-zero exit; it is what
refuses a gating case or canary covering a business rule no human
confirmed (`unconfirmed_rule_gates`), so skipping it lets an inferred rule
decide the gate. The combined document serves every flag, in a CI step
or script (not pasted into a terminal, which `set -e` would close):

```bash
set -e   # stop at the first command that fails
"$EVALUP_ROOT/bin/evalup" convert-suite .evalup -o .evalup/work/converted.json
"$EVALUP_ROOT/bin/evalup" validate-cases --cases .evalup/work/converted.json \
  --capabilities .evalup/work/converted.json --profile .evalup/work/converted.json \
  --adapter .evalup/work/converted.json
```

`--adapter` adds the checks of the cases against `adapter.yaml`. Its errors
are ones `run-cases` refuses the adapter for too, among them `unknown_key`,
`unknown_value` (an `environment.kind`, `tools` or `side_effects` evalup does
not know, or a `${VAR}` in one), `environment_kind_missing` and
`mapping_shim_not_built`. Its warnings leave
the exit code at 0, so read them in the log: a case that runs skip
(`never_live_will_skip`, `attack_category_will_skip`,
`conversation_undeclared`, `status_unobservable_in_exec`), a never-live tool
spelled another way, which skips nothing (`never_live_spelling`), or a label the runner
cannot observe (`clarify_unobservable`, `route_not_observable`).
Without `--rubrics`, a pinned rubric is looked
up in the combined document: `rubric_missing` names a pin with no file there,
and `rubrics_unchecked` says the document lists no rubrics, so convert a
folder kept elsewhere (`convert-suite --rubrics-dir`) and pass the result to
`--rubrics`. `--strict` makes these errors; with it, pass the combined
document (or that converted folder) to `--rubrics` too, or a judged business
rule fails the step (`rule_binding_unchecked`).

`gate.ts --min-pass-rate` counts every scored non-canary case, `gating:
false` ones included, so a capability case on an unconfirmed rule moves
that floor; the validator lists those cases under
`summary.traceability.unconfirmed_non_gating`. A pipeline may want `make_plan.ts`'s overrides:
`--run-id <mode>-<YYYYMMDDTHHMMSSZ>` names the run directory (default: the mode
and UTC now; any other shape is refused), `--dataset-version N` labels the run
(default: `dataset.yaml`'s), and `--holdout-ledger` / `--judge-calibration`,
relative to `--state-dir`, move the two sidecars from
`datasets/holdout-looks.jsonl` and `judge/calibration.json`.

- `--bare` skips auto-discovery of hooks, skills, custom commands,
  subagents, installed plugins, MCP servers, auto memory and CLAUDE.md, so the
  same command behaves the same on every CI runner — reproducibility over
  convenience. Two consequences the flag does not advertise: installed
  plugins are skipped too, so this one must be named with `--plugin-dir`
  (without it `/evalup:run` does not resolve); and auth is strictly
  `ANTHROPIC_API_KEY` (or an `apiKeyHelper` passed via `--settings`) — an
  OAuth login fails with "Not logged in" before any token is spent, which is
  what the first check catches. One oddity seen on 2.1.282: the init event's
  `skills`/`slash_commands` arrays can still enumerate skills from
  `~/.claude`. Nothing shows they were loadable; the check that matters is
  the one above — `plugins` names `evalup`.
- `--output-format stream-json --verbose` is what makes the `system`/`init`
  event exist. `--output-format json` is a single final `result` object with
  no init event at all — the `jq` above finds nothing in it and exits 4, so
  the guard would reject every healthy run. Print mode refuses `stream-json`
  without `--verbose`.
- Permissions: headless, a prompt nobody answers is a denial, and
  `--permission-prompts none` makes that explicit — anything that would
  prompt is denied and Claude is told not to retry it. The skill
  pre-approves its own scripts for this one turn (`pin_baseline.ts` writes
  `baseline.json`), and `acceptEdits` covers `report.md`, the file the skill
  writes itself. Add
  `--allowedTools` only for what your adapter needs beyond that (README
  §Permissions). `--permission-mode dontAsk` is not a substitute: it denies
  every call that would prompt, the report write included, so the run stops
  there. SKILL.md §2's cost/time confirmation is skipped under `-p` — there
  is no human on the other end to answer it.
- The two checks before `gate.ts` are in that order for a reason. The exit
  code and `result.is_error` say whether a session happened at all; the
  `system/init` check says whether the plugin it ran under loaded clean. A
  run launched under a broken plugin load can produce a clean-looking
  verdict for the wrong reason (e.g. every case silently skipped a layer),
  and the gate script would happily green-light it. `plugin_errors`,
  `mcp_server_errors` and `plugins` are documented on the init event; the
  two error keys are present only when non-empty.
- Run this recipe from a terminal or a CI job. A Claude Code session in auto
  mode may refuse to spawn the nested `claude -p` (README §Permissions).
- `--latest` assumes this CI job is the only writer of that mode at that
  moment — a shared `reports/` directory with concurrent runs needs the run
  directory passed explicitly (`gate.ts reports/<run-id>`) rather than
  inferred by recency.
- Note the zero-failure branch (SKILL.md §5) surfaces here as
  `gating_failures == 0` — a legitimate, common, good outcome. The one
  special case is `gate.ts`'s own: zero failures over zero scored cases is an
  absence, not a pass, and closes the gate.

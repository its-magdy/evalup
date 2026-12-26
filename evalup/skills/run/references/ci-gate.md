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
takes `authz` and a route read from the trace), or that some baseline
repeat also left unscored. A layer that is on but could not be read, as when
the app reuses a trace id, is a loss and closes. A case this run did not select has no row and
is not mentioned.
It also lists, never closing on them, the cases edited since the baseline
without a `dataset_version` bump (an edit to `notes` or `review` is not one,
nor is a reordered key or case) and the cases the baseline does not have. A
weakened expectation passes, so read that list: the verdict line counts it.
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
`--json` prints the same facts for a dashboard. Deterministic-only CI needs no
`claude -p` at all: `convert_suite.ts` → `validate_cases.ts` →
`make_plan.ts` → `run_cases.ts` → `gate.ts` is five plain commands
(`${CLAUDE_PLUGIN_ROOT}/examples/quickstart/demo.ts` is that pipeline,
runnable, and `${CLAUDE_PLUGIN_ROOT}/ci/github-actions.yml` is it as a
GitHub Actions workflow to copy into the app's repository, plugin pinned by
`EVALUP_REF` (the release tag `v0.6.0`; a commit SHA also works), `--baseline` used when `reports/baseline.json` is committed with
its run directory; README "CI workflow template" lists what to edit). The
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
spelled another way, which runs do not skip (`never_live_spelling`), or a label the runner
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

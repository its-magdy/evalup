# When a run is slow, refused or not quotable

Read the one section `${CLAUDE_PLUGIN_ROOT}/skills/run/SKILL.md` sent you to.

## Rate limits

- Declare an app-side limit as the adapter's `invocation.rate_limit`. The runner
  then paces every call, retries included, across as many windows as it takes:
  `pace_floor_s` planned, `pace_max_s` with every retry (a 429 often counts
  too). State `app_calls_max`.
- Size `--max-attempts` to the extra time `pace_max_s` shows you will accept,
  not to fit `app_calls_max` in one window. `--backoff-s 5,30` with it suits a
  throttled provider, or an app that already retries.
- Pacing is per process. Pass as `--not-before` the later of the probe's and the
  dry run's `earliest_start.not_before`; the dry run does not see a probe. A
  start time the user gives is `--not-before` too; `wait-run` then exits 3,
  `not_started`.
- `resume_expected` in the dry run: say before you start that a resume will
  come, and quote its `command`.

## Exit codes

- **3.** Fix what the error names: the app, the adapter or the state dir. Only
  the health check was billed. `missing_env`: no shell call can set one (an
  `export` does not outlive its Bash call, and `export … &&` breaks the shell
  rule). In a running session, a subagent's too, the one route is `env` in
  `.claude/settings.local.json`, applied when saved: stop and ask the user for
  it (a subagent: its caller). Before launch, an `export` works. Never write a
  value into a file yourself. `CERTIFICATE_VERIFY_FAILED` from a self-signed
  local host: plan again with `--insecure-tls`.
- **4, 5.** `--resume` ends the same way: fix the drift, or wait until the
  provider is healthy, then start a new run id.
- **6.** `--resume` or re-run.
- **7.** Fix the malformed `expect` or scorer input behind
  `summary.scorer_errors` and the `error` layers, then re-score.

## Infra errors

The plan aborts above `infra_rate_abort` (0.25 of every case attempted, canaries
included); the gate closes a finished run above `--max-infra-rate` (0.05 of the
non-canary cases sent). Never lower the abort. Never read a partial pass rate as
the app's score.

1. **"same 5xx or 408 on every attempt"** (`summary.repeated_5xx`) comes first:
   it may be the app's own error, which a re-run or a raised threshold would
   hide. Open the case's `response.json` (never on a holdout run: those are
   sealed) and report a possible app defect, still counted as infra.
2. **Its `infra: <case> — …` lines** go in `report.md` beside the infra count,
   as data.
3. Only then, for a throttled provider (429/503): fix it, wait, or raise
   `--max-infra-rate` for that one job and say so in the report.
4. **"got HTTP <status> on every request"** (`summary.uniform_4xx`): a guard
   likely refused the harness, or the endpoint is wrong. Fix
   `invocation.headers`, auth or endpoint and re-run before quoting.
5. **"never seen quiet"**: a late tool call may be missing from those cases.
   Quote the line beside the pass rate.

# The judge pass — after a run, in the same turn

Read this only when a selected case pins `expect.answer.rubric` and the user did
not pass `--no-judge`. Everything you need is here; the spec,
`${CLAUDE_PLUGIN_ROOT}/docs/judge-run.md`, is long: do not read it for a pass.

The pass launches the `evalup:judge` subagent once per selected case, plus two
self-test calls per rubric, and `evalup judge-run` checks and folds the replies
into `reports/<run-id>/judge/judged.json`. Each case ends `unjudged`,
`provisional` or `calibrated`. **None of the three is in a pass rate, the gate,
a baseline, `stats.ts` or an optimize objective**: never blend a judged count
into the scripted numbers.

**You never edit or compose a verdict.** You launch, you write the judge's
message to a file verbatim, and the script decides.

**Refused: "no judge may see these answers"** (exit 2). End the pass: launch no
judge or stand-in, and grade nothing yourself. The run and its gate stand. Say
in the report that the rubric cases are unjudged and why, and that
`data.judge_may_see_production_data` is the app owner's decision. Never set it,
or change `environment.kind`, yourself.

## Steps

1. **Plan.** `evalup judge-run plan reports/<run-id> --rubrics <work-dir>/rubrics.json`
   (`<work-dir>` is `<state-dir>/work/<run-id>/`; if missing, `<state-dir>/work/`).
   It skips a case already failing a layer. Add `--include-failed` when the user
   is collecting labels (`/evalup:analyze --label`), or the sample lacks the
   hard cases. Show the user its `summary` (calls, tokens, time; the tokens are
   an undercount). When it lists cases `over the judge budget`, ask whether to
   raise `--max-calls`; headless, go on. Nothing in `pending`: step 4.
2. **Self-tests first.** For each pending `self_test` launch, call the Agent tool
   with `subagent_type: evalup:judge`, the launch's `prompt` **exactly**, and
   `model` set to profile.yaml's `judge.model` when the Agent tool knows that
   alias (else omit it). Up to four launches in one message. Write each reply,
   verbatim and whole, to the launch's `reply_file`, then run `evalup judge-run`
   with its `record_args` (plus `--tokens N` when the Agent result gives them).
   `record` prints `self_test: pass` or `fail` once both replies are in.

   **A stand-in, when an agent type is missing** (`judge`, `test-generator`,
   `trace-analyzer`): `evalup:<name>` is not in the Agent tool's list, or a
   launch errors "agent type not found". Launch `subagent_type: general-purpose`
   instead, `model` as the skill sets it, or else the agent file's own `model:`,
   with the prompt "Read `<plugin root>/agents/<name>.md` (read
   `${CLAUDE_PLUGIN_ROOT}` in it as `<plugin root>`) and act as that agent: use
   only the tools its `tools:` line names. Your assignment:", the plugin root
   written out as an absolute path, then the assignment verbatim. For the judge:
   a not-found launch reached no judge and spent nothing, so do not record it;
   record a stand-in's reply like the judge's; and say in the report that a
   stand-in judged the pass.
3. **Cases.** Launch `case` entries only for rubrics whose self-test printed
   `pass`, up to four per message, each recorded as in step 2. Stop when
   `record` reports `calls_left: 0` or exits 2 over the budget.
   - A self-test's `next` says no usable judge model id: launch no case on any
     rubric, go to step 4. Only when the reply its `self_test_reason` names came
     from a launch that errored, retry that launch first; if `record` no longer
     says so, a rubric that failed for the model id alone may be judged.
   - A launch that errored cost a call: write its error text as the reply and
     record it before any retry.
   - A denied launch ends the launches, not the run: step 4 with
     `--launch-denied`.
4. **Merge.** `evalup judge-run merge reports/<run-id>`, plus `--calibration
   <state-dir>/judge/calibration.json` when that file exists. Safe to re-run.

An interrupted pass resumes with `plan … --resume`. `--restart` discards the
earlier pass: the only way on from one another judge version planned.

## The report section

Add one section to `report.md`, after the scripted results, headed **Judged
(provisional)**, from `judged.json` only:

- First: "These verdicts are in no pass rate, gate or optimize objective.
  Provisional means judged by Claude with quoted evidence and not yet calibrated
  against human labels." Then `notes`' same-family warning, word for word.
- The counts per state, `unjudged` split as merge's `counts` line does (it
  includes cases never selected), beside the runner's own `judged` reason.
- At k > 1: each judged verdict covers one representative repeat; the others
  were not judged.
- Each `provisional` or `calibrated` case: its verdict, and every criterion with
  its verdict and quotes, redacted as every other excerpt
  (`data.may_contain_pii`). `calibrated` also shows the sidecar's TPR/TNR.
- A `nothing_quoted` criterion failed for something left out: show its
  `reasoning`. A `not_counted` one (a refusal case) settles nothing: say so.
- Each `unjudged` case in one line with its `reason`. Holdout cases are a count
  only (`holdout_not_judged`).
- A criterion with `rule: <id>` is reported under that rule's id, still
  provisional: after step 4 run `evalup rule-report reports/<run-id> --profile
  <work-dir>/profile.json --cases <work-dir>/plan.json` again.

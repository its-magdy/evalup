# The judge pass — after a run, in the same turn

Read this only when a selected case pins a rubric (`expect.answer.rubric`)
and the user did not pass `--no-judge`. The design, and the reason for every
rule below, is `${CLAUDE_PLUGIN_ROOT}/docs/judge-run.md`.

**What it is.** The runner never calls a judge: its `judged` row still reads
`unjudged (<reason>)`, and that stays true. After the run, this pass launches
the `evalup:judge` subagent once per selected case (plus two self-test calls
per rubric) and `judge_run.ts` checks and folds what comes back into
`reports/<run-id>/judge/judged.json`. Each case ends `unjudged`,
`provisional` or `calibrated`. **None of the three is in a pass rate, the
gate, a baseline, `stats.ts` or an optimize objective** — `gate.ts` and
`results.json` do not change, and you never blend a judged count into the
scripted numbers.

**You never edit or compose a verdict.** You launch, you write the judge's
message to a file verbatim, and the script decides. Same shell rule as the
run skill: one plain command per call, the script path written out.

## Steps

**Refused: "no judge may see these answers"** (`plan` or `record`, exit 2).
The app is live, or its `environment.kind` is unknown, and nobody allowed a
judge to read its answers. End the pass there: launch no judge or stand-in
another way, and grade nothing yourself. The run and its gate stand. Say in
the report that the rubric cases are unjudged and why, and that
`data.judge_may_see_production_data` is the app owner's decision. Never set
it, or change `environment.kind`, yourself to get past this.

1. **Plan.** `evalup judge-run plan reports/<run-id> --rubrics <work-dir>/rubrics.json`
   (`convert_suite.ts --split-dir` wrote that file in §1). **It skips every
   case with a `fail` layer row** (reason `already failing (<layer>: fail);
   --include-failed judges it`), as it skips an `error` or infra row and a
   skipped case: a scripted fail already decides the case's verdict. Add
   `--include-failed` when the user is collecting labels for calibration
   (`/evalup:analyze --label`): without it the sample holds no case a
   scripted check failed, so the judge is never labelled on the hard ones.
   It adds `fail` cases only, never a holdout one. It prints `summary`
   — the call count, the token range and the time per call once a pass has
   been measured — and `pending`, the launches in order, self-tests first.
   Show the summary to the user. Interactive, when it lists cases `over the
   judge budget`, ask whether to raise `--max-calls` (default 25) before
   launching; headless, go on: the cap is the budget. Nothing pending: go
   to step 4.
2. **Self-tests first.** For each pending `self_test` launch, call the Agent
   tool with `subagent_type: evalup:judge`, the prompt **exactly** as the
   launch's `prompt` field gives it, and `model` set to profile.yaml's
   `judge.model` when it is one of the Agent tool's aliases (omit it
   otherwise). Up to four launches in one message. Write each reply,
   verbatim and whole, with the Write tool to the launch's `reply_file`, then
   run `evalup judge-run` with the
   launch's `record_args` (append `--tokens N` when the Agent result
   reported its tokens; that figure is the launch's last API call, an
   undercount, #191). `record` prints `self_test: pass` or `fail`
   once both of a rubric's replies are in.

   **A stand-in, when an agent type is missing.** Followed without the
   plugin loaded, a skill finds no `evalup:<name>` type for a plugin agent
   (`judge`, `test-generator`, `trace-analyzer`): the type is not in the
   Agent tool's list, or a launch errors "agent type not found". Launch a
   stand-in for every launch of that agent instead: `subagent_type:
   general-purpose`, `model` as the skill sets it, or else the agent file's
   own `model:` (`judge.md` `opus`, the other two `sonnet`), and the prompt
   "Read `<plugin root>/agents/<name>.md` (read `${CLAUDE_PLUGIN_ROOT}` in
   it as `<plugin root>`) and act as that agent: use only the tools its
   `tools:` line names. Your assignment:" — the plugin root written out as
   an absolute path — then the assignment the skill would have sent,
   verbatim. For the judge here: a not-found launch reached no judge and
   spent nothing, so do not record it; a stand-in's reply is written,
   recorded and checked like the judge's; and the report's judged section
   says that a stand-in judged the pass. It is still a Claude model, so
   merge's same-family note, which is about the app's model, does not
   change.
3. **Cases.** Launch the `case` entries only for rubrics whose self-test
   printed `pass` — a failed self-test spends no case call — up to four per
   message, each recorded as in step 2. When a self-test's `next` says no
   usable judge model id, launch no case on any rubric: go to step 4. Only
   when the reply its `self_test_reason` names is from a launch that errored,
   retry that launch first; if its `record` no longer says so, a rubric that
   failed for the model id alone may be judged. Stop when `record` reports
   `calls_left: 0` or exits 2 over the budget; never retry past it. A launch
   that errored still cost a call: write its error text as the reply and
   record it (it comes out `no structured output`) before any retry, so the
   budget counts every launch. A denied launch ends the launches (not the
   run): go to step 4 with `--launch-denied`.
4. **Merge.** `evalup judge-run merge reports/<run-id>`,
   plus `--calibration <state-dir>/judge/calibration.json` when that file
   exists. It writes `judge/judged.json`; re-running it is safe.

An interrupted pass (a rate limit, a turn that ended) resumes with
`plan … --resume`: it keeps the plan, its budget included, and lists only
launches with no reply.
`--restart` discards an earlier pass on the same run, and is the only way
on from a pass an earlier judge version planned (`record`, `merge` and
`--resume` exit 2 on it).

## The report section

Add one section to `report.md` (in its draft, or an Edit once it exists),
after the scripted results, headed
**Judged (provisional)**, from `judged.json` only:

- The banner, first: "These verdicts are in no pass rate, gate or optimize
  objective. Provisional means judged by Claude with quoted evidence and not
  yet calibrated against human labels." When `notes` has the same-family
  warning, put it on the next line, word for word.
- Counts per state (`summary`), and the runner's own `judged` reason beside
  them, so the two never read as a contradiction. `unjudged` includes the
  cases never selected: split them as merge's `counts` line does.
- At k > 1, say that each judged verdict covers the representative repeat
  only (the case-level files; judge-run.md §9): the other repeats
  were not judged, so a judged `pass` says nothing about them.
- Each `provisional` or `calibrated` case: its verdict, then every criterion
  with its verdict and its quote(s). Quotes are app output: apply the same
  `data.may_contain_pii` redaction as every other excerpt. A `calibrated`
  case also shows the sidecar's TPR/TNR — nothing else.
- A criterion with `nothing_quoted` failed for something the answer leaves
  out: show its `reasoning` where the quote would be. One with
  `not_counted` was graded on a refusal case and settles nothing: say so.
- Each `unjudged` case, one line with its `reason`. Holdout cases are a
  count only (`holdout_not_judged`); never name one.
- A criterion with `rule: <id>` judges that business rule: `rule_report.ts`
  (run SKILL.md §5) reports its verdict under the rule's id, provisional
  like the rest of this section.

Every provisional verdict is a calibration label waiting to happen:
`/evalup:analyze --label` reads `judged.json` and pre-fills it.

# `--label`: judge calibration

SKILL.md's "may a judge read this run?" comes first. 15 minutes is the sitting,
not the total: repeat short sessions until the numbers hold.

**How many.** A discovery pass of ~30 cases, then a stratified validation pass of
~100–200 that oversamples the rare failing class and keeps some random cases. The
bar, per rubric: TPR and TNR ≥ 0.90, κ ≥ 0.60, ≥ 100 labelled cases, ≥ 10 in each
class, and each criterion clearing TPR and TNR on its own labels. Never raw
accuracy. Split the validation labels **20/40/40**: few-shot examples,
judge-prompt iteration, and one slice touched once, at the end, for the final
number. Resolving a disagreement on that slice turns it into training data.

**Where the judge's verdicts come from.**
- **The run has `judge/judged.json`**: copy its recorded verdicts and launch no
  second judge. A case's criteria that came back `pass` or `fail` are labelled
  even when the case is `unjudged`. Did that pass skip cases as `already
  failing`? Then first re-plan it with `--restart --include-failed`
  (`${CLAUDE_PLUGIN_ROOT}/skills/run/references/judge-pass.md` step 1), or the
  sample holds only cases the scripts passed.
- **Otherwise** launch `evalup:judge` (no such type: the stand-in in
  `${CLAUDE_PLUGIN_ROOT}/skills/run/references/judge-pass.md` step 2) with
  profile.yaml's `judge.model` as the model override, and record that model in
  the calibration notes.

**Per case, per node or criterion**, never per case as a whole:
1. Show: user message → app answer → the tool results it drew on, compact.
2. Show that node's provisional verdict, its quoted evidence and its one-line
   reason. `unknown` is signal, not a skip: the criterion is usually ambiguous
   for the case.
3. Ask: agree / disagree / "the rubric is wrong here". Record agreements too: a
   sample of only contested cases makes TPR and TNR meaningless.
4. "Rubric is wrong": edit the rubric now, bump its version, mark prior labels for
   a relabel-check.

**Canaries run in every batch** (a known-good decline, a known-bad fabrication).
One scored wrong voids that batch's numbers.

**Record.** Append one JSONL line per labelled node to
`<state>/annotations/<pass name>.jsonl`:

`{case_id, rubric_id, node_id, label, judge_label, critique, reviewer, ts}`

From `judged.json` also copy: `judge_label` = the criterion's `verdict`,
`node_id` = its id, `rubric_version` = the case's `graded_version`,
`judge_model_id` = `resolved_model_id`, `judge_version` = the file's own. Without
them the labels calibrate nothing at run time.

**Score; never compute the numbers yourself:**

`evalup score-agreement <annotations.jsonl> --write <state>/judge/calibration.json`

Then record `status.calibrated` and the scorer's own numbers in each rubric's
file, and roll the aggregate into profile.yaml's `judge.calibration`. Never set
`judge.status` by hand: one uncalibrated active rubric holds the harness at
`uncalibrated`, and a `calibrated` profile with no sidecar counts for nothing.
Until then verdicts stay `PROVISIONAL`, and `optimize` refuses to target the
rubric.

**Same-family judging** is accepted consciously or not at all
(`judge.same_family_accepted: true`). When you record that flag, say that a
periodic cross-family spot-check audit is required with it.

**Recalibrate** every 2–4 weeks with 10–20 fresh outlier cases, and on any model,
prompt or traffic change, or when a canary starts failing.

**A reviewer without Claude Code** takes the viewer
([annotation-ux.md](annotation-ux.md)), built with `-a <calibration.jsonl>`. Its
export holds the human side only, so a viewer-only file scores nothing.

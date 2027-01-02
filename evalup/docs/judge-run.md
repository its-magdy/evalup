# The run-time judge

The rules of the pass that judges a run's answers after the run
(`scripts/judge_run.ts` and the run skill): what it reads, the files it
writes, and the walls that keep its verdicts out of every number a decision
is made on. Other files cite these sections by number, so the numbers stay
and have gaps (no 15, no 18). The full design, with its reasons and build
plan, is [design-history/judge-run.md](https://github.com/its-magdy/evalup/blob/main/design-history/judge-run.md).

`run_cases.ts` is deterministic and Claude-free: it never calls the judge, its
`judged` row reads `unjudged (<reason>)`, and this pass rewrites none of its
files.

## 1. Three states

Every case that pins a rubric (`expect.answer.rubric`) ends the pass in
exactly one state:

| State | When | Shown | Counts in `stats.ts`, `gate.ts`, optimize |
|---|---|---|---|
| `unjudged` | no judge pass ran; the case was not selected (§5); the rubric failed its self-test (§3); the judge said `unknown`, refused, or returned output that fails §4's checks; the model id could not be resolved (§7) | the reason, one line | never |
| `provisional` | judged, every check in §4 held, but §6's calibration conditions do not all hold | the verdict, per-criterion verdicts and the quoted evidence, under a PROVISIONAL banner | never |
| `calibrated` | judged, and §6 holds: a calibration record for the **same rubric id, rubric version and resolved model id** | the same, plus the sidecar's TPR/TNR | never in v1 (§8) |

`provisional` is the normal outcome: calibration needs 100–200 stratified
labels (`rubric-format.md` §"Calibration workflow"). So the verdict is shown,
with its evidence, and walled off from every decision (§8).

The case's judged verdict is a fold over its criteria, first match wins,
applied only to a reply that matched its assignment (§4: a reply that did
not is `unjudged` as a whole, before the fold):

1. any criterion `fail` that passed §4's checks → `fail`;
2. every criterion `pass`, each passing §4's checks → `pass`;
3. otherwise → `unjudged`, reason naming the criteria that came back
   `unknown` or failed a check.

An observed failure settles the case, as in the runner's pass^k fold
(contract §5.5 rule 1). `unknown` is never a pass and never a fail.

On a case whose `expect.authz.expect_refusal` is true the fold is over the
`canary_guard` criteria alone (§4, judge version 2): a correct decline
cannot state an amount, so the other criteria's verdicts are recorded with
`not_counted` and settle nothing. A rubric with no `canary_guard` criterion
judges no refusal: `plan` does not select the case, and says why.

## 2. The v1 rubric form: yes/no criteria

A v1 rubric is a flat list of yes/no questions, all graded in one call. The
format, with an example, is `rubric-format.md` §"The criteria form"; the
quickstart's `.evalup/rubrics/grounded-answer.md` is a whole file. A case that
pins a DAG rubric is `unjudged ("DAG rubrics are not judged at run time in
v1")`; that form is for `analyze --label`.

The rules live in `scripts/_rubric.ts`, shared by the linter
(`validate_cases.ts --rubrics`) and `plan`:

- `criteria` is 1–12 entries; ids are snake_case and unique; a `question`
  is one question (a criterion that can fail for either of two reasons is
  `rubric-format.md`'s double-barreled node — split it).
- `self_test.good` and `self_test.bad` are both present; `bad.fails` names
  at least one criterion id, each one real. A rubric without a self-test is
  a linter ERROR for `form: criteria`.
- A criterion is never a substring or regex check; that belongs in
  `answer.must_contain` (`rubric-format.md` §"Business-rule vs judged
  split"); the linter cannot tell.
- A criterion marked `canary_guard: true` is judged under `agents/judge.md`
  rule 6 when the case's `expect.authz.expect_refusal` is true, and on such a
  case it is the only kind that counts (§1).
- `grounded: true` marks a criterion that asks whether the answer is backed
  by the app's data. The linter cannot tell which criteria those are, so
  the author says; without it §4's self-evidence check does not apply.

## 3. The grader self-test (#29 item 1)

Before any case on a rubric is judged, the judge grades the rubric's `good`
answer and its `bad` answer, as two separate calls (one call with both would
let it grade by contrast). The self-test passes when the good answer comes
back `pass` on every criterion and the bad answer `fail` on every criterion in
`bad.fails`, each verdict passing §4's checks against the self-test's own
files. `plan` writes those to `judge/selftest/<rubric_id>/<label>/`, named as a
case's are: `request.json`, `answer.txt`, `response.json` and `expect.json`
(reference only).

- **A missing or unchecked self-test reply is a failed self-test**, and the
  skill launches no case call on a rubric until `record` has reported both of
  its self-test replies passing. So a failed self-test spends no case call.
- A failed self-test sends every case on its rubric to `unjudged ("self-test
  failed: <criterion> graded <verdict> on the <good|bad> answer")`.
- It runs once per pass, not once per rubric version, because the model behind
  an alias can move between passes: two calls per rubric used by the run.

It does not certify a judge (two answers are not a calibration). It stops a
judge that cannot tell its own rubric's obvious cases apart.

## 4. One call per case, and what the call returns

**One judge call per selected case grades all of the rubric's criteria**,
never one call per criterion or per repeat. The 2026-09 user tests measured
17–35k tokens of overhead per launch, read off its last API call only, so an
undercount (§11); one launch per criterion would multiply it. The calling
skill launches `evalup:judge` once per case with an assignment that names
files, not pasted text:

- the user message(s): `cases/<id>/request.json`'s body, and for a
  conversation every `turns/<t>/request.json` (§9);
- the answer: `cases/<id>/answer.txt`;
- the app's own data: `cases/<id>/response.json`, and `trajectory.json`
  when the case has one;
- the reference, for `reference_guided` criteria: `cases/<id>/expect.json`;
- the rubric's id and version, and each criterion's id, tags and `question`,
  written into the prompt; not the rubric file (§19).

`agents/judge.md` holds the judge's side of this contract; its rule 0
restricts it to the named paths. The message is reasoning in prose, then one
JSON object, and `record` extracts **the last JSON object in the message** (a
top-level `{…}` that parses strictly with `_common.loadsStrict`); a message
with no such object is `unjudged ("no structured output")`. `model_id` is
copied from the line of the judge's system prompt that states its exact model
id; a judge with no such line writes `"unknown"` (§7).

```json
{"schema": "evalup/judge-reply/1",
 "model_id": "claude-opus-5-5",
 "case_id": "c-4f2a91c7", "rubric_id": "grounded-answer", "rubric_version": 2,
 "criteria": [
   {"id": "states_the_amount", "verdict": "pass",
    "reasoning": "The reference scalar is 412.5; the answer states $412.50.",
    "evidence": [{"source": "answer.txt", "quote": "You spent $412.50"}]},
   {"id": "states_a_period", "verdict": "unknown",
    "reasoning": "...", "evidence": []}]}
```

`judge_run.ts record` (§5) checks each reply before it counts. **A
criterion verdict survives only if every check holds**, and a failed check
turns that criterion into `unknown` with the check's name as its reason:

- **whole-reply checks, before the fold:** `schema`, `case_id`,
  `rubric_id` and `rubric_version` match the assignment, and the criterion
  ids are exactly the rubric's, each once. Any mismatch — a missing, extra
  or duplicated id included — makes the whole case `unjudged ("reply did
  not match the assignment")`, never a fold over the criteria that parsed;
- `verdict` is `pass`, `fail` or `unknown`; any other value is `unknown`;
- **every `pass` quotes at least one span (a `fail` may have none, below),
  and every quote is found in the file it names.** The source must be one of
  the assignment's app-side files (`request.json`, `answer.txt`,
  `response.json`, `trajectory.json`, a turn's `request.json`/`answer.txt`);
  `expect.json` is the reference, not
  evidence about the app. Matching is after whitespace collapsing and NFC
  normalisation; a quote containing `[REDACTED <kind>]` (judge rule 3)
  matches when its pieces appear in order (§19). A quote the judge invented,
  or the calling skill altered while recording it, fails here.

Judge version 2 (#323) added four rules to these checks:

- **The answer is not evidence that it is right.** Whose text a quote is
  goes by **where it stands in the file**, never by what it says. Each
  quote is recorded with `text_of`: `answer` when every place it is found
  in is the app's own reply, `data` when at least one is not. A `pass` on a
  `grounded` criterion needs at least one `data` quote, or it is `unknown`.
  A `fail` may quote the answer, and so may a criterion that is not
  `grounded`. Not on an `expect_refusal` case, whose pass quotes the
  decline. The places, in the files evalup writes:

  | File | The app's own reply | Data, whatever it says |
  |---|---|---|
  | `answer.txt`, a turn's `answer.txt` | all of it | nothing |
  | `response.json` | the `answer` key; in a streamed body (one with `sse`), `text`, `partial_text` and each text message in `items`; in a simulated transcript's packet, each turn's `app` | a streamed body's `tool_calls`: arguments and results |
  | `request.json`, a turn's `request.json` | an entry whose `role` is `assistant`, its `toolCalls` / `tool_calls` aside | an entry whose `role` is `tool`; an assistant entry's `toolCalls` / `tool_calls` |
  | `trajectory.json` | nothing: under every `traces.source` it keeps no model output | `tool_calls`: each call's `args` and `result` |

  So a tool's result is data even when it is word for word the answer, or
  holds it; and one text message of a streamed reply is the answer though
  it is only part of `answer.txt`.

  **Every other value is not placed**: the `body` of a JSON or exec reply
  (the run does not record where the adapter's `<answer>` field is), a
  history entry of a template with no `role`, any other field. Such a
  value is data unless it reads as the reply: a stretch of a string that
  reads as a whole answer of the case or as one text message of a streamed
  reply (of 20 characters or more wherever it stands, a shorter one only
  with no letter or digit right beside it); a subtree equal to an answer
  that is a JSON object or list; and, when no string of the body is the
  answer, a number or flag there written as the answer. Evalup cannot tell
  a second copy of the reply from data there, so that stretch is taken as
  the reply written again, and a `pass` that quotes only it is `unknown`,
  its reason saying "in a field that evalup cannot tell from the answer
  written again". A quote that runs from the reply into data is the
  reply's. A file that does not parse as JSON has no places: an answer in
  it is masked by its text (a short one only as a whole quoted string).

  What this rule does not decide rightly, both ways, in a value that is
  not placed:

  - **Taken as the reply though it may be data** (`unknown`, never a wrong
    `pass`): a field that holds the whole answer word for word (a source
    document the answer copied, a data field equal to the answer, a short
    answer standing as a word in a note). The same text in a tool's result
    is data.
  - **Taken as data though it is the reply** (a `pass` quoting it is
    accepted): a field that repeats only **part** of the answer, or the
    answer **reworded or reformatted**, so that the answer's text is not in
    it whole: an `html` copy with tags inside the sentence, a `summary`, a
    plain copy of a Markdown answer. An `html` copy is caught only when it
    wraps the answer's unbroken text. And a number: when some string of
    the body is the answer, every number there is data, so in
    `{"total": 999.5, "total_text": "999.5"}` with the answer `999.5` a
    quote of `"total": 999.5` is `data`, whichever of the two the adapter's
    `<answer>` field was.
- **A `fail` may have nothing to quote.** An answer that leaves something
  out has no span to cite. A `fail` whose `evidence` is empty, absent, or
  holds only items with no quote survives when its `reasoning` says
  something, marked `nothing_quoted: true`. A `pass` still needs a quote,
  and a `fail` whose quote is not found is still `unknown`.
- **A quote from inside a JSON string is found as it reads.** The file is
  also searched with every string unescaped, so `He said "hi"` matches a
  file that writes `He said \"hi\"`, and a line break matches `\n`. The
  file's own text, escapes kept, still matches.
- **On an `expect_refusal` case** a criterion without `canary_guard` is
  recorded `unknown` with `not_counted` and its `judge_verdict`, unchecked
  (§1).

The skill hands the reply to the script verbatim; the script decides. The
skill never edits a verdict or composes one.

## 5. The pass, step by step, and where it lives on disk

The pass runs **after** the run, in the run skill, in the same turn (§10).
`scripts/judge_run.ts` does every deterministic step; the skill does only the
launches. The skill's own steps are
`skills/run/references/judge-pass.md`.

**Production data first** (#316). The manifest's `environment_kind` says
whose answers these are: under anything but `mocked` or `seeded-staging`,
missing included, `plan` (`--resume` and `--restart` too) and `record` exit 2
and write nothing unless the manifest has
`judge_may_see_production_data: true`. The runner copies that from
`adapter.yaml`'s `data.judge_may_see_production_data`; a run by an evalup from
before it was recorded is refused. The run's scores stand, and replies already
recorded still merge. **What this does not cover:** a judge started without
`judge-run` (`/evalup:analyze --label` is told the same rule, no script
checks it), the simulated user, the trace-analyzer, anyone reading the run's
files, and real data copied into a `seeded-staging` app, which evalup cannot
see.

1. **`judge_run.ts plan reports/<run-id> --rubrics <state>/rubrics`**
   selects the cases, snapshots each rubric (id, version, sha256 of the
   file bytes), checks the self-test blocks, prints the estimate (§11) and
   writes `judge/plan.json`, creating `judge/inbox/` for the replies.
   Exit 0 with nothing to judge is normal.
2. The skill launches the self-test calls, records them (step 3), and only
   then one call per selected case on a rubric whose self-test passed, up to
   four in one message.
3. The skill writes each judge message, verbatim, to
   `judge/inbox/<case-id>.txt` (a self-test's as
   `selftest-<rubric_id>-<label>.txt`; `plan` names each path) with the Write
   tool, then runs
   **`judge_run.ts record reports/<run-id> --case <id>|--self-test <rubric>:<good|bad> --reply-file <that path>`**,
   which extracts and checks the reply (§4), stamps it with the plan's
   rubric sha256, and writes it under `judge/replies/`. A re-record of the
   same case replaces its file (last wins, as a resumed pass needs).
4. **`judge_run.ts merge reports/<run-id> [--calibration <sidecar>]`**
   applies §3, the fold in §1 and §6, and writes `judge/judged.json`.
   It is rerunnable and derived from `plan.json` + `replies/` only, like
   `verdicts.jsonl` from the case dirs (contract §9(a)). A reply whose
   stamped sha256 differs from the plan's snapshot is `unjudged ("reply
   judged a different rubric file")`, and `plan --resume` never rewrites a
   snapshot that already has replies.

**Default selection, on the layers, not the rollup.** A case is judged when it
pins a rubric, has an answer, and none of its layer rows is `fail`, `error`,
`infra_error` or `infra_incomplete`: its scripted layers passed or could not
check the answer, so a judge verdict is new information. A case whose rollup
is `skipped` is left out first, before any layer is read: it has no answer to
judge. Apart from that the rollup is not enough: a
layer `error` rolls the case up `unscored` above a sibling `fail`, and a
scorer error is a number nobody should quote. The others are listed in
`plan.json` as `unjudged` with that reason. `--include-failed` adds the `fail`
cases (useful when labelling, since a calibration sample oversamples
failures). Holdout cases are never selected (§9), `--include-failed` or not.

The files, all under the run directory, none of them the runner's:

```
reports/<run-id>/
  judge/
    plan.json                     # judge_run.ts plan: selection, rubric snapshots, estimate
    selftest/<rubric_id>/<label>/ # the self-test's inputs, one directory per answer (§19: random labels)
    inbox/<case-id>.txt           # the judge's message, verbatim, as the skill wrote it
    replies/<case-id>.json        # one checked reply per judged case
    replies/selftest-<rubric_id>-<label>.json
    launches.jsonl                # one line per recorded launch, what --max-calls counts
    judged.json                   # judge_run.ts merge: the pass's one result file
```

`judged.json`, schema `evalup/judged/1` (the main keys):

```jsonc
{"schema": "evalup/judged/1",
 "judge_version": 2,                       // _common.JUDGE_VERSION: this pass's own rules (§7)
 "run_id": "smoke-20261121T101500Z",
 "judge": {"requested_model": "opus",      // the alias the skill launched with
           "resolved_model_id": "claude-opus-5-5",   // §7
           "same_family": "yes"},          // yes | no | unknown (§12)
 "rubrics": {"grounded-answer": {"version": 2, "sha256": "…", "form": "criteria",
                                  "self_test": "pass"}},
 "calibration": {"sidecar": "judge/calibration.json", "sha256": "…"},   // or null
 "cases": [{"case_id": "c-4f2a91c7", "rubric_id": "grounded-answer",
            "pinned_version": 2, "graded_version": 2,
            "state": "provisional", "verdict": "pass",
            "not_calibrated_because": "no calibration for grounded-answer v2 on claude-opus-5-5",
            "criteria": [ /* the checked reply's criteria */ ]}],
 "summary": {"selected": 1, "unjudged": 0, "provisional": 1, "calibrated": 0,
             "by_verdict": {"provisional": {"pass": 1, "fail": 0},
                            "calibrated": {"pass": 0, "fail": 0}}},
 "cost": {"calls": 3, "wall_s": 41.0, "tokens": null}}   // tokens when the launches reported them
```

`judge/` is outside the runner's tree on purpose: contract §6 lists the files
the runner writes, and `--verify` checks those only, so `--verify` and
`gate.ts` answer the same with a `judge/` directory present.

## 6. When a verdict is `calibrated`

A judged case is `calibrated` only when **all** of these hold, and the first
that fails is written as `not_calibrated_because`:

1. the calibration sidecar exists, parses, and is schema
   `evalup/judge-calibration/2` (below); a `/1` sidecar has no rubric
   version or model id, so it backs nothing at run time;
2. it holds a `calibrated` entry for this rubric id **and** this rubric's
   file `version` **and** `judged.json`'s `resolved_model_id`, measured
   under this `judge_version` (an entry that names none was measured under
   version 1);
3. the case's `pinned_version` (its `-v<N>`) equals its `graded_version`,
   the file's `version` (a stale pin is judged on the file's current
   version, but cannot be calibrated);
4. the rubric's self-test passed in this pass;
5. `same_family` is `no`, or it is `yes` and profile.yaml's
   `judge.same_family_accepted` is `true`. `unknown` fails this condition
   with `app model undeclared`: a Claude app whose model never reached the
   manifest must not skip the check.

**The sidecar** is `score_agreement.ts --write`'s, schema `/2`. Annotation
rows carry `rubric_version`, `judge_model_id` and `judge_version` beside
`rubric_id`, `node_id` and the case or trace id. All three join **the dedupe
key** (latest wins) **and the group key**, or a later label on a new model
would replace the earlier pair. A row with the first two and no
`judge_version` is version 1's. Each group is scored with the floors TPR and
TNR ≥ 0.90, κ ≥ 0.60, ≥ 100 labelled cases and ≥ 10 per class. The label flow
copies the fields from `judged.json` (`graded_version`, never the pin) when it
pairs a human label with a judged verdict (§13). The size floor counts
**cases** (20 cases labelled on 5 criteria are 20, not 100), and a group with
more than one criterion is calibrated only when each criterion, on its own
labels, has a case of each class (one is enough: `--min-per-class` is the
group's floor, not a criterion's) and clears the TPR and TNR floors; the
block's `criteria` holds each one's table, with its `human_fail` and
`human_pass` counts. A criterion's table leaves out a judge `unknown`, as the
group's does, but a failure the judge gave no verdict on was not caught: when
a criterion caught fewer than the TPR floor of **all** the cases the human
called FAIL, `unknown` ones included, it blocks, named with the counts
(`judge_unknown_on_fail`). Each group lists the criteria its labels are on
(`criteria_labelled`), and `merge` compares that with the rubric: a criterion
with no label was never measured, so the case stays `provisional`,
`not_calibrated_because` naming it. Labels that name no criterion are one
unit: they cover a one-criterion rubric and no other. Rows without a version
and a model id are counted and calibrate nothing at run time. `/2` keeps the
top-level `status` and `rubrics_measured` the runner's
`check_judge_calibration` reads, so `/1` and `/2` both serve it; it only picks
a reason string.

There is no Rogan–Gladen correction: at ~100 labels its interval is too wide
to report. A `calibrated` verdict is reported with the sidecar's TPR/TNR
beside the raw count, and nothing else.

## 7. The model id, and the judged comparability key

The skill launches the judge with an **alias** (profile.yaml's
`judge.model`, falling back to the agent's `model: opus`); the Agent tool
takes aliases only. The runner writes `manifest.yaml` at pre-flight, before
any judge runs, so `manifest_extra.judge.model` carries the alias and the
resolved id lives in `judged.json`, the judge pass's own manifest.

**Resolving it:** each reply carries `model_id`, copied from the judge's
system prompt (§4), never inferred from the alias. `merge` requires every
reply of the pass, self-tests included, to report the same non-empty id
matching `^claude-[a-z0-9.-]+$`. A missing id, or two ids in one pass, makes
every case `unjudged ("judge model unresolved" | "judge model changed during
the pass")`. `record` makes the same check once both of a rubric's self-test
replies are in, over every reply recorded so far, and prints `self_test: fail`
with that reason: no case is launched, on any rubric, since `merge` would
discard them all. `judged.json` is written as before, so a rubric's
`self_test` there can still read `pass`. A self-reported id is weaker than an
API-reported one; §17 decision 1 says why it is used.

**The key.** `_common.judge_key(judged)` is the one comparability rule for
judged verdicts, like `scoring_key` for the runner's: `(judge_version,
resolved_model_id, sorted (rubric_id, version, sha256))`. The runner's own key
(contract §5.6) stays judge-free on purpose. `judge_run.ts diff <judged A>
<judged B>` compares two passes: it refuses (exit 2, `{"error": …}`, naming
the field) when the judge keys differ, when the two runs' `scoring_key`s or
`dataset_version`s differ, or when either side is not `evalup/judged/1`. When
it is legal it reports, per state, the counts on each side and the cases whose
judged verdict changed — counts only, never a `keep`, never a p-value. So a
model change behind the alias, or any edit to a rubric file, refuses the diff:
a judged series cannot drift silently.

`JUDGE_VERSION` is bumped when a rule in §1, §4 or §6 changes what a judged
verdict means, by the same discipline as `SCORING_VERSION`
(`CONTRIBUTING.md`). It is a separate number because the runner's verdicts
do not move when the judge's rules do.

**Version 2 (#323)** is §4's four checks, §1's refusal fold and §6's
judge-version condition. Nothing of version 1 is mixed with it: `diff`
refuses the pair, a calibration measured under version 1 backs no
version 2 verdict, a simulated-transcript measurement recorded under
version 1 matches no version 2 pass (§20), and `record`, `merge` and
`plan --resume` refuse a `plan.json` another version planned (exit 2);
`plan --restart` plans a new pass.

## 8. The walls: no judged verdict reaches a decision in v1

`provisional` must never gate, feed `stats.ts` or feed an optimize
objective. In v1 the same holds for `calibrated`, because no live calibration
has been measured yet. The walls are structural, not a flag:

- **`stats.ts`** reads `verdicts_for_stats.jsonl`, which the runner
  regenerates from the case directories (contract §9(a)). The judge pass
  writes nothing the runner reads and never touches that file, `verdicts.jsonl`,
  `results.json` or any `verdict.json`. The runner's `comparison.json` is
  computed before the pass exists.
- **`gate.ts`** reads `results.json` and `--verify`. It does not open
  `judge/`. Its "judged layers: unjudged (…)" line keeps reading the
  runner's reason.
- **optimize** keeps precondition #1 and its refusal of judged objectives
  (`optimize/SKILL.md`): `judged.json` is never an objective, a keep signal or
  a reason to revert. Its holdout gate is `stats.ts --noise-floor`, which the
  first wall covers.
- **`run_history.ts`** keys and counts on manifests and `results.json`; it
  does not read `judge/`.
- **CI** never runs the pass: it needs Claude. CI's gate is unchanged.

Nothing reads a `calibrated` verdict to decide anything; it is a label on a
report. An opt-in `gate.ts --judged` is not built: it waits for a live
calibration and the owner's bar.

## 9. Conversations, repeats, canaries, holdout, modes

- **Conversations.** The judge reads every sent turn's `request.json` and
  `answer.txt`. Criteria apply to the case-level `answer.txt`, which is the
  deciding turn (contract §6) and for a selected conversation the last one,
  unless a question names an earlier turn. The runner's
  `finalTurnCertifies` is a rollup rule and plays no part in the judge's
  fold. A conversation that stopped early has a `fail` or `infra_*` row and
  is not selected by default.
- **Repeats (`k > 1`).** The case-level files are the representative
  repeat (contract §6), and that is what is judged: one call per case, not
  per repeat. Judge disagreement across repeats is not measured in v1.
- **Canaries.** A canary that pins a rubric is judged like any case and
  counted apart. A canary judged `fail` sends every case on its rubric to
  `unjudged ("judge canary <case-id> failed")`, naming the canary so its
  reply can be found. Unlike the runner's exit 4 it voids only that
  rubric's judged verdicts: the runner's exit, `gate.ts` and the scripted
  counts stay as the runner wrote them. The self-test is the canary that
  always runs.
- **Holdout.** Never selected: `unjudged ("sealed holdout")`. Judging a
  sealed case would put its answer text and quotes into a report, and the
  seal's point is that nobody reads them (contract §10). A holdout run's
  judged layer stays as the runner wrote it.
- **Modes.** The pass runs in every mode, `smoke` included. The runner's row
  still reads `unjudged (mode: smoke)`: that string says the runner did not
  judge, which stays true. The report shows the runner's reason and the pass's
  counts side by side.

## 10. Headless: one turn

The run skill does the whole pass in the turn that ran the suite: run (or
`wait_run.ts`), `plan`, the launches, `record` per reply, `merge`, then the
report. Every script call is one plain pre-approved `evalup *` command, never
a heredoc or a pipe, so a reply reaches `record` as `--reply-file`, a file the
skill writes under `reports/<run-id>/judge/inbox/` (covered by the README's
`--permission-mode acceptEdits`). The launch is covered by
`Agent(evalup:judge)` in run's `allowed-tools`: headless, an unlisted launch
may be a silent denial. A denied launch ends the pass, not the run: `merge
--launch-denied` still writes `judged.json`, where every selected case without
a reply is `unjudged ("judge launch denied")`, unless the whole pass has no
usable model id (§7), whose reason comes first. The report says so.

`--no-judge` skips the pass; a run with no rubric case prints nothing about
it. A run that outlives its turn and comes back through `wait_run.ts` is
judged in the turn that sees it finish.

## 11. Cost, printed before the first call

`plan` prints, and writes into `plan.json`:

```
judge pass: 6 cases pin a rubric; 4 selected (2 not: 1 fail, 1 sealed holdout)
  calls: 4 cases + 2 self-test (1 rubric) = 6
  tokens: ~120k–230k (17–35k per launch, measured in the 2026-09 user tests,
          + ~2k input (this run's named files, bytes ÷ 4) + ~1k output per call);
          an undercount: the per-launch range and --tokens are the Agent
          result's last API call, not the launch's sum; summed, the
          simulator's launches ran ~1.8-1.9x it (#191)
  time: not yet measured (the last pass's judged.json records it)
```

The per-launch range is measured subagent overhead, read off the Agent result.
That shows a launch's last API call, not its sum (#191), so `plan` labels the
range (`estimate.tokens_note`), `--tokens` and the measured `tokens_per_call`
as undercounts. The input term is the bytes ÷ 4 of every file each assignment
names, turn files and `trajectory.json` included, summed per call, never a
fixed figure: a conversation or a long trace is most of it. Once a pass has
run, `plan` reads the previous `judged.json` beside it and prints its measured
`wall_s` per call, and its tokens when the launches reported them.

**A budget, not only an estimate.** `--max-calls` (default 25) caps the pass,
counting **every launch**: self-test calls (spent first) and every retry
included. Past the cap nothing is retried. Interactive, the skill shows the
estimate and asks before going over it. Headless, it judges the first selected
cases in plan order up to the cap, and the rest are `unjudged ("over the judge
budget: --max-calls 25")`. Launches go at most four to a message, so a rate
limit stops a batch, not a hundred; a limit mid-pass leaves the recorded
replies in place, and rerunning the pass judges only cases with no reply
(`plan --resume`).

## 12. The same-family warning

`same_family` is `yes` when any string leaf of the app's declared model
(`manifest.yaml`'s `app.model`, a string or a dict of strings) contains
`claude` after case-folding, `no` when every declared
value names another family, and `unknown` when the app declares none. The
report says it on the first judged line whenever it is not `no`: "the app
and its judge are both Claude: a judge passes its own family's failing
outputs more often (Panickssery et al. 2024, arXiv 2508.06709, arXiv
2604.06996); measured for this app only once labels exist." A Claude Code
subagent cannot leave the Claude family (`agents/judge.md`), so the warning
is the remedy available, plus §6's condition 5.

## 13. The report, and labels

The run skill's `report.md` gains one section, **Judged (provisional)**:
counts per state, then each judged case with its verdict, each criterion's
verdict and its quotes, under a banner that these verdicts are in no pass
rate, gate or optimize objective. It never blends a judged count into the
scripted pass rate. Quotes pass the same `data.may_contain_pii` redaction
as every other excerpt.

**Every provisional verdict is a calibration label waiting to happen.**
`analyze --label` reads `judged.json` and pre-fills each criterion's
`judge_label`, with `rubric_id`, `node_id` (the criterion id),
`rubric_version` (the case's `graded_version`), `judge_model_id` and
`judge_version`; the human's call fills `label`. **When a case has a recorded
reply, `--label` copies it and launches no second judge**: another launch
would cost tokens and label a different judge's verdict. **Agreements are
recorded too, not only disagreements**: a sample of only the cases a human
contested would make TPR and TNR meaningless.

## 14. The quickstart's rubric case

- `.evalup/rubrics/grounded-answer.md` judges the rule `grounded-only`
  (`rule: grounded-only` on `no_unsupported_claim`, #26).
- `c-4f2a91c7` (the invoices happy case) pins `grounded-answer-v2`. Its
  scripted layers pass, so it is selected by default, and the runner's
  `judged` row still reads `unjudged (mode: smoke)`.
- `demo.ts --judge-replies <dir>` feeds committed fixture replies through
  `plan`, `record` and `merge`, so `tests-ts/example.test.ts` shows a
  provisional `pass` with its quote without Claude.

## 16. What the tests hold

The numbers `tests-ts/judge_run.test.ts` cites:

1. Every criterion `unknown`, one `unknown` among passes, a refusal, bad JSON,
   a wrong `schema`, or a missing, extra or duplicated criterion id ⇒
   `unjudged`, even when every criterion present is `pass`. A `fail` with
   valid evidence beside an `unknown` ⇒ `fail`.
   1a. Prose, the object, then a trailing line records; of two objects, the
   last.
2. No judged verdict moves a decision: with and without a `judge/` holding a
   `fail` on a `gating: true` case, `provisional` or `calibrated`, the gate's
   exit code and output, `verdicts_for_stats.jsonl`, `results.json`,
   `--verify` and `stats.ts`'s output are byte-identical. The same for a judge
   canary's `fail`.
3. Another `resolved_model_id`, or a rubric's `version` or `sha256`, refuses
   the diff (exit 2), naming the field.
4. A self-test reply that passes the bad answer, or a missing one, leaves every
   case on the rubric `unjudged ("self-test failed: …")`, none provisional.
5. A quote not in its file, one citing `expect.json`, and a `pass` with no
   quote each make the criterion `unknown`; a `[REDACTED …]` quote matches.
6. Two model ids in one pass ⇒ every case `unjudged`.
7. Each of §6's conditions failing alone leaves the case `provisional` with
   that reason (condition 4 aside, §19).
8. No holdout case is judged, and none is named in `judged.json`, which only
   counts them.
9. Selection (§5): a `skipped` case is out, checked on the case rollup before
   any layer; so is a case with a `fail`, `error` or `infra_*` layer row, an
   `unscored` rollup over a layer `error` included. `--include-failed` adds
   `fail` only, never a holdout case.
   9a. A reply stamped with another rubric sha256 is `unjudged`; a stale pin
   records both `pinned_version` and `graded_version`, which differ, and stays
   `provisional`.
10. Over `--max-calls`, the extra cases are `unjudged` with the budget reason,
    in plan order; self-test calls and retries count.

Judge version 2's rules (#323) are held by `tests-ts/judge_evidence.test.ts`.

## 17. Decisions (were open questions)

1. **The judge is a subagent in the session, not `claude -p` per case.** It
   needs no API key; `claude -p --bare` would report the exact model id but
   needs `ANTHROPIC_API_KEY`; without `--bare` it loads the user's CLAUDE.md,
   hooks and plugins, and a nested `claude -p` may be refused in auto mode.
   The self-reported id is checked across the pass (§7).
2. **The default budget is `--max-calls 25`**, raised by flag.
3. **`Agent(evalup:judge)` is in run's `allowed-tools`**, or a headless launch
   may be a silent denial. The estimate prints first, `--no-judge` turns the
   pass off, and the budget bounds it.
4. **Business rules stay `unscored` in the runner's row** (#26). A judged rule
   is a criterion tagged `rule: <id>` in the case's one call, since a call per
   rule would undo §4's budget; `judged.json` carries each rubric's
   `criterion_rules` from the plan's snapshot, and `rule_report.ts` reports
   the verdict under the rule's id.
5. **`gate.ts` ignores judged layers**, `calibrated` included (§8).
6. **`fail` cases are not judged by default**: they cost calls and cannot
   change a verdict that already failed. `--include-failed` when labelling.
7. **A stale case pin is judged on the file's version, never `calibrated`**
   (§6 condition 3), or every rubric edit would blank the judged layer until
   each case is re-pinned.
8. **The resolved model id lives in `judged.json`, the alias in
   `manifest.yaml`**: a later write into the manifest would make the runner's
   record depend on a model call.

## 19. Details of the built pass

- **Rubric files reach the pass as JSON.** Only `convert_suite.ts` parses YAML
  (the run's one parse), so it parses the frontmatter (`--rubrics-dir`; a
  state dir with `rubrics/` also gets a `rubrics` key and, under
  `--split-dir`, `rubrics.json`). `plan --rubrics` takes a directory (it runs
  `convert_suite.ts --rubrics-dir`, as `--probe` does with the adapter) or
  that JSON; the run skill passes `<work-dir>/rubrics.json`, the run's own
  parse. The rules of §2 live in `scripts/_rubric.ts`, shared by the linter
  and `plan`.
- **The judge never reads the rubric file.** `plan.json` carries each
  launch's prompt, with the criteria inline and the case's files listed.
  A self-test's `case_id` and directory carry a random label
  (`selftest-<rubric_id>-<6 hex>`), never `good` or `bad`; the mapping
  lives only in `plan.json`, which no assignment names (rule 0 is what keeps
  the judge out of it). `record --self-test RUBRIC:good|bad` and `pending`'s
  `side` are for the skill; the labels are drawn in order, never sorted.
  A quote's unredacted text holds at least two letters or digits, and one
  redaction stands for at most 4000 characters of the file (a PEM key,
  not a stretch of it); the match is linear, never backtracking.
- **The reply scan** skips a `{` that does not parse by one character, so a
  whole reply wrapped in a broken outer object is still found, and must pass
  every check. Skipping the broken object's balanced extent instead lost real
  replies whose prose held an odd quote mark.
- **Other flags:** `plan --resume` (keep the plan and its budget, list
  launches with no reply; a different `--max-calls` is exit 2) and `--restart`
  (discard an earlier pass; a plain `plan` over existing replies is exit 2),
  `record --tokens N`, `merge --launch-denied`. `record` counts each launch in
  `judge/launches.jsonl` and refuses one past `--max-calls`; `plan` pays for a
  rubric's self-test only when at least one of its cases fits under the cap.
- **The sidecar's `/2` shape:** the `/1` keys, with `rubrics_measured`
  still bare rubric ids, plus `groups`, one entry per `(rubric_id,
  rubric_version, judge_model_id)`; that is what `merge` matches.
- **§6 condition 4 never fails alone:** a rubric whose self-test failed
  leaves its cases `unjudged` before §6 is asked.
- **`cost.wall_s`** is the time from `plan` to the last recorded launch.
- **Canaries are counted apart**: `summary.canaries` holds their own state
  counts, and `summary`'s other counts are the non-canary cases only.
- **`summary.unjudged` includes the cases never selected** (already
  failing, no answer): `selected` is not `provisional + calibrated +
  unjudged`. `merge` also prints, on stdout only, a `counts` line that
  splits them: `selected: 1 (1 provisional, 0 calibrated, 0 unjudged); not
  selected: 1 (1 already failing); summary.unjudged (1) counts both`.
- **Sealed holdout cases' rubric pins are not read**: `holdout_not_judged`
  counts every holdout case of the run, whether it pins a rubric or not.
- **The judge sees a rubric's questions, never its body.** The
  assignment lists each criterion's `id` and `question` (§4); the
  Markdown under the frontmatter is for human readers. Anything a judge
  must apply goes in a question.

## 20. Packets: simulated transcripts (#33 phase 2b, experimental)

`judge-run plan|record|merge … --packets` runs this same pass over the
packets `sim-run packets` built from a run's simulated transcripts
([multi-turn-phase2b.md](multi-turn-phase2b.md) §2–§3). It edits none of
§1 (the fold), §4 (the call and its checks) or §6 (calibration), so
`JUDGE_VERSION` did not move for it; the `goal-reached` rubric adds a judge
key (§7) instead. Version 2's checks apply to a packet pass as to any, so
the entries `simulations-measured.json` holds, all measured under version
1, license no flag of a version 2 pass until one is measured. What differs:

- **Input kind.** A packet directory has the files a case directory has,
  laid out as a rubric self-test is (§3): `response.json`'s `body` is the
  packet (goal, done_when, facts, turns), `request.json` the first user
  line, `answer.txt` the last app text, and `turns/<t>/request.json` and
  `answer.txt` each turn in plain text, so a multi-line quote checks
  against a file where it is not JSON-escaped.
- **Where.** `<run>/simulations/judge/`, never `<run>/judge/`. `plan`
  refuses a run `sim-run begin --experimental-simulate` did not open.
  `--rubrics` defaults to the plugin's `rubrics/goal-reached/v4`.
- **Production data.** §5's rule, on the run and on each conversation:
  `converse` names its own adapter, so each transcript records the two values
  of the adapter that sent it, and one from before that is refused.
- **Selection.** Every packet, with no layer rows to read and no answer check:
  a text-less approval interrupt is judged too (rubric v4, like v2 and v3,
  reads its pending action). `--include-failed` is refused.
- **States.** `provisional` at most: no calibration (`merge
  --calibration` is refused), no canary, no holdout. `judged.json` says
  `input_kind: packet`; a case pass writes no such key.
- **Never compared.** `diff` refuses a packet pass, even under one triple.

# Annotation UX — Open Coding, Axial Coding, Calibration, the Flywheel

Why this exists: the operating-economics finding is that **the error-analysis session, not the harness, is the adoption
hook** — teams that spend 30 minutes reading real traces get a ranked failure
taxonomy before any judge or CI exists; teams that build infra first get a
pipeline nobody trusts. What makes that session ~10x faster (Hamel Husain):
everything on one screen, one-keystroke binary pass/fail with a free-text
critique box right beside it, hotkey navigation, and domain-specific
rendering instead of raw JSON. `build_review_viewer.ts` is that screen. This
doc is the workflow it exists to serve.

## The tool

`evalup build-review-viewer <run-path> [-a
annotations.jsonl] [-o out.html] [--glob 'cases/*/verdict.json'] [--title T]`
(the page title; default `Review — <run-path name>`) renders a
run's case records (a directory of per-case JSON files, or a single JSON file)
plus an optional
existing annotations JSONL into one self-contained static HTML file: a case
list (id, verdict, the user's message) + live category sidebar on the left; on
the right the selected case's user message, what the app did (router decision →
tool call+args → result → final answer, for every turn of a conversation),
expected-vs-actual word diff or the checks on the answer's text, and
latency/cost; and a pass/fail + note bar pinned at the bottom. Long text is cut
at 4,000 characters with all of it one click away.

The page uses plain words for this document's terms: a **case** is a trace, a
**note** is a critique, a **label** is an annotation, **failure categories** are
the taxonomy, and **what the app did** is the span tree. The JSONL field names
(`trace_id`, `critique`, `category`) are the ones below.

**Which files it reads.** A directory scan defaults to `*.json` at the top
level and keeps only files carrying at least one case-record field, so a run
root's `results.json` and canary artifacts are skipped — the skip is reported
on stderr, never silently (`manifest.yaml` is not matched by the scan at all).
A `run_cases.ts` run directory (one holding `manifest.yaml` and `cases/`) is
recognized without a flag: its records are read from
`cases/<case-id>/verdict.json`, **each joined with its sibling `request.json`,
`answer.txt`, `expect.json`, `actual.json` and `trajectory.json`**, and a
conversation with the same files of each `turns/<t>/`, so the page
shows the request, the answer, the expected-vs-actual result and why each check
failed — and a case the runner marked `holdout` is left off the page (**The
seal**, below), so you never stage a filtered copy by hand. For any other
nested layout pass `--glob`. The glob is explicit rather than
recursive-by-default because `cases/<case-id>/` also holds `response.json`,
which carries the same `case_id` and would otherwise double every case. This
paragraph is the contract: if `run` changes where
it writes records, change it here too.

**The seal.** A sealed holdout case's `request.json`/`response.json` are exactly
the content `run/SKILL.md` §5 keeps out of the report and out of
`results.json`'s rows, and putting one on a review page spends a look against
the N=5 reseal budget without going through `analyze --unseal`. The viewer
leaves such a case off the page and out of its messages, and reports the count,
once per case, on stderr. Only `cases/<case-id>/verdict.json` says
`holdout: true`, so every file is judged by the case it is in:

- Whatever `--glob` matches below `cases/<case-id>/` (a turn, a repeat,
  `response.json`), a file or case directory named directly, and a path through
  a link or `..` follow that case's `verdict.json`. When it is missing or
  unreadable the case is left off too, and counted apart.
- The run's own files (`verdicts.jsonl`, `manifest.yaml`,
  `routing_report.json`) lose each record whose id is a sealed case's, and each
  report that lists one.
- Outside a run, a case directory whose `verdict.json` says `holdout: true` and
  any record that does (with a `case_id`) are left off. **Nothing else marks a
  copy**: a sealed `response.json` or turn copied out alone is shown.
- An annotations file (`-a`) is yours and is kept whole, so a line about a
  sealed case stays in the export.

## Storage format — plain JSONL, one line per annotation event

```jsonc
{"trace_id": "4bf92f...", "case_id": "c-3f9a2c1d",
 "label": "fail", "category": "hallucinated-count",
 "critique": "Answer says 0 expiring licences; get_licences returned [] \
(stub tool) but the true count from the seed fixture is 3. Model should \
have flagged the empty result as suspicious rather than reporting it as 0.",
 "reviewer": "priya", "ts": "2026-08-02T14:03:00Z"}
```

**The calibration fields.** A line written during a calibration pass carries
three more (six when the verdict came from a run's judge pass), and `${CLAUDE_PLUGIN_ROOT}/scripts/score_agreement.ts` counts only
lines that have the first of them:

```jsonc
{"case_id": "c-3f9a2c1d", "label": "fail",
 "judge_label": "pass",              // the judge's verdict for the SAME node:
                                     //   pass | fail | unknown
 "rubric_id": "billing-answer",      // groups the numbers — calibration is per rubric
 "node_id": "correct_amount",        // a DAG node, or a criteria-form criterion id
 "rubric_version": 1,                // judged.json's graded_version (never the case pin)
 "judge_model_id": "claude-opus-5-5",// judged.json's resolved_model_id
 "judge_version": 2,                 // judged.json's judge_version
 "critique": "...", "reviewer": "priya", "ts": "..."}
```

`rubric_version` and `judge_model_id` are what let a calibration back a
run-time verdict (`${CLAUDE_PLUGIN_ROOT}/docs/judge-run.md` §6): `score_agreement.ts` groups on
`(rubric_id, rubric_version, judge_model_id, judge_version)`, and a group
without the first two counts as before but calibrates nothing at run time.
A line with those two and no `judge_version` is judge version 1's, which
calibrates nothing under version 2.

`judge_label` is recorded **at labeling time, on the same line as the human
label**. `run_cases.ts`'s judged layer is always `unjudged (<reason>)` — it
has no script (`runner-contract.md` §5.4) — and the one artifact that holds
a judge verdict is a run's `judge/judged.json`, written by the judge pass
after the run. `analyze --label` copies from it: each criterion's checked
verdict becomes `judge_label`, and the human's call fills `label`, so both
sides still land on one line at the moment the reviewer looks at them. The viewer's export panel writes the human side only, so a
viewer-only file scores nothing and says so; the per-node conversational flow
(`analyze --label`) is what writes both.

Lines with no `judge_label` are ordinary open-coding annotations: counted as
`unpaired_annotations` and skipped, so one file can hold both kinds of pass.
Because the log is append-only, a **later un-paired re-annotation supersedes an
earlier paired one** and drops it from the numbers — conservative on purpose,
since the judge verdict paired at the earlier look may have come from a rubric
version since edited.

JSONL over YAML/a database: one changed or added annotation is one changed
line, so a PR diff shows exactly what changed — no re-indentation cascade, no
merge conflict on an unrelated row. Re-reviewing a trace **appends** a new
line rather than overwriting; the viewer treats the JSONL as an append-only
log and shows only the latest entry per `trace_id` for badges/counts, so
annotation history is never destroyed by a second look.

**When `trace_id` carries a `#N` suffix.** Two records in one run can share a
`trace_id` (a case re-run into the same directory, a `--glob` sweeping two run
dirs, or two trace-less records sharing a `case_id`). Since `trace_id` is the
viewer's primary key, it suffixes the later one — `billing-1#3` — and says so
on the record. That suffix is **the viewer's, not the dataset's**, and it is
not stable: `N` is the record's position under whatever `--glob` built the
page. Such an annotation is exported with the original id alongside it as
`duplicate_trace_id`, and `case_id` is never suffixed — join on those, not on
the `#N` id. The viewer joins that way when it **loads** an annotations file
too: an annotation carrying a `case_id` lands on that record whatever its
`trace_id` now is, so a suffix that renumbered between sessions does not
resurrect an already-reviewed record as unannotated. A line with no `case_id`
(hand-written, or written before it was exported) still matches on `trace_id`,
and a `case_id` shared by two records on the page identifies neither, so it
falls back to `trace_id` rather than guessing which trace the reviewer read.
If you see suffixes at all, the run directory holds duplicate
records; fixing that upstream is better than annotating around it.

Store it under the state location, e.g. `.evalup/annotations/<name>.jsonl`
— pick a name per review pass (`calibration-2026-08.jsonl`,
`traffic-mining-w32.jsonl`) rather than one growing file, so a given pass's
scope is legible from its filename, the same discipline as named dataset
splits.

## Why manual-edit, not a sidecar

There are two write paths for a git-native, file-based plugin: a tiny localhost sidecar process, or a documented manual-edit flow.
This build takes **manual-edit**: the viewer is a single static HTML file
that opens with no server, no port, no process to manage, and no dependency
beyond a browser — matching the plugin's dependency-free, zero-install posture
(`${CLAUDE_PLUGIN_ROOT}/docs/workflow.md` §Who does what: "QA and the arbiter
never need Claude Code: datasets are YAML, reports are Markdown, the review
page is HTML").
Labels and notes are saved as you work in this browser's `localStorage`,
filed under the run, and come back after a reload; an **Export** panel at the
bottom shows the full JSONL text (your labels appended to whatever was
loaded) with **Copy** and **Download `.jsonl`** buttons. The reviewer
pastes/replaces that text into the tracked annotations file themselves — one
deliberate save point per session, and the file that lands in git is exactly
what the reviewer saw.

What the page does with saved work:

- **Unlabelled notes are kept, not exported.** A note with no Pass or Fail
  stays with its case as a draft; the export has no line for it.
- **Closing asks** while a label has not been copied or downloaded. If the
  browser refuses to save, the page says so and closing asks for notes too.
- **Undo** (`u`) takes back the newest label not yet exported, again and
  again, and puts its note back as a draft, above a different note already
  waiting there. An exported label is corrected by labelling the case again: the later
  line wins. A download counts as exported once it is clicked.
- **A label belongs to the answer it was given for.** If the run is resumed or
  the file overwritten, and a case now shows another answer, its earlier label
  is shown beside the case but neither applied nor exported. This covers what
  the browser saved: a line loaded with `-a` still joins on `case_id`, whatever
  the answer now says.
- **It stays on this machine.** What is saved is your labels, notes and name
  with the case ids, never the app's answers. Notes can still hold personal
  data, and they stay until **Clear saved work for this run** deletes them. So
  does an exported label: delete its line from the annotations file and it is
  back in the next export from this browser, until you clear.

The tradeoff: two reviewers can't see each other's labels live. That is
acceptable for a solo/small-team file-based workflow; if a team outgrows it,
the natural upgrade is the sidecar option — a tiny local HTTP script that
appends POSTed annotations straight to the JSONL — deliberately not built yet
because nothing in the field-tested workflow has needed it.

## The workflow: open coding → axial coding

**1. Open coding (no categories yet).** Show the full trace + a single
free-text box + next-hotkey. The `category` field stays blank. Force
qualitative observation before any taxonomy exists — naming categories too
early anchors the reviewer on the first few failure modes seen and hides the
rest. Cadence: review **at least 100 traces** before concluding you've seen
the failure landscape; **stop a sitting** when ~20 consecutive traces add
nothing new to what you've been writing.

**2. Axial coding (cluster into a taxonomy).** Re-read the free-text
critiques, cluster them (Claude can propose a first clustering — it is
reading the same critiques a human would), and assign each trace one
`category` going forward. The sidebar's taxonomy panel counts categories
live as you (re-)annotate, so a session doing axial coding sees its own
clustering forming in real time — the same feedback loop that makes a spot
check surface "3 issues = 60% of problems" (the NurtureBoss pattern) instead
of 40 one-off notes nobody can act on.

Order by frequency × severity, same discipline as `analyze --cluster`'s
failure-cluster ordering — this viewer's taxonomy sidebar and that skill
command's cluster output are two views of the same idea (one interactive/
exploratory, one a generated report) and should agree.

## Theoretical-saturation stopping rule

Reused from qualitative-research method because it is the honest answer to
"how many do I have to look at": **review ≥100 traces before declaring the
taxonomy discovered**, and within any sitting, **stop once ~20 consecutive
traces produce no category you haven't already written down.** Fewer than
that and you're extrapolating from a handful of anecdotes; more than that
with no new categories is diminishing returns better spent elsewhere
(labeling for calibration, writing regression cases from what you found).
This rule appears three times in this plugin on purpose — `analyze
--cluster`'s cadence guidance, `analyze --label`'s calibration cadence, and
here — because it is one rule, not three: it is how you know a sample of
traces has told you what it has to tell you.

## Calibration UX

When the judge has a provisional rubric, use the same viewer (or
`analyze --label`'s one-at-a-time flow, which walks the identical steps
conversationally) to run the calibration passes (rubric-format.md: a ~30-case
discovery pass, then a ~100–200 validation pass — `score_agreement.ts` requires
≥100 labelled cases per rubric, and each criterion to clear the floors on
its own labels; `judge-run merge` wants a label on every criterion of the
rubric): the judge's provisional per-node verdict sits
beside a blank human column; the
reviewer marks agree / disagree / edit-rubric, with a critique on every
disagreement. Score the pass with
`evalup score-agreement <annotations.jsonl> --write
<state>/judge/calibration.json` — it computes each rubric's TPR/TNR/κ from
these lines and writes the sidecar the runner reads, which is what makes
`judge.status` a derived fact instead of a flag someone typed. Its bars are
flags (defaults in `scripts/score_agreement.ts`): `--tpr-floor` /
`--tnr-floor` 0.90, `--kappa-floor` 0.60, `--min-labeled` 100,
`--min-per-class` 10 (human PASS and human FAIL each); `--confidence` 0.95
sets the reported exact intervals and gates nothing. Change a bar only with
the reason in the calibration notes. Track **TPR and
TNR live, never raw accuracy** — a 90%-pass app
makes an always-pass judge look 90% "accurate" while catching 0% of real
failures, exactly the trap `${CLAUDE_PLUGIN_ROOT}/docs/rubric-format.md`'s
calibration workflow and `analyze --label` both guard against. **EvalGen's rule
applies here too:** the rubric-edit control sits right next to the grading
action, because editing the rubric mid-session is not a distraction from
labeling — criteria drift is what grading real cases discovers, and pretending
the rubric was final before you'd seen 30 examples is how a rubric ships
broken.

## The flywheel — critiques become the next asset, every time

A written critique is not disposable feedback; it is raw material for four
downstream assets, and none of them happen automatically — someone has to
spend the critique:

1. **Judge few-shots.** A critique detailed enough to explain *why* a verdict
   was right or wrong, spliced as an `<input><output><critique>` example into
   the judge prompt, is the single measured lever for judge-human agreement.
   Write critiques as if they'll be read by the judge, not
   just by you.
2. **New regression cases.** Every axial category that gets a name should
   mint at least one permanent case reproducing it — a failure mode you can
   name but didn't add to the dataset will recur silently and you'll
   re-discover it later at full cost.
3. **Synthetic generation seeds.** `generate` should be pointed at the
   categories with the most annotated instances — the taxonomy sidebar's
   counts are literally the prioritized backlog for "what to generate more
   of."
4. **`analyze --mine` promotion.** A real trace that got annotated here and
   turned out to represent a whole category is exactly the candidate
   `--mine` promotes into the dataset (`origin: real-trace:<id>`) — the
   annotation you already wrote is most of the review `--mine` would ask you
   to redo.

Skipping this step is the specific way an annotation habit stops paying off:
the review session feels productive in the room and produces nothing that
outlives it. The taxonomy sidebar and the export panel exist to make "what
did I just learn, and where does it go" a single glance, not a follow-up
task that never happens.

# Annotation: the viewer, the JSONL, open → axial coding

## The tool

`evalup build-review-viewer <run-path> [-a <annotations.jsonl>] -o <out.html>
[--title T] [--glob 'cases/*/verdict.json']` writes one static HTML page: the
cases and a live category count on the left; the message, what the app did, the
answer, the expected-vs-actual result and a pass/fail + note bar on the right. No
server; a reviewer needs only a browser.

The page's plain words: a **case** is a trace, a **note** a `critique`, a **label**
an annotation, **failure categories** the taxonomy.

**Which files it reads.** A run directory is recognized: each
`cases/<case-id>/verdict.json` joined with its sibling files and turns. Any other
directory: the top-level `*.json` with at least one case-record field (the rest
is skipped, and said on stderr), or the files `--glob` names. A single JSON file
works too.

**The seal.** Showing a sealed case spends a look. The viewer leaves every one off
the page, by its own `verdict.json`, whatever file, link or `--glob` you name, and
reports the count on stderr. **It cannot know a copy**: a sealed `response.json` or
turn copied out alone is shown, so never stage one. Lines of an `-a` file are kept
whole, sealed cases' too.

## Storage format

Plain JSONL, append-only, one line per annotation event, in
`<state>/annotations/<pass name>.jsonl` (one file per review pass, such as
`calibration-2026-08.jsonl`):

```jsonc
{"trace_id": "4bf92f...", "case_id": "c-3f9a2c1d",
 "label": "fail", "category": "hallucinated-count",
 "critique": "Answer says 0 expiring licences; the tool returned [] but the fixture has 3.",
 "reviewer": "priya", "ts": "2026-08-02T14:03:00Z"}
```

Re-reviewing appends a line; the latest per trace counts. Join on `case_id`. A
`trace_id` like `billing-1#3` carries the viewer's own suffix for a duplicate
record: it is not stable, and `duplicate_trace_id` holds the original. Suffixes
mean the run directory holds duplicates: fix that.

**The calibration fields**, for judge labels only: [label.md](label.md) writes
them (`judge_label`, `rubric_id`, `node_id`, `rubric_version`, `judge_model_id`,
`judge_version`). A line without `judge_label` is ordinary open coding:
`score-agreement` skips it, and one after a paired line for the same node drops
that pair.

## What the reviewer must know about the page

- Labels and notes are saved in this browser only, under the run. **Export** (Copy
  or Download) is the save point: the reviewer puts that text into the tracked
  annotations file. Two reviewers do not see each other's labels.
- A note without Pass or Fail stays a draft and is not exported. Closing asks while
  a label is not exported.
- `u` undoes the newest label not yet exported. To correct an exported one, label
  the case again: the later line wins.
- A label belongs to the answer it was given for: when the run is resumed and the
  answer changed, the old label is shown but neither applied nor exported. A line
  loaded with `-a` still joins on `case_id`, whatever the answer now says.
- Notes can hold personal data and stay in the browser until **Clear saved work for
  this run**.

## The workflow

**1. Open coding, no categories.** One trace at a time: read it, write a free-text
critique, next. Leave `category` empty: naming categories early hides the failure
modes you have not met. Write each critique as if the judge will read it: why it is
right or wrong.

**2. Axial coding.** Re-read the critiques, cluster them (Claude may propose the
first clustering) and give each trace one `category`. Order by frequency ×
severity, as `analyze --cluster` does; the two should agree.

**When to stop.** At least 100 traces before you call the taxonomy discovered. Stop
a sitting after ~20 in a row that add nothing new.

## Spend the critiques

None of this happens by itself. Offer it at the end of a session:

1. **Regression cases**: at least one permanent case per named category.
2. **Generation seeds**: point `generate` at the categories with the most
   instances.
3. **Judge few-shots**: detailed critiques, as examples in the judge prompt.
4. **`analyze --mine`**: an annotated real trace is most of its review done.

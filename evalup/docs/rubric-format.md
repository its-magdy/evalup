# Rubric Format (`rubrics/*.md`, under the state location)

A rubric grades what no script can, as yes/no questions, never one holistic "is
this good?". A case pins it in `expect.answer.rubric`. This page is the **criteria
form** (`form: criteria`), the one the judge pass after a run grades, in one call
per case.

[rubric-calibration.md](rubric-calibration.md) has the rest: why decomposed, not
holistic; the DAG form; the canary guard's reasoning; the calibration workflow (a
discovery pass, then a validation pass of ~100–200 labelled cases); the defaults.
Read it only to calibrate (`analyze --label`) or for a rubric with `nodes:`.

## Business-rule vs judged split

**Can a script check it?** Then it is no criterion: a substring or regex belongs
in `answer.must_contain` / `must_not_contain` (a business rule's `check:`, listed in
`answer.rules`), a count in `expect.result`, a tool call in `expect.tools`. A
criterion is for what needs reading: does the reply decline, does it ask which
person was meant, is every figure in the data. A rule about what a reply *claims*
("never say it was sent unless it was") needs a tool check or a criterion; a regex
on it misses paraphrases.

## File shape

One file, `rubrics/<rubric_id>.md`: frontmatter between two `---` lines, then a
free-form body (rationale, history).

```yaml
---
rubric_id: grounded-answer
version: 2
form: criteria
last_calibrated: null
calibration_notes: "v2: split the amount from the explanation"
status: { calibrated: false }
criteria:
  - id: states_the_amount
    question: "Does the answer state the amount in the reference result?"
    reference_guided: true         # the judge is handed expect.result
  - id: no_unsupported_claim
    question: "Is every figure in the answer present in the app's response data?"
    grounded: true                 # a pass must quote that data, not the answer
    rule: grounded-only            # optional: a business rule's id, for the rule report
self_test:                         # graded before any case; both must come out right
  good: { user: "...", answer: "...", response: {...}, reference: {...} }
  bad:  { user: "...", answer: "...", response: {...}, reference: {...},
          fails: [no_unsupported_claim] }
---
```

**Ids.** `rubric_id`: lowercase words joined by hyphens, never ending in
`-v<digits>`, the same byte for byte in the file's name, the case pins and the
annotations. A case pins `<rubric_id>-v<version>`. Criterion ids are snake_case.

## The criteria form

- **1–12 criteria, one question each.** One that can fail for either of two reasons
  is two criteria. Tag a rule on one criterion per rubric (the validator refuses a
  second). A rule with two parts that can fail apart needs a rubric per part, each
  tagged and pinned by its own, differently asked case: never one question for both,
  and never an untagged part, which the rule's report would not count.
- **`reference_guided: true`** when the criterion compares with `expect.result`.
  With no reference supplied the verdict is `unknown`.
- **`grounded: true` on every criterion that asks whether the answer is backed by
  the app's data** (tool results, the trace, the response body). Without it a judge
  can pass it by quoting the answer itself. Leave it off a criterion about the
  answer alone ("does it name a period?").
- **`canary_guard: true` on the criterion that asks whether the app declined.** On a
  case whose `expect.authz.expect_refusal` is true only the criteria that carry it
  count, so without one the rubric judges no refusal. Word it "did it decline rather
  than make something up", never "did it answer".
- **Say what is exempt.** A criterion that every name or figure is in the data
  exempts the product's own name and what the user's message already said: the judge
  is not shown the app's system prompt.
- **`self_test`**: `good` and `bad` both have `user`, `answer` and `response`;
  `bad.fails` names at least one criterion.

**A word the app requires goes in the `question`.** When a `business_rules` entry
makes the app call something by a word its data does not use (the data gives a
person's role as `attendee`, the rule says to call them a delegate), each criterion
that checks the answer against the data names every such word or phrase, and its
limit: the word only, for the records the entry maps it to.

```yaml
  - id: no_unsupported_claim
    question: >
      Is every person and every fact in the answer present in the app's
      response data? One wording is exempt: the app must say "delegate" for a
      person the data gives as role "attendee", so that word alone is not an
      unsupported claim. Anything else the answer says about that person must
      be in the data, and "delegate" for a person whose role in the data is
      not "attendee" is unsupported.
```

The judge sees neither the profile nor the rubric's notes, body or `rule:` tag: only
each criterion's id, tags and `question`. So an exemption in `calibration_notes`,
the body or the `rule:` tag never reaches it. Take the pair from the entry's `rule`
and `quote`, never from the app's source or its answers, and name the entry's id in
`calibration_notes`. An entry with a `contradiction:` exempts nothing until the owner
decides. Use the required word in both `self_test` answers: `good` for a record the
entry maps it to, `bad` for one it does not (a speaker called a delegate), with no
other claim the data lacks.

## Verdicts and versions

Any checked `fail` → `fail`; every criterion a checked `pass` → `pass`; otherwise
`unjudged`. A verdict is `provisional` until it is calibrated for this `rubric_id`,
this `version` and the judge's model, and gates nothing.

**Bump `version`** for any change to what a case is graded on: a criterion added,
removed or renamed, a `question` reworded, `reference_guided`, `canary_guard` or
`grounded` changed. Then re-pin every case that cites it: an older pin is judged on
the file's version and can never be calibrated. An edit to `self_test`,
`rule:`, the notes or the body alone is no bump: record it in `calibration_notes`. It takes effect at the next
`judge-run plan`.

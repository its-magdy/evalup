# Concepts

## The trajectory is the central artifact

Every testing mode — static cases, trace mining, policy
rules — produces or scores the same thing: a structured record of what the
app did (route chosen, tools called with which arguments, what they returned,
what was answered). OTel GenAI spans feed it, read from an OTLP file export
(`traces.source: otlp-file`), or the tool calls the response itself carries
(`traces.source: response`: an AG-UI stream's tool-call events, or a list in
the JSON body), or a Jaeger query service read by trace id (`traces.source:
jaeger`); a Tempo backend alone is not queried (the adapter contract's
`traces:` block); `normalize_trace.ts` converts
spans to the internal form and refuses to score transport-lossy traces —
missing spans, orphaned parents, a tool span with no name, no span in the
`gen_ai` convention, or tool spans only in another one (`INFRA_INCOMPLETE`) — because a partial trace scored as
"missing tool call" is a manufactured failure, and scored against a forbidden
tool a manufactured pass. Missing result
*content* (content capture off) is not loss: the trace still scores, and only
content-dependent checks (argument faithfulness, answer faithfulness) are
reported unscorable.

## Route targets — the vocabulary

A **route target** is whatever the app dispatches between before it acts: a
*domain* (router→executor), a *node* (graph), or a *sub-agent* (orchestrator).
The three are the same object under three architectures, which is why one
routing layer scores all of them. An app that never dispatches — a single LLM
call with tools — has no route targets, so the routing layer simply does not
apply to it; every other layer still does.

## Layers and credit assignment

A single "was the answer good?" score can't tell you which prompt to fix.
Layered scoring can: routing 95% but argument accuracy 60% → work on the
domain agent's argument extraction, not the router. This layering is also
what the optimizer consumes — failures are attributed to a surface before
anything is edited.

## Access levels

- **White-box** (repo): full discovery, all layers, optimization.
- **Gray-box** (endpoint + traces): trajectory evals; optimization becomes
  recommendations (can't edit unseen prompts).
- **Black-box** (endpoint only): answer quality, consistency/metamorphic
  checks, safety probing, latency. Honest ceiling: black-box misses failures
  that elude typical test sets.

## Staged rigor

Eval demands scale with app maturity — asserting exact trajectories on an app
whose tools get renamed weekly produces only maintenance pain.

| Stage | What runs |
|---|---|
| `early` | Invariants (crash rate, responds-always, format, refusals), the loop check (it fails a case only against a `loop_limits` the profile sets; with none it reports), answer checks, routing, tool args, and trajectory for which tools were called (`subset`, `any_of`, `forbidden`) |
| `stable` | + tool order (`expect.tools.order`; the validator refuses it before) |

Two stages since #42; a profile written earlier still reads
(`pre-stability` → `early`, `traffic`/`production` → `stable`), with a
validator WARN naming the new value. Trace mining (`analyze --mine`) is not a
stage: it needs a wired trace backend, and online sampling is not built.

Judge calibration (`analyze --label`) is not a stage: it has no stage
prerequisite and can start whenever a rubric exists. The optional judge pass
grades eligible cases after a run and records a `provisional` (or, with a
calibration, `calibrated`) verdict; neither counts in the run's pass rate
(see [The judge](#the-judge)).

## Capability and regression suites

Two kinds of case, told apart by the existing `gating` field, not by a new
one. The **regression suite** is the gating cases (canaries never gate), and
only accepted ones should be: the app should pass them every time, and one
failing closes the gate. The **capability suite** is the accepted cases with `gating: false`: what the app
cannot yet do reliably, tracked and reported, never gating, so a low pass rate
there is expected. Cases still `pending` (or `quarantined`) are `gating:
false` too but belong to neither: nobody has accepted them. A capability case
that passes reliably **graduates**: `analyze` suggests it, and the user flips
`gating` to true. Nothing graduates a case automatically. `optimize` counts
only gating cases, so a failing capability case is not its target until the
user flips `gating`, which closes the gate until the case passes.

## Ground truth — how correctness is actually graded

You cannot judge your way to factual correctness; ground truth is
**constructed**:

1. **Seeded environment + state diff** (strongest *in principle*): you planted
   the data, so the correct answer — and correct end state — is mechanically
   derivable. Also the only safe way to eval side-effectful tools. **The
   end-state half is RESERVED in this harness**: seeding and snapshotting are
   yours to drive out of band, `expect.state` is compared by no scorer, and
   `run_cases.ts` never calls `environment.seed/.reset/.snapshot_state`. What
   a seeded environment buys you today is a trustworthy `expect.result`
   (execution layer), not a state diff.
2. **Mocked/recorded tools**: scripted returns make answers computable and
   runs deterministic.
3. **Business rules** (cheapest — most real policies are deterministically
   checkable): "never quote a price not in a tool result" would fail any
   violating answer with no per-case label. A case lists the rules its
   answer is checked against in `expect.answer.rules`; a rule a script can
   check carries a `check:` in profile.yaml (`must_contain` /
   `must_not_contain` entries the case copies), and one that needs
   interpretation is a rubric criterion tagged `rule: <id>` (see "The
   judge", below). `rule_report.ts` reports the run by rule id.
4. **Golden labels** for the rest.

The boundary: whether the *backend* returns correct data is backend-test
territory. evalup verifies the agent doesn't add errors on top: right
tool, right args, faithful synthesis, nothing fabricated beyond tool results.

## How values are compared

A script compares, so it needs rules for what counts as the same value. When
one of them does not fit a case, write the entry as a `/regex/`.

- **`must_contain`** is a substring test in which a number is taken whole. `7`
  is not in "17", "7.5" or "7,000", and `INV-10` is not in "INV-100"; `7` is in
  "7.00", "07", "7:30" and "05.7.2026". So `Python 3` is not in "Python 3.11",
  nor `+20` in a phone number. Only digits and their separators make a longer
  number: `7` is still in "7k" and "7 million", as `4` is in "4K TV", so write
  the multiplier in the entry or use `expect.result`. Three readings are left
  as they were, because each has two: `7` is in "7,5" (a list, or a decimal
  comma; with a currency beside it, "7,50 €" is one number), `500` is in
  "1 500", and `5` is in "-5".
- **`must_not_contain`** finds a number inside a longer one, so a forbidden
  fragment (a card's last digits) is caught. A forbidden `7` therefore fails
  "17", and `validate-cases` warns on it.
- **Both** read curly quotes, dashes and no-break spaces as the plain ones. An
  entry with no letter or digit (`—`) matches only itself. A `/regex/` sees the
  answer as it was written.
- **`expect.result`** compares amounts. `5` equals "5 €", "USD 5", "$5.00" and
  "5 apples"; `-5` equals "-$5" and "($5)"; "1,500", "1 500", "1.500,00" and
  "₹1,00,000" are read. A unit on one side is ignored; on both sides it must
  be the same, and "$" is US dollars. "USD 5 EUR" names two currencies and is
  no amount; a symbol with another currency's code ("$5 EUR", "€5 USD") still
  equals a bare `5`, as it always did, and no amount that names a currency.
  - **Multipliers**, the whole list. Always: the words hundred, thousand,
    million, billion, trillion, lakh, lac and crore, and "bn" and "mln".
    Welded to the number: "5k", "5K", "5M". Only beside a currency: every
    other spelling, that is a spaced k, K or M, the letters m, b, B, t and T,
    and mn, tn, cr and mm ("$5 M", "£5m", "₹1 cr", "$5MM", "$512B"). Without a
    currency those stay the units they may be, and `5` still equals "5 M",
    "5m", "5MM", "512B" is 512 and "1 cr" is 1; that holds for the spellings
    read before ("5.50 M"), not for one that is new or newly read with a
    decimal comma ("5,50 M" and "0,125 M" are no numbers; "0,125 kg" is 0.125).
    Words one after another are
    multiplied through ("5 hundred thousand" is 500000); a multiplier left
    over as a unit ("5K bn") is no number. English and Indian words only.
  - **"1.500"** is 1.5, and so are "$1.500" and "1.500 EUR", as they always
    were. In a spelling evalup did not read before ("1.500 €", "EUR 1.500",
    "(1.500)") it is not read at all, since there it is as likely 1500. Nor
    is it read before a multiplier: "1.500 million" equals nothing, while
    "1.5 million" is 1500000 and "1,500 million" 1500000000.
  - A quoted `"007"` is a code, equal only to "007"; an unquoted `7` equals
    "007" too.
- **`expect.args`** compares by value or by text: `10` equals 10.0, "10" and
  "10.00", while a quoted `"1.10"` equals only that text. `true` equals "true"
  and "True", never 1. A literal's quotes and dashes are compared as written,
  as a `json_schema` enum's are.
  `from_tool_result` finds a value as a whole token, as the authorization
  check finds a record id ("The total is 1500." holds 1500), and besides that
  an object whose keys come in another order. A comma
  parts values ("123,456" in CSV), so 500 is also found in "1,500" and in
  "1,500.", as a record id would be. Other zeros are read in a whole value
  only: 1500 where the result's field is 1500.0 or "1500.00", 12.5 where it
  is "12.50". Text is not searched for them, so 1500 is not found in "The
  total is 1500.0." or "$1500.00"; nor is 150 in a field that says "150.000".

## Trajectory matching: subset by default

Multiple valid paths are the norm (an exploratory `list` before a `get` is
fine). Cases assert a **subset** of required calls plus **forbidden** calls;
exact order only where a human explicitly said order matters. Over-strict
matching fails correct agents and teaches people to ignore the suite.

## The judge

**What a run scores, and what it only shows.** `run_cases.ts` has no scorer
for the **judged** layer (`expect.answer.rubric`) or for **business rules**
(`expect.answer.rules`): it records them as `unjudged (…)` and `unscored` (or
`unscorable`, like `answer`, when the matrix disables `answer_quality`). After
the run, the run skill's **judge pass** (`docs/judge-run.md`) grades each case
that pins a `form: criteria` rubric, one Claude subagent call per case, after
the judge has passed the rubric's own self-test. A verdict is one of three
states: `unjudged` (no rubric, an `unknown`, a refusal, a reply that failed a
check), `provisional` (judged, every quote found in the file it names, not yet
calibrated) or `calibrated` (a human-label calibration for the same rubric
version on the same judge model backs it). **None of the three reaches a pass
rate, `gate.ts`, `stats.ts` or an optimize objective in v1**: they are shown,
with their evidence, in their own report section. A business rule that
needs a judge is a criterion with `rule: <id>`; `rule_report.ts` reports
its verdict under the rule's id, provisional like the rest.

- One strong judge, all of a rubric's criteria in one call per case (one node
  per call for a DAG rubric under `analyze --label`), binary verdicts,
  reasoning first, "unknown" allowed.
- **Calibrated against a human** in two passes: ~30 labeled cases to discover
  the rubric's criteria, then ~100–200 stratified cases (oversampling the rare
  failing class) to measure agreement as TPR, TNR and Cohen's κ — never raw
  accuracy, since imbalanced data makes an always-pass judge look accurate.
  Until then every judged number is PROVISIONAL and the optimizer refuses to
  target it.
- Different model family than the app where possible (self-preference bias is
  measured and real); same-family is a consciously accepted degraded mode.
- Canary cases (known-good + known-bad) run in every scored run once the
  suite has any — a first session's smoke run has none, since no case is
  tagged `canary` until a human accepts it. A canary miss means judge or
  harness drift, and voids the run.
- Rubrics are versioned living documents: editing-while-grading is the
  expected workflow (criteria emerge from grading — "criteria drift").

## Statistical honesty

Agents are nondeterministic and eval sets are small; a +3% on 40 cases is
usually noise. Paired comparisons on identical cases; the keep decision is an
exact Bayesian P(improvement) ≥ 0.95 at every n (an exact one-sided sign test is
reported alongside), so growing the dataset never flips a decision by
crossing a method boundary. A keep means "posterior probability ≥ 0.95", not
"statistically significant" — only the sign test, when it also passes, earns
that word. On the holdout the bar is 0.95 (0.8 is an explicit flag for
exploratory loops: an unchanged app with flaky cases cleared it on 6–20% of
looks), cases run at k = 3, and the champion is run twice once per seal
(recorded in `reports/holdout-seal.json` and reused): a candidate
that changes no more cases than those two runs disagree on is "no evidence",
never a keep; every diff states what effect size was detectable
at its n (that detectable-effect figure is a normal-approximation planning
estimate — the decision statistics themselves are exact). A comparison also
reports how many cases it *couldn't* pair: cases present in only one of the
two runs are counted, and a warning is raised when the candidate lost any or
either side misses more than 10%, because
crashed cases are filtered upstream as infra and would otherwise silently
leave the comparison to be measured on the survivors. A keep must also hold with
every case the baseline passed and the candidate lost counted as broken;
if it does not, the result is "no evidence". Comparability requires the same scoring version
and, per case, the same content: a scorer change alters what a number means just
like an edited case does, so a scoring-version bump means pinning a fresh
baseline, and across two dataset versions only the unchanged cases are compared (two holdout runs: only the
same sealed cases, whole). A plugin release that changes no verdict does not bump it, so it
leaves every baseline comparable. pass^k (all k repeats succeed) is the reliability
number — single-run pass rates hide flakiness. Repeated holdout looks are
counted: the runner refuses a sixth, and only a seal with a third of its cases
never looked at gets five more (multiple-comparisons discipline). Each
optimize report states the multi-look false-keep bound those looks cost —
for that seal alone (several seals' looks add up), a bound for a model (flaky cases independent, the champion the one the noise
pair measured), not a guarantee: cases that fail together, or looks after a
keep, can exceed it.

## What this can never do

Prove correctness (evals sample), grade facts beyond constructed ground
truth, fix architecture problems via prompts (it flags them instead),
substitute for real users forever (mine traces or drift), or ship changes
without a human (by design).

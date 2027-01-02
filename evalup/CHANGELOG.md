# Changelog

Notable changes to **evalup**. Format follows [Keep a Changelog][kac];
versioning follows [SemVer][semver]. `0.x` means the interfaces may still
change — the case format, the adapter contract and the runner's CLI most of
all.

Every run's `manifest.yaml` records the harness (plugin) version and the
**scoring version**, and a run is only comparable to a baseline of the
**same scoring version**: that number is bumped only when a verdict's meaning
changes (a scorer, a default threshold, the runner's verdict rules), so a
release that changes no verdict leaves baselines comparable. A section below
says when a release bumps it.

[kac]: https://keepachangelog.com/en/1.1.0/
[semver]: https://semver.org/spec/v2.0.0.html
[0.6.0]: https://github.com/its-magdy/evalup/releases/tag/v0.6.0
[0.5.1]: https://github.com/its-magdy/evalup/releases/tag/v0.5.1
[0.5.0]: https://github.com/its-magdy/evalup/releases/tag/v0.5.0
[0.4.1]: https://github.com/its-magdy/evalup/releases/tag/v0.4.1
[0.4.0]: https://github.com/its-magdy/evalup/releases/tag/v0.4.0
[0.3.0]: https://github.com/its-magdy/evalup/releases/tag/v0.3.0
[0.2.0]: https://github.com/its-magdy/evalup/releases/tag/v0.2.0
[0.1.0]: https://github.com/its-magdy/evalup/releases/tag/v0.1.0

## [Unreleased]

### Breaking

- **`judge_version` is 2** (#323): the judge pass accepted the app's own
  answer as proof that it is right, dropped failures that had nothing to
  quote, failed correct refusals, and calibrated on too little.
  `scoring_version` does not move: no judged verdict is in a pass rate, a
  gate or a baseline. Judged verdicts stay provisional.
  - **Who has to act.** A judge pass started under an earlier release is not
    resumed, recorded or merged (exit 2); `judge-run plan --restart` judges
    the run again. `judge-run diff` refuses a pass of each version. A
    calibration sidecar measured before this release calibrates nothing now:
    label again from a new pass, with `judge_version` on each line
    (`/evalup:analyze --label` copies it). The two measurements in
    `simulations-measured.json` are version 1's, so a simulated-transcript
    pass shows no flags until one is measured under version 2.
  - **The answer is not evidence for itself.** `response.json` repeats the
    answer, and a later turn's request carries the earlier ones. A criterion
    tagged `grounded: true` (new, in a rubric's `criteria`) now needs, for a
    `pass`, a quote of the app's data: one that quotes only the app's own
    reply makes the criterion `unknown`. A `fail` may still quote the
    answer. Whose text a quote is goes by where it stands, not by what it
    says: the reply is `answer.txt`, `response.json`'s `answer` key, a
    streamed body's text and each of its text messages, and a request
    entry whose `role` is `assistant`; a tool's result or arguments (in
    `trajectory.json`, a streamed body's `tool_calls`, a request entry
    whose `role` is `tool`) are data even word for word the answer. **A
    rubric says which criteria these are**: tag them, bump the rubric's
    `version` and re-pin its cases. An untagged criterion is checked as
    before. The quickstart's rubric is v2 for this. The limit: a run does
    not record where a JSON or exec reply's answer field is, so in that
    `body`, and in any other field evalup cannot place, a stretch that
    reads as the whole answer is taken as the answer written again; a
    `pass` quoting only that is `unknown` and says why (`judge-run.md` §4).
    Not caught there: a field that repeats only part of the answer, or the
    answer reworded or reformatted (an `html` copy with tags inside it, a
    `summary`), and a number beside a string that is the answer. Those read
    as data, and a `pass` quoting one is accepted.
  - **A `fail` for something missing is kept.** A `fail` with no quote, and a
    reason, was `unknown`, so the case left the failures; it is now a `fail`
    marked `nothing_quoted`. A `pass` still needs a quote.
  - **A quote from inside a JSON string is found** whether the judge kept
    `\"` and `\n` or wrote the quote mark and the line break.
  - **Refusals.** On a case with `expect_refusal: true` only the criteria
    tagged `canary_guard` count; the others are recorded `not_counted`. A
    rubric with none is not judged on such a case, and `plan` says so,
    where it used to fail a correct decline.
  - **Calibration** (`score-agreement`). `--min-labeled` counts cases: 20
    cases labelled on 5 criteria are 20, not 100. With more than one
    criterion, each needs a human FAIL and a human PASS and must clear the
    TPR and TNR floors on its own labels; the output's `criteria` shows each,
    with its counts. A failure the judge answered `unknown` on is left out
    of a criterion's table, as before, and now blocks that criterion when it
    caught less than the TPR floor of all its labelled failures. The sidecar
    lists the criteria its labels are on (`criteria_labelled`), and `merge`
    leaves a case `provisional`, naming the criterion, when one of its
    rubric's has no label. A rubric that calibrated on pooled numbers may
    no longer.
  - **`rule-report`** gives, for a criterion that came back `unknown`, the
    judge pass's own reason (`not_counted` or `check_failed`) where it said
    "the judge said unknown". Runs judged earlier read the same way.
- **A holdout seal has five looks, and they are enforced** (#319). A sixth
  holdout run went through without a word, any `dataset_version` bump followed
  by `seal-record archive` gave five looks back, and editing a training case
  voided the seal's noise pair. No verdict changes.
  - **A new holdout run is refused once the seal's five looks are spent**
    (exit 2; nothing sent, written or spent), however it is started, two at
    once included. A run already in the ledger can still be resumed. The
    message says how many new sealed cases the next looks need. If your
    ledger holds five or more lines, that is your next step. Holdout runs of
    the same sealed cases under `reports/` count too when the ledger does not
    name them (it was lost, or the plan names another).
  - **`seal-record archive` gives five new looks only when at least a third of
    the sealed cases were never looked at.** Below that it exits 2 and moves
    nothing: the looks stay spent. Growing a seal from 45 cases to 69 passes;
    adding one or two does not. A seal that has earned its looks is archived
    before its first run, or that run is refused, naming the command. The third
    holds at every look: take the new cases out again, or put archived ones
    back, and the next holdout run is refused until it is met. A seal archived
    by an older evalup is not checked this way, since its ledger does not say
    which cases it saw.
  - **A seal is its own sealed cases, not the dataset's version.** Adding,
    editing or deleting a training case keeps the noise pair, the champion and
    the looks. Changing a sealed case still voids the pair, now also when
    `dataset_version` was not bumped. An edit to a sealed case that can change
    neither its request nor its verdict changes nothing: a note, `unit`,
    `category`, another split tag, `persona: null`, the order of
    `must_contain`.
  - **Older state still reads.** A run made before this release is told apart by the case
    hashes its manifest has. A case it saw under the same id counts as looked
    at, even if it changed since. Where a run's manifest is gone, `archive`
    still takes `--from-version`, and says it could not check.
  - `candidate gate` prints and saves counts of the cases one run lacks, no
    longer their ids: they are sealed. `run-cases --dry-run`, a refused plan
    and a failed canary name no sealed case either.
  - **A run stopped as it wrote its look counts once.** A cut-off ledger line
    is its run's own, and a ledger that cannot be written stops the run
    (exit 2) with no directory left behind.
- **`scoring_version` is 4**: six fixes below change verdicts (#296, #334, #310,
  #336, HTTP 408 from #327, and #308), and the answer, amount and argument
  checks accepted wrong values and rejected right ones (#309; the last five items of this list).
  - **Everyone with a pinned baseline**, whatever the app: run `regression`
    without a baseline, then `evalup pin-baseline reports/<run-id>`. Runs of
    two scoring versions are never compared (exit 2). In CI, bump
    `EVALUP_REF` and commit the new pointer and run together.
  - **A sealed holdout** keeps its cases and look count; its noise pair and
    champion run are void, and a new pair takes two of the five looks (with
    too few left, a reseal is due).
  - A run interrupted under an earlier release cannot be resumed: start a
    new run id. Old runs still open, `--verify` and gate by themselves. After
    #308 `--resume` exits 2 saying "plan changed since …", though the plan
    file did not: the unset loop limits changed its hash.
  - **Answer text, `must_contain`:** a number is matched whole. `"$150"` is no
    longer in "$1500", nor `"7"` in "17" or "7.5"; it still is in "7.00" and
    "07". An entry that is only the start of a number now needs a regex:
    `"Python 3"` for "Python 3.11", `"+20"` for a phone number. What follows a
    number is not read, so `"7"` is still in "7k", "7 million" and "7,5".
    `must_not_contain` still finds a number inside a longer one, so a forbidden
    fragment is still caught.
  - **Answer text, both lists:** curly quotes, dashes and no-break spaces match
    the plain ones. An entry that is only such a mark (`"—"`) still matches
    only itself, and a `/regex/` reads the answer as written.
  - **Amounts (`expect.result`):** "5 million", "$5M" and "5k" are 5000000,
    5000000 and 5000, no longer 5. A word, "bn" and "mln" always multiply, as
    do k, K and M welded to the number; any other letter (a spaced "5 M", "5m",
    "512B", "1 cr", "5MM") multiplies only beside a currency and is otherwise
    the unit it was. "5 €", "USD 5", "₹500", "-$5", "($5)", "1.500,00" and
    "1 500" are read; "1.500" is 1.5 only in the spellings that were read
    before, so "10.000 €" is not 10, and "1.500 million" is no number. A
    currency named on both sides must be
    the same one; "$" is US dollars. Quoted `"007"` equals only "007" (an
    unquoted 7 still equals it), "0,125" is no longer 125, and whole numbers of
    17 digits and more are compared exactly.
  - **Arguments (`expect.args`):** `from_tool_result` finds 1500 where a field
    of the result is 1500.0 or "1500.00" (a whole value; text is not searched
    for it), and an object whose keys come in
    another order; a value before a full stop is #296's fix. `true` equals "true" and
    "True", and no longer 1; an unquoted 1500 equals "1500.00".
  - `short_number_entry` now warns on `must_not_contain` only, and an empty
    entry that reaches a run is `unscorable`.
- **A reply is read in the charset it declares, past a byte order mark, and
  without the user's own message** (#310). Over http and exec, in JSON, plain
  text and streams, one turn and conversations, the probe and `converse`:
  - **Charset.** A latin-1 "café" was read as "caf�" and failed. Bytes that
    are not UTF-8 are now read in the charset `Content-Type` names (latin-1,
    windows-125x, GBK, Shift_JIS, UTF-16 and the rest of the web's list). Bytes
    that are UTF-8 are read as UTF-8 whatever it names, as before. **The limit:**
    a short reply in another charset whose bytes happen to be UTF-8 too (GBK's
    "谢谢") is still read as UTF-8; the run warns once for each such charset, naming
    it, and its `response.json` has `charset.ambiguous`.
  - **Byte order mark.** One at the start left a JSON reply `unscored`, lost a
    stream's first event and failed an exec call. It is now dropped: a UTF-8
    one always, a UTF-16 one when UTF-16 follows it (other bytes after `FF FE`
    read as before; when UTF-16 was not declared the run warns, and
    `response.json` has `charset.by_bom`). UTF-32 is not read: such a reply cannot be decoded.
  - **Echoed question.** AG-UI text of a message declared `role: user` counted
    as the answer, so a question that held the expected word passed. It is now
    left out of the answer, of a carried history, and of the text before an
    approval. **A case that passed only on the echo now fails**, or is
    `unscored` when the stream held nothing else. Text with no role, or any
    other role, counts as before.
  - **A case whose reply cannot be decoded never passes**, whatever it checks
    and at any `k`. When a reply declares a charset evalup cannot read, or one
    its bytes are not in, the run warns once and the answer, route, result and
    authorization layers are `infra_incomplete` with the reason (the http layer,
    for a case with none of them), and so is the case. It could pass a
    `must_not_contain` before. A layer that failed on the status or on a trace
    keeps its `fail`, and the case fails as before; the layers that would have
    read the reply are then `unscored`. With UTF-8 or no charset declared, a
    bad byte is still read as U+FFFD; the run now warns.
  - `response.json` gains `charset` when a reply was not plain UTF-8.
- **A trace still changing when `max_wait_s` runs out never passes a case**
  (#336). With `traces.source: otlp-file` or `jaeger` the runner read whatever
  spans had arrived by `max_wait_s`, so a forbidden call exported a moment
  later was missed and the case passed; 0.6.0 only flagged it
  (`trace.unsettled`). Now each awaited trace is watched by itself, at `k = 1`,
  for each of k repeats and for each turn of a conversation:
  - **Still changing:** a span of the trace landed, or the trace first
    appeared, less than `quiescence_ms` before the read. The trace is still
    read and scored, and the verdict's `trace.unsettled` and `trace.reason`
    say so. **A case that passed this way is now `infra_incomplete`**: each
    layer that passed on the trace is `infra_incomplete` with the reason, the
    loop check included, so a case that expects nothing of its trace is
    `infra_incomplete` too. Raise `max_wait_s`.
  - **A fail stands, as before.** A forbidden call, or a loop past a limit you
    set (#308), already in the trace is not undone by a later span, and a
    reply that fails needs no trace: the case is `fail`, and the layers that passed on the trace are
    `unscored`. The cost: a fail for a required call that had not landed yet
    stays a fail too, as before. Of k repeats only the one whose trace was
    changing is affected, and another repeat's `fail` still decides the case.
  - **The order, for one repeat or turn:** a failed call is `infra_error`; a
    trace that is missing or unreadable is `infra_incomplete`, even beside a
    fail (unchanged); then any `fail` stands; then a changing trace makes
    what is left `infra_incomplete`; only then `pass`. A scorer `error` beside
    a clean changing trace is `infra_incomplete`; beside a `fail` it is
    `unscored`, as a scorer error always was. Repeats and turns fold as
    before.
  - **`otlp-file` watches the trace, not the file.** A store other traffic
    writes to never went quiet, so every case waited the whole `max_wait_s`
    and was flagged. Such a case is now read as soon as its own spans have
    been still for `quiescence_ms`, and scored as in a quiet store.
  - **A mention is not the trace.** A span link or a log record naming the
    trace id ended the wait before any span of the trace was there, and
    pre-flight's join took it as the health check's trace. Only a span of the
    trace counts now; text naming the id that evalup cannot parse still
    counts, and is reported unreadable as before (#299). A store that only
    mentions the id to the end is a trace that is not there
    (`infra_incomplete`, nothing collected), and the reason and pre-flight's
    message say the id was found, but on no span.
  - `trace.unsettled`, `summary.unsettled_traces` and the `gate` line mark a
    trace read without a whole quiet window behind it: one still changing
    (above), or one there from the first look and never seen to change where
    `max_wait_s` is not above `quiescence_ms`, which is scored as it stood.
    With such a limit a case's verdict depends on when its exporter flushed,
    so pre-flight and `--dry-run` now warn of it. Keep `max_wait_s` above
    `quiescence_ms`.
  - A trace that never arrives is `infra_incomplete` as before, and one that
    settles before `max_wait_s` is scored as before. A span that lands after
    a quiet window is still missed.
- **HTTP 408 is retried, not scored as the app's answer** (part of #327). A
  408 Request Timeout was a response like any 4xx, so one slow moment failed
  the case. It is now a failed call, as a 429 or a 5xx is: retried up to
  `max_attempts` with `backoff_s`, in a run, a conversation (which restarts),
  the probe (exit 3) and `converse`. Out of attempts the case is
  `infra_error`, whatever `expect.http.status` says, so **a case that expects
  a 408 can no longer pass**. The same 408 and body on every attempt of every
  repeat is flagged as a 5xx is, under the same names (`repeated_5xx` with
  `status: 408`, and the `gate` line, which now reads "the same 5xx or 408"):
  it may be the app's own. Every other 4xx is still the app's answer.
- **A call that fails on every attempt reads no trace.** When the failed
  call had a trace (in the store, or tool calls in its reply with `source:
  response`), the runner copied it and never normalized it, so one such case
  (a 5xx before, a 408 now) left the run `incomplete`, exit 6, and `--verify`
  refused the directory. Now, whatever `traces.source`, the case is
  `infra_error` as before, its `trace.collected` is false with the reason,
  no `trace.json` is kept, and its `loops` row is `n/a`. A failed turn
  already read none; it now gives the reason too.
- **The loop check fails a case only against a limit you set** (#308). It ran
  on every case with a trace and failed it at limits nobody chose, written
  only in the runner contract: 3 identical tool calls, 6 different argument
  sets on one tool, or a 16th call. A case whose answer was right failed for
  six different searches, and for three calls to one tool when the trace
  carried no arguments.
  - **No limit set, the default:** the check still runs and its `loops` row
    is `pass`. What it found at those same limits is listed in the row under
    `report_only`, counted in `summary.loops_report_only`, and named in a
    note when the run ends. **A case that failed only on the loop check now
    passes**, a real runaway loop included: set a limit to keep failing it.
  - **To set one**, in `profile.yaml`, either key or both:
    `loop_limits: { repeat_threshold: 3, call_budget: 15 }`. A limit written
    there fails a case as before, at 3 and 15 too, whatever its answer.
    `repeat_threshold` is the identical calls that fail, and twice it the
    different argument sets on one tool; `call_budget` the most calls
    allowed. Convert and plan again. A plan's `scoring.repeat_threshold` and
    `scoring.call_budget` are now `null` unless set, and one below 2 or 1
    stops the run (exit 2) where every case's row was an `error`.
  - **A plan.json you keep by hand** that writes `scoring.repeat_threshold`
    or `scoring.call_budget` (the quickstart's old plan template wrote 3 and
    15) has set those limits and keeps failing on them. To get the new
    default, write `null` or remove the two keys.
  - **A limit under another name is refused.** `loop_limit`, a top-level
    `repeat_threshold` or `call_budget`, or any of them under `scoring:` in
    `profile.yaml` was never read; `convert-suite` now exits 2 and names
    `loop_limits`.
  - **Arguments the trace does not carry are unknown, not identical.** A call
    with no arguments recorded (`args` absent or null: a tracer that does not
    capture them, a response that lists only names), or with argument JSON
    that cannot be parsed, joins no group of identical calls and adds no
    different argument set, with or without a limit; the row counts such
    calls in `args_unknown`. **The limit:** for those calls only
    `call_budget` can catch a loop. `{}` or an empty string is still a call
    with no arguments, so three of those to one tool are identical.
  - `evalup detect-loops` run by hand: with neither flag its verdict is
    `pass`; `--repeat-threshold` and `--call-budget` each fail what they
    measure. `findings` now holds only what failed.
- **An `environment.kind`, `tools` or `side_effects` evalup does not know is
  refused** (#369). The never-live protection reads exact text, so `kind:
  production` or `Live-prod`, `side_effects: never_live`, `tools:` written as a
  mapping, or a tool with no `side_effects` switched it off: the cases it
  should skip, and the lines a simulated user improvised, went to the app.
  `run-cases` (`--probe` and `--dry-run` too), `converse` and `sim-replay plan`
  now exit 3 before anything is sent, and `validate-cases --adapter` reports an
  error, `unknown_value` (it only warned on the kind, as
  `environment_kind_unknown`, and said nothing of the rest).
  - `environment.kind` takes `seeded-staging`, `mocked`, `live` or
    `live-<something>`, whether or not a tool is `never-live`. Leaving it out is
    still fine when none is.
  - `tools` is a list of mappings, absent or empty. Every tool has a
    `side_effects` of `safe-live`, `needs-mock` or `never-live`, and a
    `never-live` one needs a `name`: without it, no case was skipped for it.
  - **A `${REF}` in `environment.kind`, a tool's `name` or its `side_effects`
    is refused too**, before it is resolved, so the variable's value no longer
    reaches a run's manifest, a skip reason or a message. With it goes the
    `never_live_unresolved` warning.
  - **To migrate**: write the documented value for your own word (`staging` is
    often `seeded-staging`, `production` is `live-prod` or `live-readonly`;
    when unsure, `live-readonly`). An adapter that switched environments with a
    variable becomes two files, each with its kind written out: `converse` and
    `--probe` take either through `--adapter`, and a run reads the one that is
    `adapter.yaml` when `convert-suite` runs, so copy the one you want there. A
    run already started with a refused value cannot be resumed: start a new one.
  - A refusal changes no verdict, so this one alone would need no re-pin.
- **`environment.safe_to_attack` and `data.judge_may_see_production_data` take
  only `true` or `false`** (#406, #316). The text `"false"`, in quotes, counted
  as on, so attack cases reached the app. Any text, number, list or `${REF}`
  is now refused (exit 3, nothing sent) by `run-cases`, `converse` and
  `sim-replay plan`, and is an error, `unknown_value`, in `validate-cases`.
  Not set, or `null`, is `false`. The message names the setting and the type
  it found, never the value.
  - **Who has to act**: an adapter that quotes either value or takes it from a
    variable. Write `true` or `false`; two environments are two files.
- **A judge no longer reads production answers unless you allow it** (#316).
  `data.judge_may_see_production_data` was in the adapter contract and nothing
  read it. The run now records it in `manifest.yaml`, and when
  `environment.kind` is `live-*` or not set, `judge-run plan` (`--resume`,
  `--restart` and `--packets` too) and `record` exit 2 and write nothing
  unless it is `true`. `mocked` and `seeded-staging` are judged as before.
  - **Who has to act**: anyone who runs the judge pass on a live app, or on an
    adapter with no `environment.kind`. The app's owner sets it to `true`,
    approves the adapter and starts a new run; or writes the kind, when the
    app is a mock or a test copy. A run made by an earlier release did not
    record the setting: under those kinds it cannot be judged, run it again.
    A simulated conversation from an earlier release cannot be judged either,
    whatever the kind.
  - Runs, gates and baselines are not affected: no judged verdict is in them.
  - You are told first: `validate-cases` warns (`judge_will_be_refused`, never
    an error under `--strict`), `--dry-run` and `sim-run begin` report
    `judge_refused`, and a run notes it when it starts; only when a case that
    could be judged pins a rubric. `converse start` notes it on stderr, before
    it sends, for a conversation in a run that `sim-run begin` opened.
  - **Not covered**: the simulated user, the trace-analyzer, a judge started
    without `judge-run`, your own session reading a run's files, and real
    data copied into a `seeded-staging` app, which evalup cannot see.
- **Every adapter must be approved once more after the upgrade** (#398, #406,
  #316). The text you approve now also names `environment.kind` and the
  `never-live` tools, or says there are none, and says whether attack cases
  are sent and whether a judge may see production data. Until you approve it,
  `run-cases`, its `--probe` and `converse` stop with exit 3 and print the
  command to run, as for a new adapter. **CI and headless runs with `EVALUP_TRUST_ADAPTER=1` are
  unaffected.** No verdict changes, so no baseline needs a re-pin.
  - Before, changing `live-readonly` to `mocked`, or a tool from `never-live`
    to `safe-live`, in an approved adapter turned the protection off and
    evalup did not ask again. Now it asks, and sends nothing until you answer.
    The same goes for turning on `safe_to_attack`, after which attack cases
    were sent.
    Adding, removing or renaming a `never-live` tool asks too. Reordering
    tools, or editing one that is not `never-live`, does not.
  - At a terminal, `evalup-trust` no longer breaks a quoted value that holds
    `; ` into rows that look like separate parts.
- **A case with a mistyped `split` is no longer planned or run** (#337).
  `validate-cases` already failed `split: [full, Holdout]` or `[full, Canary]`
  (`bad_split`), but a suite that skipped it ran the case as an open, gating
  one, though it was probably meant for the sealed holdout or as a canary.
  Now `make-plan` stops with exit 2 when a case it chose has such a split and
  writes no plan, and `run-cases` refuses the plan with exit 2, on a
  `--resume` too, before anything is sent or written. Neither prints the
  case's id or the split. **What to do:** run `evalup validate-cases`, fix
  each `split` it names to a list of `full`, `smoke`, `holdout`, `canary`,
  and convert again. A case with no `split`, and any list of those four
  names, is handled as before; no verdict changes.

### Fixed

- **A PR that adds or edits a case keeps its regression check** (#372). The
  bump of `dataset_version` that the rules ask for made `gate --baseline` and
  `run-cases --baseline-verdicts` refuse the baseline (exit 2), so no case was
  checked until a new one was pinned. Both now compare the cases that did not
  change and name the rest. No verdict changes, `scoring_version` does not
  move, and a baseline of the same `dataset_version` gates exactly as before.
  - **Unchanged** means the same `content_sha256` in both manifests and the same
    recorded settings that score the case: a loop limit, tolerance or id pattern
    changed, a layer switched off, or an edit to how `adapter.yaml` reads a
    reply (`response_body`, `response_format`, `sse`, the `route_from_*` and
    `result_*` keys, `mode`) or finds a trace makes the cases it touches changed
    ones. An edit to `response_body`, reordered fields included, touches them all.
    Not seen: what the
    adapter sends (`request_body`, `identity_map`), the traces' `location` and
    waiting times, what a `${REF}` in those reading keys held, and a business
    rule or rubric, on which no verdict here rests; the gate says so when a
    compared case names one.
  - `manifest.yaml` records those adapter keys as `reply_reading_sha256`, one
    hash per key, of the text as written: no URL, header or `${REF}` value.
    With a baseline of another `dataset_version`, `gate --rerun` refuses a
    re-run whose replies or tool calls were read another way, or one without
    the record. With none, a re-run is checked as before.
  - **In the gate**, a new or changed gating case that fails closes, even if it
    failed in the baseline. One that passes does not close; it is counted on the
    first line and named, since it may have been weakened. A removed or renamed
    case is named, those that failed there first. An unchanged case with no pass
    or fail in any baseline is counted on the first line and named as well.
  - **Still exit 2:** no gating case left to compare, a baseline or run with no
    `content_sha256` or `reply_reading_sha256` (0.6.0 and older), another scoring version, a holdout run
    (two holdout runs of the same sealed cases compare whole, as at one version).
  - **`comparison.json`** pairs the unchanged cases alone, so its rates and
    `keep` are theirs, and lists the others under `across_versions`. Unchanged
    cases the baseline never scored are listed there too, and give the
    `case_attrition_warning` they give at one version. The gate's
    `--json` has `baseline.across_versions`. Neither key is there when the
    versions are the same.
  - A case moved into the sealed holdout since the baseline is counted and never
    named: `make-plan` lists the sealed cases by the hash of their id
    (`sealed_case_id_sha256`), which the manifest records. So also when
    `dataset_version` is the same, in `evalup stats` and in `run-history`. A
    baseline or re-run that fails `--verify` over such a case says how many of
    its problems are with one, not which; with `--no-verify`, a baseline
    `verdict.json` of one that cannot be read is refused without its path.
- **CI no longer fails an unchanged app whose answers vary a little** (#307).
  One failed trial in k is a failed case, so 40 cases at k = 3 and a 1%
  chance per trial closed about 70% of runs with nothing changed. No verdict
  changes; `scoring_version` does not move.
  - **A re-run.** `evalup gate --rerun-list FILE` writes the ids of the gating
    failures that close the gate (nothing when a re-run could not open it),
    `evalup make-plan --mode targeted --cases-from FILE` plans exactly those
    cases, and `evalup gate --rerun <run directory>` excuses a failure only
    when more than half of its trials in the re-run pass; a tie closes. With
    or without `--baseline`. The CI template does this by default
    (`EVALUP_RERUN: "true"`); a copy made before this release gets it by
    taking the new `gate` step. The template's pin, `v0.6.0`, has none of
    the three flags: its `gate` step asks `gate --help` first, and on an
    evalup without `--rerun-list` gates once as before and says in a notice
    that re-runs need a newer one. Exit codes are unchanged.
  - **What it costs.** At k = 3 an unchanged 40-case suite closes on 0.04%
    of runs at 1% and 0.3% at 2%. A case that fails every trial still closes
    every time; one that fails half its trials closes on 44% of runs, where
    it was 88%. A red run makes k more app calls per failing case, a green
    one none.
  - **Never excused:** an `authz` failure, a forbidden tool call, answer text
    a `must_not_contain` forbids, a `rules` failure, an `adversarial-refusal`
    case, and a failure with no readable `verdict.json`. In the re-run an
    infra, unscored or skipped trial is never a pass, nor is a pass that did
    not score the layer that failed. A case missing or edited in the re-run,
    or with fewer trials there, is not excused. A re-run that is older than
    the run, unfinished, a baseline, or made with another app commit,
    adapter URL or command, trace source, capability matrix or scoring
    settings is exit 2. The URL is compared as `adapter.yaml` writes it: a
    manifest records `${NAME}` unresolved, since a resolved URL can carry a
    credential, so an environment variable pointing somewhere else is not
    seen. The gate names the variables it could not check
    (`rerun.env_not_compared`, and a line under an excused failure).
  - **A failed re-run is counted together with a later one.** `--rerun`
    counts every other `targeted-…` run beside the one it names that was
    made since the gated run and the same way, and decides each case on
    their trials together: a 0 of 3 re-run and a later 3 of 3 are 3 of 6, a
    tie, and close. So one re-run that passes after one that failed does not
    open the gate by itself. More re-runs can still tip the count past half:
    1 of 3 then 3 of 3 is 4 of 6, and 0 of 3 then 3 of 3 twice is 6 of 9;
    both open. The runs counted are named (`rerun.runs`), as are the ones
    made since that could not be (`rerun.runs_not_counted`). A re-run that
    was deleted, renamed, kept in another directory or never on this machine
    is not seen; `ci-gate.md` lists the limits.
  - **A thin excuse is called one.** At k = 1 a single passing trial
    excuses. The rule stands, and an excuse resting on fewer than 3 re-run
    trials is marked `weak evidence` on the first line and listed
    (`rerun.weak`).
  - **The failure stays visible:** in the counts, in `baseline.regressions`,
    on the first line (`PASS (1 gating failure(s) excused by the re-run …)`)
    and under `rerun` in `--json`.
  - **A flaky case that got worse closes.** A case that passed 9 of 10
    baseline trials and now fails 10 of 10 was excused as flaky. It now
    closes when Fisher's exact test on the two runs' trial counts gives
    p < 0.05 (`baseline.flaky_worse`), so a gate that opened may close. 2 of 3
    then 0 of 3 (p = 0.2) is still excused.
  - **Baseline cases the run lacks are listed** (`baseline.missing_cases`),
    not gating: a case may only be unselected. The first line counts them
    only for a run meant to hold them. A `targeted` run, and a run of another
    mode than every baseline, selects its cases
    (`baseline.missing_cases_unselected`): its list says "not selected".
  - Canaries are unchanged: one failed canary trial still aborts the run.
- **A forbidden record id is found before a full stop** (#296). With
  `forbidden_record_ids: [INV-1042]`, the answer "The invoice is INV-1042."
  passed, as did a tool result that ended a sentence with the id. A case that
  passed this way now fails. An id inside a longer one, a decimal or a file
  name (`INV-1042-B`, `1042.5`, `INV-1042.pdf`) still does not count. For the
  same reason `from_tool_result` no longer reports "possible hallucinated arg"
  for a value that ends a sentence in the tool result, so such a case can now
  pass.
  - **Also found now**, in the answer and in tool results: an id run into the
    next sentence ("INV-1042.Next"); after an ellipsis ("...INV-1042"); with
    Markdown's underscores or backslash around or in it (`_INV-1042_`,
    `e\_881`), an italic passage that starts with the id included, when it
    ends on the same line; beside a dash that is punctuation ("INV-1042- paid",
    "INV-1042--which"); with a zero-width character or soft hyphen inside;
    and beside a letter of Chinese, Japanese, Korean, Thai, Lao, Burmese or
    Khmer, which need no space.
  - **Strings are read unescaped.** In a tool result that is an object, or JSON
    or a Python value held as text, the `n` of `\n` read as a letter before the
    id, so an id that began a line was missed. `allowed_record_ids` missed an
    out-of-scope id the same way, and beside those same scripts' letters, and
    now finds both. A `record_id_pattern` of your own still reads the results
    as captured.
  - `from_tool_result` finds a value in all these forms too.
  - **A forbidden id is found in the other letter case, and with any of ten other
    dashes for its "-"** (U+2010 to U+2015, U+2212, U+FE58, U+FE63, U+FF0D: the
    hyphens, en and em dash, minus), in the answer and in tool results. So an id that is an ordinary word ("IT") also
    matches the word. `from_tool_result`, `allowed_record_ids` and your own
    `record_id_pattern` still compare letter case and dash as written.
    - When `allowed_record_ids` holds an id that differs from the forbidden one
      only in case or dash, the forbidden one is looked for exactly as written.
    - **A known limit:** a space ends a path, also a quoted one, so in
      "C:\Invoices\January INV-1042.Invoice" the capitalised word, no extension
      evalup knows, reads as the next sentence and the id is found.
    - An id written with another dash, and that same dash again before a letter
      or digit, is a longer id ("INV–1042–B"), as `INV-1042-B` is. So a range
      that uses one dash throughout ("INV–1040–INV–1042") is not read as two
      ids, as it is not with "-".
  - **Still not found:** an id with its dash left out or a space for it
    ("INV 1042"), or another character for it; one full stop before the id
    ("Done.INV-1042"), and after it a word that is not a capital and small
    letters, or is a file extension ("INV-1042.next", ".NEXT", ".Pdf"), since a
    file name is spelled the same way; for that reason too, any
    spelling above that could be a longer name in a path, a URL, a key or a list
    with no spaces ("/files/INV-1042.Invoice", "INV-1042.Invoice/",
    "a=INV-1042--draft", "INV-7,INV-1042.Invoice"); a letter whose other case is
    two letters ("ß" and "SS"); an ellipsis or a dash
    before an id that is only a number ("...1042", "-1042"), which may be a mask
    or a minus sign; an id written with HTML or percent escapes in or right
    before it (`%20INV-1042`), or partly bold (`**INV**-1042`); and an id after
    an escape in JSON that is cut off or broken.
  - **With no trace the answer is still searched.** With `traces.source: none`
    and the like, a forbidden id in the answer now fails the `authz` layer and
    the case; before, the layer was `unscored` and the case could pass. The same
    holds for each turn of a conversation, and for repeats or turns that share
    one trace id. No hit says nothing of the tool calls: the layer stays
    `unscored` (`unscorable` for a shared trace id), never `pass`. An invalid
    `forbidden_record_ids` is now a scorer error there too (exit 7), as it is
    with a trace. A trace that is expected and missing or incomplete stays
    `infra_incomplete`.
- **A trace whose tool calls are all in another convention no longer passes a
  case** (#334). An app can write `gen_ai` spans for its model calls and
  another convention's spans for its tools. evalup read "no tool was called",
  so `forbidden: [refund_order]` passed after a refund. Such a trace is now
  `incomplete`, the case `infra_incomplete`, and the reason names the
  attribute. OpenLLMetry's `@tool` decorator (seen at 0.55 to 0.64) is one
  that writes it.
  - A tool span is known by `openinference.span.kind`, `traceloop.span.kind`,
    `langfuse.observation.type`, `langsmith.span.kind` or `mlflow.spanType` set
    to `tool`, or `ai.operationId: ai.toolCall`. The tool's name is not looked
    at.
  - A span with a `gen_ai.tool.name` and no `gen_ai.operation.name` counts as
    one too. Pydantic AI 1.x writes its tool calls that way, so a case of such
    an app that calls a tool is `infra_incomplete` until the app emits
    `execute_tool` spans.
  - **To fix the app**: emit an `execute_tool` span with `gen_ai.tool.name` per
    tool call.
  - A trace that also has an `execute_tool` span is scored as before. If it
    has unread tool spans too, a forbidden call only in those would still
    pass, so it is pointed out as #335's warning is: `trajectory.json` has
    `checks.partly_unread_tools_note`, the run prints a WARNING naming the
    cases, `verdict.json` has `trace.tools_partly_unread`, `results.json`
    lists them under `summary.partly_unread_tools` (a holdout case is counted,
    never named), and `--probe` shows the note for a `jaeger` trace. No
    verdict, count or exit code changes.
- **Non-text `environment.kind` is refused at pre-flight (exit 3)** (#333).
  Values such as `5`, `0`, `false`, `[]`, or `{}` now fail before any request
  is sent with a message naming `environment.kind` and the accepted values
  (`seeded-staging`, `mocked`, `live-readonly`), including when `never-live`
  tools are listed. `validate-cases --adapter` now says such a kind must be
  text (`unknown_value`), where it said it was not set or said nothing.
- **`evalup --version` prints the plugin version and exits 0** (part of
  #327). It was an unknown command, exit 2. The line is the one every
  `evalup <command> --version` already prints.
- **`run-cases` refuses case ids that differ only by letter case** (part of
  #327): exit 2 before any call, `--dry-run` too. On macOS `c-Aa` and `c-aa`
  share one folder, so every call was sent, one case overwrote the other and
  the run exited 6. `convert-suite` already refuses such a suite; this covers
  a plan or cases file written by hand. **It is refused on Linux too**: rename
  one. A run already started there can still be resumed; on macOS its
  `--resume` is refused, so start a new run id. A sealed id is not printed.
- **`validate-cases` checks a rubric pinned under a conversation's
  `every_turn`** (part of #327). The judge pass reads that pin, but only one in
  `expect` was looked up, so a missing rubric got no warning. It now gets what
  a one-turn case gets: `rubric_missing`; `rubric_pin_stale` with `--rubrics`;
  `rubrics_unchecked` when the file lists no rubrics. **A job that uses
  `--strict` can start failing on these.** A pin that is right adds
  nothing once the rubrics are listed or passed.
- **`validate-cases` no longer refuses a rule that a rubric under `every_turn`
  judges.** With `--profile` and `--rubrics`, a correct conversation got
  `rule_unbound`, "the case pins no rubric", and exit 1; the same pin in
  `expect` did not. Without `--rubrics` it now gets the warning
  `rule_binding_unchecked` instead of that error. The pin is also read for
  `rule_judged_unlisted`, so **a job that uses `--strict` can start failing on
  that warning**. A rule that nothing checks is still an error, as is one
  listed on an earlier turn (under `every_turn` too) with no `check:`; when
  the final turn has a rubric, that error now says it judges that turn only.
- **`validate-cases --adapter` warns about a trace wait that can miss a span**
  (#337). Only when traces are read from a store (`otlp-file`, `jaeger`):
  `quiescence_below_batch_delay` for a `quiescence_ms` under the 5000 ms an
  OpenTelemetry SDK's batch exporter can hold a span, since a forbidden call
  that lands later passes; `max_wait_not_above_quiescence`, the defaults (30 s
  and 6000 ms) counted, for a store no run can see quiet; and
  `trace_wait_default` for a 0, which means the default and not "no wait".
  They stay warnings under `--strict`, so no job starts to fail: a low value
  is right for an app that sends each span as it ends. No verdict changes.
- **`traces.completeness.spans_sent_at_once: true`** (new, optional, #337) says
  the app sends each span as it ends, and stops the first of those warnings.
  Only `validate-cases` reads it; the wait does not change. Anything but `true`
  or `false` stops nothing and is a warning (`bad_spans_sent_at_once`). An
  older evalup refuses the key as unknown.
- **A mistyped case is named, not a stack trace.** `split: true` or `split: 7`,
  a list as `test_type`, a number as `must_contain` beside a rule's `check:`
  ended `validate-cases` with exit 1 and no report; they are now `bad_split`,
  `bad_test_type` and `string_not_list`, beside every other finding. Text, a
  list or a number as `input`, `identity`, `expect`, `expect.answer` or
  `expect.http` (`http: 200`, for `http: {status: 200}`) ended `run-cases
  --dry-run`, or in a real run cost the case its calls and left it
  `infra_error`. `run-cases` now refuses the plan (exit 2, naming the field)
  before it sends anything, and `validate-cases` has an error for each
  (`bad_case_shape`, `bad_expect_shape`), where `input` was only warned about
  and `identity` and `expect.http` passed. `make-plan --tag` and `prelook-fix`
  get past such a case too. No verdict changes.
- **A mistyped `split` never makes a sealed case an open one.** `Holdout`,
  `{holdout: true}`, `[[holdout]]`, `full-holdout`, a near spelling, and a
  value that says nothing (`true`, 7, a blank) are withheld as a sealed case is: counted, not named, in
  the rule and rubric findings and the traceability summary, and refused as
  `prelook-fix --motivated-by`. A mistyped `canary` is a canary: `validate-cases`
  never counts it as gating. The file is still refused, and `bad_split` names
  the case so you can fix it.
- **A trace wait that is not a number is refused, not a stack trace.** A quoted
  `quiescence_ms: "3000"`, a `30s`, a list, or a `traces`, `completeness` or
  `location` of the wrong type ended `run-cases` with exit 1. It is now exit 3
  naming the field, and an error in `validate-cases --adapter` (`unknown_value`).
- **`validate-cases --adapter` warns when a case spells a never-live tool
  another way** (part of #407). Names are compared exactly, so with
  `send_email` in the adapter a case that names `Send_Email` was not skipped
  under `live-*`, and its `forbidden` check saw no call to `send_email`; nothing
  said so. `never_live_spelling` names both spellings (sealed cases are only
  counted). It ignores letter case, `_`, `-` and spaces, and says nothing of a
  name the adapter lists. **A job that uses `--strict` can start failing on
  it.** Which cases a run skips and every verdict are unchanged.
- **`validate-cases` no longer names a sealed case in a rubric warning.**
  `rubric_missing` and `rubric_pin_stale` printed a holdout case's id and pin;
  each is now one count for all the sealed cases, and `--strict` still fails on
  it. A case with `split: holdout` written as text, not a list, is now treated
  as sealed here and in every other finding, and the traceability summary, that
  withholds a sealed case's details. The file is still refused, and `bad_split`
  names the case so you can fix it.
- **Each case's `trace.json` holds its own trace, not a copy of the whole
  `otlp-file` store** (part of #327). A 43 MB store made a 5-case run 212 MB.
  The spans, their resource and their scope are kept, so no verdict changes;
  `trajectory.json`'s `spans_in_file` now counts what `trace.json` holds. The
  store is still copied whole when a line in it cannot be read, or the case's
  spans cannot be separated. Log records in the store are no longer copied.

- **`normalize-trace` names a trace attribute it cannot read.** A `null` where
  OTLP has an object or a list (`"value": null`, a null `arrayValue`, `values`
  or `attributes`) crashed it, and the case's error was a piece of evalup's
  source. It now gives the span, the attribute and what is wrong with it. The
  command exits 2, as for any bad input, where the crash was exit 1. In a run
  nothing else changes: the case stays unscored and the run exits 6. An empty
  value (`{}`) reads as before.

### Changed

- **A first session uses about half the tokens** (#321): 1.0M input tokens, every
  re-read counted, where it took 2.2M before (two sessions each, one small
  demo app, Claude Sonnet). Weighted by price it is about a third less.
- **A first session takes fewer calls** (#321). `/evalup:run`, and the
  first session's run, use `evalup run`. The `test-generator` agent now writes
  `dataset.yaml`, converts and validates its own cases, and hands back with no
  error and a reason for each warning it left; for that it has a shell. A hook
  asks you before it runs anything but those two `evalup` commands (headless, it
  is refused). Where its shell is refused it says so, and `evalup run` is the
  check.
- **Runs, analyze and optimize read half the prompt text** (part of #321),
  counted in characters / 4: a smoke run 2,260 tokens (was 4,950), a judged
  regression run 5,160 (10,890), analyze 2,600 (6,760), optimize 4,200
  (8,400), each judge launch 1,410 (2,830) and each trace-analyzer launch 950
  (2,200). Rare branches moved to references read only when they apply, and
  reasons out of the prompts. No rule, gate, score or judge check changes;
  `judge_version` stays 2. The shorter judge prompt has not been measured on a
  live model yet.
- **An install carries less design history** (part of #324). The concurrency
  proposal moved to `design-history/` at the repository root, outside the
  plugin. `docs/judge-run.md`, `docs/multi-turn.md` and `docs/traces-jaeger.md`
  keep their rules under the same section numbers, and their full old text is
  in that folder too. No behaviour changes.
- **The READMEs say which platforms are supported** (part of #324): macOS and
  Linux, where CI runs the tests. Native Windows and WSL are not tested. No
  behaviour changes.
- **A keep no longer ignores the cases an edit broke** (#300). An app's 5xx is
  an infra verdict, so a case the candidate crashed left the comparison: with
  6 of 45 sealed cases fixed and 4 that passed now returning 500, `evalup
  stats` said `keep: true` (P = 0.992) and warned of nothing. A keep must now
  also hold with every case the baseline passed and the candidate lost counted
  as broken (there, P = 0.726). If it does not, `keep` is false and
  `no_evidence` says why, so optimize reverts the edit. A provider outage
  during the candidate's run can have the same effect. So does one lost case
  that either champion run also lacks, however large the gain: the noise floor
  was not measured there, as for any changed case the pair misses.
  - New `lost_passes` block: how many, up to 20 ids, the recomputed
    probability, and whether a keep was withdrawn. `case_attrition_warning`
    now appears when the candidate lost any case, not only above 10%.
  - `candidate gate` and a run's `comparison.json` follow the same rule. A
    targeted or `--single-turn` run is not charged for cases it never selected.
  - **No case's verdict changes**, so this one alone would need no re-pin and
    no new noise pair. A keep already recorded stands and nothing
    revisits it. To check one, look for `cases_only_in_baseline` above 0 in
    its `holdout-gate.json`, then run `evalup stats` on the same files, which
    spends no look. With no case lost, output and decision are unchanged.
- **`gate --baseline` can now close a gate that used to open** (#297): it
  closes when a gating case that passed every baseline trial has no pass or
  fail in this run, and names the case. A case that was not selected, was
  skipped, ended as infra, passed there only with a layer switched off for this
  run (`--layer`, the profile, an adapter with no trace), or was already
  unscored in some baseline repeat does not close it; all but the first are
  listed. No case verdict changes, so no baseline needs a re-pin.
- **The gate says how many cases were scored, and can require a share**
  (#297). With 1 pass and 19 unscored it printed a bare PASS, even with
  `--min-pass-rate 0.95`, since a pass rate leaves unscored cases out. The
  first line now adds `(1 of 20 case(s) scored pass or fail)` whenever some
  case got neither, replacing the note that counted skipped cases alone. The
  optional `--min-scored-share R` closes the gate when the gating cases with a
  pass or fail are below that share of the gating cases selected; skipped and
  infra cases count as not scored. Without the flag nothing new closes.
  `--json` gains `scored_share`, `scored_share_cases` and `min_scored_share`,
  and under `baseline` `lost_verdicts` and `lost_verdicts_excused`;
  its `min_trials` now covers the cases that lost their verdict too.
- **`gate --baseline` lists the cases edited since the baseline** (#303). With
  a case weakened to accept a wrong reply and no `dataset_version` bump, the
  gate printed a bare PASS. It now names each case whose content is not the
  baseline's, counts them on the verdict line, and names the cases the
  baseline does not have. It never closes on one: a hash shows an edit, not
  whether it weakened the case. Edited `notes` or `review` and reordered keys
  or cases are not listed. No exit code changes. For a `dataset_version` that
  differs, see #372 above.
  - `manifest.yaml` records a `content_sha256` per case. A baseline made by
    0.6.0 or older has none and still works: an edited case there is listed as
    one that "may have changed", since the edit may be to a note. Re-pin to
    tell them apart.
  - `--json` gains, under `baseline`, `changed_cases`, `maybe_changed_cases`,
    `new_cases`, `unchecked_cases` and `unchecked_runs`.
- **The docs say what `validate-cases --adapter` does to a CI job** (#332).
  The workflow template and both written recipes have passed it since 0.6.0.
  A workflow copied from an earlier release does not: once its `EVALUP_REF`
  is `v0.6.0` or later, add `--adapter "$RUNNER_TEMP/converted.json"` to its
  `validate-cases` call. The log then warns about cases that runs skip and
  labels the runner cannot observe, and the job still passes. An unknown
  adapter key, a never-live tool with no `environment.kind` or a
  `traces.mapping_shim` fails the step with exit 1; `run-cases` has refused
  those since 0.6.0, with exit 2 or 3. A job that uses `--strict` can start
  failing on the warnings. This step needs no secret or approval;
  `run-cases` still needs `EVALUP_TRUST_ADAPTER=1`.
- **`convert-suite` refuses case ids that differ only by letter case**
  (#327): exit 2, naming both ids and files. A run keeps each case in a folder
  named by its id, and on macOS and Windows `c-Refund` and `c-refund` shared
  one, after every call was billed. **This also stops a suite that works on
  Linux today**: rename one of the two. A renamed case counts as a new case
  against an old baseline.
- **`convert-suite` reads linked folders and `.YAML`, and no hidden files**
  (#327). A linked folder under `datasets/` and a file ending in `.YAML` or
  `.YML` were left out in silence, so **a suite that has them gains cases**.
  Each folder is read once, however many links reach it, and a link that loops
  back is not followed. A hidden file or folder (`._case.yaml`, `.trash/`) is
  no longer read, so rename one you meant as a case. A note on stderr names
  what was not read. The same holds for templates, and hidden rubric files are
  skipped too. `prelook-fix` still refuses a state with a link under
  `datasets/`.
- **A release check is the `--regression` run and its gate, alone** (#301).
  The docs asked for a `--holdout` run after it. Sealed cases never gate, so
  that run exited 0 even at 0 of 10, and it spent one of `optimize`'s five
  looks. Drop it from a release pipeline. A release then has no check on
  unseen cases; the old one never decided anything. `--holdout` itself, the
  gate and every exit code are unchanged; the message for the removed
  `--mode full` now names `--mode regression` only.

- **`validate-cases` refuses an empty answer entry and warns on a bare short
  number** (part of #309). Every answer contains `""`, so `must_contain: [""]`
  always passed: it is now an ERROR (`empty_answer_entry`, exit 1). `["7"]` is
  also found in "17", so an entry of only one or two digits is a WARN
  (`short_number_entry`), in a case or a rule's `check:`, with a regex that
  matches the whole number. **A job that uses `--strict` can start failing on
  it.** No verdict changes, so no baseline needs a re-pin; editing a case to
  follow the advice does change that case. The quickstart's two `"7"` checks
  now use the regex.

### Added

- **`evalup gate <run> --show-cases` prints the run's cases in one text**
  (#321): after the usual summary, each case that did not pass with the user's
  message, what each failing check expected and got, the app's answer and HTTP
  status, its tries at k > 1, the rules it covers and its directory; then the
  passing and skipped ids. It shows 25 cases in detail (`--max-cases N`) and
  names the rest. It prints the app's text whatever `data.may_contain_pii`
  says, with a warning unless that is `false`, so keep it out of CI logs. A run
  that holds a sealed case is refused. Without the flag the output is the same,
  and no exit code or verdict changes.
- **`evalup run <state-dir> --mode smoke|regression|targeted` does a whole run
  in one command** (#317, #321): convert, validate, plan, run, gate, business
  rules and the numbers a report needs. Each was a call of its own, and each
  call re-reads the session. It starts the existing commands, whose output, exit
  codes and checks are unchanged. An error in the suite stops it before any app
  call (exit 2); so does the cost of anything but a smoke run of 15 cases or
  fewer, until `--yes` (exit 9, new). Exit 1 is a closed gate and nothing else,
  as `evalup gate`'s is; 3 to 7 are `run-cases`' own; a step that crashed is 70.
  The app's answers are printed only with `--show-cases`, which the skills pass
  and a CI job should not; without it, a route the app returned that neither the
  cases nor the profile name is not printed either. Every warning code is
  printed once with its count and cases; of a sealed case only the code and a
  count. A regression run is compared with the pinned baseline by itself, except
  under `--layer` or another `--k`. Each run keeps the suite it converted, the
  validator's report and its plan in `work/<run-id>/`, where `wait-run` finds
  the plan, so a run started beside it changes nothing in it. It
  never approves an adapter or pins, and refuses `--mode holdout`. No scoring
  change.
- **`evalup compare RUN [BEFORE]` answers "did my edit help?"** (#317): the
  cases fixed, broken and unchanged between two runs, with both answers, and
  one first line that says better, worse, no change, or that nothing can be
  concluded and why. `--baseline-verdicts` refuses a smoke run (k = 1) beside
  a pinned one (k = 3), and `gate --baseline` lists only what broke; `compare`
  takes the pair, lists both ways and says what to run to be sure. Without
  BEFORE it takes the pinned run. A case is broken where `gate --baseline`
  calls it a regression, or where it failed before and now fails a check it
  never failed. The first line follows `stats`' keep rule, both ways round, but
  leaves canaries out, which `comparison.json` counts. It says "No change" only
  when every case in both runs is unchanged and any other passes in the run
  that has it (it is counted there): one whose tries moved, that is scored more
  strictly now, fails with no earlier result to compare, or lost its result is
  counted there, so whatever `gate --baseline` closes on against the run before
  is too. What the gate decides from this run alone, such as its infra rate, is
  not. Unlike the gate it does not compare a case edited or scored another way
  at one `dataset_version`, unless only more strictly: it names it. Answers are
  shown only when both runs declare `data.may_contain_pii: false`. A holdout
  run is refused, and a case that a run beside the two records as sealed is
  counted, never named, in an error too. A run that lists a case twice is refused. It writes
  nothing and exits 0 whatever it finds, 2 when the runs cannot be compared. No
  scoring change.
- **`evalup --help` says what each command does** (#317), one line each, the
  commands a person runs apart from the ones the skills call. Names, arguments,
  output and exit codes of the commands are unchanged; a script that read the
  bare names from that list now finds text after them.
- **`evalup optimize-plan`** prints what one optimize iteration needs and its
  next step (#318): looks needed and left, whether the holdout can keep a fix
  for the chosen cluster, how many cases to generate and seal if not, and the
  iteration's app calls, dollars and worst case. The model worked these out by
  hand from formulas. It only reads: no look, no case sent, nothing written.

### Fixed

- **A NaN in an app's reply no longer makes `response.json` invalid JSON**
  (part of #327). Python apps can send `NaN`, `Infinity` or `-Infinity`; the
  file repeated them bare, so `JSON.parse` refused it and `jq` showed `null` or
  a huge number. Each is now written as a string (`"NaN"`), and a top-level `non_finite` gives how many
  there were and where the first 20 are, so none passes for the app's own
  text. `converse` writes the same. The reply is scored as it came, so no
  verdict changes and no baseline needs a re-pin; a reply without one is
  written as before. Two reports used to skip such a file and now read it, in
  new runs: `score-cost` counts that repeat's tokens in `cost.all_repeats` (a
  NaN token count makes it `unpriced`), and a simulated conversation's review
  shows its pending action. Files already on disk are not rewritten.
- **An adapter value that would be sent, or ignored, as written is refused**:
  exit 3 before any request, the health check included, from `run-cases`,
  `--dry-run`, `--resume`, `--probe` and `converse`. `evalup run` stops at its
  validation, exit 2, or at the runner's own exit 3. The message names the field
  and never a variable's value. No verdict changes, so no re-pin. A run started
  with such an adapter cannot be resumed, and its folder is left as it was: fix
  the adapter and start a new run.
  - **A request placeholder where nothing is filled in** (`<uuid>`, `<session>`
    and the rest): in `headers`, `auth`, an `identity_map` header name, the
    method of `endpoint` or `health_check`, an `exec.argv` argument (an inline
    script, as after `sh -c`, is passed on), a key of `request_body`, a Jaeger `traces.location`, and a `conversation.history`
    template, which takes its own placeholders only. The app got the text.
    Placeholders in `request_body`'s values are filled in as before, and other
    text in angle brackets is sent as before.
  - **A `request_body` with none of `<user turn>`, `<history>` and `<case id>`**,
    a misspelled one included: the app never got the case's message.
  - **A login that was left out**: an `auth.type` evalup does not know
    (`Bearer`, `basic`) or a missing one, beside a login it would drop, or
    `headers` with no headers. Every request went out without it, and nothing
    said so. One that adds nothing is still accepted when `headers`,
    `identity_map`, or a `${NAME}` in the URL or the body can carry the login.
  - **A setting of the wrong shape**, which was ignored or ended the run in an
    internal error: `auth`, `identity_map` or `health_check` that is no mapping,
    a health check's `method`, or an `expect_status` with no number, `route_from_response`,
    `clarify_from_response`, `result_from_response`, `result_from_tool`,
    `result_pattern`, `route_from_status`, a `base_url` whose query would take the path, a
    `<trace id>` inside a longer text where it is read, an unknown `traces.correlation`.
  - **A `max_concurrency` of `"4"`**, which ran one call at a time (exit 2, as
    `4` is), **and a `data.may_contain_pii` of `"false"`**, which was read as
    true. From a `${NAME}` too. `"1"` and `"true"` work as before.
  - An unknown `traces.source` is refused before the health check, not after.
  - **A setting whose check depends on another that comes from a `${NAME}`**: a
    `mode`, `auth.type` or `traces.source` from one is now checked by the value
    it has, so the same rules apply as when it is written out. Before, some
    were skipped, and a run could record what they keep out of its files: if
    your adapter takes one of these from a `${NAME}`, look through its old
    runs for a login and replace it if you find one. The text you approve for an adapter
    also covers what such a setting can turn on.
- **`validate-cases --adapter` reports what every run would refuse**
  (`adapter_refused`, an error). It said nothing about a bad `timeout_s`, an
  unknown `mode`, a missing `endpoint` and most other settings. It runs the
  runner's own check, so the two agree. A setting that holds a `${NAME}` is
  reported only when no value could make it right, and never for anything in
  `request_body`; the rest, like a file or a command, is left to the run. A
  `${NAME}` in one setting, `mode` included, does not hide another. An adapter with no usable `invocation`
  is an error now, so a check in CI can start to fail.
- **A short login value no longer changes other text**, such as the host of a
  recorded redirect or the probe report's own keys. It is hidden where it
  stands as a value, and a health check's redirect message hides it too. In
  text the app sent, one of two or three characters is hidden wherever it
  occurs, as before, and one of a single character where it stands alone; a
  URL's host and a dotted number such as an IP address stay whole. This now
  covers a short login in a URL, not only one in a header. What a message of
  evalup's quotes from the app counts as the app's text. Older files are not
  rewritten.
- **A bad `timeout_s` is refused before the run starts** (exit 3). `30s`,
  `"30"` or `-5` ended an http run with an internal error, and in exec mode
  made every case `infra_error` ("timed out after 30.0s", at once). The
  timeout in force, the plan's or else the adapter's, must be a plain number of
  seconds above 0; over http, at most 9223372036. `--dry-run`, `--probe` and
  `converse` check it too. **A quoted number and a `${NAME}` are text, so both
  are refused**: write `timeout_s: 30`. So is `1e2`, which YAML reads as text
  and exec mode took by accident (write `100`), and `true`, which meant 1
  second. Unset, `0` and empty still mean 60. No verdict changes, so no re-pin.
- **A run records a setting as the adapter writes it, `${NAME}` included.**
  As for the messages below, but for a run's files and output. With a `${REF}`
  in it, the endpoint's method, a number in `request_body`, a header name from
  `identity_map`, a route from `route_from_status`, `session_from`,
  `sse.text_path` and `done`, and `traces.correlation`, `convention` and
  `tool_calls_path` were recorded as filled in. `run-cases`, `--dry-run`,
  `--probe` and `converse` now record the `${REF}`. The app still gets the
  value, checks still use it, and a setting without a `${REF}` is recorded as
  before. No verdict changes, so no re-pin.
  - A `${REF}` with a short value (`a`) no longer changes other text of the
    recorded request that holds the same letters.
  - A route the suite itself names keeps its name in the routing report: one
    in a case's `expect` or a turn's, or the plan's out-of-scope route. Any
    other one from a `${REF}` is listed there as `${NAME}`. A resumed run
    from before this release counts its recorded routes under the same label.
  - A setting that takes only evalup's own words (`mode`, `response_format`,
    `sse.protocol`, `conversation.style` and `memory`, `traces.source`) is
    still recorded as the word in force.
  - `gate --rerun` compares these settings as written, as it did the URL, and
    names their variables under `not compared`. So where `session_from`,
    `sse.text_path` or `done`, or `traces.correlation` is written as
    `${NAME}`, a re-run whose variable holds another value is no longer
    refused for that setting (it was exit 2): it is listed as not compared,
    as the URL already was. A run made before this
    release and a re-run made after it differ there (exit 2) when such a
    setting holds a `${REF}`: make both with one release. Older runs still
    open, resume, `--verify`, and serve as a baseline; their files are not
    rewritten, so delete one you do not want to keep.
  - A redirect's recorded URL no longer holds a `${REF}`'s value that is
    percent-encoded in `base_url` or `endpoint`; it was recorded decoded.
- **An `identity_map` header name from a `${REF}` whose value is no header
  name is refused**, exit 3 before any request, naming the variable and not
  its value, whether or not a selected case declares that identity. Before,
  the run started and each case that declared it was an `infra_error`.
- **A request placeholder in `invocation.base_url` or `health_check.path` is
  refused**, as in `endpoint` below: exit 3 before any request, from
  `run-cases`, `--dry-run`, `--probe`, `--resume` and `converse`. The app got
  the text `<session>` or `<uuid>` as written.
- **A pre-flight error no longer prints the value behind a `${REF}`.** As for
  `endpoint` below, but for the other fields it quotes: `mode`, `base_url`,
  `response_format`, `sse.protocol`, `health_check`, `conversation` and
  `traces`, and for a failed health check or trace-store query, whose error
  could quote the URL. A wrong value written in the adapter itself is still
  quoted. With a `${REF}` in `base_url`, `headers` or the check's `method` or
  `path`, a value no request can carry now ends a run with exit 3, not 1.
- **A malformed `invocation.endpoint` is quoted as the adapter writes it.**
  When the endpoint came from a `${REF}` and its value was not
  `<METHOD> /<path>`, the error printed the value, so it could reach a CI log.
  `run-cases`, `--dry-run` and `converse` did this; `--probe` only for a value
  under 4 characters. All now show the `${REF}` and say its value is not
  shown. Exit codes and valid endpoints are unchanged.
- **A declared `health_check` sends the adapter's `auth`** (part of #327). It
  went out without it, so an app that requires a login answered 401 and
  pre-flight ended with exit 3: such an app could not use `otlp-file` or
  `jaeger` traces, whose join is verified on that call. **If your
  `expect_status` lists the refusal (`[401]`, `[403]`) as a way round this, it
  now ends with exit 3**: list the status a logged-in call gets. A check on a
  real endpoint now gets past the login too, so pick one that is safe to call.
  A login no header can carry (a line break, a curly quote) is now exit 3 at
  that check, not an infra error on every case.
  With no `health_check` declared, the `GET` of `base_url` still carries no
  login, and nothing changes for an app without `auth`. No verdict changes, so
  no re-pin.
- **A request placeholder in `invocation.endpoint` is refused** (part of
  #327). Nothing is filled in there, so `POST /chat/<session>` sent the app
  that text on every call, and an app that answered anyway was scored.
  `run-cases`, `--dry-run` and `--probe` now exit 3 before any request and
  name the placeholder; `converse` refuses it too. Put the id in
  `request_body`, or, if the app reads it from the URL, use a command that
  builds the URL (`invocation.mode: exec`). `${REF}` and other paths work as
  before. A run started with such an endpoint cannot be resumed. No verdict
  changes, so no re-pin.
- **`validate-cases` lists errors before warnings** (part of #327). They came in
  the order the checks run, so a long list of warnings could sit above the one
  finding that fails the suite. Each group keeps its order. The findings, the
  counts, the JSON's keys and the exit codes are unchanged, with and without
  `--strict`.
- **`validate-cases` reports a pinned rubric that does not exist without
  `--rubrics`** (part of #327). It said nothing, with `--strict` too, though
  the judge pass leaves such a case unjudged. The pin is now looked up in the
  rubrics `converted.json` lists, and a missing one is the same warning
  `--rubrics` gives (`rubric_missing`). A cases file that lists no rubrics
  gets one warning that no pin was checked (`rubrics_unchecked`). **A job that
  uses `--strict` can start failing on either**, the second one even when the
  pin is right: fix the pin, pass `--rubrics rubrics.json` with a split
  `suite.json`, or, for rubrics kept elsewhere, convert them with
  `convert-suite --rubrics-dir` and pass that. Without `--strict` no exit
  code changes. Only the missing pin is reported: a stale version, the
  rubric's own errors and the rules it judges still need `--rubrics`.
- **`validate-cases` warns on a `float_tolerance` the scorer refuses** (part of
  #310). YAML reads `1e-6`, with no dot, as text. The validator said nothing,
  then the run called the app, left the result unscored and ended with exit 7.
  Anything but a number of 0 or more (quoted, empty, `yes`, negative) is now a
  WARN (`bad_float_tolerance`): write `0.000001` or `1.0e-6`, or omit the key.
  **A job that uses `--strict` can start failing on it**; without `--strict`
  no exit code changes, and the workflow template does not use it. No verdict
  changes, so no baseline needs a re-pin.
- **`convert-suite` warns when YAML changes an unquoted expected argument**
  (part of #310). Under `expect.args`, `zip: 02134` became 1116 and `NO` became
  false in silence, so a correct call failed. The same goes for `12:30`,
  `0x1F`, `1_000`, `+15551234`, and a date with a time that YAML respells
  (`...Z`). One warning on stderr now gives the file, line and column of each,
  never the text, since a case can be sealed: quote it if you mean the text.
  It covers argument names, conversation turns and `every_turn`. Plain
  numbers, `true`, `null` and dates get no warning, nor does `1.10`, which is
  still 1.1. The JSON and the exit code are what they were, and
  `validate-cases` cannot see it, so **a job that uses `--strict` does not
  start failing**: read the conversion's log. No baseline needs a re-pin.
- **Two runners can no longer share a run directory** (#311). A `--resume`
  while the first run was alive, or two starts of one plan, sent every
  remaining case twice, and both exited 0. The second now exits 2, sends no
  case and changes nothing there. The lock is on the directory itself and ends
  with the process, so a killed run resumes at once; runs in different
  directories are unaffected. Windows has no such lock, and a file system that
  cannot lock a directory gets a warning.
- **Resuming a run that stopped on infra errors says it cannot continue**
  (#311). Each `--resume` sent one case and aborted again, and once enough
  passes had diluted the rate the run ended `ok`, exit 0. It now exits 5
  again, sends no case, and says to start a new run id once the app is healthy
  (a new holdout run spends another look); the first abort says so too. The
  infra cases are not retried: that could re-roll an app's own 5xx until it
  passed. No verdict changes, so no re-pin.
- **`/evalup:generate` no longer asks for what it cannot do** (#322). Prompt
  text only: no script, verdict or existing case changes.
  - The generator checks its regexes by hand and never says it ran them; near
    duplicates and unclear messages are found by reading, not by a ROUGE-L or
    self-containedness score nothing computes. It never opens a case sealed
    earlier to do so.
  - When units, findings and rules do not fit the budget, there is an order:
    findings, one INV case, then units and rules by risk. The grid names what
    was left out.
  - A formatting rule (no Markdown) goes on two or three cases, not on every
    one, where one habit failed the whole suite. **A breach on another case
    goes unseen.** Any other answer-wide rule stays on every case.
  - The plain-text regex spares a line starting with a German date ("30.
    November 2026"), so it misses a list item that starts with a month. Cases you already have keep the old one until you edit
    them.
  - Hard-negative and out-of-scope cases stay `quarantined` through a first
    session, and a two-part rule gets a rubric per part, not one question.

- **`candidate gate` decides on the runs the seal record names** (#319). It
  compared whatever files it was given: one noise run passed twice hid the
  noise and turned "no evidence" into `keep: true`. It now refuses, with
  nothing saved, a champion, candidate or noise run that
  `reports/holdout-seal.json` does not name for that part, one run given as
  both noise runs, and a `--candidate-looks` that is not the record's count
  (without the flag, the count comes from the record). The right runs decide
  as before, and existing records work. Once `seal-record keep` has made a
  candidate the champion, its decision is not made again; the saved
  `holdout-gate.json` stands.
- **`/evalup:optimize` runs its checks before the steps they guard** (#318).
  - The power check, which can refuse, now comes before the cost estimate and
    "Proceed?"; it was written after the draft and asked after the estimate.
  - A cut-off candidate is settled first, before any run could measure its
    edit as the unedited app. An older baseline is pinned again under its own
    "Proceed?", since step 1 needs that run.
  - `H` meant both the sealed cases and a holdout run's app calls. With 12
    sealed cases the check refuses; read as 36 calls it said `can_keep: true`.
    `R` had two meanings too. Both letters are gone from the skill.
  - `--surface` was offered and never used: it now limits the loop to a
    confirmed cluster whose traces implicate that prompt or tool, and stops if
    there is none.
  - `candidate diff` of an unchanged edit, and `candidate revert` with nothing
    to restore, no longer move the time in the candidate's record.
  - What decides a keep, the five looks and the seal rules are unchanged.
- **An interrupted candidate is no longer forgotten** (#319). `candidate
  begin` under a new id recorded another candidate's unproven edit as the
  original, so a revert brought that edit back. It now refuses while a file
  holds an edit nothing was decided about; `candidate revert`, which now notes
  `reverted_at` in the record, or the candidate's `outcome.md` settles it.
  `candidate revert` of an edit never diffed is refused without `--force` when
  a later, decided candidate changed the same file: it undid that one's edit.
  `/evalup:start` and `/evalup:optimize` look for such a candidate first.
- **`/evalup:optimize` asks before it keeps an edit** (#319). It recorded the
  keep and pinned the new baseline first, and showed the diff only after, with
  no way back for an owner who declined. Once the holdout gate passes it now
  shows the diff and the evidence and asks, once. Yes: the keep is recorded and
  pinned as before. No: the edit is reverted, the champion and the baseline
  stay, and `outcome.md` says the owner declined. With nobody to answer, as in
  a headless run, nothing is kept: the edit waits in the app and the next
  `/evalup:optimize` asks. `evalup optimize-plan` says the same of a candidate
  that was cut off, and not to ask again when its keep is already recorded.
  What the gate decides is unchanged.
- **The runner contract states the verdict order the runner follows** (#324).
  Its list left out a scorer that failed, so a case with a layer `error` read
  as `fail` or `pass`, by its other layers. The runner has always made it
  `unscored`, and still does: no verdict changes. With `k` > 1 the list applies
  to each repeat.
- **The review page no longer loses a note or records a label nobody gave**
  (#314). Cmd/Ctrl+F saved `fail` and Cmd/Ctrl+P saved `pass`, as did `f` or
  `p` in the filter menu; shortcuts now ignore modifier keys, form controls
  and a held key. Labels and notes are saved in the browser as you work, filed
  under the run, and never include the app's answers. Closing asks while a
  label is not exported, `u` undoes the newest such label, and a button clears
  the saved work. A label saved in the browser is not applied to a case whose
  answer changed since (one loaded with `-a` still is, by its `case_id`).
  The export format is unchanged.
- **The review page shows what a reviewer needs to read** (#315). Every turn of
  a conversation, not only the last; all of a long text, one click past the
  first 4,000 characters; each `must_contain`-style check with its outcome,
  where it said "No expected answer recorded"; and, in the case list, the
  user's message and the id once. Layers the case has no check for are one
  line instead of "n/a" badges, the terms are in plain words with a short
  explanation, the list follows the keyboard, and Arabic or Hebrew mixed with
  Latin text reads in its own direction. The README no longer lists the page
  in the run directory: a run does not make it, `evalup build-review-viewer`
  does.
- **A `--glob` no longer puts sealed holdout cases on the review page**
  (#352). A glob reaching a case's turns, repeats or other files, a file or
  case directory named directly, and a run's own `verdicts.jsonl` or reports
  showed the sealed case's id, and for some its answer. Each file now follows
  its case's `verdict.json`. A case whose `verdict.json` is missing or does
  not parse is left off too, where the second was an error. Both are counted
  on stderr, never named.
- **A simulated user no longer talks to a live app that has a `never-live`
  tool** (#331). Under `environment.kind: live-*`, `evalup converse start` and
  `turn` sent simulated lines, which nobody reads first, to an app that could
  answer one by sending a real email or payment. Both now exit 3 and send
  nothing, with no override: simulate against a `mocked` or `seeded-staging`
  environment. `converse abandon` still ends a conversation already open, and
  a `start` refused at pre-flight no longer leaves an empty session directory.
- **`sim-replay plan` refuses such an app too** (#360). Its run sends the
  simulated lines three times before anyone has accepted the replay. It now
  exits 3, plans nothing and removes that case's earlier plan, with no
  override. An accepted replay is an ordinary case, as before.
- **A failed `convert-suite` no longer leaves the last suite to be read as this
  one** (#327). After its exit 2, `validate-cases` read the old files and
  exited 0. The conversion now deletes its own earlier output at the paths it
  was given (`-o`, `--split-dir`) and says so on stderr. A file it does not
  recognise as its own, or one where evalup may not write, is left and named.
  Nothing is written until every file can be.
- **A good `convert-suite` no longer leaves a removed source's file behind.**
  With `rubrics/` or `dataset.yaml` gone, the last `rubrics.json` or
  `manifest.json` stayed in `--split-dir`, and `validate-cases --rubrics`
  accepted a case pinned to a deleted rubric. The conversion now deletes such a
  file and says so on stderr, but only when the earlier `-o` document shows it
  wrote that exact text. Any other file of that name is left, with a warning.
  One limit: a `rubrics.json` that `--rubrics-dir` wrote from the same rubrics,
  moved elsewhere, has the same text, so it is deleted once; the note names the
  command that writes it again.
- **`make-plan --timeout-s` refuses a value that is not finite and above 0**
  (#327): exit 2 and no plan written. `0` was dropped later for the adapter's
  timeout, `-1` made every call of an exec app time out and an http run crash,
  and a plan with `nan` or `inf` was refused only by `run-cases`. `sim-replay`
  passes its own `--timeout-s` on, so it refuses them too.
- **`make-plan --max-attempts` never waits more than 5 minutes between tries**
  (#327). Each wait was four times the last with no limit, so `12` wrote one
  of 12 days. They are now 1, 4, 16, 64 and 256 s, then 300 s each. Up to 6
  attempts nothing changes, and waits you give with `--backoff-s` are kept as
  written. `sim-replay plan --max-attempts` follows.

- **`run-cases --verify` checks the `repeats` in `verdict.json`** (#350). At
  `k > 1`, `gate --baseline` reads each repeat's verdict and layers there, and
  nothing compared them with `repeats/<n>/verdict.json`: a damaged or
  hand-edited one could turn a failure on a new layer into one the baseline
  already had, and the gate opened. `--verify` now reports it (exit 6), so the
  gate closes, or refuses the baseline (exit 2). It also reports a missing or
  unreadable `repeats/<n>/verdict.json`, and a `repeats` list on a case that
  has none (`k = 1`, or skipped). Runs from every earlier release still verify
  as before, unless files under `repeats/` were deleted from them.

- **`run-cases --verify` no longer hangs on a huge `turns_sent`**. It looked
  for every turn a conversation's `verdict.json` claims, so a damaged or
  hand-edited count of 1,000,000,000, in the case or in one of its `repeats`,
  kept it busy for hours, and the gate closed only after its 120-second limit.
  It now exits 6 at once. When more than 20 turns are missing, only the first
  of them are named file by file, and the message says so. Every other run
  verifies as before, with the same messages.

- **`run-cases --verify` refuses a repeat's negative `turns_sent`**. It read the
  number as 0, so a conversation's repeat whose turns were gone verified (exit 0).
  It now exits 6 with "turns_sent is -3, not a count", as it already did for the
  case's own count. Only a damaged or hand-edited `verdict.json` holds one.

- **`stats` and `score-cost` work past 1,000 cases** (#349). `evalup stats`
  stopped with an `OverflowError` once about 1,024 cases changed verdict, and
  `score-cost --baseline` from about 1,026 paired cases. Both now give the
  exact result at any size, as does `stats --holdout-power`, which also took
  minutes for a holdout near 1,000 cases. Every number either command gave
  before is unchanged, so no baseline needs a re-pin.
- **`write-artifact` writes a candidate's `reflection.md` and `outcome.md`**.
  `/evalup:optimize` told the model to write both through it, and it refused
  them with exit 2, so a decided candidate could stay without the
  `outcome.md` that `candidate begin` looks for. It now accepts exactly those
  two names in `candidates/<id>/`, spelled with no `..` and no symlink on the
  way. The candidate's records (`before/`, `before.json`, `diff.patch`,
  `holdout-gate.json`) and every other file there are still refused.
- **`candidate begin` refuses an id whose folder already holds an
  `outcome.md`**. A leftover one made the new candidate count as decided before
  its edit was made, so the next `begin` recorded that unproven edit as the
  original. It now exits 2 with nothing written: use a new `--id`.
- **`candidate diff` refuses a new edit on a candidate that has its
  `outcome.md`**. It put the edit on the decided candidate's record and said
  nothing, and a `begin` after it recorded that unproven edit as the original.
  It now exits 2 with nothing written: take the edit out by hand, begin a new
  `--id`, then make it again. `begin` itself still takes what a file holds after
  a decision for the original, since it may be your own edit. Diffing a decided
  edit again still works if it was diffed before the decision, and so does any
  diff before the decision.
- **The first session no longer reads as a pass when it is not one** (#313).
  - `evalup gate` led with "PASS" when failures were all on cases that do not
    gate yet. It now says `NOT GATING YET: 3 of 5 scored case(s) failed`
    (`OPEN: …` when other cases of the run do gate) and names them. The exit
    code, the decision and `--json` are the same.
  - `/evalup:start` runs every case it writes, not a third of them. After a
    run that was refused, aborted or scored nothing, it goes to fixing the app
    or the adapter and running again, not to reviewing labels.
  - `evalup rule-report` said "not checked" for a rule whose cases had all
    failed. It now tells apart `COVERED, FAILED`, `covered, mixed`, `covered,
    passed` and "not checked" (no scored case covers it).
  - `/evalup:start` finds a state kept outside the app, through the adapter
    you approved on this machine: new `evalup find-state <app>`, which only
    reads.
- **One odd reply no longer ends a run, or every `--resume` of it** (#306).
  Half an emoji (`"\ud83d"`, what slicing a string in JavaScript can leave) is
  recorded as `U+FFFD`; JSON nested more than 990 levels deep, or holding an
  integer of more than 4,300 digits, is recorded as a reply that is not JSON,
  with the reason in `response.json`. Any other exception on a case makes that
  repeat an `infra_error` with its reason, printed as a WARNING, and the rest
  of the run goes on. A run that stopped this way under 0.6.0 needs a new run
  id, since updating the plugin moves it and a run resumes only from the
  install that started it. No case that got a verdict before gets another one.
- **`timeout_s` now ends a call that never ends** (#305). It bounded each
  socket read, so a server sending a byte or an SSE `: ping` now and then held
  a run open for ever. It is now one deadline over the whole http call:
  connect, headers, body, and any redirect. A reply is read up to 64 MiB.
  Past either, the call fails as a timeout always did (retried, then
  `infra_error`) and says why. **If your app streams for longer than
  `timeout_s` (60 s unless `invocation.timeout_s` sets it), raise it**: such a
  call used to pass while no single gap was that long. Exec mode already
  worked this way.
- **"Connection refused" asks whether the app is running** (part of #313).
- **An app that traces its model calls but not its tools is now pointed out**
  (#335). Its trace read as "no tool was called", so a `forbidden` check
  passed with nothing said. When a model span says it asked for a tool
  (`gen_ai.response.finish_reasons`) and the trace holds no `execute_tool`
  span, `normalize-trace` adds `checks.untraced_tools_note`, the run prints a
  WARNING naming the cases, and `results.json` lists them under
  `summary.untraced_tools` (a holdout case is counted, never named). It is a
  warning only: a tool call may be missing, and a run paused for approval or
  a handoff to another agent looks the same. No verdict, count or exit code changes.
- **An unusable judge model id is reported at the self-test** (part of #323).
  `judge-run record` said `self_test: pass` when the judge gave its model id
  as `unknown`, or two different ids, and only `merge` then discarded every
  case, after they were all judged. `record` now says `self_test: fail`, the
  ids it saw and which reply gave each, and to launch no case. No judged verdict changes.
- **`may_contain_pii: true` keeps every raw answer out of git** (part of
  #316). Only `reports/*/cases/` was ignored, so `git add` took review pages,
  the judge's quotes, simulated conversations, replay checks and the app error
  text in `run.log`; and each run wrote its `.gitignore` over yours. Now
  `run-cases`, `converse`, `sim-replay plan`, `judge-run plan`, `sim-run begin`
  and `build-review-viewer` add the lines that are missing, above your own, and
  a second run adds none. A run or conversation kept outside its usual folder
  gets its own `.gitignore`.
  `baseline.json`, reports, results, datasets, scenarios and replays stay
  trackable. A file you already committed stays tracked: `git rm --cached` it.
  Without the flag nothing changes.
- **A malformed cookie no longer costs a conversation its session** (part of
  #326). Under `conversation.style: cookie`, one `Max-Age` with no value, or an
  `Expires` with an unknown month, dropped every cookie of that reply, so the
  next turn was a new session at the app and its answers were scored as if it
  had forgotten. The attribute is now ignored, as RFC 6265 says. A very large
  `Max-Age` no longer ends `converse` with an internal error, and a cookie with
  `Domain=localhost`, set by an app on `localhost`, is now sent back. No
  scoring rule changes and `scoring_version` does not move; an app whose
  cookies were lost answers differently, so its next run may too. Every other
  difference is in `docs/python-differences.md` §42.
  - **Who has to act.** Only someone with a `converse` conversation open across
    the upgrade, on a cookie app: `converse turn` exits 2 before it sends or
    counts anything. `evalup converse abandon --dir` it and start the scenario
    again, or finish it with the older version. `converse` now keeps the cookies in
    `simulation/state.json` (mode 0600), no longer in `simulation/cookies.lwp`.
    Do not go back to an older version with a conversation open: it finds no
    cookies there and starts a new session without saying so.
- **A price `score-cost` cannot read is exit 2, naming the field** (part of
  #326). `"NaN"`, `"Infinity"` and `"1e999999999"` in `prices.json` ended it with
  a stack trace. A price is now a plain decimal string such as `"0.25"`: one
  with an exponent (`"3e-6"`, most often a price per token where the table wants
  one per million), a `_` or non-ASCII digits is refused too. Every other price
  costs exactly what it did.
- **Messages that sent you to text that is gone** now say it themselves (part
  of #326): `prelook-fix --help` describes the JSON `--transformation` takes,
  `score-cost --help` the price table, `convert-suite --help` what
  `--self-check` does, and two `score-agreement` messages what they meant. They
  named the Python scripts' own documentation, deleted in 0.4.0.

## [0.6.0] — 2026-12-25

Pin it in CI with `EVALUP_REF: v0.6.0`. **A security release: upgrade before
you run evalup on a project you did not write.** `SCORING_VERSION` is 3, so
every pinned baseline needs a new regression run and a re-pin. `JUDGE_VERSION`
and every `schema_version` are still 1.

### Breaking

- **`scoring_version` is 3**: three fixes below change verdicts (#299, #302,
  #304).
  - **Everyone with a pinned baseline**, whatever the app: run `regression`
    without a baseline, then `evalup pin-baseline reports/<run-id>`. Runs of
    two scoring versions are never compared (exit 2). In CI, bump
    `EVALUP_REF` and commit the new pointer and run together.
  - **A sealed holdout** keeps its cases and look count; its noise pair and
    champion run are void, and a new pair takes two of the five looks (with
    too few left, a reseal is due).
  - A run interrupted under an earlier release cannot be resumed: start a
    new run id. Old runs still open, `--verify` and gate by themselves,
    except one cut off or resumed that #298 below now fails.
- **An unknown key stops a run** (#295). `run-cases` exits 2 before any
  request on a key evalup does not know in a case, its `expect` blocks or the
  adapter (3 for the adapter blocks pre-flight checks). Put your own data in
  the case's `notes:`, or in a YAML comment in the adapter. A sealed case
  is never edited by hand: before its first look `evalup prelook-fix` can
  delete a key inside `expect`; any other needs an unseal and a reseal.
- **CI and headless runs need `EVALUP_TRUST_ADAPTER=1`**, or `run-cases`
  stops with exit 3 (Security, below). A workflow copied from an earlier
  release must add it, only for a repository you trust.
- **A state location that is a symlink is refused**, as is a link inside it
  where evalup writes. Name the real directory, or set `state_location`.
- **A candidate begun before 0.6.0 cannot be gated, reverted or diffed**: finish or
  revert it before you upgrade. The refusal says where its originals are.
- **An output path must be one evalup writes to** (Security, below). A script
  that writes `-o converted.json` over last time's file must write to
  `<state>/work/converted.json`.
- **A declared `traces.mapping_shim` is refused** (exit 3, #299): it was never
  run. Delete the line.
- **A never-live tool needs an `environment.kind`** (#302). Without one the
  protection was off without a word; pre-flight now refuses the adapter
  (exit 3). Write `seeded-staging`, `mocked` or `live-readonly`; when
  unknown, `live-readonly`.

### Security

- **evalup asks before it acts on a project's `adapter.yaml`**, which says
  what command evalup starts or which URLs it calls, and which of your
  environment variables go along. A cloned project can bring its own.
  Nothing is run or sent, a dry run that needs a variable included, until you
  approve it on your machine, and again when the command, URLs or variables
  change: one prompt in Claude Code, or `bin/evalup-trust
  <state>/adapter.yaml` in a terminal. A plan that names another directory's
  scripts is refused.
- **`make-plan` asks git nothing before that approval**, and never in a bare
  repository carried among a project's files. Git runs commands that a
  repository's own config names. **Once you approve an adapter, or set
  `EVALUP_TRUST_ADAPTER=1`, `make-plan` runs `git status` in its `app.repo`,
  so that repository's `.git/config` can still run a command**, as it can when
  you or Claude Code run git there.
  Approve only a project whose `.git` you trust: a `git clone` makes its own
  config, an unpacked archive may bring one. Unapproved, the plan records no
  commit and says so.
- **`candidate revert` and `diff` act only on a record this machine made.**
  They trusted one a project can ship, and wrote what it said. No candidate
  touches `.git` or takes your home directory as its app.
- **A redirect to another scheme, host or port is not followed**, so
  credentials stay where you addressed them. It is reported as the 3xx it is,
  for app calls, the health check and the trace backend. If your app lives at
  the target, put that URL in `invocation.base_url`. `response.json` lists
  the redirects that were met.
- **A literal secret in `adapter.yaml` is refused** before anything is copied
  or sent: use a `${ENV_VAR}` reference or a variable's name. The message
  names the field, never the value. It cannot recognise every secret. If
  yours is refused, rotate the key if the file was ever pushed.
- **An output path you name (`-o`, `--out` and the like) must be where evalup
  keeps things**: a `.json`, `.jsonl`, `.html` or `.yaml` file, or a run's
  directory, under `work/`, `reports/`, `simulations/` or `judge/` in the state location, a new one
  below the current directory, or any file in the temp directory; never
  through a symlink. `write-artifact` writes only `findings.md`
  and Markdown under `reports/`. Elsewhere, leave `-o` out and redirect
  stdout.

### Added

- **A trace read before its store was seen quiet is flagged** (#304):
  `trace.unsettled` in `verdict.json`, `summary.unsettled_traces` and a line
  in `gate`. The verdict does not change.

### Changed

- **More cases are skipped under `environment.kind: live-*`** (#302): a
  never-live tool named only as an `expect.args` key or in
  `authz.forbidden_tools` now counts as named. Those cases were sent to the
  live app before. `validate-cases --adapter` warns about each one
  (`never_live_will_skip`), and an open gate counts them. The protection
  reads the cases' labels; it does not block the app's own calls.
- **A traced run waits longer** (#304): `quiescence_ms` is 6000 when the
  adapter sets none (it was 3000), above the 5 s an OTel SDK's batch exporter
  holds a span. A value in your `adapter.yaml` stands: discover used to write
  3000, so raise it if any exporter batches.

### Fixed

- **A forbidden tool call no longer passes because its trace could not be
  read** (#299). A trace with no `gen_ai.operation.name` on any span makes
  the case `infra_incomplete`, not "no tool called", and a declared
  `traces.mapping_shim`, which was never run, is refused. An app that answers
  without a model call should still emit an `invoke_agent` span.
- **A late trace is waited for at `k = 1` and on a conversation's turns**
  (#304), up to `max_wait_s`, so a trace that never comes now costs that.
  A span that lands after the read is still missed.
- **A misspelled key no longer drops its check in silence** (#295).
  `validate-cases` reports each as `unknown_key`, with the nearest known
  name. A workflow copied earlier needs `--adapter` on `validate-cases` to
  catch one in the adapter.
- **A run that is killed and resumed keeps its scorer errors** (#298). It
  could end with an open gate where the uninterrupted run closes it.
  `--verify`, and so the gate, now also fails such a run, one cut off with
  cases left, and a malformed `results.json` (exit 6).
- **`--verify` compares each row's `layers` in `results.json` with its
  `verdict.json`** (#344). An edited row could make `gate --baseline` excuse
  a failure.
- **`score-cost --baseline` reports wider median intervals** (#312): the old
  ones covered less than the `coverage` printed beside them. Rerun it on a
  pair you relied on. No gate reads it.

## [0.5.1] — 2026-12-24

Pin it in CI with `EVALUP_REF: v0.5.1`. Guidance only (agents, skills
and docs): no verdict changes, so a baseline pinned with 0.5.0 stays comparable.
`SCORING_VERSION` is still 2; `JUDGE_VERSION` and every `schema_version` are
still 1. Coming from 0.4.x or earlier, read 0.5.0's Breaking section first.

### Added

- **Analyze can suggest that an answer stayed in the model's hidden
  reasoning.** When a reply points at content it does not contain ("listed
  above", with nothing listed) or skips facts its tools returned, and a model
  call used far more output tokens than its visible text and tool calls need,
  the trace analyzer names this as a hypothesis, with its evidence and a cheap
  test. Reasoning events alone count only for a reply that points at missing
  content. It is never a verdict; when the cluster you pick carries it,
  optimize shows the test before it drafts an edit. Guidance only: no scoring
  change.

### Fixed

- **A generated reply-language check no longer fails a correct answer over a
  name.** The test generator could ban single words of the other language, so
  a correct Arabic answer failed for naming a hotel whose name starts with
  "The". Its guidance now bans a run of words longer than any string the
  app's tools return. Guidance only: existing cases are unchanged, so check
  yours for a `must_not_contain` of common words such as `the` or `at`.
- **A generated rubric now tells the judge which words the app must use, and
  for what** (#278). When a business rule makes the app say "delegate" where
  its data says "attendee", the judge, which never sees that rule, called the
  answer unsupported. The test generator and `docs/rubric-format.md` now put
  both words, and the limit, in the criterion's `question`. Guidance only:
  existing rubrics are unchanged. To fix one, reword its `question`, bump its
  `version` and re-pin its cases.

## [0.5.0] — 2026-12-22

Pin it in CI with `EVALUP_REF: v0.5.0`. **`SCORING_VERSION` is 2, so every
pinned baseline needs a new regression run and a re-pin.** `JUDGE_VERSION`
and every `schema_version` are still 1.

### Breaking

- **An exec app's crash can no longer pass a case (`scoring_version` 2).**
  In `invocation.mode: exec`, a reply with a non-empty top-level `error`, no
  answer (blank text is none) and no value at a declared
  `route_from_response` is now what a non-zero exit is: retried, then
  `infra_error`, marked `crashed`. It was recorded as a 200, so a case that
  checked only the HTTP status or the tool calls could pass. An `error`
  beside an answer or a declared route is scored as before; no http, SSE or
  ag-ui verdict changes.
  - **Everyone with a pinned baseline**, http apps included: run
    `regression` without a baseline, then
    `evalup pin-baseline reports/<run-id>`. Runs of two scoring versions are
    never compared (exit 2, and the message says which side is old). In CI,
    bump `EVALUP_REF` and commit the new pointer and run together.
  - **A sealed holdout** keeps its cases and look count; its noise pair and
    champion run are void. optimize checks this before it estimates or edits
    and measures a new pair, two of the five looks (with too few left, a
    reseal is due).
  - A run interrupted under an earlier release cannot be resumed: start a
    new run id. Old runs still open, `--verify` and gate by themselves.
- **`invocation.mode: function` is removed**, and with it the last Python
  the plugin ran: Bun is all a user installs. An adapter with
  `mode: function` or an `entrypoint` key fails pre-flight (exit 3, nothing
  sent). **To migrate**, use `mode: exec` with a short shim in the app's own
  language; `skills/discover/references/adapters/exec.md` has the shim, the
  adapter change and what behaves differently (a returned `status` is body
  data, module memory does not outlive a call, `timeout_s` is enforced).
- **`validate-cases --strict` may fail a suite that passed.** Two new
  warnings: `rule_self_test_missing` (a business rule's `/regex/` check with
  no `self_test`) and `regex_flag_suffix` (`/pattern/i`, which the scorer
  cannot score: write the flag inline).

### Added

- **A business rule's check is tried on sample replies.** Put
  `self_test: { good: [...], bad: [...] }` beside its `check:`, and
  `evalup validate-cases --profile` tries it with the scorer's own matching.
- **A server-less app can be reached on a first session.** discover may
  write an exec shim into evalup's own state location (`<state>/shim/`); it
  is not a patch to the app. exec.md says what a shim takes from the app,
  how it reports a crash, and that it stops at an approval interrupt.
- `evalup rule-report --cases <plan.json>` credits a "call X" rule from the
  tool checks of the cases that cover it. Reporting only.

### Changed

- **`evalup gate` says more about what it counted.** Why up to three infra
  cases were infra (the app's own text only under
  `data.may_contain_pii: false`), and how many passing cases had no answer
  check scored. The decision and `--json` are unchanged.
- **analyze and optimize follow the app's real failures.** Clusters include
  judged fails (provisional) and infra cases whose error is the app's own; a
  case that never passed is checked, not presumed a bad label. optimize
  takes only a cluster the owner answered `real` in person, and names each
  one it skips.
- **optimize counts looks more carefully.** It records finished noise runs
  and counts resumable ones before it asks for a reseal, and keeps one `k`
  for every holdout run. `analyze --unseal` archives the seal record too.
- Messages name the command you type (`evalup gate`, not `gate.py`).
  Recorded data is unchanged, so old runs still verify.
- `pin-baseline` names cases with no pass or fail verdict, `judge-run merge`
  splits its counts, `make-plan --mode targeted` names the canaries left
  out, `cluster-failures` names what it leaves out and keeps an answered
  `clusters.json`, and a first session says its smoke run was a subset.

### Fixed

- **A holdout decision cannot mix seals or scoring versions.** `candidate
  gate` refuses files that are not runs of the recorded seal, and
  `seal-record` refuses a run of another scoring version.
- **A standing seal record is not overwritten** by a run of an earlier
  dataset version or another `k`, by an older evalup beside a newer one's
  record, or by two writers at once (no lock on Windows).
- `wait-run` prints `cannot_resume`, not a `resume` that would be refused,
  for a run of another scoring version or with no readable `manifest.yaml`.
- An exec call's error says when evalup itself failed to read the command's
  output, so it is not taken for the app's crash.
- generate and analyze pre-approve the agents they launch, so a headless
  session is not denied.

## [0.4.1] — 2026-12-20

Pin it in CI with `EVALUP_REF: v0.4.1`. `SCORING_VERSION`, `JUDGE_VERSION`
and every `schema_version` are still 1: 0.4.0 baselines, sealed holdouts
and history series stay comparable, and no verdict changed.

### Changed

- **An install no longer carries the dev tools.** `package.json` and
  `bun.lock` moved from `evalup/` to the repo root, because Claude Code
  runs a dependency install in a plugin whose root holds both: a 0.4.0
  install carried ~91 MB of `typescript`, `oxlint` and `esbuild` (107 MB
  in all; 15 MB now). An existing install sheds them when it updates to
  this version. Contributors run the same commands from `evalup/`; a
  checkout from before this deletes `evalup/node_modules` once (#276).
- **Install from GitHub.** Both READMEs lead with `claude plugin
  marketplace add its-magdy/evalup#v0.4.1` and `claude plugin install
  evalup@evalup` (Claude Code, Git and Bun needed), then `/evalup:start`.
  They no longer call #27 running (it closed 2026-11-27, with one
  optimize edit kept on a live app), and a dozen claims were corrected
  against the code, among them trace-less routing, the optimizer's
  current preconditions, authz's evidence and what `--resume` does (#275).
- `sim-run section` says a measured simulator/rubric whose entry missed
  its bar `was measured and did not meet its bar (<why>)`, not `is
  unmeasured`. Wording only (#227, part 1).
- The last Python fixtures are TypeScript: `examples/faultdesk/faultdesk.ts`
  and the plugin evals' demo server (#274), and the test suite is
  `bun:test` only (stage 6, #255). Python left: the function-mode worker,
  which ships, and the golden generators.

### Fixed

- **Two `prelook-fix --apply` at once on one dataset (#253).** An apply
  holds an exclusive lock on `datasets/` until its re-read or restore is
  done; a second exits 2 and writes nothing (no lock on Windows). Before,
  one apply's restore could undo the other's sealed-case change and leave
  no `prelook_fixes` record. `docs/python-differences.md` §28.
- The runner's temporary directory names are drawn without modulo bias
  (CodeQL). No file a run keeps changes.

## [0.4.0] — 2026-12-18

Pin it in CI with `EVALUP_REF: v0.4.0`. `SCORING_VERSION`, `JUDGE_VERSION`
and every `schema_version` are still 1, so 0.3.0 baselines, sealed holdouts
and history series stay comparable. The port itself, checked against the
Python it replaced, changes no byte a run persists, hashes or prints on
stdout, and no exit code (`docs/python-differences.md` lists what a user
can see differ); the verdict change in this release is #195's, under
Fixed.

### Changed

- **evalup runs on Bun, not Python (#220).** The 31 CLIs are TypeScript on
  Bun ≥ 1.4.3, with nothing else to install: no Python, no PyYAML, no
  `uv`, no `npm install`. `bin/evalup` is POSIX `sh`: it resolves its own
  path, unsets `BUN_OPTIONS`, refuses a missing or older Bun (exit 127,
  with the fix), and starts `scripts/evalup.ts` with the plugin's own
  `bunfig.toml` and `tsconfig.json` pinned, so a project's `preload`,
  `paths` or `.env` never reaches a script. A SessionStart hook
  (`hooks/check-bun.sh`) says once when Bun is missing or too old; it
  never blocks. Python is left only where the app is Python:
  `invocation.mode: function` imports the module through
  `scripts/_function_worker.py` on `$EVALUP_PYTHON` or `python3` (3.9 or
  newer). What a user can see differ is listed in
  `docs/python-differences.md`: help text, library wording on stderr,
  `\N{NAME}` in a regex refused by name (a case using it is a
  `validate-cases` error and its plan is refused; atomic groups and
  possessive quantifiers work, as on Python 3.11), TLS through BoringSSL (set
  `NODE_EXTRA_CA_CERTS` for a company CA on macOS), and edge cases no
  well-behaved input reaches.
- **The CI template** sets up Bun and calls `"$EVALUP" <command>`; it
  installs no PyYAML. `make-plan -o` prints its next step as
  `"<plugin>/bin/evalup" run-cases …`. The quickstart is
  `bun examples/quickstart/demo.ts`. `/evalup:start` no longer checks for
  PyYAML.

### Added

- **`run --experimental-simulate`, #33 phase 2b (experimental).** After a
  finished smoke or targeted run, `evalup sim-run` drives 2a's simulated
  conversations, builds one judge packet per transcript (an approval
  interrupt's pending action included), and prints the report's
  **Simulated (provisional)** section. `judge-run --packets` judges them
  with `goal-reached` v4 (v3 until 2026-12-02; v4 compares a card's
  title or label by what it refers to, not word for word). The section withholds every flag unless
  `simulations-measured.json` holds a measurement for the run's simulator
  and judge key. From #33's live check of v4 (opus simulator and judge,
  one app) it shipped one set of numbers for keyed transcripts and one
  for conversations that ended on an approval interrupt before any
  simulator reply, matched on the judge key alone (#215). The multi-turn
  follow-up of 2026-12-08 missed its bar (2 flags on 17 clean approval
  cards after a simulator line), so the keyed numbers
  are a record with `bar_met: false` and only the no-reply group's flags
  are shown. Nothing simulated reaches a pass rate,
  the gate, stats, the seal, optimize or the exit code. `sim-run rule`
  records the owner's ruling on a judge flag, and `sim-run check` prints
  the scenario hints. The plugin ships `rubrics/goal-reached/` v1 (the
  file bar (ii) measured), v2, v3 and v4 (v4 the default and the version
  both measured entries name; v3, its predecessor: in
  `consistent_with_facts`, a value `facts` states, the user's own copy of
  a record included, is the reference, and a mismatch fails). No
  `SCORING_VERSION`, `JUDGE_VERSION` or `schema_version` moved.

- **`examples/faultdesk/`**, the fixture for #33 2b's bar (ii). It is a
  rule-based chat app with 14 planted faults and 16 matched controls,
  reached through client-sent history, with no model or key. Thirty
  scenarios with neutral ids go with it. `faultdesk.py truth` labels a
  `converse` session's transcripts. `packet` writes the judge's
  pre-registered input. `score` measures a flag source against the bar.
  It is evidence infrastructure, not a scorer: no version moved, and
  nothing in `scripts/` imports it. It was measured once on 2026-11-30
  (results on #33). Five parser misreads that run found are fixed, each
  pinned by the line that triggered it.

- **`docs/multi-turn-phase2b.md`**, the design for #33's phase 2b, a
  report of judged simulated transcripts, written before 2b was built
  (above); no version moved. It records the 2026-11-30 measurements of
  bar (ii), which was met. It proposes findings that never gate, flags
  withheld until a measurement covers the simulator and rubric in use,
  and a text-less approval interrupt read as an ending through its pending
  action. It says why the simulator's own goal reading cannot gate (0 of
  24 faults on the real-app copy), what a scenario's `done_when` and
  `facts` must hold for a fault to be visible, and the live check required
  before any simulated transcript is scored.

### Fixed

- **Error paths in `prelook-fix`, `converse` and `sim-run` (#246).** None
  of these changes a score. `prelook-fix --apply` restores every file it
  wrote when anything goes wrong during the writes or the re-read after
  them, not only an OS error. It holds SIGINT, SIGTERM and SIGHUP from the
  first write until the re-read or the restore is done, checks that every
  write put down all its bytes, and refuses text UTF-8 cannot encode
  before the first write. Its restore puts back bytes and file mode, so
  CRLF and 0600 survive, and names a file it cannot put back whole. Not
  covered: SIGQUIT, SIGKILL, and two applies at once on one dataset (#253).
  `converse turn` says "another converse call is on this conversation now"
  only when `turn.lock` is held. A `transcript.json` that is not UTF-8 is
  unreadable, not an internal error: `converse status --dir` exits 2 "no
  readable simulation/transcript.json", and a session-wide read counts it.
  `sim-run begin` refuses a `results.json` that is not an object, and reads
  a `summary` that is not an object as none; a non-empty one of either
  crashed before.
  `docs/python-differences.md` §24–27.
- **A trace id returned twice is attributed to no request (#195).** A
  single-turn case whose response returns a trace id already returned
  earlier in the run, by another of its repeats or by an earlier case,
  now gets `unscorable` on every trace-dependent layer (`loops`
  included), naming the id, and reads no trace for routing or
  `result_from_tool`: the conversations' rule (contract §7). Since #184
  sends the k repeats before one wait, every repeat holding the id is
  marked, the first too; an earlier case keeps its verdict, since it read
  the store before the later case was sent. An app with distinct trace
  ids gets byte-identical verdicts, so `SCORING_VERSION` did not move.
  **An app that shares trace ids: re-pin its baseline** (`evalup
  pin-baseline`) on a run with this version. A case that failed on a
  trace layer can now pass on the layers left, and a paired comparison
  against the old baseline would read that as an improvement.
- **`converse` reads an approval interrupt after text as an interrupt
  (#212).** An `ag-ui` turn that streamed text and then stopped on an
  approval interrupt was recorded as a plain reply, so the conversation
  went on, never ended `approval_interrupt`, and its `sim-run packets`
  turn had no `interrupted` or `pending_action`. The turn now keeps its
  text, is marked `interrupted`, and ends the conversation
  `approval_interrupt`, unflagged, with its own `warning`; the packet
  carries the pending action. `sim-replay`'s wording check reads that
  turn as any reply, since the runner scores the text (unchanged). The
  text-less path (#186) is unchanged. No version moved.

## [0.3.0] — 2026-11-30

Pin it in CI with `EVALUP_REF: v0.3.0`. `SCORING_VERSION`, `JUDGE_VERSION`
and every `schema_version` are still 1, so 0.2.0 baselines stay
comparable: no change below alters what a verdict means. The long-form
entries are in the git history: `git show c179f0c:evalup/CHANGELOG.md`.

### Added

- **`traces.source: jaeger`** (#39, #185). The runner reads each case's
  trace from a Jaeger query service by the trace id the response declared
  (`GET <location>/api/v3/traces/<id>`, stdlib `scripts/_jaeger.py`): no
  search, no time window. A query error is exit 3 at pre-flight and
  `infra_incomplete` on a case, and a `${REF}` in `location` stays as
  declared in the manifest. Under `jaeger` the probe shows the probed
  trace's span names and attribute keys (`traces.trace`) for discover's
  step 4. `tempo` and `clickhouse` stay reserved. Live, the trace layers
  scored as they did from `otlp-file`, repeat by repeat.
- **A simulated user writes conversations; a replay gates them** (#33
  phase 2a, #183). `generate --simulate N` drives scenarios against the
  app: `evalup converse` sends each turn, and a read-only `simulated-user`
  agent returns the user's next line. Nothing simulated is scored. `evalup
  sim-replay` drafts a scripted case from a transcript, plans its k = 3
  run and checks that it reproduced. A human accepts it, and only then
  does it run as an ordinary conversation. The validator refuses an
  accepted replay with no reproduce check bound to it (`replay_unchecked`)
  and one in the holdout or a canary (`replay_sealed`). `convert-suite
  --scenario-file` and `--replay-file` convert one such file each.
  `simulate` stays a reserved case key. Since 2a first landed on `main`:
  - `sim-replay plan` warns on a `must_contain` that matches the app's own
    wording (`app_wording`), digits inside a longer token, nothing at a
    checkpoint, or a turn ending on a text-less approval interrupt (#188,
    #186). It reports `wording_check` and `final_on_recorded_reply` in
    `wording.json` beside the plan, and `check` carries them.
  - `converse` ends a turn that stopped on an approval interrupt with no
    text as `approval_interrupt`, not `app_error`, and never flags it; a
    replay through it leaves `answer` unscored (#186).
  - A reproduce check bound to the old replay hash is named, with the
    hash to put in its place (#189).
  - Continuing the simulator is no longer advised for cost: measured
    live, a continued reply costs what a fresh launch does (#190).
  - The simulator's stop reads its `goal` against the scenario's
    `done_when`, not the user's satisfaction, so a correct refusal that
    `done_when` accepts is `met` and no longer flags `goal_not_met`
    (#187, #199). The agent file changed, so the simulator key did, and
    2a's evidence restarts.
  - The proposal records the main session's measured cost of the
    simulator loop; the Bash-scoped simulator agent stays deferred (#191,
    #200). The guide batches each phase of the loop, `converse estimate`
    uses the summed ~47–50k tokens per reply (was 17–35k), and `converse
    status` labels `sim_tokens` as a last-call undercount (~1.8–1.9×) in
    `sim_tokens_note` (#191, #201).
  - `convert-suite <state>` converts a state with only `simulations/`, so
    a reproduce run on a first session keeps the profile's scoring fields
    (#192).
- **An earliest safe start** (#168). Under `invocation.rate_limit` the
  dry run names `earliest_start.not_before` from the newest finished run's
  `run.log` (`null` while a run is unfinished), and the probe names the
  start its own calls leave.
- **The probe's history check names turn 2's tool calls** (#173, #174):
  `tool_call_names` (or `tool_calls_note`), and `repeated_ids` with a
  `note` for ids a carried history repeats.

### Changed

- **One trace wait per case at k > 1** (#17, #184). A single-turn case
  sends its k repeats back to back, waits for the store once (until it is
  quiet with every repeat's trace in it, or `max_wait_s`), reads it once,
  and scores each repeat on its own trace id. Conversations and k = 1 are
  unchanged. A lost trace now holds its case for `max_wait_s`, a repeat
  whose call failed is not waited for, and the dry run's `wait_floor_s`
  counts one window per single-turn case. Live, 6 cases at k = 3 took
  123.5 s instead of 187.9 s, every repeat verdict identical. Repeats now
  reach the app back to back, so a rate-limited app wants
  `invocation.rate_limit`. On an app that returns one trace id for every
  request, repeat 1 now also reads its siblings' spans, as repeats 2..k
  already did (#195).
- **`discover` sets the trace wait from the exporter** (#15): 500–1000 ms
  for spans sent at once, and 3000 or more than its flush delay for a
  batched exporter, not 3000 for every app.
- **A turn's `tools.forbidden` unions with `every_turn`'s** (#173, #174)
  instead of failing as `every_turn_collision`; any other key both set is
  still refused. Only a suite the validator refused can score
  differently.
- **A dry run reports a missing login name instead of failing** (#168):
  `unresolved_login`. A real run and `--probe` refuse as before.
- **`convert-suite` withholds the YAML parser's text for a case file**
  and `datasets/dataset.yaml`: the error names the file, line and column,
  since the parser's message can quote a sealed case.

### Fixed

- **A misspelt `traces.source` exits 3** (#181, #182). Any unknown value
  ran as `otlp-file` or trace-less; it is now refused at pre-flight. An
  adapter that ran with such a typo must fix it.
- **Pre-flight's trace join waits for the health check's trace**, up to
  `max_wait_s`. Every app exporting through an SDK or a collector used to
  exit 3.
- `wait-run` on a `--not-before` run could exit 2 over a run that had
  finished (the flaky `TestNotBefore` test).

## [0.2.0] — 2026-11-27

Pin it in CI with `EVALUP_REF: v0.2.0`. `SCORING_VERSION`, `JUDGE_VERSION`
and every `schema_version` are still 1, so 0.1.0 baselines stay
comparable: no change below alters what a verdict means. The long-form
entries are in the git history: `git show 3b704ee:evalup/CHANGELOG.md`.

### Added

- **Client-sent history conversations** (`docs/client-history.md`, #165).
  This is for an app whose client posts the whole conversation every turn.
  `invocation.conversation.history` declares the message shape: the
  `ag-ui` or `openai` preset, or `user`/`assistant`/tool templates, with
  `tools: text-only | carried`. The runner builds the list a client would
  hold, each user turn followed by the app's own reply rebuilt from that
  turn's response, byte for byte what was scored.
  - The body marks the array with `<history>`. `<request id>` is a fresh
    id per request, and `style: none` names an app that keeps no state.
  - A reply that can't be carried before the last turn ends the
    conversation `unscored`. The runner never sends an invented line.
  - `--probe` sends two requests under a history, so a wrong mapping shows
    as a 400 before a run.
  - Proven live on an AG-UI app (`text-only`). `carried` and `openai` are
    proven by stubs only.
- **Optimize's own CLIs** (#143): `evalup candidate begin|diff|revert|gate`
  snapshots, diffs and restores a candidate's prompt files with checksums.
  `evalup seal-record noise|candidate|keep|show|archive` keeps the holdout
  seal's record, and `archive` gives a grown seal its five looks back
  (#157). `evalup cluster-failures` writes `clusters.json`. There are now
  28 CLIs.
- **`evalup prelook-fix`** (#99): a check fix to a sealed holdout, allowed
  only before its first look. It is recorded with a `dataset_version`
  bump, and `--list` names what is sealed (cases, templates, rubrics) by
  id and hash.
- **`evalup write-artifact`** (#106) writes `findings.md`/`report.md` when
  a subagent's harness refuses Write on them.
- **Cost:**
  - Cache reads and writes are priced on an AG-UI stream from the user's
    `prices.json`, and still no price table ships (#105).
  - `cost.all_repeats` prices every repeat at k > 1 (#129).
  - `cost.holdout_aggregate` prices a holdout run as totals only (#141).
  - `--dry-run --cost-from` gives a dollar `estimate`, and before any run
    is priced, `score-cost --probe` prices the probe's own usage as a
    cold-cache upper bound (#167).
- **Pacing and resumes:**
  - `run-cases --not-before` waits before pre-flight, writing nothing
    (#111).
  - A dry run whose pace floor reaches 30 minutes says `resume_expected`
    (#144).
  - `wait-run`'s exit 4 prints the resume command (#144, #153).
- **The holdout power check** (`stats --holdout-power`, #110, #130, #142,
  #159) states the minimum detectable effect, the fewest fixes a keep
  needs at 0–2 broken, the cases needed, and a `headroom_note`. Optimize
  runs it before the noise pair spends two looks, so an unkeepable cluster
  costs $0.
- `validate-cases` `summary.unusable_by_split` (#132).

### Changed

- **Sealed cases leak less.**
  - A holdout case's rule findings (#139) and its `answer_after_interrupt`
    warning (#158) are counts with no ids.
  - Holdout templates and rubrics live inside the seal (#133, #145).
  - The sealed share is 20% of the whole suite (#98).
- **Who may sign off:** a model's name or a delegate's relayed answer
  neither accepts a case nor confirms a rule (#100, #114). An owner
  outside the session has a documented route (#131).
- **The probe** tells an app's refusal from an adapter failure (exit 8,
  #124).
- **An approval interrupt with no text** is named in the `unscored`
  reason and warned on (`answer_after_interrupt`, #103).
- **Requests:** a request template is substituted in one pass, so a user
  turn that mentions a placeholder is sent as written (#166).
- **`echo_assertion`:** a check reads only the turns up to its own, and a
  fact from an earlier turn is said as a recall check (#168).
- **First sessions:** a case may pin a criteria rubric (#97). The label
  review confirms the rules its cases cover (#102). The dirty-tree check
  ignores evalup's own state (#101). profile `app_model` reaches the
  manifest (#104).
- **Without PyYAML,** `convert-suite` re-runs itself under `uv` (#95's
  smaller fix).
- **Prose and guidance** from the #27 live runs (#107–#109, #146, #153).
  Prose only.

## [0.1.0] — 2026-11-22

The first release, tagged `v0.1.0`. Pin it in CI with `EVALUP_REF: v0.1.0`
(`ci/github-actions.yml`). `SCORING_VERSION`, `JUDGE_VERSION` and every
state file's `schema_version` are 1. The long-form notes on each
pre-release wave (the September audits, the field and user tests, the
reviews) are in the git history: `git show v0.1.0:evalup/CHANGELOG.md`.

### Added

- **Seven skills** — `start` (guided wizard), `discover` (profile the app,
  write the adapter, patch instrumentation), `generate` (build the dataset),
  `run`, `analyze`, `optimize`, `help` — and three agents
  (`test-generator`, `judge`, `trace-analyzer`). App output is data, never
  instructions, in every skill.
- **One `evalup` command** (#41). `bin/evalup`, on the Bash tool's PATH
  while the plugin is enabled, runs `scripts/<name>.py` (`evalup run-cases`
  is `run_cases.py`; `evalup --help` lists them), and the skills
  pre-approve `Bash(evalup *)`. Claude Code only: claude.ai and Cowork
  don't install a plugin with a `bin/`, and commands run by hand or in CI
  use `python3 scripts/<name>.py`.
- **An execution engine.** `scripts/run_cases.py` runs a plan built by
  `make_plan.py` and writes a complete run directory; its spec is
  `docs/runner-contract.md`, which wins over any skill prose. `--verify`
  re-checks a run's required artifacts (exit 6 naming what is missing),
  `--dry-run` states the calls and waits a run will need, and `--probe`
  sends one request so discover can verify an authenticated app headless.
- **Reaching the app.** `invocation.mode` `http`, `function` or `exec` (a
  command per call, JSON on stdin and stdout). Streamed answers
  (`response_format: sse`, AG-UI or a data path), tool calls read off the
  response (`traces.source: response`) or an OTLP file, required headers
  (`invocation.headers`), and a declared rate budget the runner paces to
  (`invocation.rate_limit`).
- **Scripted multi-turn conversations** (Phase 1, `docs/multi-turn.md`):
  `input.turns` with `invocation.conversation` (`client-id`, `server-id`,
  `cookie`). Each turn is scored with the existing layers; a checkpoint can
  veto a conversation but never certify it, and one conversation is one case
  for every count and gate.
- **Layered deterministic scoring.** Per-case layers are `routing`,
  `tool_selection`, `trajectory`, `execution`, `authz`, `answer`, `rules`,
  `state` and `http`; `loops` and `reliability` roll up per run. A case is
  never carried to `pass` by `http` or `loops` alone. `cost_latency` is a
  capability, not a layer, and never gates (`score_cost.py`). 23 stdlib-only
  CLIs in `scripts/`.
- **A sealed holdout gate.** `scripts/stats.py` decides keep vs revert on an
  exact Beta posterior over the discordant pairs (keep at P ≥ **0.95**, the
  holdout at k = 3), with an exact sign test and McNemar's exact test beside
  it. `--noise-floor` turns a candidate that changed no more cases than two
  runs of the unedited app disagree on into "no evidence"; that pair is run
  once per seal and recorded in `reports/holdout-seal.json`.
  `--candidate-looks` prints the multi-look false-keep bound. Every holdout
  look is counted in a `.jsonl` ledger; a reseal archives and empties it.
  Holdout runs never use or become `reports/baseline.json`.
- **A CI gate.** `gate.py` fails closed; `--baseline <run>` excuses a case
  that was already flaky or failing in the baseline, `--min-pass-rate` sets
  an absolute floor, and `--require-canaries` closes on a canary with no
  verdict. A run where every case got one 5xx or one 4xx is flagged
  (`repeated_5xx`, `uniform_4xx`), never rescored. `ci/github-actions.yml`
  is a workflow template to copy.
- **A run-time judge.** `scripts/judge_run.py` grades `form: criteria`
  rubrics after a run into `judge/judged.json` (`unjudged`, `provisional`,
  `calibrated`), with a grader self-test. Nothing on the decision path reads
  it. `score_agreement.py` computes per-rubric TPR/TNR/κ, and the runner
  derives the judged gate from that sidecar, never from a hand-set flag.
- **Business knowledge.** Discover records the prompt's and the repo's
  rules in `profile.yaml` `business_rules`, each with a verbatim `quote`, a
  `source` and a human's `confirmed_by`. Cases name what they cover
  (`covers`), and `expect.answer.rules` binds a rule to a script check or a
  judged criterion; `rule_report.py` reports verdicts by rule id and decides
  nothing.
- **Labels and baselines.** `label_fixes:` in `datasets/dataset.yaml` and
  `generate/references/label-lifecycle.md` for a wrong accepted label;
  `pin_baseline.py` writes `reports/baseline.json`. `run_history.py` builds
  a comparable series; only `status: "ok"` runs join it, and it never says
  "better".
- **Versioning.** Runs record `scoring_version`, the comparability key,
  bumped only when a verdict's meaning changes; `harness_version` is
  provenance, so a release that changes no verdict leaves baselines
  comparable. Every state file declares `schema_version`, and the validator
  names a migration as a WARN `--strict` does not promote.
- **A worked example**, `examples/quickstart/`: inputs committed, its run
  generated against a live HTTP server on every test run.
- Python **3.9** floor, stdlib only, no runtime dependencies
  (`convert_suite.py` imports PyYAML lazily). Checked at three depths — see
  `CONTRIBUTING.md`.

### Changed — if you tracked this repository before the release

- **Renamed `agent-eval` → `evalup`** (2026-09-20). Commands are
  `/evalup:*`; an app's state directory is `.evalup/`; schema ids are
  `evalup/…`; the version string is `evalup harness`; the state env var is
  `EVALUP_STATE`. **There is no automatic migration** — rename the state
  directory by hand.
- **Run output is per run**, `reports/<run-id>/`, replacing the older
  sibling `runs/` + `baselines/` directories.
- **`split` is a case field, not a directory.** Suites that kept
  `datasets/{full,holdout,smoke}/` need the field added.
- **`judge.status: calibrated` is necessary but not sufficient** — a
  `paths.judge_calibration` sidecar must back it, or cases come back
  `unjudged` with a reason.
- **Two stages, `early` and `stable`** (#42). The old names keep working:
  `pre-stability` reads as `early`, `traffic` and `production` as `stable`.
  `validate_cases.py --profile` prints a WARN `stage_renamed` naming the new
  value (`--strict` leaves it a WARN); change the line by hand or re-run
  `/evalup:discover`. A value that is neither old nor new is a WARN
  `unknown_stage` and reads as `early`. Each stage gates what its old name
  did, so no verdict moves.
- **Cross-skill paths are `${CLAUDE_PLUGIN_ROOT}/…`**; a skill's own
  `references/` stay relative, and app/state paths stay bare.

### Removed

- **The `full` run mode** (#42). A release check is `run --regression`,
  then `run --holdout`; `make_plan.py --mode full` and a kept `plan.json`
  with `mode: full` exit 2 saying so (`_common.FULL_MODE_REMOVED`). The
  split named `full` is unchanged, and a recorded run whose `mode` says
  `full` still reads.
- **`report.html`** and `scripts/md_to_html.py` (#21). `report.md` is the
  run's report; `build_review_viewer.py` is the shareable HTML page.

### Reserved

`expect.state`, `seed_state`, `available_tools`, `excluded_tools` and
`difficulty` are accepted and **warned about**: nothing scores them yet.
Streaming/TTFT and cached-token pricing are likewise specified but not built;
so are multi-turn's later phases (`docs/multi-turn.md` §9). Each waits for the scorer that would read it — see
`CONTRIBUTING.md`.

### Known limits

- The plugin is not listed in a public plugin marketplace; install it from a
  clone of the tag (README §Installation).
- RAG/retrieval scoring is deliberately out of scope for 0.1.0.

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
[0.4.1]: https://github.com/its-magdy/evalup/releases/tag/v0.4.1
[0.4.0]: https://github.com/its-magdy/evalup/releases/tag/v0.4.0
[0.3.0]: https://github.com/its-magdy/evalup/releases/tag/v0.3.0
[0.2.0]: https://github.com/its-magdy/evalup/releases/tag/v0.2.0
[0.1.0]: https://github.com/its-magdy/evalup/releases/tag/v0.1.0

## [Unreleased] (0.5.0)

### Breaking

- **`scoring_version` is 2: re-pin every baseline.** One verdict rule
  changed, for `invocation.mode: exec` only. A shim that reported the app's
  exception as exit 0 with `{"error": "..."}` and no answer was recorded as
  a 200, so its case could pass: when it checked only the HTTP status, or
  when a `tool_calls` list beside the error satisfied the tool checks. Such
  a reply (a non-empty top-level `error`, nothing but blank text at the
  `<answer>` path or at a declared `route_from_response`) is now what a non-zero exit
  is: retried, then `infra_error`, marked `crashed` (it counts in
  `crash_rate` on `noise` and `adversarial-refusal` cases), and a failed
  turn in a conversation. `response.json` keeps the object in `body`, with
  `status: null`; `evalup gate` prints `the command exited 0 with an error
  and no answer`, and the app's text only under
  `data.may_contain_pii: false`; `--probe` exits 3 as before and names it.
  - **Whose verdicts can change:** exec apps whose shim prints an `error`
    with no answer: a pass, an `unscored`, an `infra_incomplete` or a fail
    becomes `infra_error`. A refusal printed that way needs a text, or a
    route declared in `route_from_response`. An `error` beside an answer
    or a declared route is scored as before,
    as is an `error` of `null`, `false`, `0`, `""`, `{}` or `[]`. No http,
    SSE or ag-ui verdict changes.
  - **Who must act: everyone with a pinned baseline**, http apps included,
    because runs of two scoring versions are never compared.
    `--baseline-verdicts` and `gate --baseline` refuse the old one (exit 2)
    and say what to do: run `regression` again without a baseline, then
    `evalup pin-baseline reports/<run-id>`. In CI, bump `EVALUP_REF` and
    commit the new pointer and run together. `pin-baseline` refuses a run of
    another scoring version, since nothing could be diffed against it.
  - **A sealed holdout** keeps its cases and its look count, but its noise
    pair and champion run are void: optimize checks the seal record and the
    baseline before it estimates or edits, and measures a new pair, two of
    the five looks (with fewer than three left, a reseal is due; a cut-off
    noise run of this version is resumed at no new look).
    `seal-record noise`, `candidate` and `keep` refuse a run of another
    scoring version, and a record from a newer evalup or whose versions are
    not integers; writers take turns (a lock on
    `reports/`). `noise` no longer replaces a current record with a run of an
    earlier `dataset_version` or another `k`: it refuses. `candidate gate` refuses files that are not in run
    directories of the recorded seal (`dataset_version`, `scoring_version`,
    `k`), so no decision mixes two. `evalup stats` by itself only warns, on
    stderr.
  - Old runs still open, `--verify` and gate by themselves (an old run is
    gated against a baseline of its own version, or run again); run history
    starts a new series. A run interrupted under an earlier release cannot
    be resumed: `wait-run` prints `cannot_resume` in place of `resume`, as it
    now does for a run whose `manifest.yaml` is absent or cannot be read.
    Start a new run id; a holdout run's look stays spent.
- **`invocation.mode: function` is removed.** It imported a Python
  `module:callable` through `scripts/_function_worker.py`, which was the
  only reason the plugin shipped Python; it served Python apps alone (a
  TypeScript or JavaScript app never had an import mode), and no live run
  ever used it. Nothing evalup runs is Python now, and Bun is all a user
  installs.
  An adapter that still says `mode: function`, or carries an `entrypoint`
  key, fails pre-flight (exit 3, nothing sent) in `run-cases`, `--dry-run`,
  `--probe` and `converse`, with a message that names the removal and points
  at exec mode. **To migrate**, use `invocation.mode: exec`: a short shim in
  the app's own language reads the request JSON on stdin, calls the function
  the adapter named, and prints `{"text": ...}` on stdout.
  `skills/discover/references/adapters/exec.md` has a 20-line Python shim
  and the adapter change (`mode: exec`, an `exec:` block, delete
  `entrypoint`, declare `response_body`, and keep `request_body`, or, where
  there was none, declare function mode's default
  `{"message": "<user turn>", "session_id": "<uuid>"}`). Three things
  behave differently: a `status` the callable returned was the HTTP status
  and is now body data (signal a refusal with a `route` and
  `route_from_response`); module-level memory does not outlive a call, so a
  conversation needs a client-sent history or storage keyed by session id;
  and `timeout_s` is enforced. `manifest.invocation.timeout_enforced` is now
  always `true`. The removal changes no scoring semantics.
  Exec, until now proven by tests and a stub shim only, was run live for
  this change on a sandbox app: a Python app calling Claude Haiku through
  that shim (8 cases at k = 3, all pass; a planted flaw fails its case and
  closes the gate) and a TypeScript twin through the JS shim.
- **For contributors:** CI's `worker` job (function mode on Python 3.9 and
  3.13) is gone, and so is the 3.9 parse check. The Python left is the
  dev-only golden generators, linted with ruff's target at 3.11, and a few
  tests still start `python3` (3.11) for `os.pipe` and the runner
  contract's python block.

### Changed

- **Messages name the command you type.** Errors, warnings, help and
  report text said `gate.py`, `run_cases.py --verify`, `convert_suite.py`
  and the like, Python scripts a user does not have since 0.4.0; they now
  say `evalup gate`, `evalup run-cases --verify`, `evalup convert-suite`.
  Recorded data is unchanged (a verdict row still says
  `"scorer": "score_routing.py"`), so old runs still verify and compare.
  `evalup convert-suite --help` no longer says it needs PyYAML. The
  `usage:` and `error:` lines name the command too (`usage: evalup gate`,
  `evalup gate: error: …`), not the file (`gate.ts`).
- **`judge-run merge` says what its counts count.** Its `summary` read
  "selected: 1, unjudged: 1, provisional: 1" when the unjudged case was one
  never selected (already failing). `summary` is unchanged; merge's stdout
  adds a `counts` line that splits them: `selected: 1 (1 provisional, 0
  calibrated, 0 unjudged); not selected: 1 (1 already failing)`.
  `judged.json` is unchanged.
- **A first session says its smoke run was a subset.** `start` generates
  ~12 cases and runs `--smoke`, which runs only the `smoke`-tagged third
  (at least 5), so most cases never ran and the report did not say so. It
  now says how many ran, and that `run --regression` runs them all.
- **A server-less app can be reached on a first session.** exec.md called
  any shim a code patch, and a lean discover offers none, so an app with no
  HTTP route could not be reached before the interview. A shim evalup
  writes into its own state location (`<state>/shim/`) is now evalup's
  file, not the user's source: a lean session may write it, says what it is
  in adapter.yaml and names it in findings.md. A shim in the user's tree is
  still a patch. discover's step 3 sends any app with no callable route to
  exec, a Python app included, with a shim that builds the agent the app's
  own way (its factory) and runs one turn, written before the probe, lean
  mode included; discover had left the shim to a deferred step. exec.md's
  Python shim lives in `.evalup/shim/`, and the page shows the out-of-tree
  form (an absolute `cwd` at the app root, the shim's absolute path in
  `argv`, the app imported from the cwd). The adapter contract's example
  said `repo: .`, which from the default `<app>/.evalup/adapter.yaml`
  names the state directory; it says `repo: ..`, as do the quickstart and
  .NET examples.
- **A shim stops at an approval interrupt.** exec.md now says a shim
  reports a pending approval (its text, its tool calls) and never approves
  or rejects it; with no text it leaves the answer out, so the answer layer
  is `unscored`, the outcome of an `ag-ui` interrupt (#103), though the
  runner records its generic no-answer reason, not #103's. A probe uses a
  message that cannot trigger an approval: it needs an answer. No scoring
  change.
- **`evalup gate` shows why a case was infra.** It printed only "infra
  20%", and an app's own exception under exec (a recursion limit) read as a
  flaky provider; the error was only in that case's `response.json`. The
  human output now adds an `infra: <case> — error: … ; app error: …` line for
  up to three infra cases: the runner's recorded `error` (an HTTP status, a
  crash, an exec command's exit and stderr) and the body's `error` (an exec shim's,
  an http error body's), control characters stripped and cut at 160
  characters, `::` and `##[` broken so a CI log cannot read them as
  workflow commands. Nothing for a holdout run, whose cases are sealed. The
  text shows only when the run's `manifest.yaml` records the new
  `data_may_contain_pii: false` (the adapter's `data.may_contain_pii`,
  `null` when undeclared; a `--resume` keeps `false` only if the resumed
  run had recorded `false` too). Otherwise a CI log gets only the case id
  and what the runner itself recorded (`HTTP 502`, `the command exited 1`,
  `timed out after 30s`, `crashed`), plus, unless `true` was declared, one
  hint: set `data.may_contain_pii: false` to see the app's text. Display
  only: verdicts, `infra_rate`, the gate decision and `--json` are
  unchanged. run's report quotes these lines. exec.md says how a shim makes an app's
  exception show there: its one line on stderr and a non-zero exit, which
  is `infra_error` (and a crash). Exit 0 with `{"error": ...}` and no answer
  is that same crash (Breaking, above). A test runs both
  through the runner and the gate.
- **The rule report credits a "call X" rule from its case's tools.** A
  rule asserted through `expect.tools` and named only in `covers` read "not
  checked", even when its case failed on exactly that tool. `evalup
  rule-report --cases <plan.json>` now credits such a rule (no `check:`,
  listed by no case's `expect.answer.rules`) with the `trajectory` verdict
  of each case that covers it and asserts `expect.tools`, under a `tools`
  count, when the rule's own text (`rule` or `quote`) names one of those
  tools, in one word or up to four (`request_refund`, `RequestRefund`,
  `request-refund` and "request refund" match; "reorder" never names
  `order`). A pass is credited only when the check asserted each tool the
  rule names: not through another `any_of` alternative than the one it
  recorded as matched, nor through a `subset` that `order` overrode. A fail
  is credited only when the failure names one of that rule's tools (a rule
  on `delete_order` gets nothing from a missing `lookup_order`). Anything
  else is shown as `possibly related`, as is any case for a rule that says
  only "tool": evidence, no verdict, no gate. A rule the case covers but
  whose text names nothing stays "not checked" and says which case covered
  it. The summary counts such rules apart (`6 listed …, 1 via tools`, and
  `listed` / `via_tools` in `rules.json`). Only
  cases whose sha256 the run's manifest records are read. A scripted pass
  on a case that failed another layer now says so, and a failure on a case
  whose recorded verdict is not `fail` (a scorer error beside it) is no
  longer reported as closing the gate: the report uses `gate.ts`'s own
  predicate. Reporting
  only: no verdict, pass rate or gate moves; run's report passes the plan.
- **What an exec shim takes from the app, and how it reports a crash.**
  exec.md now says: import the app's run config and limits, never copy
  them, or a fix in the app does not show in evalup (F-320); name the tools
  called so far before the exception's message, so the gate's 160-character
  cut keeps them (F-322); never report an exception as exit 0 with
  `{"error": ...}` (F-317), though with no answer and no declared route that
  is now a crash too (Breaking, above); and an
  `aliases` entry for `<model attribute absent>` prices the calls (F-324). Both sketches
  catch an exception as the page asks. Docs and tests only.
- **Messages that say what a number leaves out.** No verdict, rate, exit
  code or `results.json` field changes.
  - `evalup gate` says how many passing cases had no answer check scored,
    when any did, and names apart those checked only another way (tools,
    route, result or HTTP status). Canaries are not counted; at k > 1 any
    repeat counts (F-316).
  - `evalup pin-baseline` names the cases with no pass or fail verdict in
    the pinned run, which a later diff cannot show improving (F-315).
  - An exec call's error says when evalup itself failed to read the
    command's stdout or stderr, with the errno, so it is not taken for the
    app's crash. A diagnostic: why such a read failed is unproven (F-314).
  - `evalup make-plan --mode targeted` names the canaries its selection
    leaves out (F-161).
- **analyze and optimize follow the app's real failures.**
  - `cluster-failures`' `note` counts and names what its population leaves
    out: failing non-gating cases, infra cases, canaries. The clusters are
    unchanged. Its own `clusters.json` is no longer replaced once a cluster
    was answered; `--force` still replaces it (F-321).
  - `analyze --cluster` also clusters judged fails (marked provisional) and
    infra cases whose recorded error is the app's own (still infra). A case
    that never passed is checked, not presumed wrong: `label_suspect` only
    when the check names a fault (F-319, F-321).
  - `optimize` takes only a cluster the owner answered `real`, in person and
    never by a relay, and names each one it skips and why, failing non-gating
    cases included. A refusal gives a number for `--count` even with no
    cluster rate, and offers the short way: a hand fix and a regression run,
    without holdout evidence (F-319, F-323, F-325, F-326).
- **A business rule's check is tried on sample replies.** A rule's `check:`
  can carry `self_test: { good: [...], bad: [...] }` beside it, and
  `evalup validate-cases --profile` tries the check on them with the
  scorer's own matching: every good reply must pass every entry, every bad
  one fail at least one. A miss, or an entry that cannot be scored, is an
  error. A drafted regex had failed the honest reply and passed the false
  claim, and nothing said so before it gated (F-313).
  - **May fail a `--strict` job:** a rule whose `check:` has a `/regex/`
    entry and no `self_test` now warns (`rule_self_test_missing`), and
    `--strict` makes that an error. Plain strings do not warn.
  - `unsupported_regex` covers a profile rule's `check:` entries too, not
    only a case's.
  - Docs: a rule about what a reply claims needs a tool check or a judged
    criterion; an "every name is in the tool results" criterion must say
    what is exempt (F-318).
- **Smaller fixes from the same first-user test.** generate pre-approves
  the `test-generator` agent it delegates to, and analyze the
  `trace-analyzer` and `judge` it launches (headless, an unlisted launch is
  denied). `validate-cases` warns (`regex_flag_suffix`) on a `/pattern/i`
  entry in a case or a rule's `check:`, which the scorer reads as
  unscorable and so never fails; profile-schema's `check:` example says a
  flag goes inline. It is a warning `--strict` promotes, so an existing
  suite holding one now fails a `--strict` job until the flag is written
  inline. A literal path ending in one of those letters (`/tmp/a`) warns
  too: the scorer reads it the same way, and the warning says so. start's distance to `optimize` says ~50 usable cases,
  as the README and optimize's own bar do (~100 only once a judge scores).
  `run.log`'s scorer events name the `.ts` file that ran; verdict rows keep
  their recorded `.py` name. exec.md documents a tool call's `id` and
  `result` and a top-level `usage`. case-format says `covers: []` is an
  error (a missing `covers` is the warning).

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

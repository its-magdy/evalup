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
[0.5.1]: https://github.com/its-magdy/evalup/releases/tag/v0.5.1
[0.5.0]: https://github.com/its-magdy/evalup/releases/tag/v0.5.0
[0.4.1]: https://github.com/its-magdy/evalup/releases/tag/v0.4.1
[0.4.0]: https://github.com/its-magdy/evalup/releases/tag/v0.4.0
[0.3.0]: https://github.com/its-magdy/evalup/releases/tag/v0.3.0
[0.2.0]: https://github.com/its-magdy/evalup/releases/tag/v0.2.0
[0.1.0]: https://github.com/its-magdy/evalup/releases/tag/v0.1.0

## [Unreleased]

### Breaking

- **`scoring_version` is 3**, because three fixes below change verdicts: a
  trace evalup cannot read is `infra_incomplete` (#299), a late trace is
  waited for at `k = 1` and the default quiet window is longer (#304), and
  more never-live cases are skipped under `environment.kind: live-*` (#302).
  - **Everyone with a pinned baseline**, whatever the app: run `regression`
    without a baseline, then `evalup pin-baseline reports/<run-id>`. Runs of
    two scoring versions are never compared (exit 2, and the message says
    which side is old). In CI, bump `EVALUP_REF` and commit the new pointer
    and run together.
  - **A sealed holdout** keeps its cases and look count; its noise pair and
    champion run are void, and a new pair takes two of the five looks (with
    too few left, a reseal is due).
  - A run interrupted under an earlier release cannot be resumed: start a
    new run id. Old runs still open, `--verify` and gate by themselves,
    except one cut off or resumed that #298 below now fails.
- **CI and headless runs need `EVALUP_TRUST_ADAPTER=1`**, or `run-cases`
  stops with exit 3: a workflow copied from an earlier release must add it
  when it bumps `EVALUP_REF`. A script that writes `-o converted.json` over
  last time's file must write under `<state>/work/`. Both under Security, below.
- **A plan with a key evalup does not know no longer runs** (#295; breaking
  for a suite with keys of its own). `run-cases` exits 2 before any request,
  by the same exact list as `validate-cases` (3 for the adapter blocks its
  pre-flight already checked). Move such a key into the case's
  `notes:`, which takes any value, or, in the adapter, into a YAML comment.
  `--resume` of a run already started warns and finishes. This changes no
  verdict of a run that starts.
  - **A sealed holdout** whose case holds such a key takes no new look until
    the key is gone, and a sealed case is never edited by hand: before its
    first look `evalup prelook-fix` can delete a key inside `expect`; any
    other needs an unseal and a reseal. Earlier runs stand: nothing read it.

### Changed

- **An adapter with a `never-live` tool and no `environment.kind` is refused
  at pre-flight** (exit 3, before anything is sent; `run-cases`, `--dry-run`,
  `--probe` and `converse`). The protection used to be off without a word.
  Write `seeded-staging`, `mocked` or `live-readonly`; when unknown,
  `live-readonly` (#302).
- **More cases are skipped under `environment.kind: live-*`:** a never-live
  tool named only as an `expect.args` key or in `authz.forbidden_tools`, in a
  single-turn case or any conversation turn, now counts as named. Those cases
  were sent to the live app before (#302). If `validate-cases --adapter`
  reports `never_live_will_skip` on a case your baseline scored, make a new
  regression run and re-pin it.
- **A traced run waits longer by default** (#304): `quiescence_ms` is 6000 when
  the adapter sets none (it was 3000), above the 5 s an OTel SDK's batch
  exporter holds a span. That is 3 s more per single-turn case, whatever `k`,
  and per conversation turn; `traces.source: response` still waits for
  nothing. A value in your `adapter.yaml` stands (0 still means the default):
  discover used to write 3000, so raise it if any exporter batches.

### Added

- **A trace read before its store was seen quiet is flagged** (#304):
  `trace.unsettled` in `verdict.json`, `summary.unsettled_traces`, and a line
  in `gate`. It happens when the wait reaches `max_wait_s`: something keeps writing to
  the store, the trace lands late, or `max_wait_s` is not above
  `quiescence_ms`. The verdict does
  not change.

### Fixed

- **Skipped cases are said.** `validate-cases --adapter` warns about each case
  the never-live rule will skip (`never_live_will_skip`; sealed cases as a
  count) and about an `environment.kind` it does not know, and an open gate's
  first line counts the skipped cases. The gate's rule is unchanged. The docs
  now say that this protection reads the cases' labels and does not block the
  app's own calls (#302).
- **A forbidden tool call no longer passes because its trace could not be
  read** (#299). `traces.mapping_shim` was documented but never run, so spans
  of another convention read as "no tool called". A declared one is now
  refused at pre-flight (exit 3; `validate-cases --adapter` reports
  `mapping_shim_not_built`), and `normalize-trace` returns `incomplete` for a
  trace with no `gen_ai.operation.name` on any span, which makes the case
  `infra_incomplete`. The scorers refuse an incomplete trajectory (exit 2)
  when called directly, `gate` prints why the trace was not read, and
  `score-cost` counts such a case as having no trace instead of pricing it at
  $0. An app that answers some requests without a model
  call should still emit an `invoke_agent` span for them.
- **A late trace is waited for at `k = 1` and on a conversation's turns** (#304), up to
  `max_wait_s` as at `k > 1`, where it was given up on after the quiet window.
  A trace that never comes now costs `max_wait_s`.
- **The docs no longer promise that a short quiet window is "never a wrong
  verdict"** (#304): a span that lands after the read is missed, so a
  forbidden call in it passes. No window rules that out.
- **A misspelled key no longer drops its check in silence** (#295).
  `must_contian:`, `gatting:` or `timeout_sec:` was ignored, so a wrong
  answer could pass. `validate-cases` now reports every key evalup does not
  know, in a case, its `expect` blocks and the adapter, as an ERROR
  (`unknown_key`) with the nearest known name (a sealed case's key is not
  quoted), and `run-cases` refuses it (above). The CI template and the README's script now pass `--adapter` to
  `validate-cases`; a workflow copied earlier needs that flag added to catch
  a misspelled adapter key.
- **A run that is killed and resumed keeps its scorer errors** (#298). The
  resumed run forgot those of the cases it adopted, so it could end with
  `scorer_errors: 0`, exit 0 and an open gate where the same run
  uninterrupted exits 7 and closes it. `run-cases --verify`, and so the gate,
  now also fails a run whose summary has fewer scorer errors than its
  directory records, which a run resumed by an earlier release can be: re-run
  it.
- **`run-cases --verify` fails a run cut off with cases left to finish**
  (#298): it compares the finished cases with the manifest's list. A run stopped by a canary or
  the infra limit still verifies.
- **`run-cases --verify` reports a malformed `results.json`** (#298), such as
  `[]` or a `summary` that is not an object, as an incomplete run (exit 6). It
  crashed with an internal error and exit 1.
- **`run-cases --verify` compares each case row's `layers` in `results.json`
  with its `verdict.json`** (#344), and so does the gate. Only `verdict` was
  compared, so a row whose `layers` was damaged or edited by hand could make
  `gate --baseline` excuse a failure on a new layer (at `k = 1`). The runner
  writes the field correctly, so a run nobody edited still verifies. A
  `verdict.json` whose own top-level `layers` is malformed is reported too
  (exit 6); the layers of its `repeats` are not checked.
- **`score-cost --baseline` reports wider median intervals** (#312). The
  interval for the median cost and latency difference
  (`median_delta_ci`) left out one order statistic at each end, so it
  covered less than the `coverage` printed beside it: 78% where it said 97%
  at 6 pairs, 88% where it said 96% at 20. It is now the interval that
  coverage belongs to; `coverage` itself is unchanged. Rerun `score-cost` on
  a pair whose old interval you relied on: one that left out zero may now
  include it. No gate and no verdict reads it, so `scoring_version` does not
  move for it.

### Security

- **evalup asks before it acts on a project's `adapter.yaml`.** The adapter
  says which command evalup starts or which URLs it calls, and which of your
  environment variables go along, and a cloned project can bring its own.
  Nothing is run or sent now until you approve that on your machine, once per
  project and again when the command, URLs or variables change. In Claude Code
  that is one prompt, whose command shows what you approve; in a terminal,
  `bin/evalup-trust <state>/adapter.yaml`. It comes before any `${ENV_VAR}`
  in the adapter is read, so a dry run of such an adapter asks too, and
  before a `--resume` clears anything. **CI and headless runs need
  `EVALUP_TRUST_ADAPTER=1`** in their environment, only for a repository you
  trust: the CI template now sets it, and a workflow copied from an earlier
  release must add it when it moves to this one, or `run-cases` stops with
  exit 3. A plan is also refused when it names another directory's scripts, a
  `health_check.path` must start with `/`, and the README's Permissions
  section no longer says that sending a request to your app asks.
- **`make-plan` asks git nothing before the adapter is approved.** It ran
  `git status` in `app.repo`, and git runs commands that a repository's own
  config names, so a cloned project could run one through a repository carried
  among its files. Unapproved, the plan records no commit and says so; such an
  embedded repository is never asked. Git you run yourself, or that Claude
  Code runs, is outside evalup: open an unpacked archive's `.git` with care.
- **`candidate revert` and `diff` act only on a record this machine made.**
  They trusted `candidates/<id>/before.json`, which a project can ship with
  its own snapshots, and wrote what it said. A candidate begun before this
  release is refused, with where its originals are, so finish or revert it
  before upgrading. No candidate touches `.git` or takes your home directory
  as its app.
- **A redirect to another host is no longer followed.** A request, with the
  credentials your adapter puts on it, now goes only to the scheme, host and
  port it was addressed to. A redirect anywhere else, `http` to `https`
  included, is reported as the 3xx it is, for app calls, the health check and
  the trace backend. If your app lives at the redirect's target, put that URL
  in `invocation.base_url`. Redirects within the app are followed as before,
  and `response.json` now lists them under `redirects`. No scoring change.
- **A secret written into `adapter.yaml` is refused.** The file is meant to be
  committed, so a credential belongs there as a `${ENV_VAR}` reference or a
  variable's name. A literal one (under `invocation.auth`, in a header, in
  `request_body`, after an option such as `--api-key` in `exec.argv`, or
  anywhere if it is shaped like a known provider's key) now stops
  `convert-suite`, `validate-cases --adapter`, the probe and a run before
  anything is copied or sent. It cannot recognise every secret. The message names the
  field and never repeats the value. If yours is refused, export the value as
  a variable, reference it, and rotate the key if the file was ever pushed.
- **A command writes only where evalup keeps things.** A path given to `-o`,
  `--out`, `--write`, `--split-dir` or `--session` must be under the state
  location's `work/`, `reports/`, `simulations/` or `judge/`, in the temp
  directory, or a new `.json`, `.jsonl`, `.html` or `.yaml` file below the
  current directory; a symlink is refused, there or in place of a folder or
  file inside a state location or a run that evalup is about to write, or as
  the state location, run or conversation itself. To keep
  the state elsewhere, use `state_location`, not a link. `write-artifact` writes only
  `findings.md` and Markdown under `reports/`, in a real state location;
  `pin-baseline` refuses a linked `reports/` or pointer; and a name in a
  judge pass's `plan.json` or a simulation's transcript cannot lead a file
  out of the run. For
  any other place, leave `-o` out and redirect stdout. A script that wrote
  `-o converted.json` in its working directory still works on a fresh
  checkout, but not over the file from last time: write to
  `<state>/work/converted.json`, as the README's CI script now does.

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

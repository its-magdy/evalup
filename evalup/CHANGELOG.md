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
[0.2.0]: https://github.com/its-magdy/evalup/releases/tag/v0.2.0
[0.1.0]: https://github.com/its-magdy/evalup/releases/tag/v0.1.0

## [Unreleased]

### Added

- **`traces.source: jaeger` (#39).** The runner reads each case's trace
  from a Jaeger query service by the trace id the response declared:
  `GET <location>/api/v3/traces/<id>`, OTLP/JSON, so `normalize_trace.py`
  reads it as it reads a file (`scripts/_jaeger.py`, stdlib). No search,
  no time window. `location` is the query URL; the quiescence wait
  re-reads every awaited trace until each has spans and none changes. A
  query error (an unreachable or non-HTTP port, a reply cut short, a
  malformed body) is exit 3 at pre-flight and `infra_incomplete` on a case,
  never a traceback. A `${REF}` in `location` is resolved for the reads
  only; the manifest and messages keep it as declared.
  `tempo` and `clickhouse` stay reserved (exit 3). On a TypeScript streaming
  tool agent exporting OTel through a collector to a file and to Jaeger v2,
  a live k = 3 run with `jaeger` scored the trace layers as `otlp-file`
  did, and every repeat's trace (18 live, 36 fake-model) normalized from
  both stores was identical.
  Under `jaeger` the probe also reads the probed call's trace (waited for
  up to `max_wait_s`) and shows its span names and attribute keys under
  `traces.trace`, which discover's step 4 reads; a miss is reported there,
  never as a problem. `SCORING_VERSION` unchanged: a new way to reach the
  same spans.

- **A simulated user writes conversations; a replay gates them (#33,
  phase 2a).** `generate --simulate N` drives N scenarios
  (`<state>/simulations/<id>.yaml`) against the live app: `evalup
  converse` sends each turn, and a new read-only `simulated-user` agent
  (`tools: Read`) reads the app's answer from a file and returns the
  user's next line as one JSON line. A transcript is never scored. `evalup
  sim-replay` drafts a scripted case from it, runs it k = 3, and checks
  that it reproduces; a human reviews and accepts it, and only then does it
  run as an ordinary conversation. The validator refuses an accepted replay
  without a reproduce check bound to it (`replay_unchecked`) and a replay
  in the holdout or a canary (`replay_sealed`). `convert-suite
  --scenario-file` and `--replay-file` convert one such file each.
  `simulate` stays a reserved case key.
  `sim-replay plan` warns, never refuses, when a `must_contain` the review
  wrote matched a phrase of the app's own reply at that turn of the
  transcript (`app_wording`: "which <name>" fails an app that answers
  without asking), digits inside a longer token (`digits_in_token`:
  "35" inside "…035"), or nothing at a checkpoint (`not_in_reply`),
  and when the turn ended on an approval interrupt with no text
  (`approval_interrupt`: a replay through it is unscored) (#188, #186).
  A final entry the reply misses is listed apart
  (`final_on_recorded_reply`), since a failure replay misses there by
  design. It finds the transcript by its sha256 under `simulations/runs`
  (or `--dir`), says `wording_check: done`, `partial` or `skipped` with
  the reason, and writes it all to `wording.json` beside the plan, in no
  hash; `check` carries it into `check.json` for the human who accepts.
  `convert-suite <state>` converts a state that has a `simulations/`
  folder and no case file, with no cases (it still refuses one with
  neither), and `plan` reads that document, so a reproduce run on a
  first session keeps the profile's scoring fields (`oos_handling`,
  `record_id_pattern`), which the adapter-and-profile-only workaround
  dropped (#192). `plan` now converts the whole state, so a broken case
  file under `datasets/` stops it as it stops a run (`--converted`
  still skips the conversion). `SCORING_VERSION` unchanged: no verdict
  moves.

- **An earliest safe start (#168).** Pacing is per process, so under
  `invocation.rate_limit` the dry run names `earliest_start.not_before`
  (a `--not-before` value) one gap after the newest finished run beside
  `--out`, from its `run.log`; an unfinished one names no time
  (`unfinished`). The probe's report names the start its own calls leave.
  Nothing is said without a budget or a recorded recent call.
  `--not-before` takes up to 5 s past its 24 h limit, so the time printed
  under a day-long window is accepted.
  `SCORING_VERSION` unchanged: no verdict moves.

### Changed

- **`convert-suite` withholds the YAML parser's text for a case file**
  (and `datasets/dataset.yaml`): the error names the file, the line and
  the column, and whether it is a duplicate key, as `--templates` does. A
  case can be sealed, and the parser's message quotes its line; a file
  that does not parse cannot be told apart by its split. The adapter's
  and the profile's errors keep the full text.

- **One trace wait per case at k > 1 (#17).** A single-turn case sends
  its k repeats back to back, waits for the trace store once, then scores
  each repeat on its own trace id, as before. It used to wait after every
  repeat. The one wait ends when the store is quiet with every repeat's
  trace in it, or at `max_wait_s`, so a batch flushed later than
  `quiescence_ms` still lands; a lost trace now holds its case for
  `max_wait_s`, and a repeat whose call failed is not waited for. The
  store is read once at that point and every repeat is collected from that
  read. Conversations are unchanged: a turn's verdict decides whether the
  next turn is sent. The dry run's `wait_floor_s` counts one window per
  single-turn case. On a TypeScript streaming tool agent exporting OTel
  through a collector, 6 cases at k = 3 took 123.5 s instead of 187.9 s
  live (12 cases with a fake model: 74.6 s, not 232.3 s), every repeat
  verdict identical and no `infra_incomplete`. The repeats now reach the
  app sooner one after another, so a rate-limited app wants
  `invocation.rate_limit`. `SCORING_VERSION` unchanged: no verdict moves.

- **`discover` sets the trace wait from the exporter (#15).** It wrote
  `traces.completeness.quiescence_ms: 3000` for every app. Now spans sent
  at once (a simple span processor, a collector's short batch timeout) get
  500–1000, and a batched exporter gets 3000, or more than its flush delay
  (OTel SDKs default to 5000 ms; `adapters/dotnet.md` covers .NET's). The
  reason goes in findings.md. `traces.source: response` waits for nothing.
  A value too low only adds `infra_incomplete`, never a wrong verdict.
  No runner change.

- **A dry run checks login only as far as reporting it (#168).**
  `run-cases --dry-run` (with or without `--cost-from`) sends nothing, so
  an unset name only the login needs (`auth.token_env`/`cookie_env`, a
  `${ref}` under `invocation.auth` or `invocation.headers`, `exec.env`) is
  listed in the report's `unresolved_login` instead of exit 3. A name the
  body or URL needs still fails it; a real run and `--probe` refuse exactly
  as before.

- **Continuing the simulator is no longer advised for cost (#190).** Live,
  a continued reply used about as many tokens as a fresh launch (~26.9k vs
  ~25.5k): each reply re-reads its whole context. simulate.md now launches
  the simulator fresh each turn (continuing still works), `converse
  estimate` says a continued reply costs what a fresh one does, and the
  proposal's §6 records the measurement. No scoring change.

### Fixed

- **simulated-user: a stop's `goal` reads `done_when`, not the user's satisfaction (#187);** the agent file changed, so the simulator key did and 2a's evidence restarts.
- **`converse`: an approval interrupt with no text is not an app error
  (#186).** An `ag-ui` turn whose run ended on an approval interrupt and
  streamed no text (the app proposed a write and is waiting for the user)
  ended the conversation `app_error` ("no answer text") and flagged it
  `turn_error`. It now ends `approval_interrupt`, with #103's reason ("the
  run ended on an approval interrupt with no text") and a `warning` that a
  replay through that turn leaves its `answer` unscored. It is still a
  transcript (`sim-replay write` drafts it; `status` counts it under
  `approval_interrupts`), and it is never flagged. Non-blank text streamed
  before the interrupt goes on as any answer does; whitespace alone stays
  `app_error`, since the runner scores it. `sim-replay write --through 0`
  is refused, no longer read as absent. Both `turn_error` flags on 2a's
  live run were this. Nothing is scored, so `SCORING_VERSION` is unchanged.
- **Pre-flight's trace join waits for the health check's trace.** It
  checked the store the instant the response came back, but an exporter
  sends after the response, so every app whose spans go through an SDK
  exporter or a collector exited 3 ("did not arrive"). It now polls up to
  `traces.completeness.max_wait_s`. Found on the first live run with a trace
  store (a TypeScript streaming tool agent, OTel → collector → file).
  `SCORING_VERSION` unchanged: no verdict moves.
- `wait-run` on a `--not-before` run could exit 2 ("not a run directory
  run_cases.py has started") over a run that had finished. Past its wait, a
  one-case run starts and exits in about one `ps` call, so the first probe
  saw no `manifest.yaml` or `results.json`, `ps` then saw no runner, and
  the exit 2 went out without the files being read again. It now reads them
  again before it calls the run bad input, as it already did for a running
  one. This was the flaky `TestNotBefore` runner test.
- **An adapter with a misspelt `traces.source` now exits 3 (#181).** The
  runner refused only `jaeger`/`tempo`/`clickhouse`; any other unknown value
  (`otlp`, `viewonly`) was run as `otlp-file`, or trace-less when no
  correlation or convention applied. Now the run and the probe
  refuse it at pre-flight, naming `otlp-file | response | view-only | none`.
  An adapter that ran with such a typo before must fix it. Intake only: the
  scoring version is unchanged.
- **A reproduce check bound to the old replay hash is named (#189).** A
  check line or plan record made before `REPLAY_HASHED` read as a bare
  `replay_unchecked`, or "the draft changed". When its hash is the old
  binding's and the draft is unchanged, the validator and `sim-replay
  check` now say so and print the current hash to put in its place
  (simulate.md §3). Still `replay_unchecked` until migrated: messages only,
  `SCORING_VERSION` unchanged.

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

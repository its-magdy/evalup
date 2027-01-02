# evalup

This repo builds **evalup** — a Claude Code plugin that evaluates and improves
any LLM chat/agent application: discover the app's architecture, generate eval
datasets, run layered scoring, analyze failures, optimize prompts with
statistical keep/revert gates.

Kept short on purpose: this file loads into every session. Depth goes in the
documents named below, not here.

## Layout

- **`evalup/`** — the plugin (v0.6.0). 7 skills (`start`, `discover`,
  `generate`, `run`, `analyze`, `optimize`, `help`), 4 agents (`judge`,
  `simulated-user`, `test-generator`, `trace-analyzer`), 35 TypeScript CLIs
  on Bun ≥ 1.4.3 in `scripts/` (each an `evalup <name>` subcommand through
  `bin/evalup` → `scripts/evalup.ts`; `_*.ts` are shared modules; no
  Python runs since `invocation.mode: function` was removed for 0.5.0), a
  SessionStart hook (`hooks/check-bun.sh`), PreToolUse hooks that ask before
  `bin/evalup-trust` (`hooks/ask-trust.sh`) and before any command of the
  `test-generator` agent but its two (`hooks/ask-generator.sh`), specs in `docs/`, the worked example in `examples/quickstart/`,
  five `claude plugin eval` cases in `evals/`, the `bun:test` suite in
  `tests-ts/`. The dev tools' `package.json`, `bun.lock` and `bunfig.toml`
  sit at the repo root, outside the plugin, so a user's install gets no
  `node_modules` (#276). The only Python left is dev-only: the golden
  generators (`tests-ts/golden-gen/`, CPython 3.11). faultdesk (`examples/faultdesk/`, #33 2b's
  fixture) and the evals' demo app became TypeScript on 2026-12-20.
- **`EVAL-DESIGN-RECOMMENDATION.md`** + **`research/`** — why the plugin works
  the way it does. Authoritative for *direction*, not for current state.
- **`.github/workflows/ci.yml`** — on pushes to `main`, PRs and weekly.
  Jobs `lint` (ruff, pinned), `cli-help`, `ci-template`, `ts` (tsc, oxlint,
  `bun test --parallel` on the Bun pin and 1.4.3 floor on Linux and the pin
  on macOS, then `check-test-files.sh`: every test file listed ran),
  gathered by `ci-ok`; `bun-latest` (weekly, not gating). Actions SHA-pinned
  (the repo requires it), Dependabot bumps them monthly, Linux jobs on
  `ubuntu-24.04` (pinned alike; the 3.9 build 26.04 lacked mattered only to
  the `worker` job, gone with function mode in 0.5.0). actionlint passes
  since then: the `parallel:` step it could not parse (rhysd/actionlint#693)
  was the worker job's. **Never
  report CI as green without reading the run** (`gh run list`).

## Working on the plugin

**Read `evalup/CONTRIBUTING.md` before changing anything under `evalup/`.** It
has the checks and the rules that look arbitrary until you break one. The
short version:

```sh
cd evalup
bun install --frozen-lockfile && bun run typecheck && bun run lint:ts
bun run test                                             # tests-ts/, --parallel: the conclusive run
uv run --group dev ruff check --config ruff.toml .       # pinned ruff; --config is required
```

## State

- **Remote:** `https://github.com/its-magdy/evalup.git` (public; HTTPS via
  `gh`, because the SSH key is another account). Changes land as PRs,
  fast-forwarded onto `main`.
- **Repo settings** (2026-10-09): ruleset `main-guard` blocks deleting or
  force-pushing `main` — **a history rewrite like the two below needs it
  disabled first** — and requires the `ci-ok` check, so a commit reaches
  `main` only after CI passed on it in a PR: open the PR, wait for `ci-ok` on
  its head (rebased onto `main`), then fast-forward. A `workflow_dispatch`
  run's checks do not count. `ci-ok` gathers the other jobs; a new job goes in its
  `needs`, never into the ruleset. Also on: private vulnerability reporting
  (`.github/SECURITY.md`), secret scanning with push protection, Dependabot
  alerts and security updates, CodeQL default setup (Python, JS/TS, Actions),
  required SHA pinning, immutable releases, delete-branch-on-merge. Secret
  scanning's generic patterns and validity checks need a paid plan; a
  personal account's PATCH is accepted and ignored. Community files
  (code of conduct, bug-report form, PR template) are in `.github/`.
- **`main`** holds everything: through the 2026-09-30 refactor review, code
  review and canary work, the 2026-10-09 CI and repo-settings PRs (#1, #3,
  #4, #5), and multi-turn Phase 1 (#2, squash-merged 2026-11-19 as
  `796c8d3`) built per `evalup/docs/multi-turn.md`. First pushed 2026-09-30.
  Multi-turn was merged before any live run; it was proven live on
  2026-11-27, client-sent history (#165) on the #27 app. Decided 2026-10-06 (after a second opinion): a
  checkpoint can veto a conversation but never certify it — a union `pass`
  needs a graded `pass` on the final turn (`run_cases.finalTurnCertifies`).
  Since then (roadmap #32, PRs #44–#93): the keep rule and schema versions
  (#36–#38), the run-time judge, provisional only (#23), business rules
  (#25, #26), reach — `traces.source: response`, SSE, `invocation.mode:
  exec` (#39; first run live 2026-12-20, on a sandbox app), pacing (#76, #30), the **v0.1.0 tag**
  (#40), `bin/evalup` (#41), two stages (#42), the prose budget (#92).
  #96: `convert_suite` re-runs under uv without PyYAML (#95 stays open).
  On 2026-11-22, fixes for the #27 re-proof's issues (#97–#112):
  - #113: criteria rubrics on a first session, rule confirmation in the
    label review, the dirty-tree check ignores evalup's state (#97, #101, #102).
  - #114: a delegate's relayed answer neither confirms a rule nor accepts a
    case (#100).
  - #115: holdout share of the whole suite, a power check before the noise
    pair, `clusters.json` (#98, #110, #112).
  - #116: word checks bounded for clitics, the judge pass's skip said, nits
    (#107–#109).
  - #117: app model to the manifest, `--not-before`, unknown
    `--manifest-extra` keys warned, a priced-run estimate (#104, #111,
    part of #105).
  - #118: the cost layer prices AG-UI cache reads/writes from a user table
    (#105, the other half).
  - #119: an approval interrupt with no text is named and warned on (#103).
  - #120: `evalup prelook-fix`, and holdout templates sealed (#99).
  - #121: `evalup write-artifact` for findings.md/report.md from a subagent
    (#106).
  - #122: cross-lane fixes after merging #113–#121; #123: the quickstart
    e2e's estimate keeps the declared app model.
  2026-11-23–25, fixes from the #27 re-run, run 3 and step 8 (#124–#162):
  probe exit 8, cost per repeat, H = 0 power check, seal hygiene, the
  optimize scripts (snapshot/revert, `seal-record`, clusters), judge and
  agent types; then `seal-record archive` (a grown seal gets its 5 looks
  back, #157), a sealed id never on `answer_after_interrupt` (#158), and
  the power check's `headroom_note` (#159).
  2026-11-29: #175 fixed #117's flaky `--not-before` test (a `wait_run.py`
  race); #176 added dry-run auth and an earliest safe start (#168).
  Then #177 (the phase 2 proposal, #33), #179 (discover sets the trace
  wait, #15), #180 (runner dedupe, #18). Later on 2026-11-29: #182
  (`fde00cd`) refuses an unknown `traces.source` at pre-flight (#181);
  #184 (`792446f`) one trace wait per case at k > 1, #17's item 1, and
  pre-flight's join waits for its trace; #185 (`bbf843e`) `traces.source: jaeger` (api_v3, by trace id;
  #39's last option); #183 (`f6ed5ef`) multi-turn phase 2a, `evalup
  converse` + `sim-replay` (#33); #193 (`d88a605`) amends 2b's evidence
  bar: flag precision ≥ 2/3 and recall ≥ 1/2 against ≥ 10 known faults.
  2026-11-30: #194 (`5932756`) docs; #196 (`21395ad`) an old-hash replay
  check named, continuing the simulator saves no tokens (#189, #190); #197
  (`0611858`) a text-less approval interrupt in `converse`, `sim-replay`'s
  wording check, a simulations-only state (#186, #188, #192); #198
  (`ddecb50`) the delegate's decisions on #188/#192; #199 (`49fa708`) the
  simulator's `goal` reads `done_when` (#187; a new simulator key); #200
  (`b7fc38a`) the simulator loop's main-session cost measured (#191); #201
  (`c179f0c`) the loop batched per phase, the token undercount labelled
  (#191); #202 (`e9dbb21`) the converse pacing tests' 3.9 flake fixed;
  #203 (`274ebaf`) `judge-run plan`'s token range labelled an undercount
  (#191); then the **v0.3.0** release commit (#195 decided: no bump, not built).
- **The TypeScript cutover** (2026-12-17, stage 5-B of the port, umbrella
  #220): the CLIs are TypeScript on Bun ≥ 1.4.3 and `scripts/*.py` is gone
  but `_function_worker.py`; `bin/evalup` is POSIX `sh` → `scripts/evalup.ts`;
  the Python tests drove the TS through `tests/_cli.py` until stage 6 moved
  them to `bun:test`; user-visible differences in
  `evalup/docs/python-differences.md`; v0.4.0, `scoring_version` still 1.
  Health on the cutover branch: `bun test` 527 pass, typecheck and oxlint
  clean, the Python suite 1636 pass serially on 3.14, ruff clean, all 31
  CLIs answer `--help` through `bin/evalup` from a hostile directory.
- **Stage 6** (2026-12-18/19, umbrella #255): the 1,652 Python tests moved
  to `bun:test` (the ledger's last count: 0 Python, 1,652 TS, 0 excluded),
  then `tests/`, the parity test and the ledger were deleted. Health on
  lane Z: `bun run test` 2285 pass, 10 runs of 10 green (61–65 s each,
  macOS, 10 cores); serial 2285 pass in 329 s; the same 2285 pass on Linux
  under Python 3.9 as a non-root user; after the reviews' fixes, 2289 pass
  across 76 files, every one listed in `tests-ts/test-files.txt` and checked
  by CI against the files that ran; the worker filter runs 19 tests on
  3.9 and 3.13; typecheck, oxlint and ruff clean; all 31 CLIs answer
  `--help` from a hostile directory.
- **#253** (2026-12-19, PR #270, `1f7ef41`): `prelook-fix --apply` holds
  an exclusive non-blocking `flock(2)` on `datasets/` itself (no lock file)
  from before it reads the ledger and suite until its re-read or restore is
  done; a second apply exits 2 "another prelook-fix is applying to this
  dataset". A dry run and `--list` take no lock; Windows has none, and NFS
  across hosts is not covered. converse's flock helper is now the shared
  `scripts/_flock.ts`. 2309 tests pass after rebasing onto #227.
- **v0.4.1** (2026-12-20, `9c8d003`): an install carries no dev tools
  (#276), install from GitHub in the READMEs (#275), #253, #274; scoring,
  judge and schema versions still 1. #279 (`e586064`) then made messages
  name the `evalup` command, not a source file.
- **Function mode removed** (2026-12-20, branch `m4/remove-function-mode`,
  for 0.5.0, breaking; decided by the owner): `invocation.mode: function`
  and `scripts/_function_worker.py` are gone, so nothing the plugin runs
  starts Python (the dev-only golden generators still sit in `tests-ts/`). An old adapter (`mode: function` or an `entrypoint` key) fails
  pre-flight, exit 3, pointing at exec; `adapters/exec.md` has the Python
  shim and the migration. CI's `worker` job and the 3.9 parse check went
  with it; ruff targets 3.11. Exec's first live run: a sandbox Python app
  on Claude Haiku (`claude -p`) through that shim, 8 cases at k = 3 all
  pass, a planted flaw caught (gate closed), a TypeScript twin 3/3, under
  $0.01. 2295 tests pass across 77 files.
- **Third first-user test, fixes** (2026-12-21, F-313 to F-326; F-327 left
  alone; no scoring change): exec shim guidance (#284); messages that say
  what a number leaves out, in `gate`, `pin-baseline`, `make-plan` and exec
  errors (#285); analyze clusters judged fails and app errors too, a
  never-passed case is checked rather than presumed a bad label, and
  optimize takes only a cluster the owner answered `real`, never by a relay
  (#286); a business rule's `check:` is tried on its `self_test` samples by
  `validate-cases --profile`. A regex check without samples warns, which
  `--strict` makes an error.
- **`scoring_version` 2** (2026-12-21, for 0.5.0, breaking; decided by the
  owner): in exec mode only, a reply with a non-empty top-level `error`, no
  answer (blank text is none) and no declared route is `infra_error` marked
  `crashed`, as a non-zero exit is, so a crash reported as exit 0 cannot pass
  a case. Every baseline needs a new regression run and a re-pin, http apps
  included; a sealed holdout needs a new noise pair. An `error` beside partial
  text or a declared route is still scored as a reply.
- **v0.5.0** (2026-12-22): function mode gone, `scoring_version` 2, the
  first-user fixes (#284–#287), and #288's upgrade path: a seal record is
  never mixed or overwritten across scoring versions, and a refusal states
  what the seal holds and takes, never a recovery plan (six review rounds
  showed why). Declined: `candidate gate` telling the owner of a
  newer-scored candidate to update evalup, which voids the valid pair. 2433
  tests pass across 79 files.
- **v0.5.1** (2026-12-24): guidance only, no script (#290, #291, #292);
  no verdict changes, scoring still 2, judge and schema versions still 1.
  2436 tests pass across 79 files. Roadmap #32 closed the same day; #28 and
  #33 stay open as standalone parked issues.
- **v0.6.0** (2026-12-25): the security release, with `scoring_version` 3
  (decided by the owner: a trace evalup cannot read is `infra_incomplete`,
  #299; a late trace is waited for at `k = 1`, quiet window 6000 ms, #304;
  more never-live cases skipped, #302). Every baseline needs a new regression
  run and a re-pin, a sealed holdout a new noise pair. Also breaking: unknown
  keys are refused (#295). `--verify` reads more (#298, #344). Security:
  nothing is run or sent for an adapter this machine's user has not approved
  (`bin/evalup-trust`; `EVALUP_TRUST_ADAPTER=1` in CI), redirects stay on
  their origin, a literal secret in `adapter.yaml` is refused, commands write
  only where evalup keeps things and never through a symlink, and `candidate
  revert` acts only on a record made here. Judge and schema versions still 1.
  2591 tests pass across 86 files.
- **Health before the cutover** (2026-11-30, the v0.3.0 release commit on `274ebaf`): 1743
  tests pass on 3.14 (serial, 431 s), the 4
  shards pass, ruff clean, all 30 CLIs answer `--help`, `claude plugin
  validate` passes for the plugin (one warning: no icon) and the root
  marketplace. The 3.9 floor: 1666 passed, 77 skipped (all PyYAML)
  without it; 1743 passed `--with pyyaml`, no skips. The converse pacing
  tests' 3.9 timing flake is fixed (#202).
- **What live sessions have shown.** Headless `/evalup:start` reaches a scored
  run on an unseen toy app (4.5 min, 3/3 planted flaws) and on a real ASP.NET
  Core app (3/5 planted flaws); two first-time-user rounds ran on RefApp
  (trace-less, Gemma on Google's free tier). **Known limit, by platform
  design:** a skill's pre-approvals last one turn, so a headless `--resume`
  turn is denied — put the whole request in one prompt (README §Permissions).
  A headless `run` that outlives its turn comes back through `wait_run.ts`.
  The 2026-11-22 re-proof (#27), every step a subagent following the skills,
  on a real TypeScript/Cloudflare app with a streaming tool agent: trace
  layers scored live from the stream; the judge gave provisional verdicts
  only (4/4 agreement with blind labels, one model family, n = 4); one
  optimize loop was refused at P = 0.938 < 0.95 for want of holdout power
  (13 cases; ~27 needed), which led to #110. **2026-11-24, the first kept
  optimize loop on a live app:** the seal grown to 45, candidate c2 kept
  on look 3 of 5 at P = 0.994 (38/45 vs 29/45), its pin 23/28 vs 19/28.
  Caveats: its training run was not positive (P = 0.773; the owner spent
  the look anyway), and the 0.20 gain only just clears the MDE of 0.199.
  Judge checks so far are model-vs-model, one family (7/7 twice; 19/20 on
  2026-11-25, the one miss a conditional offer the judge called a pass;
  the owner ruled it a fail). Decided 2026-11-25: the model labels stand as
  #27's judge check, with no human round; the judge stays provisional
  (calibration needs ≥ 100 pairs). **2026-11-27, conversations live:**
  client-sent history (#165, #166: an `ag-ui` preset, `tools: text-only`
  because the app drops tool parts) ran §8's five conversations: k = 3
  15/15, every turn carried the prior `answer.txt` verbatim (33/33 pairs),
  ~$0.72. **2026-11-29, #33 phase 2a live:** 32 simulated transcripts,
  9 replays reproduced at k = 3, $2.64 with re-checks; the simulator's
  flags were 0 of 5 real and missed the one real error (bar (ii) not met). **2026-11-29:** `tools: carried` live on a copy of that app
  patched to keep tool parts (k = 3 5/5, carried calls and results byte for
  byte 21/21, a text-only control re-called the tool 5/5, $0.88). The
  `openai` preset is proven by stubs only. **#27 closed 2026-11-27**; a keep with a positive training run was
  not reached (the seal would need 69 cases; the owner declined). Friction
  from the run: #167, #168. **2026-12-02, #33 2b's live check PASSED** on
  attempt 4 (`goal-reached` v4, opus stand-ins, an older copy of #27's
  app): precision 20/20, recall 20/28, 0 flags on 16 clean approval cards;
  v4 passed one "different place" fault as a label, and 58 of 62
  conversations were one turn. Attempts 1–3 failed (gate twice, then
  item 3). The entry in `simulations-measured.json` covers both groups,
  each with its own numbers: keyed transcripts, and the 23 that ended on
  an approval interrupt before any simulator reply, matched on the judge
  key alone (#215). **2026-12-07, a5 (the multi-turn follow-up) VOID**
  at its stage-1 gate, twice on one clause: the app never wrote text
  beside an approval card (0 of 3 each time). No judge ran; the entry is
  unchanged. $2.84; live proof $58.23 of $65 (#33 issuecomment-7476354405).
  **2026-12-08, a6 (a5 again, fresh transcripts) MISSED item 3:** 2 flags
  on 17 clean approval cards after a simulator line; precision 22/24,
  recall 22/29, all 56 conversations multi-turn. The entry's keyed
  numbers now license nothing (`bar_met: false`); only the `no_reply`
  block shows flags. $2.80; live proof $61.03 of $65.
- **`claude plugin eval`:** five cases in `evalup/evals/`. The three app-bound
  ones need a Bash-granting sandbox, which this machine refuses (symlinks
  inside `~/.docker`; `DOCKER_CONFIG` does not bypass it); they were proven by
  live `claude -p` sessions instead.
- **Where the evidence is.** The pre-release CHANGELOG had one section per
  wave (four September audits, the field test, two user tests, the refactor
  review) saying what was fixed and why; #42 cut it to a summary, so read
  the long form at the tag (`git show
  v0.1.0:evalup/CHANGELOG.md`). The runner contract's rationale went the
  same way (its history before the #42 trim). The user tests' findings are in
  `~/Documents/Personal/Sandboxes/evalup-usertest/` (42) and
  `evalup-usertest-2/` (66) — **read-only**; each REPORT.md §2 is the ranked
  list. The field-test folder is untouched. `evalup/docs/traces-jaeger.md`
  describes the `jaeger` source as built (#185).
- **Decided — do not re-propose:**
  - An app's own 5xx stays `infra_error`: its body was byte-identical to a
    provider outage's. A same-5xx-every-attempt case is flagged instead
    (`repeated_5xx`, F-165).
  - Declined as freeze-crossing: `--env-file` (F-159), `redact.py` (F-162), a
    probe script (F-103), scorer-side routing notes (F-123/F-140/F-141).
  - The capability matrix keeps the key `answer_quality`; the runner
    translates (`_common.MATRIX_KEY_OF_LAYER`). Renaming it to `answer` would
    break every profile and split `run_history.ts`'s series key.
  - `--verify` recounts from disk with its own code; only the `infra_rate`
    definition is shared (`_common.infraRate`).
  - `gate.ts` does not close on a canary that reached no verdict (infra, or
    a layer `--layer` disabled): that is provider noise, not drift, and a
    canary `fail` already aborts. It prints NOT VERIFIED;
    `--require-canaries` is the opt-in strict form. Not split by gate kind —
    `gate.ts` never reads it, and `--layer` is legal under `regression`.
  - F-166 (`wait_run.py` overran the 600 s cap) was not changed: a reviewer's
    reading, not the tester's, is that the script cannot overrun on its own
    and macOS sleep stops its clock.
  - #99 (2026-11-22): a sealed case gets a pre-look fix only while the look
    ledger is empty (`prelook-fix`), and holdout templates are sealed too.
  - #103: an approval interrupt with no text stays `unscored`; documented
    and warned on (`answer_after_interrupt`), no scoring change.
  - #105: no price table ships; the cost layer prices the cache split only
    from the user's `prices.json`.
  - The out-of-tree state statement appears in the closing summary, never
    before the first write; headless that is the same information.
  - The first two user tests' friction items were worked down in #205
    (F-001 to F-149). Left open: F-030, and one nit of F-115 (a trace-less
    run lists `loops` in `summary.unscorable_layers`; a results field, so
    not a message fix). Deferred: the validator's profile-name check (F-155).
- **Known gaps, stated in the README, not bugs:** conversations are scripted;
  a simulated user only writes them (#33 phase 2a: a replay gates, nothing
  simulated is scored; 2b is report-only behind `--experimental-simulate`, 2c–2d not built); judged verdicts (and
  judged business rules) are provisional and never gate until a live
  calibration (#27); a release check is the regression run and its gate alone,
  so a release has no unseen-case check (#301; the holdout is optimize's).
- **Renamed `agent-eval` → `evalup` on 2026-09-14** (committed 2026-09-20).
  A cursory 2026-09-20 web check found PyPI, npm and the GitHub handle free,
  but **a live French SaaS trades as "EvalUp" (evalup.fr)** and `evalup.com` is
  parked. No trademark register was searched — do INPI/EUIPO/USPTO before any
  branded launch. **Neighbours (2026-11-19):** `hamelsmu/evals-skills` is
  deprecated in favour of **`ai-evals-course/evals-skills`** (9 Claude Code
  skills on eval methodology; still no runner, statistics or optimizer). The
  closest new ones: RELAI **`agent-eval-loop`** (a Claude Code/Codex plugin,
  created 2026-11-11, skills start/discover/eval/improve/loop), AWS
  **`Agent-EvalKit`**, and the official **deepeval** and **promptfoo** Claude
  Code plugins. The sealed holdout, canaries, refusing incomparable diffs and
  optimizing in the app's own source are still evalup's alone (roadmap #32).
- **History was rewritten 2026-09-30** before the first public push: every
  commit is authored as `its-magdy` (GitHub noreply email, set repo-locally),
  the reference app's real name, paths and ports became `RefApp` /
  `/path/to/…`, and `field-test-qa/` was purged. Pre-rewrite state is in
  `../evalup-backup-2026-09-30.bundle` (local only — never push it). An
  earlier **rewrite 2026-09-20** replaced a work author email. Every SHA therefore changed; SHAs quoted in commit messages
  written before that date refer to the pre-rewrite history and will not
  resolve.

## Scope — decided, not forgotten

- **The remediation wave is CLOSED** (2026-09-10) and the worked example
  shipped. Nothing from it is open.
- **Do NOT rewrite the scorers.** Two audits found their design sound —
  statistics verified, multiset trajectory semantics, authz
  honest-degradation. The 2026-09-20 audit fixed defects at their edges
  (strict JSON in, a shared regex watchdog, token-count handling, a URL-scheme
  allowlist) without touching what a number means. Hold that line.
- **No new scoring semantics without evidence from a live app** (decided
  2026-11-19; it replaced the blanket runner/scorer freeze of 2026-09).
  Changes to how evalup reaches an app (transport, intake) are allowed —
  that is what lets the run-time judge (#23) and reach (#39) proceed.
  Multi-turn Phase 1, 2a and 2b (report-only, `--experimental-simulate`)
  are built; 2c–2d and the rest of §9 are not. The roadmap
  (issue #32) is done and closed; #28 and #33 are parked on their own.
- **Out of plan by decision:** RAG/retrieval scoring, and the five "ideas worth
  stealing" from the 2026-08 review. Those are a greenfield wave, not
  remediation. Five reserved case fields wait for a scorer that reads them —
  `CONTRIBUTING.md` names them; do not wire one up without one.

## History lives in git, not at the repo root

The audit, the review, the build plan and the session handoff were deleted
2026-09-20 once their work was closed — as was `field-test-qa/`, a 2026-07-18
QA archive. It was then purged from history (above); only the local bundle
`../evalup-backup-2026-09-30.bundle` still has it. Code comments refer to "the 2026-09
audit" or "the 2026-08 review"; those are the commit history, not files. Don't
recreate them as files. When a doc's job ends, delete it and let the commit
messages carry the reasoning.

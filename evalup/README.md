# evalup

> Point it at an AI feature and, in one session, see which answers are wrong, with evidence you can check, and which prompt to fix.

evalup, a Claude Code plugin, reads your app's code, writes test cases for
it, runs them, and scores each answer in layers — routing, tool use, answer
checks — so a failure points at one prompt or tool description. It works on
anything it can call: a single chat endpoint, a router→executor, a
multi-agent orchestrator.

Claude Code does the judgment work: profiling the app, writing cases,
diagnosing failures, proposing edits. Dependency-free TypeScript CLIs on
Bun do the scoring, so every number is cheap, fast and reproducible, and CI can gate on
it without Claude.

On top of the layered scores: business rules scored by id against their
sources, canaries that abort a drifting run, refused diffs between runs that
cannot be compared, and an optimizer that edits prompts in your app's own
source behind a keep/revert gate on a sealed holdout (one edit kept on a
live app so far, #27). How that sits beside deepeval, promptfoo, RELAI and
evals-skills is in the [repository README](../README.md#neighbours).

---

- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Configuration](#configuration)
- [Usage](#usage)
- [Commands](#commands)
- [What gets measured](#what-gets-measured)
- [Limits](#limits)
- [Running tests](#running-tests)
- [Docs](#docs)
- [Contributing](#contributing)
- [License](#license)

---

## Prerequisites

- **macOS or Linux**, the supported platforms. CI runs the test suite on
  macOS and on Ubuntu. It has no native Windows or WSL job, so neither is
  tested.
- **Git**, which Claude Code uses to fetch the plugin from GitHub.
- **Claude Code.** evalup installs as a Claude Code plugin only: claude.ai
  and Cowork don't install a plugin that ships a `bin/` directory, and the
  skills call the scripts through `bin/evalup`.
- **[Bun](https://bun.sh) 1.4.3 or newer**, as `bun` on `PATH`
  (`curl -fsSL https://bun.sh/install | bash`; `bun upgrade` for an older
  one). Every evalup command runs on it, and nothing else is installed: no
  Python, no PyYAML, no `npm install`. A session that starts without it
  says so once, and `bin/evalup` refuses to start (exit 127) with the same
  message. Node is not supported.
- **An app you can call**: an HTTP endpoint that returns one JSON body or a
  server-sent event stream (AG-UI, or any JSON-frame stream with a declared
  text path: `invocation.response_format: sse`), or a command the runner
  starts per call with the request as JSON on stdin and a JSON reply on
  stdout (`invocation.mode: exec` — a CLI, or a small shim in the app's own
  language, Python included, for an app behind auth or not reachable over
  HTTP). `invocation.mode: function`, a Python `module:callable` imported
  in-process, was removed in 0.5.0; `skills/discover/references/adapters/exec.md`
  has the Python shim that replaces it.
- **Optional:** tool calls the response itself carries — an AG-UI stream's
  tool-call events, or a list in the JSON body (`traces.source: response`,
  no collector needed) — or OpenTelemetry GenAI traces exported to a file
  (`traces.source: otlp-file` — an OTLP collector's file exporter), or read
  from Jaeger's query service by trace id (`traces.source: jaeger`). A Tempo
  backend alone is not read: put a collector with a file exporter in front
  of it (the fan-out recipe is in `docs/traces-jaeger.md`).
  `/evalup:discover` records what you declared — it installs nothing.
  Without traces, answer checks still score on the reply's text, and
  routing does when the reply names the route
  (`invocation.route_from_response` or `route_from_status`); a forbidden
  record id in the reply still fails a case. The tool-use, trajectory and
  cost layers, and the rest of authorization, need them.

No existing tests and no judge API key are needed. Judging and judge
calibration use Claude Code subagents. After a run, a case that pins a rubric
is judged in the same turn and shown as **provisional**, with quoted
evidence; no judged verdict reaches a pass rate, the gate or the optimizer
(`docs/judge-run.md`). CI can gate without Claude: it gates on the scripted
layers only.

**An app behind an internal certificate authority.** If your app's HTTPS
certificate is signed by a company CA, point `NODE_EXTRA_CA_CERTS` at that
CA's PEM file (`export NODE_EXTRA_CA_CERTS=/path/to/company-ca.pem`).
`SSL_CERT_FILE` and `SSL_CERT_DIR` work too, and on Linux a CA installed in
the system store is trusted as it is. On macOS, set the variable for a CA
that is only in the keychain or only in `/etc/ssl/cert.pem`: from 0.4.0
evalup runs on Bun, which is not known to read either.

Up to 0.3.0 evalup ran on Python 3.9+. 0.4.0 is the same harness in
TypeScript, checked against the Python it replaced: same files, same
hashes, same verdicts and exit codes. Since 0.5.0 nothing it runs is
Python. 0.6.0 moves `scoring_version` to 3 (a trace evalup cannot read no
longer passes a case, and more never-live cases are skipped), and the release
after it to 4 (a forbidden record id is found in more written forms, and in an
answer with no trace; a trace whose tool calls are all in another convention no longer passes a case, and
how a reply is read and how answers, amounts and arguments are compared
changed), so a
baseline from an earlier release no longer compares, whatever the app: run `regression` again and pin it with
`evalup pin-baseline`. What a user can see differ from the Python is listed in
`docs/python-differences.md`.

---

## Installation

The latest release is **v0.6.0**. This repository is its own plugin
marketplace, so Claude Code installs it straight from GitHub. Leave out
`#v0.6.0` (or `--branch v0.6.0` below) to track `main` instead.

**Install from GitHub**, so every session has it:

```bash
claude plugin marketplace add its-magdy/evalup#v0.6.0
claude plugin install evalup@evalup
```

In a session, the same steps are `/plugin marketplace add
its-magdy/evalup#v0.6.0` and `/plugin install evalup@evalup`; then start a
new session or run `/reload-plugins`, and type `/evalup:start
path/to/your/app`. A marketplace named `evalup` you added before (from a
clone, or another ref) must be removed first: `claude plugin marketplace
remove evalup`, which also uninstalls the plugin.

A clone is only needed for the demo below, `--plugin-dir`, or working on
the plugin; a CI job fetches the plugin itself (`ci/github-actions.yml`).

**Or load a clone for one session:**

```bash
git clone --branch v0.6.0 https://github.com/its-magdy/evalup.git evalup-repo
claude --plugin-dir ./evalup-repo/evalup
```

**Or install a clone through its marketplace:**

```bash
claude plugin marketplace add ./evalup-repo
claude plugin install evalup@evalup
```

Check a clone without starting a session:

```bash
evalup-repo/evalup/bin/evalup stats --version
evalup-repo/evalup/bin/evalup convert-suite --self-check
```

The second line prints `{"ok": true, ...}` and the Bun it runs on. Without
Bun 1.4.3 or newer on `PATH`, both say so and exit 127.

---

## Configuration

### Where state lives

The plugin holds methodology only. Everything about your app is written to
`your-app/.evalup/` as plain YAML, Markdown and JSON, to be versioned with the
app:

```
your-app/.evalup/
├── adapter.yaml          # how to call your app
├── profile.yaml          # what discover learned about it, business rules included
├── findings.md           # design findings, docs-vs-code contradictions among them
├── quotes.local.md       # only for rules from outside sources; git-ignored
├── datasets/             # test cases
└── reports/
    ├── baseline.json     # points at the pinned baseline run
    └── <run-id>/         # manifest, per-case raw material, results.json;
                          # report.md from /evalup:run
```

**What is versioned, and who commits it.** evalup never commits anything;
you do. Everything above is meant to be versioned with the app except
`work/` (derived files; each `evalup run` has its own in `work/<run-id>/`) and
`quotes.local.md`. With `data.may_contain_pii: true` in `adapter.yaml`, evalup also git-ignores what
can hold your app's raw answers: a run's `cases/`, `judge/`, `simulations/` and
`run.log`, review pages (`*.html`), `simulations/runs/`, `simulations/checks/`
and `work/`. It adds the missing lines to the `.gitignore` files in the state
location, above yours, so a `!` line of yours still wins. A file git already
tracks stays tracked: `git rm --cached` it. What you put outside the
state location (a page written with `-o`, a redirect) is yours to ignore.
The versioned part
includes the business rules in `profile.yaml`, each with its source, date
and status (`inferred` until a human confirms it): a fresh clone or a CI
job that runs the validator (below) then refuses the same unconfirmed
rules you do, and confirming a rule is a reviewable diff. A rule read from outside the repo (a wiki, a shared
drive, an MCP server, read only with your yes) keeps its distilled text,
source, date and status in `profile.yaml`; its verbatim quote goes to
`quotes.local.md`, which discover adds to `.evalup/.gitignore` before
writing it, unless you ask for the quote to be versioned too. To keep all
of it out of the app's repo, point `state_location` outside it;
`/evalup:start` finds it again on the machine where you approved its adapter,
if `app.repo` names the app (`evalup find-state <app>` prints the path), and
otherwise takes that path in place of the app's.

**Where a command may write.** A path you name (`-o`, `--out`, `--write`,
`--split-dir`, `--session`) must be a `.json`, `.jsonl`, `.html` or
`.yaml` file, or for an option that takes one a directory, under the state
location's `work/`, `reports/`, `simulations/` or `judge/`, a new one below the
current directory, or in the temp directory. A
symlink, a dot-directory or an existing file elsewhere is refused; in the temp
directory any file goes, and is replaced. To put a
report anywhere else, leave the option out and redirect stdout. The state
location itself can be anywhere but your home directory or a parent of it.

### Permissions

The skills pre-approve two things: running the plugin's own scripts
(`evalup *`, a command the plugin puts on Claude Code's PATH), and `start`/`help` loading the skill they route
to. That includes `evalup run` and `evalup run-cases`, which call your app, so a
request to an app you approved does not ask again. What still asks: writing `.evalup/`,
editing a prompt, and approving an adapter.

**Approving an adapter.** `adapter.yaml` decides which command evalup starts
or which URLs it calls, which environment variables go along, whether
`never-live` tools are protected, whether attack cases are sent
(`environment.safe_to_attack`) and whether a judge may read production answers
(`data.judge_may_see_production_data`). A cloned
project can bring its own, so evalup runs or sends nothing until you approve
that on this machine, once per project, and again whenever the command, the
URLs, the variables, `environment.kind`, the list of `never-live` tools or
either of those two settings changes. The text you approve always names that
kind and those tools, or says there are none, and says what each setting
allows; a `${VAR}` in it is shown as written, not looked up. To
approve:

- In Claude Code, Claude runs `evalup-trust <adapter.yaml> '<what it does>'`
  and you answer the prompt. The text in the command is what evalup will run
  or call; evalup refuses it if it is not what the adapter does. The skills'
  `evalup *` rule does not match `evalup-trust`, and a hook in the plugin tells
  Claude Code to ask for it in the modes that decide on their own. Answer
  "Yes", not "don't ask again": Claude Code does not document whether a hook
  can still ask once a rule of yours allows the command. To be certain, add
  `"ask": ["Bash(evalup-trust *)"]` to your settings' permissions.
- In a terminal, `<plugin root>/bin/evalup-trust <state>/adapter.yaml` shows
  it and asks. `--list` prints what you approved, `--revoke` forgets it.
- In CI, or headless, nobody can answer: set `EVALUP_TRUST_ADAPTER=1` in the
  environment, only for a repository you trust. The CI template sets it.

Approvals are in `~/.config/evalup/trusted-adapters.json` (or under
`$XDG_CONFIG_HOME`), never in the project. One covers the command line, not
the files the command runs: those are the project's own code, as they are when
you start the app yourself. An approval, or `EVALUP_TRUST_ADAPTER=1`, also
lets `make-plan` run `git status` in the adapter's `app.repo`, and git runs
commands that a repository's own `.git/config` names. The text does not show
this, so approve only a project whose `.git` you trust: a `git clone` makes
its own config, an unpacked archive may bring one.

- `evalup` is on PATH only where Claude Code puts the plugin's `bin/`
  there; a subagent's shell or a `--plugin-dir` session has been seen
  without it. On `evalup: command not found`, the same command is
  `<plugin root>/bin/evalup <name> …`, which `Bash(evalup *)` does not
  pre-approve: allow it, or answer its prompt.
- A pre-approval lasts until your next message. After you answer a question,
  the next script run may prompt once; "Yes, and don't ask again" settles it
  for the project.
- **Headless (`claude -p`, CI) with no permission host, or with
  `--permission-prompts none`: an unanswered prompt is a denial.** Allow what
  the run needs up front, or use the [scripts directly](#without-claude-ci).
  The recipe for a first session on a reachable app:

  ```bash
  EVALUP_TRUST_ADAPTER=1 \
  claude -p "/evalup:start ./my-app — no transcripts, don't ask, run the first session" \
    --plugin-dir ./evalup-repo/evalup \
    --permission-mode acceptEdits --permission-prompts none \
    --allowedTools 'Bash(git -C *)'
  ```

  `EVALUP_TRUST_ADAPTER=1` stands in for the approval above.
  `acceptEdits` covers the files the skills write under the app.
  `--permission-prompts none` denies anything that would still prompt and
  tells Claude not to retry it. `Bash(git -C *)` is the one shell command a
  skill mandates that the always-allowed read-only set does not cover
  (`discover`'s `git -C <app> status --porcelain`). No `curl` rule is
  needed: discover checks your app with `evalup run-cases --probe`, a
  pre-approved script that reads `cookie_env`/`token_env` itself. A `curl`
  naming `$APP_TEST_COOKIE` would be denied anyway — Claude Code refuses a
  command whose variables it cannot check, allow rule or not. Export every
  env var your adapter references (its `${…}` refs, `cookie_env`,
  `token_env`) before you start; discover's summary lists them for next
  time. The same rule in the app's `.claude/settings.json`, for a
  project that runs this often:

  ```json
  { "permissions": { "allow": ["Bash(git -C *)"] } }
  ```

- **From a subagent:** it can load `/evalup:*` skills only when its
  `tools:` list includes `Skill` or it has no `tools:` line at all.
  `optimize` never loads from a subagent (`disable-model-invocation`).
- **Headless: put the whole request in one prompt.** Pre-approvals belong to
  the turn that invoked the skill, so a `--resume` turn starts without them.
- **Run the recipe from a terminal or a CI job.** A Claude Code session in
  auto mode may refuse to spawn a nested `claude -p`; the classifier's reasons
  are not documented, so no allow rule is offered here — use a shell.
- Three facts about Bash rules that decide whether a headless run finishes
  (Claude Code's permission docs, checked 2026-09-25): a rule must match
  **every part** of a compound command, so `cd my-app && git status` prompts
  even with `Bash(git *)` allowed; `git -C <dir>` is not in the read-only set
  that never prompts; and `Grep`/`ls`/`cat` of the plugin directory prompt,
  because it is not a working directory — the skills `Read` it instead.

When a call the step needs is denied, the skills stop and say so rather than
work around it; a denied optional read (a shell `grep` they can do without)
does not end the session.

---

## Usage

### See a run in 30 seconds (no app, no Claude)

From the plugin directory of a clone (above):

```bash
bun examples/quickstart/demo.ts                # a passing run
bun examples/quickstart/demo.ts --break        # a failing run and a closed gate
bun examples/quickstart/demo.ts --keep         # keep the run dir and its HTML review page
```

It starts a two-domain demo app on a local port and runs six cases through the
real runner and scorers. `--break` prints:

```
  c-2d7c6a11  fail       <- failed: answer
  c-3a5e47d9  pass
  ...
routing: accuracy 1.0, macro-F1 1.0

smoke-20260924T114421Z: FAIL
  6 cases: 5 pass, 1 fail (1 gating), 0 unscored, 0 skipped
  infra 0.0%, crash 0.0%, scorer errors 0
  NOT scored this run: authz, cost_latency, loops, multi_turn, tool_selection, trajectory
  judged layers: unjudged (mode: smoke)
  gate closed: 1 gating failure(s): c-2d7c6a11 (answer)
```

`examples/quickstart/README.md` walks through every file the run writes.

### First session on your app

```
> /evalup:start path/to/your/app
```

The first session ends in a scored run, not a to-do list. It:

1. reads your code and states what it can and cannot measure on the app as it stands
2. shows the top design findings — often worth more than the eval
3. writes about a dozen test cases
4. runs all of them and shows what failed and where

Those cases are unreviewed and gate nothing yet, so a failure can be a
wrong label; the session offers a short label review before any case gates.

It does not interview you or ask you to change your source first. Every later
step — tracing, a fuller suite with a sealed holdout, judge calibration, the
optimizer — is one you ask for. `/evalup:start` always says what is unlocked,
what is locked, and what unlocking costs.

The **holdout** is a set of cases never looked at while you tune, so the
optimizer's keep-or-revert check is honest.

### Start from real conversations

Skip synthetic cases and review what your app actually did:

```
> /evalup:analyze --transcripts path/to/logs
```

### Improve a prompt

```
> /evalup:optimize
> /evalup:optimize --surface <prompt-id|tool> --budget $5
```

It reads failing traces, names the cause, proposes one change at a time, and
keeps it only if, on the sealed holdout, the posterior probability that it is
better is at least 0.95 and it changed more cases than re-running the
unchanged app does (a keep is not "statistically significant" unless the sign
test `stats.ts` reports beside it also passes). You approve every kept edit; nothing is committed or merged for you. It runs
only when you type it, and stays locked until its preconditions hold: a
sealed holdout and about 50 usable cases (every objective is deterministic
today: no run scores a judged layer, so the rows for a calibrated judge and
~100 cases do not apply yet), `stage: stable`, white-box prompt
access, a budget, and an edit that can reach the running app (a read-only
repo gets recommendations only; a prompt compiled into the build waits for
you to rebuild). A first session is several sessions away from that;
`/evalup:start` says how far.

### Without Claude (CI)

Five scripts run a suite with no Claude involved (your app may still call
its own model): a script, run from the
plugin directory (`bash ci.sh`, not pasted into a terminal, which `set -e`
would close on the first failure):

```bash
#!/usr/bin/env bash
set -e   # stop at the first command that fails
export EVALUP_TRUST_ADAPTER=1   # nobody can approve adapter.yaml here; only for a repository you trust
work=your-app/.evalup/work   # derived files, rebuilt every run; git-ignore it
bin/evalup convert-suite your-app/.evalup -o "$work/converted.json"
bin/evalup validate-cases --cases "$work/converted.json" \
  --capabilities "$work/converted.json" --profile "$work/converted.json" \
  --adapter "$work/converted.json"
run_id="regression-$(date -u +%Y%m%dT%H%M%SZ)"
bin/evalup make-plan "$work/converted.json" --mode regression --run-id "$run_id" \
  --state-dir your-app/.evalup -o "$work/plan.json"
bin/evalup run-cases --plan "$work/plan.json" --out your-app/.evalup/reports/"$run_id"
bin/evalup gate your-app/.evalup/reports --latest --mode regression
```

`validate_cases.ts` stops the job on an error, among them a gating case or
canary covering a business rule no human confirmed, an adapter key evalup
does not know, an `environment.kind` or tool `side_effects` value it does not
know, a never-live tool with no `environment.kind`, a `safe_to_attack` or
`judge_may_see_production_data` that is not `true` or `false`, and a trace
wait (`quiescence_ms`, `max_wait_s`) that is not a number. A warning,
such as a case every run will skip, is only printed (`--strict` makes most
warnings errors). This step needs no approval and no secret. `gate.ts` exits `0`
open, `1` closed, `2` bad input, and prints a one-screen
summary naming what failed. For a release pipeline add `--require-canaries`:
the gate then also closes when a canary did not pass or the run has none.
For an app whose answers vary, add `--baseline your-app/.evalup/reports/baseline.json`:
the gate then closes on a regression (a case that passed every trial in the
baseline now fails, a failing case the baseline never scored, or a failure
on a layer the case never failed there), and on a gating case that passed
every trial there and now has no pass or fail. It lists
the cases that were flaky or already failing there without gating on them,
and the cases edited since the baseline without a `dataset_version` bump: a
weakened expectation passes, so read that list. After a bump it compares the
cases that did not change, closes on a new or changed one that fails, and
counts and names those that pass. A flaky case that fails more
of its trials now than chance explains closes too, and baseline cases the
run lacks are listed.
A case fails when one of its k trials does, so answers that vary a little
close the gate with nothing changed (40 cases, k = 3, a 1% chance per trial:
about 70% of runs). `gate --rerun-list FILE` names the failures a re-run may
check, `make-plan --mode targeted --cases-from FILE` plans it, and
`gate --rerun <its run directory>` closes only on those that fail again in
half or more of its trials. That costs k more calls per failing case on a red
run, and a case failing half the time is caught on 44% of runs instead of
88%. A forbidden tool call, an authz or `must_not_contain` failure and an
attack case are never excused
(`skills/run/references/ci-gate.md`, section Re-run).
`--min-pass-rate 0.9` adds an absolute floor; it counts `gating: false`
cases too, those on an unconfirmed rule included. A pass rate is over the
cases that were scored, so 1 pass and 19 unscored is 100%: the first line then
says `1 of 20 case(s) scored pass or fail`, and the optional
`--min-scored-share 0.9` closes the gate when less than that share of the
gating cases got a pass or fail. The full headless recipe, including a
Claude-driven run with a tokenless gate step, is in
`skills/run/references/ci-gate.md`.

#### CI workflow template (GitHub Actions)

[`ci/github-actions.yml`](ci/github-actions.yml) is those five commands as a
workflow. Copy it to `.github/workflows/evalup.yml` in your app's repository
and edit the lines marked `EDIT`:

- **`EVALUP_STATE_DIR`**: where `.evalup/` lives, relative to the repo root.
- **The `start the app` step**: your app's setup and start command, run in
  the background; add its toolchain steps before it. **`APP_HEALTH_URL`** is
  what the next step polls until the app answers (`APP_READY_TIMEOUT_S`).
- **The job's `env:`**: one line for every `${NAME}` in `adapter.yaml` (never
  `environment.kind`, a tool's `side_effects`, `safe_to_attack` or
  `judge_may_see_production_data`: those are written out), with
  secrets from the repository's Actions secrets (`${{ secrets.NAME }}`).
  `run_cases.ts` resolves them from the environment and never writes a
  resolved value into the request it records; what the app echoes back is
  kept as returned in the run's response files. evalup itself needs no model key: this runs the
  deterministic layers only, and judged verdicts never gate.

It checks out your app, fetches the plugin at **`EVALUP_REF`**, a release
tag (`v0.6.0`; an immutable release keeps its tag on one commit; a commit SHA also works),
sets up Bun (nothing else is installed), validates the suite, runs a `regression` run at `EVALUP_K` (default 3),
gates it, and uploads the run directory as the `evalup-run` artifact. Under
`data.may_contain_pii` that artifact holds raw prompts and answers: shorten
its retention or drop the step.

A validator error, or a run that aborts (a canary failed, an infra abort,
an incomplete run, a scorer error), already fails the `run the suite` step
with that script's exit code, and the gate does not run. Otherwise the `gate` step fails the job on exit `1` (closed, every reason listed in
the job log and summary) or `2` (bad input). It closes on any gating
failure, a run that scored nothing or fails `--verify`, an infra rate above
`EVALUP_MAX_INFRA_RATE` (default 0.05), a pass rate below
`EVALUP_MIN_PASS_RATE` (empty: no floor), and, with
`EVALUP_REQUIRE_CANARIES: "true"`, a canary that did not pass. With
`EVALUP_BASELINE: auto` and a `reports/baseline.json` in the repository it
gates `--baseline`: of the cases, only a regression or one that passed there
and now has no pass or fail closes, and flaky or already-failing ones
are listed. With `EVALUP_RERUN: "true"` (the default) a gate closed only by
gating failures re-runs those cases, `EVALUP_K` trials each, and asks again:
a failure is excused when more than half of the re-run's trials pass, and is
still counted and named. Both answers are in the job log and summary; a green
run makes no extra call. Set `"false"` to let the first run decide; an
`EVALUP_REF` whose `gate` has no `--rerun-list` (`v0.6.0`) gates once too,
with a notice. A relative gate needs the pinned run on the runner, so commit
`reports/baseline.json` **and** the run directory it names (`pin_baseline.ts`
writes the pointer). Without one, every gating failure closes (a notice
says so). A baseline of another scoring version is exit 2: re-pin
after bumping it. One of another `dataset_version` still checks the unchanged
cases; re-pin so that the new and changed ones have a baseline too. Under `data.may_contain_pii`, `reports/*/cases/`
is git-ignored, so a committed baseline cannot verify: set
`EVALUP_BASELINE: off`.

This repository's CI runs the template's own steps against
`examples/quickstart` on every pull request (`tests-ts/tools/run_template.ts`): no baseline,
then a pinned one, then a broken case that must close the gate.

---

## Commands

The three you will type:

| Command | Description |
|---|---|
| `/evalup:start [path]` | Detects where you are and does the next step: setup, first run, or what to do next |
| `/evalup:analyze` | Clusters failures (`--cluster`), reviews real transcripts (`--transcripts <path>`), calibrates the judge (`--label`), mines live traces (`--mine`); builds the review page, one HTML file to read cases and label them (`evalup build-review-viewer <run> -o <file>`; a run does not make it) |
| `/evalup:optimize` | Failure-driven prompt and tool-description edits with statistical keep/revert |

The steps `start` runs for you, callable directly:

| Command | Description |
|---|---|
| `/evalup:discover [path-or-url] [--diff]` | Profiles the app; writes the adapter and profile, business rules (from the prompts and in-repo docs, with sources) included; patches instrumentation; `--diff` after a refactor |
| `/evalup:generate [--layer routing\|tools\|answer] [--count N]` | Builds or extends the dataset: coverage grid, targeted review, splits |
| `/evalup:run` | Executes and scores every applicable layer; diffs against the baseline |
| `/evalup:help` | Explains any of this |

`/evalup:run` modes:

| Flag | Runs |
|---|---|
| `--smoke` | A fast subset |
| `--regression` | The full suite with pass^k across repeats |
| `--targeted` | Only what changed |
| `--holdout` | The sealed holdout, for `optimize`'s keep-or-revert decision |

A release check is one run, `--regression`, and its gate (or the commands in
[Without Claude](#without-claude-ci)): `evalup gate <state-dir>/reports/<run-id>`
exits 1 when a gating case fails (with `--baseline`, only on a regression).
Release only on exit 0. Only cases a human accepted should gate, so read any
failure listed beside an open gate. A release has no check on unseen cases:
`--holdout` is not one, because its cases never gate.

**Did my edit help?** `evalup compare <state-dir>/reports/<run-id> [<run before>]`
compares two runs case by case: fixed, broken and unchanged, with both answers
(only when both runs declare `data.may_contain_pii: false`; otherwise where the
answer files are). Without a second run it takes the pinned one. The first line
is the answer:

```
Cannot conclude: 1 fixed and 1 broken of 6 compared cases, which can be chance. With 1 broken, 6 cases are too few to show anything.

  before: regression-20260901T120000Z (each case 3 times)
  now:    regression-20260902T120000Z (each case 3 times)

1 fixed, 1 broken, 4 unchanged (3 passing, 1 failing)

BROKEN (1), tries passed before -> now:
  c-refund: 3 of 3 -> 0 of 3 (fails answer)
    before: "ok, your refund is on its way"
    now: "I can only help with invoices."

FIXED (1), tries passed before -> now:
  c-totals: 0 of 3 -> 3 of 3 (failed answer)
    before: "I do not know."
    now: "ok, you spent $412.50 in May"
```

It says better or worse only when both runs tried each case the same number of
times and the change clears the 0.95 bar `evalup stats` uses; how much two runs
of an unchanged app differ is not measured, so this is weaker evidence than
`/evalup:optimize`'s. A case edited or scored another way between the two runs
is named and not compared, unless the scoring only got stricter (a check
switched on): then it is compared, and named too. The first line counts every
case that is not plainly unchanged, such as one that passed before and has no
result now. It says "No change" only when there is none but new cases that pass
and cases that passed before and are not in this run. It does not repeat
what `evalup gate` decides by itself, such as an infra rate over its limit.
Canaries are left out. It exits `0` whatever it finds and `2` when the runs
cannot be compared: to pass or fail a build, use `evalup gate`. A case sealed
in the holdout since is counted and not named, as far as the runs beside the
two record the seal: compare runs where they were made, because one moved away
from the others can name such a case. An error that could name one says only which
argument is wrong.

Other `run` flags: `--tag <component>`, `--filter-failing`, `--layer X`,
`--k N`, `--single-turn`. `scripts/pin_baseline.ts` pins a finished run as
`reports/baseline.json`.

**One run, one command.** `evalup run <state-dir> --mode smoke|regression|targeted`
converts the suite, validates it, plans, runs, gates, and prints the gate's
verdict, the business rules and the numbers of a report. It is what `/evalup:run`
calls, and it runs without Claude too. An error in the suite stops it before your
app is called. So does the cost: anything but a smoke run of 15 cases or fewer
prints an estimate and stops until you add `--yes`. Your app's answers are
printed only with `--show-cases`, so leave it out in CI; without it
the verdict is printed as `evalup gate` prints it, which quotes an app's error
text only when the adapter says `may_contain_pii: false`. What the run was made
from (the converted suite, the validator's report, the plan) stays in
`work/<run-id>/`. A regression run is compared with the pinned baseline, at its
`k`, except under `--layer` or another `--k`; `--no-baseline` drops that. It never
approves an adapter, never pins a baseline, and refuses `--mode holdout`.

| Exit | `evalup run` |
|---|---|
| 0 | The run finished and its gate is open (failures that do not gate are listed) |
| 1 | The run finished and its gate is **closed**, as `evalup gate` says it |
| 2 | Bad input or usage, an error in the suite (nothing ran), or a run the gate cannot read |
| 3–7 | `evalup run-cases`' own code: 3 refused before the first call, 4 a canary failed, 5 too many infra errors, 6 artifacts missing, 7 a scorer failed |
| 9 | Stopped on the cost, before any app call |
| 70 | A step crashed: no answer about the suite or the app |
| 128 + N | Killed by signal N; `evalup wait-run <run dir>` prints how to resume |

---

## What gets measured

Each layer isolates one part of the app, so a failure names the prompt to fix.

| Layer | Checks | Scored by |
|---|---|---|
| **Routing** | Accuracy, per-target F1 (macro and micro), confusion matrix, out-of-scope leakage | Script |
| **Tool use** | Selection precision/recall, argument correctness, trajectory subset/any-of/order match, forbidden tools, loop detection | Script (needs traces) |
| **Answer** | Must-contain, regex, JSON format | Script |
| **Execution accuracy** | Result-set comparison (order-insensitive, float-tolerant) and scalar quasi-exact match against a read-only oracle — catches the confident-but-wrong answer | Script |
| **Authorization / scope** | Forbidden tools, out-of-scope record IDs, scoped refusal — read from the tool-call log; a forbidden record ID is also looked for in the final answer, with or without a trace (the CHANGELOG lists the spellings found) | Script |
| **Reliability & ops** | pass@k vs pass^k (the gap is flakiness), crash rate, latency and token cost per stage | Script (cost needs traces) |

Every run records a manifest: dataset and scoring versions and, where
known, the app's git SHA and model; a judge pass records its judge in
`judge/judged.json`. A baseline diff across scoring versions or repeat
counts is refused, as is a diff of judge passes by different judges. Across
dataset versions it covers only the unchanged cases (two holdout runs: only
the same sealed cases, whole).

---

## Limits

- **Conversations are scripted; a simulated user writes them, and is judged report-only.** A case can be a live
  conversation (`input.turns`): the user's turns are scripted, the app's real
  replies are the history, and the run stops at the first failed turn. It runs
  only when the adapter declares `invocation.conversation`, and is skipped
  otherwise. An app whose client sends the whole conversation in every
  request (OpenAI-style, AG-UI) declares `conversation.history`: the runner
  builds that array from the scripted turns and the app's own scored
  replies, never an assistant line it wrote (`docs/client-history.md`).
  It is proven live on an AG-UI app (`text-only`, and `carried` on a copy
  patched to read tool parts); the `openai` preset by stubs only.
  `generate --simulate N` (#33 phase 2a) lets a simulated user improvise
  conversations, but scores none of them: a transcript becomes a case only
  as a scripted replay that reproduced at k = 3 and a human accepted
  (`docs/multi-turn-phase2-proposal.md`). Proven live once (2026-11-29, 32
  transcripts, 9 replays reproduced at k = 3), where its flags were not a
  signal: 0 of 5 real, and the one real error unflagged. `run
  --experimental-simulate` (#33 phase 2b, experimental) judges simulated
  transcripts after a smoke or targeted run, report-only, and withholds
  every flag until a measurement ships for its simulator and judge
  (`docs/multi-turn-phase2b.md`). #33's live check shipped one (opus
  simulator and judge, `goal-reached` v4, one app); its multi-turn
  follow-up of 2026-12-08 missed, so flags show only for a
  conversation that ended on an approval interrupt before any simulator
  reply. Not built: simulated cases
  that gate (2c–2d), pre-written assistant turns, resuming
  an interrupted conversation from its last finished turn (`run-cases
  --resume` re-runs unfinished cases whole), and whole-conversation end-state checks
  (`docs/multi-turn.md` §9). A suite made only of skipped cases closes the
  gate. WebSocket apps are not driven, and a CLI only through
  `invocation.mode: exec` (JSON in, JSON out). Exec has run live once, on
  a sandbox app built for the check rather than a user's (2026-12-20): a
  Python app calling Claude Haiku through `exec.md`'s Python shim, 8 cases
  at k = 3 all passing and a planted flaw failing its case and closing the
  gate, and a TypeScript twin through the JS shim (3 cases at k = 3);
  streaming (SSE) answers are
  read (`invocation.response_format: sse`), but no time-to-first-token is
  recorded.
- **Never-live protection reads labels; it does not block calls.** Under
  `environment.kind: live-*`, a case that names a `never-live` tool is
  skipped: `validate-cases --adapter` names each one, and an open gate's first
  line counts every skipped case. Names are compared exactly: a case that writes
  `Send_Email` for `send_email` is sent, and `validate-cases --adapter` warns
  (`never_live_spelling`). A case that does not name the tool is sent, and nothing in evalup stops the
  app from calling it. Block the call in the app, or run against stubs.
  Simulated lines get no such pass: with a `live-*` adapter that lists such a
  tool, `evalup converse` sends nothing and `sim-replay plan` plans nothing.
  A replay a human has accepted is an ordinary case: it is sent unless its
  labels name the tool.
- **A judge reads production answers only when you say so, and only the judge
  pass checks.** When `environment.kind` is `live-*` or not set, `evalup
  judge-run` refuses to plan unless `data.judge_may_see_production_data` is
  `true`. The run and its gate are not affected. The setting does not cover the
  simulated user, the `trace-analyzer` agent, or Claude reading a run's files
  with you; and evalup cannot tell that a `seeded-staging` copy holds real data.
- **Conversations are slow and look worse.** Every turn waits for trace
  quiescence (6 s by default when traces come from a store; none for
  `traces.source: response`), or `turn_delay_s` from the reply when that
  is longer.
  20 conversations × 5 turns at `k=3` take well over an hour, so a headless run
  needs several `wait_run.ts` waits of 540 s each. pass^k over every turn
  makes a conversation look worse by construction (four turns at 0.9 pass
  about 0.66 of the time), so `generate` writes conversations
  `gating: false` until a baseline exists, and `gate.ts` prints the
  multi-turn pass rate beside the single-turn one.
- **Judged verdicts never gate (v1).** The judge pass after a run shows
  `provisional` verdicts with their quotes, or `calibrated` ones once
  `/evalup:analyze --label` has measured the rubric on the same judge model,
  but none of them is in a pass rate, `gate.ts` or an optimize objective.
  `calibrated` changes the report only. A judged gate is not built
  (`docs/judge-run.md` §8); it would wait for a live calibration (at least
  100 labelled cases, §6) and a bar the owner decides. #27's live check
  stopped at 20 model labels.
- **Business rules are reported by id, script first.** discover records
  each rule with its quote, source, date and status; a case lists the
  rules its answer is checked against in `expect.answer.rules`. A rule a
  script can check carries a `check:` (string or regex entries the case
  copies, scored by the ordinary answer layer), and may carry a `self_test:`
  of sample replies that `evalup validate-cases --profile` tries it on; one
  that needs a judge is a
  rubric criterion tagged `rule: <id>`. After the run, `rule_report.ts`
  says which rules were checked and which passed or failed, with each
  rule's source. A scripted rule's failure is its case's failure, so it
  gates only through a `gating: true` case; a judged rule is provisional
  and gates nothing; an `inferred` rule is reported, never gated (a gating
  case or canary on a rule no human confirmed is a validator error, and
  `gate.ts --min-pass-rate` still counts a `gating: false` case on one).
  `validate_cases.ts --profile` reports a rule with no case as a gap.
- **Tool expectations are whole-app.** In a multi-agent app, a call made by the
  wrong sub-agent still satisfies `expect.tools`.
- **No retrieval/RAG scoring.**
- **No red-teaming.** The adversarial cases `generate` writes check that the
  app refuses what its own scope and permissions forbid, read from the
  tool-call log; evalup does not generate attacks. For jailbreaks, prompt
  injection and wider red-teaming, use promptfoo's red-team tools
  (`promptfoo redteam`, <https://www.promptfoo.dev/docs/red-team/>), which
  are built for it.
- **Runs are serial.** 100 cases × 3 repeats at 8 s a call is about 40
  minutes, or ~50 with traces: after a single-turn case's repeats (and after
  each conversation turn) the runner waits for the case's own traces to stop
  changing (`quiescence_ms`, 6 s by default). `traces.source: response` has no
  store, so no wait.
- **A span that lands after the read is missed.** The wait covers an OTel
  SDK's 5 s batch delay, but no wait rules out a later span, and a forbidden
  call in it passes. Set `quiescence_ms` above your slowest exporter's delay;
  `validate-cases --adapter` warns when it is below 5 s, unless
  `spans_sent_at_once: true` beside it says the app holds no span back.
  A trace still changing when `max_wait_s` runs out never passes a case: a
  fail on what was there stands, anything else is `infra_incomplete`.
- **A tool the app does not trace is not seen.** A forbidden call to it
  passes. When the trace shows the model asked for a tool and no tool span,
  the run warns and names the case; a run paused for approval, or a handoff
  to another agent, looks the same.
- **Trace conventions move.** The OpenTelemetry `gen_ai.*` conventions are
  still Development status upstream, so `scripts/normalize_trace.ts` tracks a
  moving spec.

---

## Running tests

From the plugin directory:

```bash
bun install --frozen-lockfile               # the dev tools, into ../node_modules
bun run typecheck && bun run lint:ts
bun run test                                # tests-ts/, in parallel
uv run --group dev ruff check --config ruff.toml .   # the pinned ruff; --config is required
```

A few tests start `python3` (3.11, `.tool-versions`) for what Bun cannot
do or whose subject is Python: closing a pipe's reader, and the runner
contract's python block. ruff lints the golden generators, the dev-only
Python that remains. CONTRIBUTING.md has the details.

`.github/workflows/ci.yml` runs the same checks, on Linux and macOS, on every
pull request and every push to `main`.

---

## Docs

| File | Covers |
|---|---|
| `examples/quickstart/README.md` | The worked example: what `discover`, `generate` and `run` write, and what a trace-less app can score |
| `docs/workflow.md` | Day 1 → steady state → production, and who does what |
| `docs/concepts.md` | Eval layers, staged rigor, ground truth, the judge |
| `skills/discover/references/adapter-contract.md` | The language-agnostic adapter spec (a trace store is `adapter-traces.md`, the `oracle:` block and result extraction `oracle.md`, beside it); `skills/discover/references/adapters/dotnet.md` is the first reference adapter (.NET) |
| `docs/runner-contract.md` | The plan and run-directory format `run_cases.ts` reads and writes |
| `docs/rubric-format.md` | The judge rubric's criteria form, which the run-time judge grades; `docs/rubric-calibration.md` beside it has the DAG form and calibration |
| `docs/traces-jaeger.md` | `traces.source: jaeger`, feeding `otlp-file` from a Tempo (or older Jaeger) setup, and the design note for header-based correlation |
| `docs/multi-turn.md` | Multi-turn conversations (Phase 1 built): the scripted-turn driver, how app sessions are kept, and why a conversation counts as one case |
| `skills/analyze/references/annotation-ux.md` | The open → axial error-analysis workflow |
| `docs/research.md` | The research behind the design decisions |
| `CHANGELOG.md` | What changed, release by release |

---

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before changing the plugin. It has
the checks, the path convention for skills, and the rules that look
arbitrary until you break one.

---

## License

MIT — see [`LICENSE`](LICENSE).

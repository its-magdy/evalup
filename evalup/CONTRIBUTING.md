# Working on evalup

The checks, and the rules that look arbitrary until you break one. Written for
whoever changes this plugin next.

These came out of a remediation wave that closed 2026-09-10. Its audit
document was deleted once every finding was fixed and verified — this file is
the part that outlived it. The full bodies are in the git history
(`git log --oneline` around Steps 0-10); each finding had a copy-pasteable
repro, so re-run one rather than re-deriving it.

## The checks

Run them from this directory, after `bun install --frozen-lockfile` (the dev
tools only: `tsc`, `oxlint`, and the `yaml` package the vendored bundle is
compared against; nothing installed is imported at run time). CI is not one of
them — see the bottom of this file.

The dev tools' `package.json` and `bun.lock` sit at the repo root, one level
up, and `node_modules/` lands there; `bun install` and `bun run` started here
find them by walking up, and each script `cd`s back into `evalup/`. They stay
out of this directory on purpose: Claude Code runs a dependency install in a
user's copy of a plugin whose root holds a `package.json` and a lockfile, and
copies only the plugin directory, so with them here every install got ~91 MB
of `typescript`, `oxlint` and `esbuild` (measured 2026-12-20, Claude Code
2.1.352). A checkout from before that keeps an ignored `evalup/node_modules`
that would shadow the root one: delete it once (the layout test fails until
you do). `tests-ts/root_layout.test.ts` and CI's `cli-help` job, which runs
every CLI's `--help` from a copy of `evalup/` alone, hold that line. The root
`bunfig.toml` repeats this directory's `[install]` and `[run]`, and the test
keeps the two equal: `bun install` reads the root one wherever it starts (it
walks up to `package.json`), while `bun run` and `bun test` read the one where
they start.

```sh
bun run typecheck     # tsc -p tsconfig.json
bun run lint:ts       # oxlint --type-aware scripts tests-ts examples evals
bun run test          # bun test --parallel --timeout=30000: tests-ts/ only (bunfig.toml)
```

`bun run test`, not a bare `bun test`: Bun 1.4.3 ignores bunfig.toml's
`[test] timeout`, so the 30 s floor the subprocess-heavy tests need is a flag
in package.json's `test` script, the same one CI passes. A test that waits on
purpose sets its own limit. It is both the fast loop and the conclusive run:
CI's `ts` job runs the same command.

A new test file goes in `tests-ts/test-files.txt`, and a new helper (any other
code under `tests-ts/`) in `tests-ts/test-helpers.txt`. CI's
`tests-ts/check-test-files.sh` needs the first list to be exactly the files
`bun test` ran, and every tracked code file that sits under `tests-ts/`,
imports `bun:test` (or `node:test`, `@jest/globals`, `vitest`) or has a name
Bun collects to be in one of the two. It
reads names and imports, never code, so a test file renamed, moved or hidden
where Bun does not collect it fails CI instead of silently never running. A
helper is a file `bun run typecheck` checks, not a `.d.ts` (so a global
`test()` in it is a type error), that takes nothing from `node:test`,
`@jest/globals` or `vitest` (Bun runs those as `bun:test`) and from `bun:test`
only names that cannot register a test, imported or re-exported by name with
no comment in the clause (`expect`, `expectTypeOf`, the hooks,
`onTestFinished`, `spyOn`, `mock`, `setSystemTime`, `setDefaultTimeout`; the
list is in the script), plus type-only Capitalized names like `type Mock`: a
`describe`/`test`/`it` (or a namespace import) in a helper no suite imports
would never run. No test globals (`bun-types/test-globals`, `@types/jest`,
`vitest/globals`) may enter the typecheck program, so a bare `test()` stays a
type error; `tests-ts/support/no-test-globals.ts` fails typecheck if one does.
Every listed file must also exist in the working tree. To run the check
locally:
`bun run test --reporter=junit --reporter-outfile=/tmp/junit.xml && sh tests-ts/check-test-files.sh /tmp/junit.xml`.

Some tests start Python, for what Bun cannot do or whose subject is
Python: the harnesses that close a pipe's reader (`os.pipe`), and the
runner contract's §9(b) python block, executed as written. They run
`python3`, or `$EVALUP_TEST_PYTHON` when it is set; the dev pin is 3.11
(`.tool-versions`), the one CI's `ts` job sets up. Nothing a user runs
needs Python: since 0.5.0 (`invocation.mode: function` removed) nothing the
plugin runs starts it, and `tests-ts/root_layout.test.ts` fails on a Python
file anywhere outside `tests-ts/golden-gen/` (dev-only generators; they sit
in an install's copy of `tests-ts/` but never run there).

The tests were ported from a Python suite in stage 6 (umbrella #255), with
the same class and test names. Comments in `tests-ts/` cite its files
(`tests/test_x.py`) and the stage's plan (`docs/stage-6-plan.md §N`, "plan
§N"). Both were deleted when the stage closed; read them at the last commits
that had them: `git show 52550cd:evalup/tests/test_x.py`, `git show
a47da38:evalup/docs/stage-6-plan.md`.

```sh
uv run --group dev ruff check --config ruff.toml .
```
The ruff `pyproject.toml` pins, which CI runs: preview rules change between
ruff releases, so a `ruff` from `PATH` can disagree with CI.
For the Python that remains: the golden generators in `tests-ts/golden-gen/`,
dev-only oracles run on CPython 3.11 (ruff's target). faultdesk and the evals' demo
server were ported to TypeScript on 2026-12-20 (`examples/faultdesk/faultdesk.ts`,
`evals/fixtures/helpdesk_server.ts`). `--config` is not decoration.
`pyproject.toml` is a sibling, and when both exist **`ruff.toml` wins and a
`[tool.ruff]` table in `pyproject.toml` is ignored silently.**

There are **35** CLIs in `scripts/` (every `.ts` not underscore-prefixed,
besides `evalup.ts`, the dispatcher) and each must answer `--help` with rc=0
*and* non-empty output; `evalup.ts` lists them in two static tables, the
commands a person runs and the ones the skills call, each with the line
`evalup --help` prints, and `tests-ts/bin.test.ts` diffs them against the
directory. A new one also moves the count in CI's `cli-help` job.

`compare.ts` (#317) has no rule of its own: what makes two runs comparable, a
case the same question and a failure a regression is `gate.ts`'s, and what
may be concluded is `stats.ts`'s. Change those there, and
`tests-ts/compare.test.ts` holds the three to one answer, canaries aside:
`comparison.json` counts them and `compare` does not. The first line counts
every case that is not in `unchanged` (`besides`), each once, or it may not
say "No change"; only a new case that passes and a missing one that passed go beside
it. A new list goes there too, and so does a new reason for `gate --baseline`
to close on the baseline (the infra rate and the floors are gate's own). `tests-ts/compare_c.test.ts` checks that over generated pairs.
What is sealed is read before anything is said, and every message goes out
through `speaker`, gate's too: a loader it calls in `gate.ts` takes `refuse`
and never calls `die` itself.

## The runtime, and why it looks like this

**Bun ≥ 1.4.3, nothing else.** `package.json` (repo root) pins the Bun CI uses
(`packageManager`, kept above the floor and at least 7 days old) and the
floor users are told (`engines`); CI runs both on Linux, the pin on macOS
too, and the newest Bun release weekly.
Node is unsupported. The `.ts` files ship and run as they are: no build of
evalup's own code. The one third-party runtime dependency, eemeli `yaml`, is
vendored as `scripts/vendor/yaml.js`, built by esbuild from the version in
`bun.lock` and byte-compared by a test; nothing else is imported from
`node_modules` at run time. Nothing a user runs is Python: `invocation.mode: function`
(a Python module the runner imported through a worker) was removed in 0.5.0,
and a Python app is reached over http or through an exec shim.

**Stored bytes, hashes and verdicts stay stable; matching Python is no longer
a goal in itself** (decided 2027-01-02, #326). The CLIs were ported to be
byte-identical to the Python they replaced (commit `d1d5f10`). Where that
only kept a Python quirk, plain TypeScript that does the right thing may
replace it: the cookie jar was the first. What an earlier release wrote must
still read, hash and score the same: the sealed holdout, replay checks,
`plan_sha256` and the history series key are hashes over what was
`json.dumps` output, and a change that moves a verdict needs a
`scoring_version` bump. (The one exception so far: a `converse` conversation
left open across an upgrade may be refused, with a message, before anything is
sent.) stdout and the exit codes stay stable too: skills and CI read them, so a
change there is deliberate and in the CHANGELOG. So replace a module as a change of its own, compare
old and new on many inputs, and explain every difference. Until its turn
comes, each CLI reads and writes through evalup's own modules, never
straight through JavaScript's: JSON through `_pyjson` (no `JSON.parse` or
`JSON.stringify` on anything persisted, hashed or printed, and no
`Object.keys`/`entries`/`values` or `for…in` on parsed data, which move
integer-like keys to the front), numbers through `_pynum` (`1.0` stays `1.0`),
strings through `_pystr` (code points, Python's whitespace), YAML through
`_yaml11` (YAML 1.1, as PyYAML read it), every regex through `_pyre` (Python's
`re` syntax and semantics, with the wall-clock bound on user patterns; never a
native `RegExp` on a user pattern). `tests-ts/pycompat-lint.test.ts` and
`tests-ts/no-native-regexp.test.ts` enforce part of this. What a user can see
differ from the Python is `docs/python-differences.md`; add to it rather than
letting a difference in silently.

Each CLI and shared module was ported function for function from the Python,
whose module docstring is still the long documentation of most CLIs, and its
comments cite the port's working doc (`docs/ts-port-handoff.md §N`). Both
were deleted at the cutover; read them at the last commit that had them:
`git show d1d5f10:evalup/scripts/<name>.py`,
`git show d1d5f10:evalup/docs/ts-port-handoff.md`.

### How a script is started

```sh
bun --no-install --no-env-file --config="$root/bunfig.toml" \
  --tsconfig-override="$root/tsconfig.json" "$root/scripts/x.ts" …
```

`$root` is the plugin directory. `bin/evalup` (POSIX `sh`) execs exactly this
on `scripts/evalup.ts`, which imports the one CLI asked for, and
`_common.scriptArgv` builds it for every CLI that starts another (a subprocess
edge stays a subprocess, so timeouts and isolation do not change). Each flag is
there for a measured reason:

- `--no-install`: a missing import is an error, never a fetch from the
  registry.
- `--no-env-file`: the user's `.env` holds the app's secrets.
- `--config=`: without it Bun reads the `bunfig.toml` of the directory it is
  started in, which is the user's project, and runs its `preload` inside the
  script. Only the `--config=<path>` spelling works: `--config <path>` and
  `-c <path>` do not run the script yet still run the cwd's `preload`, exit 0.
- `--tsconfig-override=`: without it a `paths` entry in the working
  directory's `tsconfig.json` that maps the script to a fixed file
  (`"*": ["./f.ts"]`) runs that file instead, silently, exit 0. On Bun 1.4.2
  the flag printed an `Internal error` line on every run, hence the 1.4.3
  floor.

No flag closes **`BUN_OPTIONS`** (`BUN_OPTIONS="--preload x"` still preloads),
so `bin/evalup` unsets it; every child is started with the environment the
process began with, so none has it either. A direct `bun scripts/x.ts` with it
set is preloaded: that start is the caller's own. `tests-ts/bin.test.ts` starts
every path above from a directory with a hostile `bunfig.toml` and
`tsconfig.json` and with `BUN_OPTIONS` set. `hooks/check-bun.sh` (SessionStart)
warns once when Bun is missing or too old; it never blocks.

`ruff` and `uv` are development tools only, for the Python that remains.
`pyproject.toml` declares them and nothing else: it has no `[project]` table,
because this plugin is installed by copy from `.claude-plugin/plugin.json`,
never pip-installed.

`.github/workflows/ci.yml` runs the checks above on every pull request to
github.com/its-magdy/evalup and every push to `main`, on Linux and macOS.
Run them anyway: CI checks only what a PR has pushed.

## Rules that look arbitrary and are not

- **`validate_cases.ts` and `run_cases.ts` take JSON, not YAML**, deliberately —
  the YAML→JSON conversion *is* the run's parse, not a second opinion. Read the
  docstrings before "fixing" that. And `convert_suite.ts` does the converting,
  never the model — a suite re-typed by an LLM is the silent misparse those
  docstrings refuse, relocated.
- **`plan.json` is built by `make_plan.ts`, never by the model.** Same rule,
  one step later: a plan assembled by hand cost the first live session half
  its tool calls. One plan carries one `selecting_split`. A
  release check is the `regression` plan alone: sealed cases never gate, so a
  `holdout` run would decide nothing and spend a look (#301). The removed
  `--mode full` is refused with that hint (`_common.FULL_MODE_REMOVED`), by
  `make_plan.ts` and by the runner reading an old `plan.json`.
- **`evalup run` (`run.ts`) is a chain of the other CLIs, each its own process.**
  A check, a refusal or a number belongs in the CLI that owns it; `run.ts`
  decides only when to stop and what to print. Each run has its own directory,
  `work/<run-id>/`, made exclusively before the suite is read, since two can run
  at once; it goes when no run started. The app's text is printed under
  `--show-cases` alone: a new line that could hold some asks for the flag. Exit 1
  means a closed gate, so a step's own 1 never passes through: without the output
  that explains it, it is a crash (70). It starts nothing bigger than a
  smoke run of 15 cases without `--yes`, never approves, never pins, and refuses
  a holdout run. The runner writes to its stdout and stderr directly, so a run
  outlives a killed parent, and `wait-run` finds `run_cases.ts` in `ps`.
- **`gate.ts` fails closed.** Zero scored cases, a count that is not an int, or
  a run directory that fails `--verify` closes the gate. `results.json` is the
  file under audit; never let the gate take its word for its own integrity.
  **Canaries are the one thing it does not close on by default**, and that is
  decided: a canary `fail` already aborts the run (and a `--resume` re-aborts),
  while one with no verdict is provider noise or a disabled layer — it prints
  NOT VERIFIED, and `--require-canaries` is the opt-in strict form.
- **A re-run excuses what was missing, never what was forbidden** (#307).
  `gate.ts --rerun` lets a later run of the failing cases excuse one that
  more than half of its trials pass, because one failed trial in k closed
  most runs of an unchanged app. `forbiddenSeen` is the line it must not
  cross: an `authz` or `rules` failure, a forbidden tool call,
  `must_not_contain` text and an attack case close on the first sighting. A
  trial with no verdict is never a pass, the failure stays in every count,
  and a re-run not made the way the run was is exit 2 (`RERUN_SAME`): a
  scorer that adds a "this must never appear" check adds it there too.
  Every re-run beside the named one is counted (`otherReruns`), or naming
  the one that passed would be the old rule with more calls.
- **A tool call the harness cannot name is never evidence of absence.**
  `_common.loadTrajectory` refuses it, for every consumer at once.
- **Only the MODE `holdout` and the SPLIT `holdout` touch the seal**
  (`run_cases.touchesSeal`). The split named `full` is the unsealed set.
- **Skills invoke scripts as `evalup <name>` and pre-approve
  `Bash(evalup *)` in `allowed-tools`.** `bin/evalup` is on the Bash tool's
  PATH while the plugin is enabled. It runs `scripts/<name>.ts`, with `-`
  for `_`, and passes everything through. A headless spike (#41, 2026-11-22)
  showed the rule approves it, both as a user rule and from a skill. It
  replaced two `python3 <path>` rules (quoted and unquoted) that matched one
  literal command only. `tests-ts/plugin_layout.test.ts` pins the rule and
  refuses a `python3 ${CLAUDE_PLUGIN_ROOT}/scripts/…` call in a skill. A
  `cd … &&` prefix still falls outside any rule, and so does a variable
  Claude Code cannot check, so the preamble forbids both. The grant lapses at
  the user's next message (documented behaviour, confirmed live). `bin/`
  is only on PATH inside Claude Code: a README or CI command outside it
  spells `bin/evalup <name>` from the plugin directory. `CLAUDE_PLUGIN_ROOT`
  is not set for the Bash tool, so the dispatcher finds `scripts/` from its
  own path.
- **`evalup-trust` is never an `evalup` subcommand, never in a skill's
  `allowed-tools`, and has no flag form.** An adapter is the project's, so a
  cloned repository could have the pre-approved `evalup run-cases` start any
  command or send any variable to any host. `Runner.preflight` therefore
  refuses an adapter the user has not approved (`scripts/_trust.ts`), before
  the first request or process and before any `${REF}` is resolved, for a run, the probe and `converse` alike.
  The approval is the user's only while the pre-approval cannot reach it:
  `Bash(evalup *)` does not match `evalup-trust`, `hooks/ask-trust.sh` answers
  "ask" for it (documented for auto mode; whether that beats a matching allow
  rule is not), and the headless opt-in is an environment
  variable, since a flag would be pre-approved with the rest. The command
  carries the text it approves, so the prompt shows the thing itself. A new
  way for an adapter or a plan to start something, or to choose where a request
  goes, belongs in `_trust.reach`; that is also why a plan's
  `paths.scripts_dir` must be the runner's own directory.
  The same hook entry runs `hooks/ask-generator.sh`: the test-generator agent has
  Bash for `convert-suite` and `validate-cases` alone, and any other command of
  its is asked about. It goes by the hook input's `agent_type`, so a stand-in
  launched as `general-purpose` is not covered.
  The line always says `environment.kind` and the never-live tools, or that
  there are none (#398), and what `safe_to_attack` and
  `judge_may_see_production_data` allow (#406, #316): were they said only when
  present, an approval given without them would still match once they changed.
  `; state <dir>`
  stays its last part, since `find-state` reads it back from the end.
  `make-plan` starts git only for an approved adapter, since a repository's
  own config names commands git runs. `tests-ts/trust.test.ts` holds all of it.
- **A file under the state location is the project's word, not evalup's.** A
  path, id or key read from one is checked before it is written to, and
  `candidates/<id>/before.json` counts only when `candidate` noted, in the
  user's own configuration, that it wrote it.
- **In a subagent, `findings.md` and a run's `report.md` are created through
  `evalup write-artifact`, never Write** (#106); the main session may Write them. In a Claude Code subagent
  the harness refuses Write on those two names ("Subagents should return
  findings as text"); a probe on 2026-11-22 found a draft
  (`drafts/findings.txt`), other `.md` files and an Edit to an existing one
  allowed. So there discover and run Write a draft and hand it to the script.
  Both spell the whole command and the fallback (the full text in the final
  message), because a `--help` call cost a first session 771 tokens and a turn;
  later changes are Edits. It writes
  `findings.md`, `reports/**/*.md` and optimize's
  `candidates/<id>/{reflection,outcome}.md` inside a real state location only, and
  `--move` deletes only a regular file under `<state>/drafts/`, so a
  pre-approved call cannot touch a run's records, a repository's `CLAUDE.md`
  or anything outside the state. `tests-ts/plugin_layout.test.ts` pins both call sites.
- **A path the caller names for writing goes through
  `_common.outputRefusal`** (`writeOutput` calls it; a directory or a new
  writer calls it itself, before any `makedirs`). Every `evalup` command is
  pre-approved, so nobody saw the path: the rule keeps it in scratch, in the
  state location's own folders, or a new file below the current directory,
  through no symlink. README "Where state lives" states it for users.
  **A path evalup names itself** in a state or run directory the caller
  named goes through `linkRefusal` first: a cloned project can ship a link in
  place of `reports/`, `simulations/` or a run's `run.log`.
  `tests-ts/outputs.test.ts` holds it.
- **optimize's bookkeeping goes through scripts, never git or hand edits**
  (#143): `evalup candidate begin|diff|revert` snapshots and restores the
  surface files by copy and sha256 (no git), `candidate gate` saves the
  holdout decision as `holdout-gate.json`, `evalup seal-record` writes
  `reports/holdout-seal.json` from the holdout run's manifest, and
  `evalup cluster-failures` writes `clusters.json` for a non-holdout run.
  None of them reads a file under a holdout run's `cases/`, and `candidate`
  refuses any path inside the state location. The prompt edit itself stays
  an Edit that asks. `tests-ts/optimize_tools.test.ts` pins the calls.
- **A skill that loads another lists it as `Skill(evalup:<name>)`** in its
  `allowed-tools` — loading a skill that has its own `allowed-tools` needs
  approval, and headless a prompt is a silent denial. Pinned by the same test.
  `optimize` is never listed; only the user launches it.
- **No script imports anything outside the plugin** but `node:` and `bun:`
  modules and the vendored `scripts/vendor/yaml.js` (through `_yaml11` only).
  `convert_suite` reads YAML itself: since 0.4.0 no PyYAML and no `uv`.
- **A resolved env value never reaches disk — headers *or* body.** Headers are
  redacted by name; `request_body`/`base_url`/`endpoint` refs are put back as
  `${NAME}` in the recorded template *before* placeholders render
  (`run_cases.unresolve`). A new place that records a request owes the same.
- **A new file that can hold the app's text owes a line in `_ignore.ts`**
  (#316), which git-ignores it under `data.may_contain_pii: true`. Lines are
  added above the user's, never written over them.
- **A case id is a directory name.** `_common.unsafeCaseId` is the one rule,
  enforced by both the linter and the runner; keep them on it.
- **JSON in is strict** (`_common.loadsStrict`): `NaN`/`Infinity`, recursion
  blow-ups and the int-digit limit are all exit 2. Only the review viewer loads
  leniently, because its job is to show whatever a run holds.
- **The first session's plugin text has a budget: 10,600 tokens**, counted
  as words × 1.33 by `tests-ts/context_budget.test.ts` over the four SKILL.md
  files on the start → discover → generate → run path and the references
  they read unconditionally. A new pointer from that path to a plugin file
  fails the test until the file is counted or given the condition under
  which it is read; prose that is not needed on a first session goes into
  a reference read on that condition, not into the skills.
- **Every later path has a budget too** (#321): `tests-ts/path_budget.test.ts`
  caps what a smoke, regression or judged run, each analyze branch, optimize
  and one launch of each agent read, in characters / 4. Splitting a file in
  two that are both read saves nothing, so whole paths are capped. A rule is
  an imperative line; its reason goes in the commit message. A rare branch is
  a reference with its condition stated where it is met, and what a script
  already prints or refuses is not said again.
- **`docs/runner-contract.md` is the runner's spec and it WINS** over any skill
  prose. It holds rules only (≤ 15,000 tokens, `tests-ts/prose_budget.test.ts`); the reasons (its nine 2026-09-08 decisions
  among them) are in its git history — `git log -p docs/runner-contract.md`,
  before the #42 trim — so read that before reopening one. **Four tests read that file at
  run time** — they exec §9(b)'s python block, parse §6's `# only when:`
  markers, pin `--oos-route`'s precondition, and assert §5.7 still names
  `score_cost.ts` — so editing those passages fails the suite until the code
  follows. Prose elsewhere in the file is free to change. Deliberate, not
  brittle.
- **The holdout ledger is a `.jsonl` sidecar** (`paths.holdout_ledger`), never
  the YAML metadata a JSON-only runner would corrupt, and its total is a LINE
  COUNT — so it holds one row per run id, and a `--resume` does not add one.
  A reseal archives its lines (`holdout-looks-v<old dataset_version>.jsonl`)
  and empties it, by hand under `--unseal` and with `evalup seal-record
  archive` after a grow; nothing else resets it.
- **The matrix says `answer_quality`; the runner's rows are `answer`, `rules`
  and `judged`.** `_common.MATRIX_KEY_OF_LAYER` is the one translation, used
  by the runner's lookup and by `make_plan.ts --layer`. `http` and `loops`
  map to `null`: no matrix key switches them off. A new layer row owes an
  entry there (a test diffs the map against `LAYER_ORDER`).
- **`actual.json` is written for every sent case carrying `expect.result`**,
  live `execution` layer or not — contract §9(b) requires it on exactly that
  condition, and a path that skips it ends the run with exit 6.
- **`__oos__` is `score_routing.ts`'s internal label**, never a data value;
  `--oos-route` maps a profile's route onto it.
- **The scorers' error contract puts errors on STDOUT** as JSON with exit 2
  (`_common.die()`), not stderr.
- **`SCORING_VERSION` is the comparability key; `HARNESS_VERSION` is not.**
  `HARNESS_VERSION` follows `plugin.json` on every release (a test pins it)
  and is provenance only. Bump `_common.SCORING_VERSION` by one, in the same
  commit, whenever a change alters what a recorded verdict MEANS: a scorer's
  meaning, a default threshold a verdict or a keep depends on (`stats.ts`'s
  `--bayes-threshold`, a mode's default `k`), or the runner's verdict rules
  (roll-up, the pass^k fold, what counts as infra). Never bump it for prose,
  skills, transport, new flags or a refactor that leaves every verdict
  byte-identical — that would invalidate every user's baseline for nothing.
  Say the bump in CHANGELOG.
- **Across two `dataset_version`s only unchanged cases compare** (#372,
  `_unchanged.ts`; `run-cases` pairs two holdout runs of one seal whole):
  the same `content_sha256`, and the same settings that score them. A new `scoring` key owes a line in `LAYERS_OF_SCORING`; without one it
  is taken to change every case, which is safe and compares nothing. A new
  adapter key that decides what is read off a reply owes one in
  `LAYERS_OF_READING`; without it an edit to that key passes unseen.
- **A release is one commit, then a tag on it.** That commit bumps
  `plugin.json` and `_common.HARNESS_VERSION`, renames the CHANGELOG's
  `[Unreleased]` section to the dated version (leaving a fresh, empty
  `[Unreleased]` above it) and condenses it to what the release contains
  (≤ 2,000 tokens, `tests-ts/prose_budget.test.ts`; the long form stays in
  git history), and moves `ci/github-actions.yml`'s `EVALUP_REF`
  to `v<version>` (`tests-ts/ci_template.test.ts` refuses anything else). Once it is on
  `main`, publish a GitHub release `v<version>` on that commit, in the same
  sitting: until then, a template copied from `main` fails at `git fetch`.
  Releases are immutable here, so the tag cannot be redone: check the commit
  before you publish.
- **Every state file declares `schema_version`** (`_common.SCHEMA_VERSION`):
  case files, `adapter.yaml`, `profile.yaml`, `datasets/dataset.yaml`, the run
  manifest, `reports/baseline.json`, `reports/holdout-seal.json` (optimize's
  per-seal noise pair). Bump it when a file's layout changes,
  and teach `validate_cases.checkSchemaVersion` the migration it names.
  Its findings, and `stage_renamed` (a pre-#42 stage name, read as the
  new one), are the WARNs `--strict` does not promote: both are migrations.
  So is `answer_after_interrupt` (#103), which may describe a case written
  right. `plan.json` keeps its own `plan_version` and is rebuilt every
  run, so it carries none.

## Simulated transcripts at run time are walled off (#33 2b)

`evalup sim-run` and `judge-run --packets` write only under a run's
`simulations/` directory, and only after `sim-run begin
--experimental-simulate` wrote `simulations/experiment.json`. Nothing on
the decision path (the runner, `gate.ts`, `stats.ts`, `run_history.ts`,
the seal, optimize) reads that directory, and `tests-ts/sim_run_b.test.ts`
pins it byte for byte. The flag is never a plan key or a profile default.
`simulations-measured.json` ships with the plugin and `sim-run` only
reads it: an entry lands by PR, citing the #33 comment that holds its
run, and no option names another file. `rubrics/goal-reached/v4/` (`sim-run`'s
default) is the rubric both entries measured, byte for byte; edit no
rubric file in place, since its sha256 is in the judge key. `agents/simulated-user.md` is in the
simulator key: editing it restarts the evidence.

## Path convention

Skills, references, and agents run with the CWD set to the **user's app**, not
to the plugin, so a bare `scripts/x.ts` or `docs/x.md` inside them resolves to
the wrong place. One rule, applied throughout:

- Anything executed, or read across skills — a script, a `docs/` page, an
  `agents/*.md`, another skill's `SKILL.md` or `references/` — is written
  `${CLAUDE_PLUGIN_ROOT}/...`.
- A `SKILL.md` pointing into its own `references/` uses a relative markdown
  link, e.g. `[references/run-modes.md](references/run-modes.md)`.
- Paths that belong to the app or its state location (`datasets/`,
  `reports/`, the state dir's own `scripts/smoke.sh`) stay bare and relative
  — they are deliberately *not* plugin paths.

The paths in `README.md` and in the scripts' own docstrings are
repo-relative, for a human reading the source at the plugin root.

## Four decisions the remediation wave left behind

Each was argued out at length, with trade-offs, in the commit that made it.
Do not reopen one without reading that commit.

1. **The judged gate is DERIVED.** `judge.status: calibrated` is necessary, not
   sufficient — the `paths.judge_calibration` sidecar must back it, and every
   failure is a reason on `unjudged`, never an exit code.
2. **`http` or `loops` alone never carries a case to `pass`.** Rollup rules
   5-6 leave out both (the run triggers them, not the case), so an
   all-`unscored` case rolls up `unscored`, never `fail`.
3. **A series is not a pair.** `run_history.ts` keys on `mode` +
   `selecting_split` + the enabled-layer set, and **not** on the app `git_sha`;
   only `status: "ok"` runs join, and it never says "better".
4. **Cost NEVER gates, and its price table is a SIDECAR.** `cost_latency` is a
   capability, not a layer (contract **§5.7**, permanent); `--prices` is per app
   and **not in `plan.json`**; an unknown model withholds the dollars and keeps
   the tokens; a trace-less run cannot be priced at all. Related: **bootstrap
   resampling is DECLINED by name** — never "add a CI" that way; three exact
   tests replaced it.

## Business rules are reported by id, never scored anew

A case's `covers` (#25) names profile.yaml `business_rules` / `risks` ids,
and `validate_cases.ts --profile` resolves them, refuses a gating case or a
canary covering a rule that is not `confirmed` with a human's
`confirmed_by`, and reports the gaps. `expect.answer.rules` (#26) names the
rules a case's answer is **checked** against, and counts as covers for that
refusal. Each listed rule is bound to a check on the case, script first:

- **scripted:** the rule's `check:` in profile.yaml, `must_contain` /
  `must_not_contain` entries the case carries verbatim (the validator
  ERRORs `rule_check_missing` otherwise). The runner's answer layer scores
  them as it scores any entry; nothing new scores anything. The rule's
  optional `self_test:` (`good` / `bad` sample replies, beside `check:`) is
  run by the validator only, through `score_answer.checkReply`, so a sample
  gets the verdict a run would give it. A miss, or an entry with no verdict,
  is an ERROR; a regex entry with no `self_test` is a WARN.
- **judged:** a `form: criteria` rubric criterion with `rule: <id>` on the
  case's pinned rubric, graded by the judge pass and provisional like every
  judged verdict. The tag never reaches the judge's prompt.

`scripts/rule_report.ts` reads the finished run (and `judge/judged.json`)
and attributes those existing verdicts to rule ids in `rules.json`. With
`--cases` (the run's plan, matched by the manifest's per-case sha256) it
also credits a rule with no `check:`, which no case lists, with the
`trajectory` verdict of each case that covers it and asserts
`expect.tools` (generate's "call X" rules), when the rule's own `rule` or
`quote` names one of those tools: a run of 1–4 whole words, compared
lowercase with `_`, `-` and spaces dropped. A pass is credited only when the
check asserted each tool the rule names (the matched `any_of` alternative,
`order` over the `subset` it ignores); a fail only when the failure
(`missing`, `forbidden_violations`) names one of the rule's tools; else the
case is shown as evidence. A rule that says only "tool" gets evidence, never
a verdict; one that names nothing is listed, not credited. A rule left with
no verdict of its own also shows how its covering cases did (`covering`;
"COVERED, FAILED", "covered, mixed", "covered, passed"), and only one no scored case covers
prints "not checked"; its `verdict` in `rules.json` stays `not checked`
either way, since a case can fail on something else (#313). A gate closure
is attributed by `gate.ts`'s own predicate (`_common.closesGate`). Keep it an attribution: **the runner's `rules` row stays `unscored`**, no rule's
`status` ever decides a verdict, and nothing on the decision path (`gate.ts`,
`stats.ts`, `run_history.ts`, the runner, optimize) reads `rules.json`. A
scripted rule reaches a gate only through its case's own verdict; a judged
one never does in v1. `SCORING_VERSION` and `JUDGE_VERSION` did not move.
The quickstart's rule quotes are checked against the `file:line` their
source names, so moving the fixture's `SYSTEM_PROMPT_FRAGMENTS` in
`tests-ts/support/helpdesk.ts` means updating `profile.yaml` (and regenerating
`converted.json`). "Never gates" has one exception, by design of `gate.ts`
(not to be changed for this): `--min-pass-rate` counts every scored
non-canary case, so a `gating: false` case on an unconfirmed rule moves
that floor; `summary.traceability.unconfirmed_non_gating` lists them.

## Five fields are RESERVED

`expect.state`, `seed_state`, `available_tools`, `excluded_tools` (plus
`difficulty`, doc-only). The validator WARNs on each. `run_cases.ts` calls
`environment.seed` / `.reset` / `.snapshot_state` **nowhere** — seed out of
band. **Do not wire one up without a scorer that reads it.**

## The worked example

`examples/quickstart/`, driven by `tests-ts/example.test.ts`. Its inputs are
committed and its run is NOT: edit any YAML there and you must regenerate
`converted.json` (the one-liner is in its README) or a test fails.
`validate_cases.ts --strict` over it must stay at **0 errors and 0 warnings**.

## CI

`.github/workflows/ci.yml` (repo root) runs on pull requests, pushes to
`main`, weekly and by hand. A branch with no PR gets no run, and a run started
by hand (`workflow_dispatch`) does not count as the `ci-ok` that `main`
requires: only a `pull_request` or `push` run does.
**Never report CI as green without reading the run** (`gh run list`,
`gh run view`) for the commit in question.

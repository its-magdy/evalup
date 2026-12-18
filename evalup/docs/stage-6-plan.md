# Stage 6: the rest of the Python tests to `bun:test`

The plan for the last stage of the TypeScript port (umbrella #220; the stage
table is in `git show d1d5f10:evalup/docs/ts-port-handoff.md`, §5). Written
2026-12-18 on `main` at `52550cd`. **Plan only: nothing is ported here.** This
document is deleted by the PR that closes stage 6 (lane Z, §6), like the port
handoff before it. The commit messages keep the reasoning.

**The goal.** Every test in `evalup/tests/` runs as `bun:test` in
`evalup/tests-ts/`, with the same class and test names and the same
assertions. Each Python file is deleted in the PR that ports it. Then Python
leaves the development tools, with three exceptions, each one Python because
the thing it serves is Python (§4.2):

- `scripts/_function_worker.py` runs on the user's interpreter. It keeps
  a 3.9 CI leg.
- `examples/faultdesk/faultdesk.py` is the measured fixture of #33 2b.
- `tests-ts/golden-gen/*.py` record CPython 3.11's answers. Nobody runs them
  in CI.

Every number below was measured on 2026-12-18 (macOS, Bun 1.4.3, Python
3.14.6, node 26 and PyYAML 6.0.3 present) with the script in Appendix A,
unless the text says otherwise.

## 0. Summary

| | |
| --- | --- |
| Python tests today | **1,652** in 35 files, 28,811 lines (`unittest` discovery; 0 skipped, 0 failed) |
| Already twinned in `tests-ts/` (same class and name) | **1** (`test_converse` `TestCookieStyle.test_the_jar_survives_the_process_and_is_deleted_at_the_end`) |
| Still to port | **1,651** |
| …that start a CLI as a subprocess | 1,555 |
| …that use an in-process HTTP fake app | 489 |
| …whose subject is Python (function mode's worker, faultdesk) | 9 + 27 (§4.2) |
| Serial runtime of the Python suite | 285 s of test time (per-test sums; Appendix B) |
| `bun test` today | 545 tests in 42 files: 71 s serial, **17 s with `--parallel`** (10 cores) |
| After stage 6 | ≈ 2,196 `bun:test` tests plus lane 0's own, and no `tests/` |

The work is lane 0 (shared infrastructure, serial), then six lanes in
parallel, then lane Z (CI, docs, deletions). Lane sizes are in §3.

## 1. Inventory

### 1.1 Per file

Remaining work per file. "twinned" means a `test("<name>")` inside
`describe("<Class>")` exists in some `tests-ts/*.test.ts`. A count in a
"needs" column is the number of **remaining** tests that reach the thing,
directly or through a fixture. The script follows names across
`tests/*.py`, so a `RunnerCase` test counts `FakeApp` and `cli`. The needs
columns are regex heuristics, and the script's docstring says how they work.
The test counts are exact: they come from `unittest`'s own loader.

| file | lines | tests | twinned | remaining | cli | ts_const | fake_http | socket | exec_shim | node | python_child | py_ast | pyyaml | faultdesk | run_template | sleep_or_clock | signals | env_locale | git | reads_docs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| test_agreement.py | 469 | 34 | 0 | 34 | 34 | 1 |  |  |  |  |  |  |  |  |  |  |  |  |  | 2 |
| test_authz.py | 560 | 45 | 0 | 45 | 45 |  |  |  |  |  |  |  |  |  |  | 1 |  |  |  |  |
| test_bin.py | 274 | 15 | 0 | 15 | 14 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_business_rules.py | 627 | 31 | 0 | 31 | 31 |  | 9 |  |  |  |  |  |  |  |  |  |  |  |  | 18 |
| test_ci_template.py | 131 | 10 | 0 | 10 |  |  |  |  |  |  |  |  | 2 |  | 6 |  |  |  |  |  |
| test_context_budget.py | 188 | 3 | 0 | 3 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 3 |
| test_converse.py | 1043 | 53 | 1 | 52 | 52 |  | 52 |  |  |  | 1 |  |  |  |  | 4 |  |  |  | 1 |
| test_example.py | 907 | 33 | 0 | 33 | 23 |  | 13 |  |  |  |  |  | 2 |  | 1 |  | 1 |  |  | 17 |
| test_exec.py | 427 | 24 | 0 | 24 | 24 |  |  |  | 24 |  | 24 |  |  |  |  |  |  |  |  | 3 |
| test_fault_app.py | 561 | 27 | 0 | 27 | 8 |  |  |  |  |  | 8 |  |  | 15 |  |  |  |  |  |  |
| test_gate_and_convert.py | 1344 | 73 | 0 | 73 | 73 |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 4 |
| test_jaeger.py | 372 | 17 | 0 | 17 | 17 |  | 17 | 3 |  |  |  |  |  |  |  | 17 |  |  |  | 2 |
| test_judge_run.py | 1027 | 71 | 0 | 71 | 71 |  | 2 |  |  |  |  |  |  |  |  |  |  |  |  | 3 |
| test_multi_turn.py | 1224 | 64 | 0 | 64 | 64 | 3 | 60 |  |  |  | 1 |  |  |  |  | 3 |  |  |  | 3 |
| test_optimize_tools.py | 652 | 29 | 0 | 29 | 27 |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 14 |
| test_pin_baseline.py | 192 | 14 | 0 | 14 | 14 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_plugin_layout.py | 649 | 28 | 0 | 28 | 5 |  |  |  |  |  |  |  |  |  |  |  |  |  | 1 | 26 |
| test_prelook_fix.py | 461 | 23 | 0 | 23 | 22 |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 4 |
| test_probe.py | 1062 | 65 | 0 | 65 | 62 |  | 57 |  |  |  | 2 |  |  |  |  | 1 |  |  |  | 3 |
| test_prose_budget.py | 63 | 3 | 0 | 3 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 3 |
| test_rate_budget.py | 210 | 9 | 0 | 9 | 9 |  | 9 |  |  |  |  |  |  |  |  | 9 |  |  |  | 1 |
| test_review_viewer.py | 846 | 64 | 0 | 64 | 64 |  |  |  |  | 11 |  |  |  |  |  |  |  |  |  |  |
| test_run_cases.py | 3813 | 191 | 0 | 191 | 191 | 18 | 174 |  |  |  | 4 |  |  |  |  | 16 |  |  |  | 5 |
| test_run_history.py | 709 | 48 | 0 | 48 | 47 |  | 1 |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_run_shared_trace.py | 303 | 8 | 0 | 8 | 8 |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 2 |
| test_score_cost.py | 1355 | 58 | 0 | 58 | 57 | 1 | 2 |  |  |  |  |  |  |  |  |  |  |  |  | 1 |
| test_scorers.py | 4008 | 296 | 0 | 296 | 284 |  |  |  |  |  |  | 2 |  |  |  |  |  | 4 |  | 10 |
| test_sent_history.py | 827 | 37 | 0 | 37 | 37 |  | 37 |  |  |  | 2 |  |  |  |  |  |  |  |  |  |
| test_sim_replay.py | 570 | 29 | 0 | 29 | 29 |  | 27 |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_sim_run.py | 618 | 25 | 0 | 25 | 18 |  | 15 |  |  |  |  |  |  |  |  |  |  |  |  | 21 |
| test_sse.py | 476 | 15 | 0 | 15 | 15 |  | 14 |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_strict_json.py | 107 | 6 | 0 | 6 | 6 |  |  |  |  |  |  |  |  |  |  |  |  |  |  |  |
| test_validate_cases.py | 2128 | 161 | 0 | 161 | 161 |  |  |  |  |  |  |  |  |  |  |  | 1 |  |  | 27 |
| test_wait_run.py | 323 | 15 | 0 | 15 | 15 |  |  |  |  |  | 4 |  |  |  |  | 7 |  |  |  |  |
| test_write_artifact.py | 285 | 28 | 0 | 28 | 28 |  |  |  |  |  |  |  |  |  |  |  |  |  |  | 27 |
| **total** | 28811 | 1652 | 1 | 1651 | 1555 | 23 | 489 | 3 | 24 | 11 | 46 | 2 | 4 | 15 | 7 | 58 | 2 | 4 | 1 | 200 |

Besides the test files, `tests/` holds `_cli.py` (65 lines),
`exec_shim.py` (135), `run_shards.py` (85), `run_template.py` (280) and
`trajectory_golden.json`. `tests-ts/scorers.test.ts` already reads that
JSON file.

### 1.2 What the remaining tests need, in words

- **A CLI as a subprocess** (1,555). Through `_cli.cli("x")`, which is
  `scriptArgv` without the dispatcher, or `bin/evalup` (`test_bin`). Python
  starts them with `subprocess.run(..., text=True)` in 109 places. That
  decodes UTF-8 *and turns `\r\n` and `\r` into `\n`*, so a TS port must
  decode stdout the same way (§2, `run()`).
- **An in-process HTTP fake app** (489). Nine Python classes:
  - `test_run_cases`: `FakeApp` with `_Handler` (HTTP/1.0, `status None` =
    drop the connection).
  - `test_example`: `HelpdeskApp` (HTTP/1.1).
  - `test_sent_history`: `StubApp` and `HistoryApp`.
  - `test_sse`: `RawApp`.
  - `test_jaeger`: `StubJaeger`.
  - `test_converse`: `OrderApp` and `ServerIdApp`.
  - `test_multi_turn`: `LicenceApp`.

  Each runs on a thread, so it answers while the test blocks in
  `subprocess.run`. **In Bun this does not carry over (measured):** an
  in-process `Bun.serve` cannot answer while the same process sits in
  `Bun.spawnSync`. `curl` against it timed out after 3 s (exit 28). The same
  request through async `Bun.spawn` was answered in 15 ms. Every test with a
  fake app must start its CLI asynchronously.
- **Raw sockets** (3, `test_jaeger`): a listener that never answers, and
  a port bound and then closed so the connection is refused.
- **`exec_shim.py`** (24, `test_exec`; `tests-ts/exec.test.ts` uses it too).
  This is the `invocation.mode: exec` stand-in app. It is a fake app and not
  a Python subject: exec mode is language-agnostic. It ports to TS (§3,
  lane 4).
- **The Python interpreter as a child** (46):
  - 24 run `exec_shim.py` under `sys.executable`.
  - 9 are **function mode**, where the subject *is* the Python worker:
    `test_run_cases` `TestFunctionMode` ×4, `test_probe`
    `TestSecondReview.test_function_mode_*` ×2, `test_sent_history`
    `TestOtherModesReceiveTheArray.test_function_mode`, `test_multi_turn`
    `TestFunctionModeConversation.test_client_id_in_function_mode`, and
    `test_converse` `TestPreflightAndScenario.test_function_mode_without_a_history_is_refused`.
  - 8 serve faultdesk.
  - 4 (`test_wait_run`) use `python -c "import time; time.sleep(30)"` only as
    a long-lived process whose argv looks like a runner. Any process with
    that argv will do.
  - 1 (`test_sent_history.test_exec_mode`) uses a Python script as an exec
    app.
- **`node`** (11, `test_review_viewer`) boots the generated page's JS. The
  tests are `skipUnless(node)`. `bun -e HARNESS page` gives the same
  `process.argv` shape as `node -e HARNESS page` (measured), so Bun can boot
  the page and the skip disappears.
- **Python's parser** (2, `test_scorers` `TestDeclaredPythonFloor`):
  `ast.parse(..., feature_version=(3, 9))` over the Python sources. After
  stage 6 those are the worker, faultdesk and the golden generators. These
  tests stay, as `bun:test` starting `$EVALUP_TEST_PYTHON -c`.
- **PyYAML** (4): `test_ci_template` and `test_example`. `_yaml11` replaces
  it: the YAML 1.1 reading PyYAML gave, `on:` read as `true` included. The
  `skipUnless(yaml)` and `skipTest("PyYAML not installed")` go away.
- **faultdesk in-process** (15 through `fd.`, 19 importing it). They use
  `fd.respond` (13 sites), `fd.ALL_FAULTS`, `FALLBACK`, `ORDERS`, `SEED` and
  `FaultdeskApp`. faultdesk's own CLI covers most of this: `reply`, `serve`,
  `truth`, `packet` and `score`. A small `pyEval` helper (§2) covers the
  constants.
- **`run_template.py`** (7 via `test_ci_template`, plus CI's `ci-template`
  job) becomes a Bun script.
- **Clocks and sleeps** (58): pacing, `--not-before`, trace waits,
  `wait_run`, `rate_budget`'s `FakeClock`, and slow responders. Three tests
  run over 4 s (Appendix B). `bun:test`'s default limit is 5 s per test.
- **Docs read at run time** (200). Plain file reads with no special need.
- **Assertions.** Counted across the remaining files: 3,116 `assertEqual`,
  952 `assertIn`, 354 `assertNotIn`, 182 `subTest`, 28 `assertAlmostEqual`,
  14 `assertRegex` and 5 `assertNotRegex`, plus about 25 file-local
  `assert_*` helpers. Python's `==` treats `1 == 1.0` as true and ignores
  dict order. `assertRegex` is Python `re`. `subTest` keeps going after a
  failure. None of that matches `expect().toEqual` or a native `RegExp`
  (§2, `support/assert.ts`).

### 1.3 Fixtures shared between files

Python test files import fixtures from each other. A lane cannot delete
a file while another lane's Python still imports it:

| imported from | what | by |
| --- | --- | --- |
| `test_run_cases` | `FakeApp`, `make_case`, `make_adapter`, `make_plan`, `RunnerCase`, `ok_responder`, `span`, `otlp`, `RUNNER`, `SCRIPTS` | converse, exec, jaeger, multi_turn, probe, rate_budget, run_history, run_shared_trace, score_cost, sent_history, sim_replay, sim_run, sse, wait_run |
| `test_sse` | the AG-UI stream builders | converse, probe, sent_history, sim_run |
| `test_example` | `ROOT`, `ExampleCase` (and `HelpdeskApp`) | business_rules, judge_run, sim_run |
| `test_multi_turn` | `conversation_case`, `ConversationCase`, `with_conversation` | exec, sent_history |
| `test_converse` | `ConverseCase`, `say`, `scenario`, `stop` | sim_replay |
| `test_judge_run` | `JudgeRunTest` | sim_run |
| `test_context_budget` | `tokens` | prose_budget |
| `run_template` | the step runner | ci_template |

None of the imported classes defines a test, so no test runs twice (checked:
every collected test's class is defined in its own file). One test is
inherited inside its file:
`test_run_shared_trace.TestDistinctIdsUnchangedAtK3.test_a_distinct_id_run_matches_the_run_without_the_rule`.
It is ported under that `describe` too.

### 1.4 Other measured facts the plan rests on

- **`bunfig.toml`'s `[test] timeout` is ignored** by Bun 1.4.3. A 300 ms
  test passed with `timeout = 100` in the file and failed with
  `--timeout 100` on the command line. The limit must be passed as a flag.
- **`bun test --parallel`** (file-level workers, isolated) and
  **`--shard=i/n`** with `--timings` exist in 1.4.3. The current suite runs
  in 71 s serial and 17 s with `--parallel`, with the same results.
- **`unittest` exits 5 when no test ran** on 3.12+ (measured on 3.14). It
  exits 0 on 3.9. CI's Python matrix has a 3.13 leg. A shard whose files
  are all deleted mid-stage would fail there (§5, R6).
- Python 3.14 runs the whole suite in four parallel shards with 0 failures
  and 0 skips. The shard walls were 64, 62, 110 and 53 s on this machine.
- A local `bun test` in a worktree without `bun install` reports 1 error,
  because `build_vendor_yaml.ts` cannot find `esbuild`. That is the
  environment, not a regression.

## 2. Lane 0: shared infrastructure

Lane 0 is one PR into `stage-6`, merged before any other lane starts. Until
lane Z, its files are **frozen** for lanes 1 to 6. If a lane needs a new
shared helper, it opens a small PR into `stage-6` (a "0-b" PR), reviewed
like any other, and rebases onto it. A lane never edits a `support/` file
inside its own PR. The one stated exception is `support/helpdesk.ts`
(below), which lane 6 owns after lane 0.

**0.1 Untangle the Python fixtures.** This keeps the Python suite running
unchanged while lanes delete files in any order. The shared definitions in
§1.3 move out of `test_*.py` into non-test modules: `tests/_fx_runner.py`,
`_fx_sse.py`, `_fx_example.py`, `_fx_multi_turn.py`, `_fx_converse.py`,
`_fx_judge.py` and `_fx_budget.py`. `run_template.py` stays where it is,
because lane 6 owns both of its users. Every importer is re-pointed. After
the move, no `test_*.py` imports another `test_*.py`, and a check in lane 0
enforces that. The Python count stays at 1,652. lane Z deletes these files.

**0.2 Delete the one duplicate.** `test_converse`
`TestCookieStyle.test_the_jar_survives_the_process_and_is_deleted_at_the_end`
already has its twin in `converse.test.ts`.

**0.3 `tests-ts/support/`.** New TS modules, each with its own tests:

- `proc.ts`: what `_cli.py` and `subprocess` gave the tests.
  - `cli(name)`: `scriptArgv(scripts/<name>.ts)`. It accepts the `.py` and
    `.ts` suffixes `_cli.cli` accepts.
  - `bunArgv(path)`.
  - `run(argv, {env, cwd, input, timeoutS})`. It is **async** (`Bun.spawn`)
    and resolves to `{code, stdout, stderr, stdoutBytes}`. stdout and stderr
    are decoded as `text=True` did: strict UTF-8 and universal newlines.
    `env` takes `null` to delete a key, as the Python `invoke(env=)` did.
  - `start(argv, opts)`: the `Popen` form, with `pid`, `kill(sig)`,
    `wait()` and the output streams.
  - `PYTHON` (from `twins.ts`).

  `runSync` exists only for tests with no in-process server. A lint test
  refuses `spawnSync` in any test file that imports `support/http.ts`.
- `http.ts`: one fake-app core on **`node:net`**, emulating
  `BaseHTTPRequestHandler`, so behaviour stays at the byte level:
  - a per-app HTTP/1.0 (close after the response) or HTTP/1.1
    (keep-alive) mode;
  - header names exactly as sent, with `dict(self.headers)`'s semantics for
    a repeated header;
  - the request body parsed with `_pyjson.loads`, where a parse error means
    `{}`;
  - the payload written with `_pyjson.dumps`, which keeps Python's `", "`
    and `": "` separators;
  - a `null` status drops the connection;
  - responders may be async. A slow responder awaits `Bun.sleep` and never
    blocks.

  `FakeApp`, `StubApp`, `RawApp` and the `HelpdeskApp` handler are thin
  wrappers over it. The file-local apps (`StubJaeger`, `OrderApp`,
  `LicenceApp` and so on) are ported by their lanes on top of the core. A
  **parity test** sends the same requests to the Python `FakeApp` and the TS
  one, and compares the response bytes, minus `Date`/`Server`. It is
  temporary, and lane Z deletes it with the Python fakes.
- `runner.ts`: `RUN_ID`, `makeCase`, `makeAdapter`, `makePlan` (key order as
  the Python literals, through `PyDict`), `okResponder`, `span`, `otlp`, and
  `runnerFixture(responder)`. The last gives a `describe` what `RunnerCase`
  gave a class: `tmp`, `state`, `app`, `invoke()`, `outDir()`, `read()` and
  `jsonl()`, with set-up and clean-up through `beforeEach`/`afterEach`.
- `sse.ts`: `test_sse`'s stream builders.
- `example.ts` and `helpdesk.ts`: `ROOT`, `ExampleCase`'s set-up, and the
  suite's `HelpdeskApp` with `SYSTEM_PROMPT_FRAGMENTS`, ported from
  `test_example.py`. `SYSTEM_PROMPT_FRAGMENTS` goes at the top of
  `helpdesk.ts`, because the quickstart cites it by line (lane 6, below).
  `examples/quickstart/demo.ts` keeps its own copy, so `TestDemo` still
  compares two implementations.
- `assert.ts`: `unittest`'s assertions with Python's semantics, so that
  "same assertions" can be checked:
  - `assertEqual` and `assertNotEqual` use `_pyjson.pyEq`: `1 == 1.0`, dict
    order ignored. The failure message carries a readable diff.
  - `assertIn` and `assertNotIn` test a substring for a string, a member by
    `pyEq` for a list, and a key for a dict.
  - `assertAlmostEqual` uses `round(a-b, places) == 0`, Python's rule and
    not `toBeCloseTo`'s.
  - `assertRegex` and `assertNotRegex` go through **`_pyre`**, because the
    patterns are Python `re`.
  - also `assertCountEqual` and `assertIs`.
  - `subTests(label, cases, fn)` runs every case, collects the failures
    with their parameters, and throws once at the end. That is
    `unittest`'s `subTest` behaviour (182 sites). It also keeps one
    `bun:test` test per Python test, so the counts hold.
- `py.ts`: `pyEval(code, {path})` runs `PYTHON -c` and returns parsed JSON.
  It is only for tests whose subject is Python: faultdesk's constants, and
  the 3.9 parse check.

`twins.ts` stays. `runCli` (spawnSync) and `captureMain` remain for the
in-process twins.

**0.4 The ledger** makes it impossible to drop a test silently:

- `tests-ts/stage6/python-tests.txt` lists the 1,652 ids
  (`test_x.py::Class.method`), generated with Appendix A's `--tests` at the
  umbrella's base. It is frozen, and a test asserts that it holds 1,652
  lines.
- `tests-ts/stage6/excluded-L<n>.json` has one file per lane, empty at the
  start. An entry is `{id, reason, approved_by}`, and the owner signs off on
  each.
- `tests-ts/stage6-ledger.test.ts` checks that every listed id is in
  **exactly one** state:
  - *python*: `PYTHON` runs `unittest`'s loader over what is left of
    `tests/`;
  - *ts*: a literal `describe("Class")`/`test("method")` exists in
    `x.test.ts` or `x_*.test.ts` for `test_x.py`;
  - *excluded*.

  An id in no state has been dropped. An id in two states has been ported
  without deleting the Python. A Python id that is not on the list is a new
  Python test, which is not allowed during stage 6 (§5, R9).

  lane Z deletes the ledger after its last run shows 1,652 = *ts* +
  *excluded*.

**0.5 Bun test settings.**

- `package.json`'s `test` script and CI pass `--timeout` as a flag (§1.4).
  Lane 0 sets 30 s as a floor for subprocess-heavy tests. Tests that wait on
  purpose (Appendix B) set their own limit.
- CI's `ts` job switches to `bun test --parallel --timeout=…`, and its
  `timeout-minutes` goes from 5 to 10.
- During the stage, the Python `tests` job skips a shard glob that matches
  no file, instead of letting a 3.13 leg exit 5 (§1.4). This is lane 0's
  only `ci.yml` change besides `ts`.

**Lane 0 exit.**

- The Python suite still runs 1,651 tests (1,652 minus the duplicate),
  serial and in shards.
- `bun test` is green with lane 0's tests.
- The parity test passes.
- The ledger test passes, with 1,651 *python* and 1 *ts*.
- Review is done.

### 2.1 Lane 0 as built: decisions beyond the text above

Recorded by the lane 0 PR, where §2 was silent or did not fit.

- **`test_example.py` keeps `SYSTEM_PROMPT_FRAGMENTS` on lines 80–83.** The
  quickstart cites those lines, so the fragments could not move to
  `_fx_example.py`. Everything after them that other files use moved:
  `HelpdeskApp`, `ANSWERS`, `OUT_OF_SCOPE`, `ExampleCase`,
  `load_converted`, `strip_comments`. A comment above the fragments was
  reworded and padded so the line numbers hold. Until lane 6 re-points
  them, three prose citations name `tests/test_example.py` for things now in
  `_fx_example.py` (profile.yaml's `risk-real-zero` "ANSWERS", demo.ts's and
  the quickstart README's "HelpdeskApp").
- **What each `_fx_*` module took beyond §1.3's names:** `_fx_multi_turn`
  also has `LicenceApp`, `licence_case`, `TRACE` and `OTHER`, because
  `ConversationCase` uses them. `_fx_converse` has `OrderApp`, the default app
  of `ConverseCase`, plus `CONVERSE` and `FORBIDDEN`. `_fx_judge` has
  `script`, `rubric_entry` and the constants. `_fx_sse` has `INTERRUPT`.
  `_fx_budget` has `TOKENS_PER_WORD`.
- **The no-cross-import check is in `stage6-ledger.test.ts`, not in Python.**
  A Python test would change the frozen 1,652, and the ledger refuses a new
  Python id. The same `PYTHON` run reads every `tests/*.py` with `ast` and
  fails on any import of a `test_*` module, `_fx_*` included.
- **The ledger's ids** were generated from an archive of `origin/stage-6`
  at `74f4d83`, with Appendix A unchanged: 1,652 ids, 1 twinned, as in
  §1.1. The *ts* state does not count `test.skip` or `test.todo`, because
  neither runs.
- **`package.json` had no `test` script.** It has one now, and `test:ts` is
  the same: `bun test --parallel --timeout=30000`. CONTRIBUTING.md's check
  line says `bun run test`. `bunfig.toml`'s `[test]` comment says why there
  is no `timeout` key. `tests/run_shards.py` skips an empty glob as CI does.
- **The core emulates CPython 3.11**, the dev pin and `ts`'s Python: its
  status phrases (3.13 renamed 413, 414, 416 and 422) and its `send_error`
  page (3.13 added a `<style>` block). `Server:` says `BaseHTTP/0.6
  Python/3.11`. The parity test leaves those four codes out and removes the
  `<style>` block before comparing. It passes on 3.11 and 3.14. It also
  covers `HelpdeskApp`, because that is the one HTTP/1.1 (keep-alive) app.
- **The apps start asynchronously** (`await FakeApp.start(responder)`),
  because `listen` is asynchronous. `close()` also cuts open connections. A
  Python daemon thread outlived its test, but R8 wants nothing left over.
- **`runSync`'s own tests are in `support/proc-sync.test.ts`**, because the
  lint refuses `runSync` in a file that starts an app, and
  `proc.test.ts` starts one. The lint also refuses `execSync`,
  `execFileSync`, `runSync` and `twins.ts`'s `runCli`. It follows imports, so a
  lane fixture that imports `runner.ts` counts as reaching `http.ts`.
- **`assert.ts` refuses `undefined`.** It usually means a missing key read
  with `.get(k)`, where Python's `d[k]` would have raised. Read keys with
  `at()` (throws) or `get()` (returns null). An object-literal key that looks
  like an integer is refused too, because JavaScript reorders it. Write that
  dict as `new PyDict([...])`.
- **Lane branches are `stage-6-lane-<n>`, not `stage-6/lane-<n>`.** A ref
  `refs/heads/stage-6/…` cannot exist next to the branch `stage-6`, and
  the push is refused.
- **Bun kills a timed-out test's children** ("killed 1 dangling process"). A
  fixture that shares a Python child across tests (`beforeAll`) loses it
  when one test times out, and every later test in the file then fails.

**After lane 0's review and verify** (both by a second model):

- **The ledger counts only what runs.** Block comments are blanked first. A
  `describe.skip`/`.todo` hides everything inside it. A `.skip`, `.todo` or
  `.failing` test is not counted. `.only` in any test file fails the ledger,
  because it silently stops its siblings. `.skipIf`/`.if` count, because a
  platform guard is legitimate and the lane's reviewer reads the condition.
  A literal `true`/`false` condition fails the ledger.
- **`assert.ts` no longer passes what unittest fails** in five places:
  `assertGreaterEqual`/`assertLessEqual` on a NaN, `assertRegex` with an
  empty pattern, a set holding both `1` and `true`, `assertIs` on two
  numbers (refused: JS cannot tell `1` from `1.0`, so use `assertEqual`),
  and `assertIn` with a lone surrogate (now by code point).
  `assertAlmostEqual` refuses `places` and `delta` together.
- **Still different, on the safe side or documented:** a NaN compared with
  itself in a list (Python's identity shortcut) fails here; Python passes it.
  A plain object key like `"1"` is refused; write a `PyDict`.
- **`http.ts`:** a request line over 65,536 bytes is a 414 with its status
  line; the 100-header cap counts the blank line, as CPython's
  `_read_headers` does, and the 431 page carries CPython's explain text;
  an HTTP/1.1 app answers `Expect: 100-continue` before reading the body.
  Each has a parity case.

**The API lanes 1–6 use.** It is frozen, and a change needs a 0-b PR.

| module | exports |
| --- | --- |
| `proc.ts` | `cli`, `bunArgv`, `BUN`, `PYTHON`, `ROOT`, `SCRIPTS`. `run(argv, {env, cleanEnv, cwd, input, timeoutS})` resolves to `{code, stdout, stderr, stdoutBytes, stderrBytes}`. `start()` returns a `Child` with `pid`, `readline`, `poll`, `wait`, `communicate`, `kill`, `terminate` and `sendSignal`. Also `runSync`, `TimeoutExpired`, `decodeText`, `useCleanups().add` and `reapAll` |
| `http.ts` | `HttpApp(handler, {protocol, methods, port})`, where a handler maps `{method, path, version, headers, body}` to `{status, reason, headers, body}`. `FakeApp.start(responder)` (`calls`, `baseUrl`, `close`), `RawApp.start`, `StubApp.start`, `RequestHeaders`, `closeAllApps` |
| `runner.ts` | `RUN_ID`, `RUNNER`, `makeCase(id, overrides)`, `makeAdapter(url, overrides)`, `makePlan(state, url, cases, overrides)`, `span(t, s, op, name, {start, end, attrs})`, `otlp`, `okResponder`, `pd`, `update`, `stdoutJson`. `runnerFixture(responder)` gives `tmp`, `state`, `app`, `invoke`, `invokeNoWait`, `outDir`, `read`, `jsonl` and `addCleanup` |
| `sse.ts` | `stream(events, {terminate})`, `textMessage`, `toolCall(cid, name, ...deltas, {result})`, `agentRun(...parts, {end})`, `STARTED`, `FINISHED`, `INTERRUPT`, `EVENT_STREAM`, `RawApp` |
| `example.ts` | `ROOT`, `EXAMPLE`, `STATE`, `RUNNER`, `RUN_ID`, `loadConverted`, `stripComments`. `exampleFixture()` gives `tmp`, `state`, `app`, `converted`, `buildPlan`, `invoke`, `verify`, `outDir` and `read` |
| `helpdesk.ts` | `SYSTEM_PROMPT_FRAGMENTS` (lines 5–8), `SYSTEM_PROMPT`, `ANSWERS`, `OUT_OF_SCOPE`, `HelpdeskApp.start({port})` (`seen`, `render`) |
| `assert.ts` | `assertEqual`, `assertNotEqual`, `assertTrue`, `assertFalse`, `assertIsNone`, `assertIsNotNone`, `assertIs`, `assertIsNot`, `assertIn`, `assertNotIn`, `assertAlmostEqual(a, b, {places, delta, msg})`, `assertNotAlmostEqual`, `assertRegex`, `assertNotRegex`, `assertCountEqual`, `assertGreater`, `assertGreaterEqual`, `assertLess`, `assertLessEqual`, `assertIsInstance(x, "float")`, `assertRaises` (async), `failTest`, `subTests(label, cases, fn)`, `withSubTests`, `pyEqual`, `toPy` |
| `py.ts` | `pyEval(expr, {path, setup, env})`, `pyRun(args, opts)` |

## 3. Lanes 1–6

### 3.1 Rules every lane follows

1. A Python test is ported with **the same class (as `describe`), the same
   name and the same assertions**, through `support/assert.ts`. A `subTest`
   loop stays one test and uses `subTests`. A fixture may be rewritten, but
   the assertion may not be weakened.
2. A Python file and its port go in the **same commit**: the TS lands and
   the Python file is deleted. One commit per Python file, so every commit
   keeps the ledger green. One PR per lane, into `stage-6`.
3. Tests go into the twin file named after the Python file
   (`test_x.py` → `x.test.ts`). When a file gets too big, `x_b.test.ts`,
   `x_c.test.ts` and so on, as `scorers_b.test.ts` does now. A lane edits
   only its own files (§3.3). Lane-local fixtures go in
   `tests-ts/fixtures/<lane>-*.ts`.
4. A test that cannot or should not move goes in the lane's `excluded`
   file with a reason, and the owner approves it in review. **No exclusion
   is expected**: every test in the inventory has a route in §3.3.
5. Never `spawnSync` while an in-process app is up. Never a native `RegExp`
   on a pattern taken from a Python test. Never `JSON.parse` on output a
   test compares as Python would: use `_pyjson.loads`. Never `toEqual` on a
   `PyDict`.
6. Each lane PR ends with the ledger green, `bun run typecheck`,
   `bun run lint:ts`, `bun test --parallel`, and the remaining Python suite
   green on CI.
7. Docs and code comments outside `tests-ts/` that name a deleted Python
   file are **not** fixed in the lanes. They are 77 lines in 23 files, and
   CONTRIBUTING.md alone is touched by every lane. lane Z fixes them in one
   sweep. Two exceptions: a lane fixes such comments in its own
   `tests-ts/` files (30 lines in 25 files today), and lane 6 fixes the
   quickstart's citations.

### 3.2 Sizes

Balanced on Python lines and fake-app share, with runtime beside them.
Lane 1 is heaviest in kind (fixtures, timing, function mode), and lane 2 is
heaviest in count but mechanical.

| lane | Python files | tests | lines | fake_http | function mode | clock | runtime |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 runner | 5 | 240 | 5,021 | 200 | 4 | 49 | 92 s |
| 2 scorers | 3 | 347 | 4,675 | 0 | 0 | 1 | 24 s |
| 3 suite and gate | 5 | 319 | 4,834 | 1 | 0 | 0 | 33 s |
| 4 conversations and transports | 6 (+ `exec_shim.py`) | 222 (221 + the duplicate lane 0 removes) | 4,567 (+135) | 190 | 3 | 7 | 64 s |
| 5 judge, cost, probe | 5 | 253 | 4,531 | 76 | 2 | 1 | 38 s |
| 6 repo, docs, tools | 11 (+ `run_template.py`) | 271 | 5,183 (+280) | 22 | 0 | 0 | 33 s |
| **total** | 35 | **1,652** | 28,811 | 489 | 9 | 58 | 285 s |

### 3.3 Each lane

**Lane 1: runner.** Deletes `test_run_cases.py` (191), `test_run_shared_trace.py`
(8), `test_rate_budget.py` (9), `test_jaeger.py` (17) and `test_wait_run.py` (15).
- Extends `run_cases.test.ts` (and `run_cases_b.test.ts` onward),
  `rate_budget.test.ts`, `jaeger.test.ts` and `wait_run.test.ts`. Creates
  `run_shared_trace.test.ts`.
- Needs:
  - `runnerFixture`, on almost every test;
  - function mode ×4, which stays on the real worker and Python;
  - `StubJaeger`, plus a never-answering listener and a closed port;
  - `--not-before`, `TestOneWaitPerCase` and `TestPreflightJoinWaits`, the
    slowest tests in the suite;
  - `wait_run` checks a fake runner's argv through `ps`. Instead of
    `python -c sleep`, start `process.execPath -e "setTimeout(()=>{},3e4)"`
    with the same trailing argv. It must check that `ps` shows the argv on
    Linux and macOS.

**Lane 2: scorers.** Deletes `test_scorers.py` (296), `test_authz.py` (45) and
`test_strict_json.py` (6). Moves `tests/trajectory_golden.json` to
`tests-ts/golden/`.
- Extends `scorers.test.ts` and `scorers_b.test.ts` (adding `scorers_c…` as
  needed). Creates `authz.test.ts` and `strict_json.test.ts`.
- Needs: subprocess CLIs only, plus `assert_clean_error`-style helpers.
  - `TestDeclaredPythonFloor` (2) stays, through `pyEval`/`PYTHON` over the
    Python that remains.
  - `TestEncodingContract`'s locale tests (4) set
    `LC_ALL=C`/`PYTHONUTF8=0`/`PYTHONCOERCECLOCALE=0` on a Bun child, and
    still assert the verdict is byte-identical. Its source scan of
    `scripts/*.py` now finds only the worker, and that is still a real
    check.

**Lane 3: suite and gate.** Deletes `test_validate_cases.py` (161),
`test_gate_and_convert.py` (73), `test_pin_baseline.py` (14),
`test_prelook_fix.py` (23) and `test_run_history.py` (48).
- Extends the five existing twins: `validate_cases`, `gate_and_convert`,
  `pin_baseline`, `prelook_fix` and `run_history` `.test.ts`.
- Needs:
  - subprocess CLIs and `git` repos in temp dirs;
  - one `FakeApp` (`run_history`);
  - `TestConvertSuiteSelfCheck`, which already takes the TS answer only;
  - `prelook_fix`'s root-only skip, kept as `test.skipIf(euid === 0)`;
  - `validate_cases` has the most `subTest`s (33).

**Lane 4: conversations and transports.** Deletes `test_multi_turn.py` (64),
`test_converse.py` (52 left after lane 0), `test_sent_history.py` (37),
`test_sse.py` (15), `test_sim_replay.py` (29), `test_exec.py` (24) **and
`tests/exec_shim.py`**.
- Extends the six existing twins. Creates `tests-ts/fixtures/l4-exec_shim.ts`,
  the stand-in app as a Bun script started with the plugin's flags.
  `exec.test.ts` (lane 4's file) switches to it.
- Needs:
  - the `OrderApp`, `ServerIdApp`, `LicenceApp`, `StubApp`, `HistoryApp` and
    `RawApp` fakes on the core;
  - `test_multi_turn`'s and `test_converse`'s own fixtures, lane-local now;
  - converse's pacing tests, the source of #202's 3.9 flake;
  - `flock` contention;
  - function mode ×3, which stays on Python;
  - `test_sent_history.test_exec_mode`'s exec app, which becomes a Bun
    script.

  The shim's `--detach` starts a grandchild in a new session (`setsid`).
  The TS version uses `node:child_process.spawn({detached: true})`, which
  gives the child its own process group (measured on macOS: PGID = PID). The
  lane checks on Linux that it is also a new session, and the
  process-group-kill tests show it.

**Lane 5: judge, cost, probe.** Deletes `test_probe.py` (65),
`test_judge_run.py` (71), `test_score_cost.py` (58), `test_agreement.py` (34)
and `test_sim_run.py` (25).
- Extends `judge_run`, `score_cost`, `agreement` and `sim_run` `.test.ts`.
  Creates `probe.test.ts`.
- Needs:
  - `FakeApp`, the SSE builders and `ExampleCase`, all shared;
  - `JudgeRunTest`, lane-local;
  - function mode ×2 in `probe`;
  - `sim_run`'s byte-for-byte rubric checks, which are file reads.

**Lane 6: repo, docs, tools.** Deletes these files and `tests/run_template.py`:

| file | tests |
| --- | --- |
| `test_review_viewer.py` | 64 |
| `test_example.py` | 33 |
| `test_business_rules.py` | 31 |
| `test_plugin_layout.py` | 28 |
| `test_optimize_tools.py` | 29 |
| `test_fault_app.py` | 27 |
| `test_write_artifact.py` | 28 |
| `test_bin.py` | 15 |
| `test_ci_template.py` | 10 |
| `test_context_budget.py` | 3 |
| `test_prose_budget.py` | 3 |

- Creates a `.test.ts` for each of them except `business_rules` and
  `fault_app`, which it extends. Also creates `tests-ts/tools/run_template.ts`,
  which reads the template with `_yaml11` and needs no PyYAML.
- Owns, during the parallel phase:
  - `examples/quickstart/*`. **The quickstart's "app repo" is
    `tests/test_example.py`.** `profile.yaml` cites `tests/test_example.py:80`
    and `:81`, `findings.md` cites `:83`, and `plan.template.json`, the README
    and `expected-run-tree.txt` name the file.
    `test_example` asserts `^tests/test_example\.py:\d+$` and reads the
    quoted line, and `test_business_rules` asserts
    `tests/test_example.py:82`. Lane 6 re-points every citation to
    `tests-ts/support/helpdesk.ts:<line>` and updates those assertions'
    expected strings in the same commit. This is the only assertion
    *value* a lane changes, and it follows a moved file. That coupling is
    why `test_business_rules` sits in lane 6 and not lane 5.
  - `support/helpdesk.ts`.
  - the `ci-template` job in `ci.yml`: `bun tests-ts/tools/run_template.ts
    --keep`, with no `setup-python` and no `pip install pyyaml`.
    `test_ci_template` asserts what that job runs.
- Needs:
  - `test_fault_app`: faultdesk **stays Python** (§4.2). Its tests drive it
    through `PYTHON faultdesk.py reply|serve|truth|packet|score` and
    `pyEval` for the constants. `fd.respond` has 13 call sites, some in
    loops. If starting a process per call costs too much, a batch form
    (`reply` over JSONL on stdin) goes into `support/py.ts` through a 0-b
    PR, never into faultdesk.
  - `test_review_viewer`'s booted pages run under `bun -e`. They must not
    skip.
  - `test_bin` includes the hostile-directory and `BUN_OPTIONS` tests and
    the symlinked plugin path.

## 4. The end state

### 4.1 `.github/workflows/ci.yml`

| job | today | after stage 6 |
| --- | --- | --- |
| `tests` | Python 3.9/3.11/3.13 × 4 `unittest` shards, plus Bun and node | **deleted** |
| `worker` | — | **new.** `setup-python` for `["3.9", "3.13"]` (the floor and a current release; 3.11 runs in `ts`) and Bun at the pin. Runs `bun test --timeout=… -t '[Ff]unction[ _]?[Mm]ode'` with no `EVALUP_PYTHON`, so the worker runs on that leg's `python3`. That covers the 9 ported function-mode tests and the existing TS ones ("function mode's prints"). It fails when fewer tests ran than the count in the job, which stops a renamed test from passing the filter silently. Lane Z measures whether the whole `bun test` is green on 3.9. If it is, the filter goes and the leg runs everything. |
| `lint` | ruff over `evalup/` | **kept**, over what remains: `_function_worker.py`, `examples/faultdesk/faultdesk.py`, `evals/fixtures/helpdesk_server.py` and `tests-ts/golden-gen/*.py`. `target-version = "py39"` stays, because it is load-bearing for the worker. The `tests/*.py` per-file ignores go. |
| `cli-help` | 31 CLIs through `bin/evalup` | unchanged |
| `ci-template` | Python 3.13 + PyYAML runs `tests/run_template.py` | Bun 1.4.3 only. Runs `bun tests-ts/tools/run_template.ts --keep` (lane 6). |
| `ts` | tsc, oxlint, `bun test` on two Bun legs, Python 3.11 | the same with `bun test --parallel --timeout=…` and `timeout-minutes: 10`. Python 3.11 stays for function mode, faultdesk, the pipe harnesses and the 3.9 parse check. The `setup-node` step is not needed (it was only in `tests`). Shards (`--shard`/`--timings`) only if a measured run exceeds about 5 min on the 4-vCPU runner. |
| `ci-ok` | `needs: [tests, lint, cli-help, ci-template, ts]` | `needs: [worker, lint, cli-help, ci-template, ts]`. `main-guard` requires only `ci-ok`, so dropping `tests` needs no ruleset change. |

The header comment and the shard env (`SHARD_1`–`SHARD_4`) and its guard
step go. The "every test file in exactly one shard" property is not needed
with `--parallel`, which collects every file.

### 4.2 What stays Python, and why

| file | why it stays | checked by |
| --- | --- | --- |
| `scripts/_function_worker.py` | Function mode imports the user's Python module, which Bun cannot do. It ships, and runs on the user's interpreter, 3.9 or newer. | `worker` (3.9, 3.13), `ts` (3.11), ruff (py39), `TestDeclaredPythonFloor` |
| `examples/faultdesk/faultdesk.py` | The measured fixture of #33 2b. `simulations-measured.json` and the recorded transcripts were made against this program, and `truth` records its sha256. A rewrite would be a different fixture that needs re-measuring, which is out of stage 6. | `fault_app.test.ts` through its CLI, ruff |
| `evals/fixtures/helpdesk_server.py` | The app under test in the `claude plugin eval` cases. A Python target app is part of what those evals exercise. It is not a dev tool. | ruff |
| `tests-ts/golden-gen/*.py` | They record CPython 3.11's answers, which the goldens hold. Regenerating a golden needs CPython by definition (`uv run --python 3.11`). Not in CI. | ruff |

Everything else that was Python goes: `tests/` entirely, including
`_cli.py`, `run_shards.py`, `run_template.py`, `exec_shim.py` and the
`_fx_*.py` modules.

### 4.3 The documents

- **`evalup/CONTRIBUTING.md`.** The checks become `bun install
  --frozen-lockfile && bun run typecheck && bun run lint:ts && bun test`,
  plus `ruff check --config ruff.toml .` for the four Python files above,
  with a note on the Python 3.9+ needed for function mode's tests. The
  "Python suite" paragraph, the `run_shards.py` and pytest-xdist notes go.
  Every `tests/test_x.py` named as the pin of a rule becomes its
  `tests-ts/x.test.ts`: `test_bin`, `test_plugin_layout`,
  `test_optimize_tools`, `test_context_budget`, `test_prose_budget`,
  `test_sim_run`, `test_example` and `test_ci_template` are all named there.
- **Root `CLAUDE.md`.**
  - The Layout bullet: Python left = the worker, plus faultdesk and the
    golden generators.
  - The "Working on the plugin" block loses the `unittest` and
    `run_shards.py` lines.
  - The CI line describes the new jobs.
  - A "Health" line records the end state, with the counts measured at the
    end.
- **`tests/run_shards.py` is deleted.** `bun test --parallel` is the fast
  loop *and* the conclusive one, which is the same command CI runs.
- **Also touched by lane Z:**
  - `evalup/README.md` §development, lines 532–539;
  - `.github/pull_request_template.md` (the `unittest`, ruff and 3.9-floor
    checkboxes);
  - `pyproject.toml` (the `pytest` and `pytest-subtests` deps and the
    `[tool.pytest]` table go; the dev group keeps ruff);
  - `.tool-versions` (3.11.11 stays: the golden oracle and `ts`'s Python;
    the comment is rewritten);
  - `ruff.toml`'s header comment;
  - `bunfig.toml`'s `[test]` comment;
  - every other line outside `tests-ts/` that names the Python suite: 77
    lines in 23 files on 2026-12-18, including `scripts/_common.ts`,
    `docs/*.md` and `ci/github-actions.yml`. Find them with
    `grep -rnE 'tests/(test_|_cli|run_shards|run_template|exec_shim)|unittest|run_shards' --exclude-dir=node_modules --exclude-dir=tests-ts .`.
- **ruff stays.** It is the only check that the worker parses and lints
  as Python 3.9, short of running it. Without the tests, it lints 6,146
  lines: the worker 493, faultdesk 972, the eval fixture 61, and the golden
  generators the rest.

## 5. Risks

| # | risk | where | mitigation |
| --- | --- | --- | --- |
| R1 | **An in-process fake app deadlocks under `spawnSync`.** Measured: the request times out, and the test fails slowly or, worse, passes on a timeout path. | 489 tests, lanes 1, 4, 5 | `proc.run` is async. A lint test bans `spawnSync` beside `support/http.ts`. |
| R2 | **Assertions silently weaken.** `toEqual` against `PyFloat`/`PyDict`, a native `RegExp` for a Python pattern, `toBeCloseTo` for `assertAlmostEqual`, or a `subTest` loop that stops at the first failure. | every lane | `support/assert.ts` with Python's semantics, plus review against the Python diff. The ledger catches a *dropped* test but not a weakened one, so the lane reviewer reads assertion for assertion. |
| R3 | **Timing.** `bun:test`'s 5 s default (3 tests are already over 4 s locally, and CI is slower), pacing, `--not-before`, trace waits, `wait_run`'s intervals, and `--parallel` contention on 4 vCPUs (shard 3 took 110 s for 52 s of tests under contention). | lanes 1, 4 | `--timeout` passed as a flag (the bunfig key is ignored), and per-test limits from Appendix B. Never tighten a Python margin. Rerun timing-heavy files 20× under `--parallel` before the lane PR. |
| R4 | **The fake app diverges from `http.server`.** HTTP/1.0 vs 1.1 framing, header-name case, duplicate headers, `json.dumps` spacing in a body the runner hashes or measures, or a dropped connection read as a different error. | lanes 1, 4, 5 | `node:net` core plus lane 0's byte parity test against the Python `FakeApp` while both exist. |
| R5 | **Ports.** Bind-then-close "refused" ports can race under `--parallel`, as they could under today's shards. A fixed port (`HelpdeskApp(port=…)`, the template's `free_port`) can collide. | lanes 1, 6 | Port 0 everywhere a test allows it. Closed-port tests retry on an unexpected answer. Lane Z runs the suite 10× under `--parallel` on CI. |
| R6 | **The Python job breaks mid-stage.** `unittest` exits 5 on 3.12+ when a shard glob matches no file, so the 3.13 leg goes red. | between lanes | lane 0 makes the shard loop skip an empty glob. |
| R7 | **Linux vs macOS.** `ps` output and argv visibility (`wait_run`); `setsid` and process groups (exec shim, `killpg`); `flock` through `bun:ffi` (glibc vs libSystem); `/var` → `/private/var` in a path a CLI prints; macOS's case-insensitive file system; C vs C.UTF-8 locales (`TestEncodingContract`). `exec_nan.test.ts` already holds a per-platform expectation. | lanes 1, 2, 4, 6 | Every lane PR is green on CI (Linux) *and* on a macOS run by the porter, with the output quoted in the PR. A per-platform expectation is written as such and never skipped. |
| R8 | **Bun's fd bug** (handoff gotcha 26: after an EMFILE, `Bun.spawn` fails with EBADF). One worker now spawns thousands of children. | the whole suite | Clean-up through `afterEach`, so every `start()` is killed and every fake app closed. Lane Z watches CI for EBADF. If it appears, `--parallel` spreads the load. |
| R9 | **`main` moves during the stage.** #253 is open, and a fix on `main` may add or change a Python test. | umbrella | `main` is merged into `stage-6` at each lane boundary. A Python test that arrives is ported by the lane that owns its file, or by Z. The ledger fails on an unlisted Python id, so it cannot slip through. |
| R10 | **Tests that compare against Python behaviour.** `TestConvertSuiteSelfCheck` already takes the TS answer. Three tests mention CPython. Recorded answers (golden `common_process.json`) are files and do not need Python. | lanes 2, 3 | Port as they stand. A test that needs a *live* Python answer other than the worker's or faultdesk's is an exclusion candidate, with a reason. None is known. |
| R11 | **The quickstart citations move** (lane 6). A missed line number makes a business-rule quote unverifiable. | lane 6 | `test_example`'s own `quoted_text(source)` check, ported, proves every citation. |
| R12 | **Review volume.** Lane 2 alone is about 5k TS lines. | lanes 1, 2 | One commit per Python file, so the reviewer can go file by file. The reviewer compares each commit's deleted Python with its added TS, test by test. |

## 6. Workflow

1. **`stage-6`** is created from `main`, pushed, and kept green on CI. Every
   PR below targets it.
2. **Lane 0** (§2): one PR, reviewed, merged. Nothing else starts before
   it.
3. **Lanes 1–6 in parallel**: one porter per lane, in its own worktree, one
   PR each, each reviewed. The reviewer reads the Python deleted against the
   TS added, assertion for assertion (R2, R12), and checks the ledger. The
   lane PRs touch disjoint files, so they merge in any order. Recommended
   order:
   - **Start** lanes 1 and 4 first. They are the longest (fake apps,
     timing, function mode), and they are where lane-0 helper gaps will
     show. Their 0-b PRs should land early.
   - **Merge** lane 2 or lane 3 first. They have no fake apps, so they
     validate `proc.ts`, `assert.ts` and the ledger fastest. Then lanes 6
     and 5, then lanes 4 and 1.
   - After each merge, the other lanes rebase. Conflicts are limited to
     0-b PRs.
4. **Lane Z** (one PR, after all six):
   - §4's `ci.yml`: the `worker` job, `tests` deleted, `ci-ok.needs`;
   - the documents;
   - the deletions: `tests/`, `_fx_*`, the parity test and the ledger;
   - ruff's scope;
   - `pyproject.toml`;
   - measured health: `bun test` count and time, serial and `--parallel`,
     the `worker` legs, the 10× repeat run;
   - this document deleted.
5. **`stage-6` → `main`**, as the repo requires: CI green on the branch,
   then fast-forward (`ci-ok` is the required check). Then close stage 6 on
   #220.

Each porter's brief includes a "Save state" section. The porter writes
`.handoff/stage-6-L<n>.md` (untracked) before starting, updates it after
every Python file, and commits each file's port as soon as it passes the
lane checks. A porter stopped by a usage limit is resumed from its note and
`git log`, never restarted.

---

## Appendix A. The inventory script

Python, stdlib only, run from `evalup/` while `tests/` still exists. Save
it outside the repo (it is not committed as a file), for example as
`/tmp/stage6_inventory.py`.

```sh
cd evalup
python3 /tmp/stage6_inventory.py            # §1.1's table
python3 /tmp/stage6_inventory.py --tests    # one JSON row per test: id, twin file(s), needs
```

`--tests` is the source of lane 0's frozen `python-tests.txt`.

```python
"""Stage 6 inventory: every Python test, whether a bun:test twin of the same
class and name exists, and what the test needs to run.

Run from evalup/:  python3 /tmp/stage6_inventory.py [--tests]   (stdlib only)

Counts come from unittest's own loader (inherited tests included, as unittest
runs them). Twins are `test("<name>")` inside `describe("<Class>")` in any
tests-ts/*.test.ts. Needs are regexes over the source of the test, its class's
setUp/tearDown, its base classes, and every module-level function or class it
names, followed transitively across tests/*.py (fixtures imported from
test_run_cases etc. included).
"""
import ast
import collections
import importlib
import json
import pathlib
import re
import sys
import unittest

TESTS = pathlib.Path("tests")
TS = pathlib.Path("tests-ts")

NEEDS = collections.OrderedDict([
    # A CLI started as a subprocess (bin/evalup's argv minus the dispatcher).
    ("cli", r"\bcli\(|\bRUNNER\b|\bbun_argv\(|\bBIN\b|bin/evalup|subprocess\.(run|Popen|check_output|call)"),
    ("ts_const", r"\bts_const\("),
    # An in-process HTTP fake app (http.server), any of the suite's.
    ("fake_http", r"\bFakeApp\b|ThreadingHTTPServer|BaseHTTPRequestHandler|\bHelpdeskApp\b|\bRawApp\b|\bStubApp\b|\bStubJaeger\b|\bOrderApp\b|\bLicenceApp\b|\bHistoryApp\b"),
    # A raw socket: a closed port, a listener that never answers.
    ("socket", r"socket\.socket\(|\.listen\("),
    ("exec_shim", r"exec_shim"),
    ("node", r"\bNODE\b"),
    # The Python interpreter as a child: function mode's worker, a Python
    # app or helper process, EVALUP_PYTHON.
    ("python_child", r"sys\.executable|EVALUP_PYTHON|_function_worker|[\"']mode[\"']\s*:\s*[\"']function"),
    # Python's own parser on the Python that remains.
    ("py_ast", r"\bast\.parse\("),
    ("pyyaml", r"\byaml\.|import yaml"),
    ("faultdesk", r"\bfd\."),
    ("run_template", r"\brun_template\."),
    ("sleep_or_clock", r"time\.sleep|time\.monotonic|time\.time\(|slow_responder|--pace|not-before|elapsed"),
    ("signals", r"\bsignal\.|SIGTERM|SIGINT|SIGKILL|os\.kill|killpg"),
    ("env_locale", r"LC_ALL|PYTHONUTF8|LANG\b"),
    ("git", r"[\"']git[\"']"),
    ("reads_docs", r"\.md\b"),
])
NEED_RE = {k: re.compile(v) for k, v in NEEDS.items()}


def load_defs():
    """name -> (file, node) for every module-level def/class in tests/*.py,
    plus each file's import aliases."""
    defs, sources, aliases = {}, {}, {}
    for f in sorted(TESTS.glob("*.py")):
        src = f.read_text(encoding="utf-8")
        sources[f.stem] = src
        tree = ast.parse(src)
        al = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module and (TESTS / f"{node.module}.py").exists():
                for a in node.names:
                    al[a.asname or a.name] = (node.module, a.name)
        aliases[f.stem] = al
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef)):
                defs[(f.stem, node.name)] = node
            elif isinstance(node, ast.Assign):
                for t in node.targets:
                    if isinstance(t, ast.Name):
                        defs[(f.stem, t.id)] = node
    return defs, sources, aliases


def resolve(mod, name, defs, aliases):
    if (mod, name) in defs:
        return mod, name
    if name in aliases.get(mod, {}):
        m2, n2 = aliases[mod][name]
        return resolve(m2, n2, defs, aliases)
    return None


def closure_source(mod, cls_name, meth, defs, sources, aliases):
    """Source text of the test plus everything it reaches."""
    seen, out, todo = set(), [], []
    cls = defs.get((mod, cls_name))
    # The class: the method, setUp/tearDown family, helpers it calls via self.
    def class_chain(m, c):
        chain = []
        while c is not None and isinstance(c, ast.ClassDef):
            chain.append((m, c))
            nxt = None
            for b in c.bases:
                if isinstance(b, ast.Name):
                    r = resolve(m, b.id, defs, aliases)
                    if r:
                        nxt = r
            if nxt is None:
                break
            m, c = nxt[0], defs[nxt]
        return chain
    chain = class_chain(mod, cls)
    methods = {}
    for m, c in reversed(chain):
        for n in c.body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                methods[n.name] = (m, n)
        for n in c.body:  # class attributes (e.g. fixtures as class vars)
            if isinstance(n, ast.Assign):
                todo.append((m, n))
    start = [meth] + [k for k in methods if k in ("setUp", "setUpClass", "tearDown", "tearDownClass", "asyncSetUp")]
    for k in start:
        if k in methods:
            todo.append(methods[k])
    for m, c in chain:  # decorators on the class (skipUnless(NODE))
        for d in c.decorator_list:
            todo.append((m, d))
    while todo:
        m, node = todo.pop()
        if id(node) in seen:
            continue
        seen.add(id(node))
        seg = ast.get_source_segment(sources[m], node) or ""
        out.append(seg)
        for sub in ast.walk(node):
            if isinstance(sub, ast.Name):
                r = resolve(m, sub.id, defs, aliases)
                if r:
                    todo.append((r[0], defs[r]))
            elif isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name) and sub.value.id in ("self", "cls"):
                if sub.attr in methods:
                    todo.append(methods[sub.attr])
    return "\n".join(out)


def ts_twins():
    """(describe, test) -> [file] from tests-ts/*.test.ts, by indentation."""
    twins = collections.defaultdict(list)
    pat = re.compile(r"^(\s*)(describe|test|it)(?:\.(?:skipIf|if|each|skip|todo|serial)\([^)]*\))?(?:\.\w+)?\(\s*([\"'`])(.+?)\3")
    for f in sorted(TS.glob("*.test.ts")):
        stack = []  # (indent, name)
        for line in f.read_text(encoding="utf-8").splitlines():
            mm = pat.match(line)
            if not mm:
                continue
            ind, kind, name = len(mm.group(1)), mm.group(2), mm.group(4)
            while stack and stack[-1][0] >= ind:
                stack.pop()
            if kind == "describe":
                stack.append((ind, name))
            else:
                twins[(stack[-1][1] if stack else "", name)].append(f.name)
    return twins


def main():
    sys.path.insert(0, str(TESTS.resolve()))
    defs, sources, aliases = load_defs()
    twins = ts_twins()
    twin_names = collections.defaultdict(list)
    for (d, t), fs in twins.items():
        twin_names[t].extend(fs)
    loader = unittest.TestLoader()
    rows, per_test = [], []
    for f in sorted(TESTS.glob("test_*.py")):
        mod = importlib.import_module(f.stem)
        suite = loader.loadTestsFromModule(mod)
        ids = []
        def walk(s):
            for t in s:
                if isinstance(t, unittest.TestSuite):
                    walk(t)
                else:
                    ids.append(t.id())
        walk(suite)
        n = len(ids)
        twinned, remaining = 0, 0
        need_counts = collections.Counter()
        for tid in ids:
            _, cls_name, meth = tid.split(".")
            # Where the method is defined (an inherited test lives on a base).
            cls_obj = getattr(mod, cls_name)
            owner = next(c for c in cls_obj.__mro__ if meth in c.__dict__)
            owner_mod = owner.__module__
            has_twin = (cls_name, meth) in twins
            src = closure_source(owner_mod, owner.__name__ if owner_mod == f.stem or (owner_mod, owner.__name__) in defs else cls_name,
                                 meth, defs, sources, aliases)
            needs = [k for k, r in NEED_RE.items() if r.search(src)]
            if has_twin:
                twinned += 1
            else:
                remaining += 1
                need_counts.update(needs)
            per_test.append({"file": f.name, "id": f"{cls_name}.{meth}", "twin": twins.get((cls_name, meth)),
                             "name_only_twin": None if has_twin else twin_names.get(meth), "needs": needs})
        lines = len(sources[f.stem].splitlines())
        rows.append((f.name, lines, n, twinned, remaining, need_counts))
    if "--tests" in sys.argv:
        print(json.dumps(per_test, indent=1))
        return
    keys = list(NEEDS)
    print("| file | lines | tests | twinned | remaining | " + " | ".join(keys) + " |")
    print("|" + " --- |" * (5 + len(keys)))
    tot = [0, 0, 0, 0]
    totn = collections.Counter()
    for name, lines, n, tw, rem, nc in rows:
        print(f"| {name} | {lines} | {n} | {tw} | {rem} | " + " | ".join(str(nc[k] or "") for k in keys) + " |")
        tot = [tot[0] + lines, tot[1] + n, tot[2] + tw, tot[3] + rem]
        totn.update(nc)
    print(f"| **total** | {tot[0]} | {tot[1]} | {tot[2]} | {tot[3]} | " + " | ".join(str(totn[k]) for k in keys) + " |")
    nm = sum(1 for t in per_test if not t["twin"] and t["name_only_twin"])
    print(f"\nremaining tests whose name (not class) matches a TS test: {nm}")


if __name__ == "__main__":
    main()
```

## Appendix B. Runtime per file and the slow tests

Measured with a `unittest` result class that times each test, the four CI
shard globs run side by side (`/tmp/s6time/timed.py`, below). Each figure is
seconds of test time on this machine, under four-way contention.

| file | s | file | s | file | s |
| --- | --- | --- | --- | --- | --- |
| run_cases | 57.3 | judge_run | 13.3 | probe | 5.3 |
| scorers | 20.2 | sim_run | 13.2 | prelook_fix | 4.7 |
| converse | 19.3 | wait_run | 9.3 | score_cost | 4.7 |
| jaeger | 17.0 | example | 9.0 | rate_budget | 4.4 |
| validate_cases | 16.6 | gate_and_convert | 8.3 | run_shared_trace | 4.2 |
| multi_turn | 15.0 | business_rules | 7.4 | optimize_tools | 3.9 |
| sim_replay | 14.1 | exec | 6.2 | authz | 3.8 |
| | | bin | 6.0 | sse | 3.2 |
| | | sent_history | 5.9 | review_viewer | 3.1 |

The rest are under 3 s each (fault_app 2.8, run_history 2.3, agreement 1.9,
pin_baseline 1.3, write_artifact 1.0, strict_json 0.3, plugin_layout,
context_budget, ci_template and prose_budget under 0.2). The total is 285 s.

These tests are over 4 s and need their own `bun:test` limit:

- 6.2 s `test_run_cases.TestNotBefore.test_the_runner_waits_writing_nothing_then_runs`
- 5.2 s `test_converse.TestRestart.test_restarts_are_capped_and_a_repeated_5xx_is_named`
- 4.1 s `test_run_cases.TestOneWaitPerCase.test_a_batch_later_than_the_quiet_window_still_scores`

```python
# /tmp/s6time/timed.py  -- run from evalup/:  python3 timed.py "<glob>[,<glob>]" out.json
import json, sys, time, unittest
sys.path.insert(0, "tests")
pats, out = sys.argv[1].split(","), sys.argv[2]
class R(unittest.TextTestResult):
    def startTest(self, t):
        self._t0 = time.monotonic(); super().startTest(t)
    def stopTest(self, t):
        self.times.append((t.id(), time.monotonic() - self._t0)); super().stopTest(t)
R.times = []
suite = unittest.TestSuite()
for p in pats:
    suite.addTests(unittest.defaultTestLoader.discover("tests", pattern=p))
r = unittest.TextTestRunner(resultclass=R, verbosity=0, stream=open("/dev/null", "w")).run(suite)
json.dump({"times": R.times, "failures": [f[0].id() for f in r.failures + r.errors],
           "skipped": [s[0].id() for s in r.skipped]}, open(out, "w"))
```

## Appendix C. The probes behind §1.4

```ts
// spawnSync vs an in-process server (bun a.ts): spawnSync -> curl exit 28 after 3034 ms; spawn -> "hi" in 15 ms
const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hi") });
Bun.spawnSync(["curl", "-s", "-m", "3", `http://127.0.0.1:${s.port}/`]);
await Bun.spawn(["curl", "-s", "-m", "3", `http://127.0.0.1:${s.port}/`]).exited;
```

```sh
# bunfig [test] timeout ignored: with `timeout = 100` a 300 ms test passes; `bun test --timeout 100` fails it
# unittest with no match: python3.14 -m unittest discover -s tests -p 'nomatch*.py'  -> NO TESTS RAN, exit 5 (3.9: OK, exit 0)
# bun -e 'console.log(JSON.stringify(process.argv))' p  -> [bun, "p"]; node -e ... p -> [node, "p"]
# bun test: 71.2 s serial, 17.2 s --parallel (545 tests, 42 files, 10 cores)
```

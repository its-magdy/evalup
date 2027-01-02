# What 0.4.0 changed from the Python

From 0.4.0 evalup's CLIs are TypeScript on Bun (≥ 1.4.3) instead of Python
3.9+.

**Against the Python it replaced.** The port was checked against the Python
as it stood just before the cutover (commit `d1d5f10`, which held what the
CHANGELOG lists under 0.4.0 besides the port, except #219 and #226: those
reached `main` later and were merged in afterwards, each checked by its own
tests against the TypeScript): each CLI and the
quickstart were run against it on the same inputs (the suite, a
differential oracle, recorded runs replayed, and a live k = 1 run re-scored
offline by both). Everything a run persists, hashes or prints on stdout, and
every exit code, matched, outside this list. The regex engine is held to
CPython 3.11's `re`.

**Against 0.3.0.** In 0.4.x `scoring_version`, `judge_version` and every
`schema_version` are still 1, so a 0.3.0 baseline, sealed holdout, replay
record or history series still compares there. (0.5.0 moves `scoring_version`
to 2 on purpose, for an exec app's exit-0 error, 0.6.0 to 3 and the release after it to 4 (#296, #334, #310, #336, a retried HTTP 408, and #309 for how answers, amounts and arguments are compared): older runs still verify and
gate by themselves, except one cut off or resumed that #298's checks now fail; a comparison with one, or resuming one, is refused; CHANGELOG.) A 0.3.0
run verifies and gates under 0.4.0, and a 0.4.0 run gated against a 0.3.0 baseline gets what the
Python gives. What 0.4.0 changed on purpose since 0.3.0 is in the
CHANGELOG, not here: new commands (`sim-run` was not one, so
`evalup sim-run --help` exits 2 on 0.3.0 and 0 now), and one verdict rule
(#195): a single-turn trace id returned twice is attributed to no request,
so an app that shares trace ids gets `unscorable` trace layers where 0.3.0
scored them, and should re-pin its baseline.

The release itself moves two version strings, as any release does: `harness_version` in a run's
manifest, `results.json` and the other provenance fields, and `evalup stats --version`, read
the release's version (`0.6.0` now). Neither is part of comparability (`scoring_version` is).

What can differ, and only this:

## Text on stderr, and the help

1. **`--help`**, the `usage:` block included: line wrapping, the program
   name (`usage: evalup stats` through `bin/evalup`, `usage: stats.ts`
   started directly; never `stats.py`), the order of the usage
   synopsis (positionals may come before the options), and a command with
   subcommands lists their names without Python's one-line blurbs. Argument abbreviations
   (`--out` for `--output`) are not accepted. Errors stay `usage:` and
   `error:` on stderr with exit 2.
2. **Library and OS wording inside a message**: `[Errno 2] No such file or
   directory: …`, an HTTP library's message, and the argv `gate` names in
   `Command '[…]' timed out after 120 seconds` (Bun's, not Python's).
3. **An uncaught error** (exit 1 on both): Bun's error report where Python
   printed a traceback. The exit code and stdout match, except where a
   script relays a child's crash text into its own stdout message
   (`sim-replay`'s `evalup convert-suite: …`): that text is Bun's report.
4. **No warning from the cookie jar**: Python printed `http.cookiejar bug!`
   when it lost a reply's cookies. They are not lost now (item 42).
5. **The default User-Agent** is `evalup/<version>`.

## Inputs evalup reads differently

6. **Regex**: evalup's engine is CPython 3.11's `re` (the same syntax,
   errors and match results, atomic groups and possessive quantifiers
   included; the same 2 s bound). It refuses two things CPython compiles:
   `\N{NAME}` (it has no Unicode name table) and groups nested 480 or more
   deep (CPython's limit depended on its stack, about 490). A
   `must_contain`/`must_not_contain` `/regex/` using either, in a case or a
   profile rule's `check:`, is a
   `validate_cases` error (`unsupported_regex`), and the runner refuses a
   plan whose case holds one, or an `invocation.result_pattern` using one (exit 2,
   naming the case and the construct), so such a check is never left
   unscored where Python scored it. Elsewhere (`record_id_pattern`, a
   replay's patterns) it reads as an invalid regex, as each already
   reports.
7. **Unicode tables**: a character assigned after Unicode 14 may normalise
   or case-fold differently.
8. **Nesting limits**: JSON nested past ~990 levels is refused where
   Python's limit depended on its stack. In an app's reply it, an integer
   past 4,300 digits and half a surrogate pair no longer end the run, as
   they did in Python and through 0.6.0 (#306, CHANGELOG).
9. **Platform floats**: `float ** int` and the normal-distribution inverse
   follow the host's C library, as CPython does (within 4 ulps across
   platforms).
10. **Bad bytes**: argv that is not UTF-8 arrives as U+FFFD (Python failed
    on it); bad UTF-8 on stdin fails as under a UTF-8 locale even under the
    C locale; an environment value that is not UTF-8 reaches a child as
    U+FFFD.
11. **fd 0 closed**: read as an empty stdin. `write_artifact` says "the text
    is empty; nothing was written" where Python said "no --from and no text
    on stdin" (both exit 2); `validate_cases --cases -` says `-: no cases
    (empty input)`, exit 2, where Python crashed (exit 1).
12. **A plugin path through a symlink**, started directly (`bun
    <link>/scripts/x.ts`): the real path is recorded in `paths.scripts_dir`
    (and so in `plan_sha256`) and in the judge plan's `rubrics_source`.
    `bin/evalup` resolves the link itself, so its starts are unaffected.
13. **`convert_suite --self-check`** needs no PyYAML: it always prints
    `{"ok": true, "pyyaml": "_yaml11", "python": <the Bun>}` and never
    starts `uv`.

## Reaching the app

14. **TLS is BoringSSL, not OpenSSL.** Trust: Bun's bundled roots,
    `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and, on Linux,
    the system store. On macOS a CA only in the keychain or only in
    `/etc/ssl/cert.pem` needs `NODE_EXTRA_CA_CERTS` (README). No CBC-SHA2
    suites and no X448, FFDHE or P-521 groups by default. A TLS 1.3 server
    that demands a client certificate reads as `connection`, not
    `transport` (evalup sends none, so every call fails either way). A
    large reply followed by a reset is read whole.
15. **Hosts, proxies and schemes**: a non-ASCII host name is refused as
    `transport` by name; macOS and Windows system proxy settings are not
    read (the `*_proxy` variables are). A redirect is followed only within
    the request's own scheme, host and port, where Python followed it to
    any host, `https:` and `ftp:` included, and sent the request's headers
    along. The reply to any other redirect is the 3xx itself.
16. **Timing**: where the outcome depended on a race (a close within
    ~100 µs of the TLS hello, EPIPE against ECONNRESET), evalup gives
    Python's usual outcome. A Ctrl-C is taken at the next wait, so it can
    land slightly later; `converse`'s subcommands other than `start` and
    `turn` die by it at once, which can leave an atomic write's `.tmp`
    file. Output to a pipe reaches it at once rather than at exit.
    `timeout_s` is one deadline over a whole http call, and a reply is read
    up to 64 MiB; Python's bounded each socket read, as did evalup through
    0.6.0 (#305, CHANGELOG).
17. **File descriptors**: after running out (EMFILE), Bun cannot start a
    command again even with descriptors free (a Bun bug); a crash with fd 2
    a full non-blocking pipe exits 1, not 120; with fd 2 a datagram socket,
    the exit check sends it one empty datagram; a tree nested past PATH_MAX
    is left behind by a clean-up.
18. **A size no machine can hold** (`sim_run --max-sims` past 2^32) fails at
    once instead of never returning. A year below 1000 in a date evalup
    prints is padded to four digits (Python's depended on the platform; no
    evalup input reaches one).

## Function mode (`invocation.mode: function`)

19. **Removed in 0.5.0.** In 0.4.x the app's module was imported by a Python
    worker on the app's own interpreter, not inside the runner; that worker
    was the last Python evalup shipped. An adapter that still says
    `mode: function`, or carries `entrypoint`, fails pre-flight (exit 3)
    with the way over: `invocation.mode: exec` and a short shim in the
    app's own language (`skills/discover/references/adapters/exec.md` has a
    Python one). What the worker did differently from Python's in-process
    call is in this file's history (`git log -p docs/python-differences.md`).

## Changed on purpose at the cutover

20. **`make-plan -o`'s `run` hint** is `"<plugin>/bin/evalup" run-cases
    --plan … --out …`, not `python3 "<plugin>/scripts/run_cases.py" …`.
21. **The runner's pre-flight** checks `paths.scripts_dir` for the `.ts`
    scorers it starts and names them when one is missing
    (`missing scorer script(s): score_routing.ts`), and
    `--baseline-verdicts` needs `stats.ts`. A verdict row still names a
    scorer as it always did (`"scorer": "score_routing.py"`).
22. **Messages that name a script** name the command a user types:
    `evalup run-cases --verify`, `evalup convert-suite: …`, `evalup gate`,
    where 0.3.0 and 0.4.0–0.4.1 said `run_cases.py --verify` (changed after
    0.4.1, once the parity test was gone). Recorded data keeps the Python
    names: a verdict row's `scorer` (item 21) is unchanged. `run.log`'s
    `scorer` events name the file that ran (`score_answer.ts`) since
    round 3.
23. **The quickstart** is `bun examples/quickstart/demo.ts`; its first line
    says `validate_cases: …`, not `validate_cases.py: …`.

## Fixed after the port (#246, #253)

The Python had these six bugs and the port kept them at first, so 0.3.0
still behaves the old way (`sim-run` came after 0.3.0; its line is against
the Python it was ported from). None of them changes a score.

24. **`prelook-fix --apply`, a failed write.** Before this fix, only an OS
    error during the writes restored the files already written. Now
    anything that goes wrong there, or in the re-read after them, restores
    them: an OS error during the writes or a failed re-read check exits 2,
    and any other error (one starting the re-read, too) is raised again
    after the restore (exit 1). The
    `.tmp.<pid>` file is removed, and every write checks that all its bytes
    went down. In `prelook-fix` itself, SIGINT, SIGTERM and SIGHUP are held
    (and dropped) from the first write until the re-read and any restore
    are done, unless one was ignored at start (a signal to the process
    group still stops the re-read's child, which is a failed check: the
    files are restored, exit 2); the Python's Ctrl-C there left a sealed case changed
    with no record. SIGQUIT and SIGKILL are not held. Two applies at once
    on one dataset are locked out since #253 (§28). Text UTF-8 cannot
    encode (a lone surrogate in the transformation, `--approved-by` or
    `--motivated-by`) is refused before the first write, exit 2. Python
    exited 1 with the case files rewritten and no `prelook_fixes` record.
25. **`prelook-fix`, "every file was restored"** puts back each file's
    bytes and permission bits. Python rewrote the text it had read, so a
    CRLF file came back LF and a 0600 file came back with the umask's mode.
    A file it cannot put back whole (a file-size limit, a full disk) is
    named after "COULD NOT RESTORE", never called restored.
26. **`converse turn`** says "another converse call is on this conversation
    now" (exit 2) only when it cannot take `turn.lock`. An EAGAIN from
    anywhere else in the turn is that error (exit 1). **`converse`** treats
    a `transcript.json` that is not UTF-8 like a truncated one: `converse
    status --dir` exits 2, "no readable simulation/transcript.json (…)",
    and a session-wide read counts it as unreadable, where Python exited 1
    with an internal error.
27. **`sim-run begin`** refuses a `results.json` that is valid JSON but not
    an object (`[1]`, `"x"`): exit 2, "no results.json: run the scripted
    suite first". It reads a `summary` that is not an object as none.
    Python crashed with exit 1 on a non-empty one of either (`[]` was
    already refused, and `{"summary": []}` already read as none).
28. **`prelook-fix --apply`, one at a time per dataset (#253).** An apply
    holds an exclusive `flock(2)` on the `datasets/` directory itself from
    before it reads the suite until its re-read or restore is done. A
    second apply on the same dataset meanwhile exits 2, "refused: another
    prelook-fix is applying to this dataset; nothing was written", after
    its argument checks and before it reads the suite or writes anything.
    Python took no lock: two applies at once
    could interleave, and the first one's restore put back the
    `dataset.yaml` it saved before the second ran, so the second's sealed
    case stayed changed and its `prelook_fixes` record was lost. The lock
    goes with the process (any exit, a signal, SIGKILL included); no lock
    file is left behind. A dry run and `--list` take no lock. A `datasets/`
    that cannot be opened, or a filesystem that refuses the lock, is exit 2
    "refused: cannot lock …". It is the local `flock(2)` `converse` uses:
    two hosts sharing the state directory over NFS are not covered, and on
    Windows there is no lock, as in `converse`.
29. **`cluster-failures`' `note`** also counts and names what the population
    leaves out though it did not pass: failing non-gating cases, infra cases
    and canaries, at most five ids each. Python's was null on any non-empty
    population. A `clusters.json` it wrote itself is refused, as analyze's
    is, once a cluster's `status` is not `unconfirmed`. The population and
    the clusters are the same.
30. **An unread or late trace** (#299, #304). `traces.mapping_shim`, which
    Python accepted and never ran, is exit 3 at pre-flight.
    `normalize-trace` reports a trace with no `gen_ai.operation.name` on any
    span `incomplete` (Python: `ok`, no tool calls), and the trajectory
    scorers refuse an `incomplete` document, exit 2. `quiescence_ms`
    defaults to 6000 (Python: 3000), and a lone request (`k = 1`, a
    conversation's turn) waits for its trace up to `max_wait_s`. Each trace
    is watched by itself, and one still changing at `max_wait_s` keeps a
    fail and is otherwise `infra_incomplete` (#336; Python watched the file
    and scored what was there).
31. **`score-cost --baseline`'s median interval** (#312). `median_delta_ci`
    is the pair of order statistics its `coverage` is for, one further out at
    each end than Python's, whose interval covered less than it said (78%,
    not 97%, at six pairs). `coverage`, `point` and every other field are
    the same.
32. **`stats` and `score-cost` past about 1,000 cases** (#349). From 1,023
    or 1,024 changed cases Python's `stats` stopped with `OverflowError: int
    too large to convert to float`, as `score-cost --baseline` did from about
    1,026 paired ones and `stats --holdout-power` on a holdout that large.
    All three now give the exact result. Below that every
    number is the same to the last bit.
33. **`make-plan --timeout-s`** (#327) takes only a finite value above 0; any
    other exits 2, "--timeout-s must be > 0, got …", with no plan written.
    Python wrote it into the plan. `sim-replay --timeout-s` goes through it.
34. **`normalize-trace` notes a tool request with no tool span** (#335):
    `checks.untraced_tools_note`, when a model span's
    `gen_ai.response.finish_reasons` asks for a tool and the trace holds no
    `execute_tool` span. The status, the trajectory and the exit code are
    the same. A run adds `trace.tools_untraced` to `verdict.json` and
    `summary.untraced_tools` to `results.json`.
35. **`stats` and the cases a candidate lost** (#300). A keep must also hold
    with every case the baseline passed and the candidate did not score counted
    as broken; otherwise `keep` is false and `no_evidence` says why.
    `lost_passes` reports them, and `case_attrition_warning` is set for any
    case the candidate lost, not only above 10%. With none lost, the output is
    the same.
36. **`make-plan --max-attempts`** (#327) caps the waits it writes at 300 s:
    1, 4, 16, 64, 256, 300, 300, … Python's kept growing fourfold. Up to 6
    attempts, and with `--backoff-s`, the plan is the same.
37. **`candidate` and what is on record** (#319). `gate` refuses a champion,
    candidate or noise run `holdout-seal.json` does not name for that part,
    and a `--candidate-looks` that is not its count; without the flag the
    count is passed on. `begin` refuses while a file holds another
    candidate's undecided edit. `revert` adds `reverted_at` to `before.json`, and
    without `--force` refuses a never-diffed candidate's file that a later,
    decided one changed.
38. **`normalize-trace` and an attribute it cannot read**: a null `value`,
    `arrayValue`, `values` or `attributes`, or another wrong type there, is
    `{"status": "error", …}` naming the span and the attribute, exit 2. Python
    stopped with a traceback, exit 1.
39. **A record id before a full stop, and tool spans of another convention**
    (#296, #334). "INV-1042." holds `INV-1042` for `forbidden_record_ids` and
    `from_tool_result`; Python found it only without the full stop. So do
    "INV-1042.Next", "...INV-1042", `_INV-1042_`, an id beside a Chinese,
    Japanese, Korean or Thai letter, and one after an escaped line break in
    JSON (the CHANGELOG lists the forms), none of which Python found.
    `forbidden_record_ids` also ignores letter case (not "ß" for "SS"), and ten other dashes count as "-". A trace
    with `gen_ai` spans whose tool spans are all in another convention is
    `incomplete`, with `checks.unread_tools_note` (Python: `ok`, no tool
    calls). Beside an `execute_tool` span they only add
    `checks.partly_unread_tools_note`, and a run `trace.tools_partly_unread`
    in `verdict.json`, `summary.partly_unread_tools` in `results.json` and a
    WARNING; no verdict changes.
40. **The loop check** (#308). `detect-loops` with no flag is `pass` and
    lists what it found at 3 and 15 under `report_only`; Python failed on it.
    A limit set (`--repeat-threshold`, `--call-budget`; in a run, profile.yaml's
    `loop_limits`) fails as Python did. Calls whose `args` are null or
    unparsed are in no identical group or argument set, and are counted in
    `args_unknown`; Python read them as identical calls with no arguments.
41. **A seal's five looks** (#319). The runner refuses a holdout run once they
    are spent, or when under a third of the seal is new since the archived
    ledgers; Python counted and ran. `seal-record archive` wants that third
    too. A ledger line gains `sealed_cases` and a manifest's case
    `scored_sha256`. `candidate gate` gives no case id, and
    `run-cases --dry-run` gives a sealed case's `id` as
    `<a sealed holdout case>`.
42. **Cookies** (`conversation.style: cookie`, #326) follow RFC 6265, not
    `http.cookiejar`.
    - An attribute that cannot be read is ignored: a `Max-Age` or `Domain` with
      no value, `Max-Age="60"`, an `Expires` with no such month or day, a
      `Path` with no leading `/` (the default path then). Python dropped the
      cookie, never sent it, or for a bare `Max-Age` or an unknown month
      dropped every cookie of the reply.
    - A `Domain` equal to a host with no dot in it (`localhost`, `intranet`) is
      the host itself; Python stored that cookie and never sent it.
    - A cookie set and deleted in one reply is gone; Python kept it. An
      `Expires` before 1970 deletes; Python kept the cookie until the end.
    - Two attributes of one name: the last counts, not the first. `Port` and
      `Version` mean nothing. A date's zone is always UTC.
    - Refused now: `Domain=0.0.1` on `10.0.0.1`, a cookie with no `=`, one with
      a control character in it.
    - Cookies of one path length go out in the order they were set; Python put
      those with no `Domain` and those with one in separate groups.
    - `converse` keeps them in `simulation/state.json`, not
      `simulation/cookies.lwp`. A conversation an older evalup started is not
      continued: `converse turn` exits 2 and says to abandon it and start again.
43. **A price in `score-cost`'s table** (#326) is a plain decimal string. Any
    other, `"NaN"`, `"Infinity"`, `"1e-6"`, `"1_000"` and non-ASCII digits
    included, is exit 2 naming the model and the field. Python read the last
    three and stopped with a traceback on the first two and on
    `"1e999999999"`. One longer than 28 digits is exact, not rounded.

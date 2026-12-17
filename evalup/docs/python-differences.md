# What 0.4.0 changed from the Python (0.3.0)

From 0.4.0 evalup's CLIs are TypeScript on Bun (≥ 1.4.3) instead of Python
3.9+. Everything a run persists, hashes or prints on stdout is byte-identical
to 0.3.0's, and every exit code is the same: `scoring_version` did not move,
so a 0.3.0 baseline, sealed holdout, replay record or history series still
compares. Each CLI and the quickstart were run against the Python on the same
inputs (the suite, a differential oracle, recorded runs replayed, and a live
k = 1 run re-scored offline by both) with no difference outside this list.

The release itself moves two version strings, as any release does: `harness_version` in a run's
manifest, `results.json` and the other provenance fields, and `evalup stats --version`, read
`0.4.0`. Neither is part of comparability (`scoring_version` is).

What can differ, and only this:

## Text on stderr, and the help

1. **`--help`**, the `usage:` block included: line wrapping, the program
   name (`usage: stats.ts`, not `stats.py`), the order of the usage
   synopsis (positionals may come before the options), and a command with
   subcommands lists their names without Python's one-line blurbs. Argument abbreviations
   (`--out` for `--output`) are not accepted. Errors stay `usage:` and
   `error:` on stderr with exit 2.
2. **Library and OS wording inside a message**: `[Errno 2] No such file or
   directory: …`, an HTTP library's message, and the argv `gate` names in
   `Command '[…]' timed out after 120 seconds` (Bun's, not Python's).
3. **An uncaught error** (exit 1 on both): Bun's error report where Python
   printed a traceback. The exit code and stdout match.
4. **A warning's text** (the cookie jar's): its category and message, not
   Python's source location and traceback. When and how often it warns
   match.
5. **The default User-Agent** is `evalup/<version>`.

## Inputs evalup reads differently

6. **Regex**: evalup's engine is CPython 3.11's `re` (the same syntax,
   errors and match results, atomic groups and possessive quantifiers
   included; the same 2 s bound). It refuses two things CPython compiles:
   `\N{NAME}` (it has no Unicode name table) and groups nested more than
   480 deep (CPython's limit depended on its stack, about 490). A
   `must_contain`/`must_not_contain` `/regex/` using either is a
   `validate_cases` error (`unsupported_regex`), and the runner refuses a
   plan holding one, or an `invocation.result_pattern` using one (exit 2,
   naming the case and the construct), so such a check is never left
   unscored where Python scored it. Elsewhere (`record_id_pattern`, a
   replay's patterns) it reads as an invalid regex, as each already
   reports.
7. **Unicode tables**: a character assigned after Unicode 14 may normalise
   or case-fold differently.
8. **Nesting limits**: JSON nested past ~990 levels is refused where
   Python's limit depended on its stack.
9. **Platform floats**: `float ** int` and the normal-distribution inverse
   follow the host's C library, as CPython does (within 4 ulps across
   platforms).
10. **Bad bytes**: argv that is not UTF-8 arrives as U+FFFD (Python failed
    on it); bad UTF-8 on stdin fails as under a UTF-8 locale even under the
    C locale; an environment value that is not UTF-8 reaches a child as
    U+FFFD; a corrupt `cookies.lwp` past its first 8 KiB is an error, not a
    warning.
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
15. **Hosts and proxies**: a non-ASCII host name is refused as `transport`
    by name; macOS and Windows system proxy settings are not read (the
    `*_proxy` variables are).
16. **Timing**: where the outcome depended on a race (a close within
    ~100 µs of the TLS hello, EPIPE against ECONNRESET), evalup gives
    Python's usual outcome. A Ctrl-C is taken at the next wait, so it can
    land slightly later. Output to a pipe reaches it at once rather than at
    exit.
17. **File descriptors**: after running out (EMFILE), Bun cannot start a
    command again even with descriptors free (a Bun bug); a crash with fd 2
    a full non-blocking pipe exits 1, not 120; a tree nested past PATH_MAX
    is left behind by a clean-up.
18. **A size no machine can hold** (`sim_run --max-sims` past 2^32) fails at
    once instead of never returning.

## Function mode (`invocation.mode: function`)

19. The app's module is imported by `scripts/_function_worker.py` on the
    app's own Python (`$EVALUP_PYTHON`, else `python3`; 3.9 or newer), not
    inside the runner. An app that is well behaved sees no difference.
    What can: the app has no controlling terminal; a SIGINT sent to the
    runner alone also reaches the app's children, and a SIGKILL leaves the
    worker until its call returns; `os._exit(201)` or `os._exit(120)` at
    exit read as the worker's own statuses; `__del__` runs at other times;
    an app that rebinds `sys.stdout` at import does not rebind the
    runner's; a result shaped like a decoded stream with opaque values is
    read with JavaScript truthiness; nesting past 8,000 levels crosses as
    a placeholder; a scorer killed by a SIGINT sent to it alone reads as
    the runner's Ctrl-C.

## Changed on purpose at the cutover

20. **`make-plan -o`'s `run` hint** is `"<plugin>/bin/evalup" run-cases
    --plan … --out …`, not `python3 "<plugin>/scripts/run_cases.py" …`.
21. **The runner's pre-flight** checks `paths.scripts_dir` for the `.ts`
    scorers it starts and names them when one is missing
    (`missing scorer script(s): score_routing.ts`), and
    `--baseline-verdicts` needs `stats.ts`. A verdict row still names a
    scorer as it always did (`"scorer": "score_routing.py"`).
22. **Messages that name a script** still say `x.py` where the 0.3.0
    message did (`run_cases.py --verify`, `convert_suite.py: …`): they are
    stdout text, kept byte for byte.
23. **The quickstart** is `bun examples/quickstart/demo.ts`; its first line
    says `validate_cases: …`, not `validate_cases.py: …`.

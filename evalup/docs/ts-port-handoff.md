# The TypeScript port: working doc for porters and reviewers

evalup's 31 CLIs and 6 shared modules in `scripts/` are being ported from
Python to TypeScript on Bun. This is the port's one working document. It is
deleted in the cutover PR; until then, read it before porting or reviewing a
file. The plan was decided by the owner on 2026-12-07 and is summarised here
in full, because the note it came from is not in the repository.

**State today:** Python is the shipped implementation and nothing calls the
TypeScript. Users need Python and no Bun. After the cutover users need Bun
and no Python; Python stays a dev-only requirement until stage 6.

## 1. The plan in short

1. **Regex.** Every user-supplied pattern is compiled and matched by
   evalup's own engine, `scripts/_pyre.ts`: Python 3.9 `re` syntax and
   semantics, a wall-clock check every 4,096 steps against
   `REGEX_TIMEOUT_S = 2.0`, a `RegexTimeout` the callers turn into today's
   "unscorable". A construct the engine does not support is refused by name
   and position where `re.error` is reported today; never a fallback to a
   literal or to native `RegExp`. evalup's own ~70 patterns go through
   `_pyre` too, copied verbatim.
2. **Runtime.** Bun ≥ 1.4.3 (`packageManager: bun@1.4.3`; the floor was
   1.4.2 until stage 5), Node unsupported.
   The `.ts` files ship and run as they are: no bundle of evalup's own code.
   The one third-party runtime dependency, eemeli `yaml`, is vendored as
   `scripts/vendor/yaml.js`, built by esbuild from the version in `bun.lock`
   and byte-compared by a test. Nothing else is imported from `node_modules`
   at runtime.
3. **Compatibility.** Byte-identical to Python for everything persisted,
   hashed or printed on stdout, and the same exit codes. No state-version
   bump, `scoring_version` unchanged, `harness_version` becomes 0.4.0. The
   sealed holdout, replay checks, `plan_sha256` and the history series key
   are hashes over `json.dumps` output, so "is the port right?" is a `cmp`.
   §4 lists the only things allowed to differ.
4. **Order.** Python stays untouched until one cutover PR. TypeScript lands
   beside it, inert, one PR per stage or lane onto `main`, each green on
   `ci-ok`. Feature work on `scripts/` is frozen meanwhile; a fix that
   cannot wait lands in both. Python is deleted all at once at cutover, with
   no fallback kept.

## 2. Hard rules for a porter

- **One file, one file.** `scripts/score_answer.py` becomes
  `scripts/score_answer.ts`. `_common.ts` is one file mirroring
  `_common.py`; it does not split. Exported names are the camelCase of the
  Python name; constants and JSON keys are unchanged.
- **No refactor.** Same functions, same order, same messages, same control
  flow. A thing that looks wrong in the Python is ported as it is and
  reported.
- **No edit to any `*.py`**, to `bin/evalup`, a skill, an agent or the
  README. A lane never edits a shared module either: it reports the need,
  the coordinator lands a shared fix, the lanes rebase.
- **Every CLI is directly runnable and exports its entry point:**

  ```ts
  export function main(argv: string[]): number { … }
  if (import.meta.main) process.exit(main(process.argv.slice(2)));
  ```

  No CLI module imports another CLI's `main`.
- **Relative imports carry `.ts`** (`import { die } from "./_common.ts"`).
  No `paths`, no bare specifier except `node:` and `bun:` modules; `yaml`
  only through `./vendor/yaml.js`, and only from `_yaml11.ts`.
- **No native `RegExp` on a user pattern**, ever; use `_pyre`. A native
  regex literal is allowed only for an evalup-authored pattern with
  explicit ASCII classes, no `i` flag, none of `. $ \w \d \s \b`, no nested
  quantifier, and never on a decision a verdict depends on. A test holds
  the allowlist.
- **JSON only through `_pyjson`.** No `JSON.parse`, no `JSON.stringify` on
  anything persisted, hashed or printed.
- **No `Object.keys`, `Object.entries`, `Object.values` or `for…in` on
  parsed JSON.** Iterate with `_pyjson`'s `keys()`/`items()`, which keep the
  order as read. JavaScript moves integer-like keys to the front.
- **Rounding and number formatting only through `_pynum`:** `pyRound`,
  `fmt`, `trueDiv`, `comb`, `median`. Where Python's value is a float, wrap
  it with `float()`, so `1.0` does not print as `1`.
- **Strings through `_pystr`** wherever Python counts code points or uses
  its own whitespace set: `len`, slices, `strip`, `split`, `splitlines`,
  `casefold`, sorting, `pyRepr` for every `!r`.
- **YAML only through `_yaml11`.** Not `Bun.YAML`.
- **A subprocess edge stays a subprocess**, so timeouts and isolation do
  not change: `run_cases` → scorers, `gate` → `run_cases --verify`,
  `candidate` → `stats`, `sim_replay` → `convert_suite` and `make_plan`,
  and the `convert_suite` calls in `run_cases`, `converse`, `judge_run` and
  `prelook_fix`. The argv is §6's, with `process.execPath` as the Bun.
- **Float sums are plain left-to-right additions**, as Python 3.11 does.
- **In-process tests move with their module.** Most test files also
  import a `scripts/` module and call it directly, and the oracle cannot
  see those calls (§7). Every test that calls a ported module in-process
  is ported to `bun:test` in `tests-ts/` in the same PR, same test names,
  same count. Subprocess tests stay Python until stage 6. Find them with
  ```sh
  grep -nE '^\s*(import|from) <module>\b' tests/test_*.py
  ```
  for each module the stage ports (indented imports count: several tests
  import inside a function). On 2026-12-07 that matched, at top level:
  `test_agreement`, `test_business_rules`, `test_exec`, `test_fault_app`,
  `test_jaeger`, `test_multi_turn`, `test_pin_baseline`,
  `test_prelook_fix`, `test_rate_budget`, `test_run_cases`,
  `test_run_history`, `test_score_cost`, `test_sent_history`,
  `test_sim_replay`, `test_sim_run`, `test_sse`, `test_validate_cases`;
  inside functions also `test_converse`, `test_example`,
  `test_gate_and_convert`, `test_judge_run`, `test_scorers`,
  `test_wait_run`.
- **No new dependency.** `package.json` holds dev tools only.

## 3. Gotchas, each one measured

| Python does | JavaScript or Bun does | Use |
| --- | --- | --- |
| PyYAML is YAML 1.1: `yes`, `on` are `true`; `010` is 8; `2026-12-07` is a date; `1:30` is 90; `1e3` is a string | `Bun.YAML` is 1.2: two strings, 10, a string, a string, 1000 | `_yaml11` |
| `json.dumps(1.0)` is `1.0`; `1e16` prints `1e+16`, `0.00001` prints `1e-05` | `1`, `10000000000000000`, `0.00001` | `_pyjson`, `float()` |
| `round(2.5)` is 2 and `round(0.125, 2)` is 0.12: half-even on the exact binary value | `Math.round(2.5)` is 3; `(0.125).toFixed(2)` is `0.13` | `_pynum.pyRound`, `fmt` |
| `(?i)…` and `(?P<name>…)` are valid | `new RegExp` throws on both | `_pyre` |
| `\Z` is end of text | accepted without `u`, and means a literal `Z` | `_pyre` |
| a runaway pattern runs until `SIGALRM` at 2.0 s and is "unscorable" | after ~0.6 s Bun's engine returns `null`, with no error: `^(?:(a+)+$\|a+b)` on 200 `a` and a `b` reports no match, and the true answer is a match | `_pyre`'s clock |
| a timeout stops the match | `worker.terminate()` does not stop a running regex; only killing the process does | `_pyre`'s clock |
| a dict keeps insertion order for every key | `{"b":1,"10":2,"2":3}` iterates `2, 10, b` | `_pyjson` `keys()`/`items()` |
| `len("😀")` is 1, slices and `[::-1]` are by code point | `.length` is 2; slices cut surrogate pairs | `_pystr` |
| `sum([0.1] * 10)` is `0.9999999999999999` on 3.11 and `1.0` from 3.12 (compensated) | `0.9999999999999999`: plain addition | the oracle runs **Python 3.11.11** (`.tool-versions`); never compare against 3.12+ |
| `_common.run_bounded` bounds the five user-pattern sites with SIGALRM; evalup's own patterns run unbounded | — | `_pyre.runBounded(fn, REGEX_TIMEOUT_S)` around the same five sites (`score_answer`, `score_authz` `--id-pattern`, `validate_cases` ~903, `sim_replay` ~365, `run_cases` ~4069) and nowhere else: a bare `_pyre` call is unbounded, as in Python. `runBounded` is synchronous only. `re.error` is `PyReError`; `ValueError`/`OverflowError`/`RecursionError` from `re` are `ReValueError`/`ReOverflowError`/`ReRecursionError` |
| argparse `type=float` gives `700.0` for `--x 700`; a float default `5.0` stays a float | an integral number is an int | `_argparse` returns `PyFloat` for `type: "float"`; write a float default as `float(5)` |
| `open(p).read()` turns `\r\n` into `\n` before PyYAML sees it | Bun keeps `\r` | read suite files with `_pystr.readText`, then `_yaml11.loadYaml` |
| `$` matches before a final newline; `\w \d \b` are Unicode; `\s` includes U+001C–U+001F | `$` does not; `\w \d \b` are ASCII; `\s` is another set, without those four | `_pyre` |
| a backreference to an unset group fails the match | it matches the empty string | `_pyre` |
| `sorted()` of strings is by code point: U+FF5E before U+1F600 | `.sort()` is by UTF-16 unit: U+1F600 first | `_pystr` sort |
| `strip()` and `split()` use Python's whitespace set: U+001C–U+001F and U+0085 are in it, U+FEFF is not | `trim()` leaves the first five and strips U+FEFF | `_pystr` |
| `int` is unbounded; `isinstance(True, int)` is true | 2^53 limit; no int/float distinction | `_pyjson` gives `bigint` past 2^53−1; `isInt(x)` is Python's "int and not bool" |
| a script reads no config from the caller's directory | Bun reads `./bunfig.toml` from the directory it is started in, and its `preload` runs inside the script | §6's argv |
| — | Bun reads `./tsconfig.json` from there too: a `paths` entry `"*": ["./f.ts"]` runs `f.ts` instead of the script, exit 0 | `--tsconfig-override=`, since stage 5; §6 |
| — | `--tsconfig-override=` works, and on Bun 1.4.2 also prints `Internal error: directory mismatch … this indicates a bug.` on stderr, every run, macOS and Linux | floor 1.4.3, where it prints nothing; §6 |
| — | `bun --config <path> x.ts` and `bun -c <path> x.ts` do not run the script and exit 0, but the cwd `bunfig.toml`'s `preload` still runs | `--config=<path>`, with the `=` |
| `4/2`, `round(3/3, 4)`, `median([1,3])`, `(b-a).total_seconds()` are floats and dump as `2.0`, `1.0`, `2.0`, `5.0` | an integral result is just `2`, so it dumps as `2` | `_pynum`'s helpers return `PyFloatValue` (`number \| PyFloat`); wrap a computed float with `asFloat`/`float()`, read it with `toNumber`. A float literal that happens to be integral (`1.5e300`, `0.0`) is an int unless wrapped |
| a `1.0` read from JSON is a float, `== 1`, and dedupes with `1` in a set | it is a `PyFloat` object: `typeof` is `"object"`, `=== 1` is false, a `Set` keeps both | test with `isNumber`/`isInt`/`isFloat`, compare with `pyEq`; `typeof x === "number"` is banned in `scripts/*.ts` (`tests-ts/pycompat-lint.test.ts`) |
| `int("١٢٣")` is 123, `float(" 1_5\u3000")` is 15.0, `int("²")` raises | `Number` gives `NaN`, `parseInt` gives a prefix | `pyIntFromStr`, `pyFloatFromStr` |
| `open(p, encoding="utf-8").read()` keeps a BOM (so `json.loads` refuses it) and turns `\r\n`/`\r` into `\n`; `.encode()` raises on a lone surrogate | `TextDecoder` and `Bun.file().text()` drop the BOM and keep `\r\n`; `TextEncoder` writes U+FFFD | `_pystr.readText`/`decodeTextFile`/`utf8Decode`/`utf8Encode`/`writeText` |
| `float ** int` and `math.log` call the C library | `**` and `Math.log` can be many ulps off | `_pynum.pyPow` (libm through `bun:ffi`) |
| `os.path.join("a", "../b")` is `a/../b`; `realpath` keeps a missing component | `path.join` gives `b`; `realpathSync` throws on a missing path | `_common.osPath` (2a) |
| `subprocess.run(["ps", …])` with `PATH=""` raises FileNotFoundError | `Bun.spawnSync` still finds `ps` (a default PATH) | `_common.findExecutable`, then spawn the path it returns (2a) |
| `__file__` is the path as started, symlinks kept | `import.meta.dir`, `import.meta.path` and `process.argv[1]` are resolved through symlinks | not closed: `make_plan`'s `paths.scripts_dir` differs when the plugin is reached through a symlink (2a) |
| `time.monotonic()` on macOS is `mach_absolute_time` (stops while asleep) | Bun documents no clock for its timers | `_common.monotonic` (`bun:ffi`) (2a) |
| `die()` raises SystemExit, so `finally` blocks run on the way out | `die()` calls `process.exit`: no `finally` runs | clean up first, then die (`write_artifact.writeAtomic`) (2a) |
| — | `spyOn(module, "f")` does not reach the module's own calls to `f` | a twin of a `mock.patch.object(module, …)` test fakes one level down (`wait_run`'s twin puts a `ps` on PATH) (2a) |
| a child inherits `os.environ` as it is when the child starts | `Bun.spawn` with no `env` gives the child the environment as it was when Bun started: a later `process.env` change does not reach it (1.4.2, 1.4.3, macOS and Linux) | pass `env` explicitly; `_common.spawnEnv()` does when PEP 538 coerced `LC_CTYPE` (3-D) |
| `"\u00e9"` in source is one character | Bun escapes non-ASCII in a template literal, so `String.raw` keeps `\u00e9` as six characters | write the character itself, or a plain string literal (2b-E) |
| 3.11.11 and 3.11.14 differ in `urlsplit`'s bracket checks (`http://a[::1]:8080/x` parses on .11, raises `Invalid IPv6 URL` on .14) | — | the port follows the newest 3.11, which `uv run --python 3.11` and CI's `setup-python "3.11"` both run (3.11.14 on 2026-12-10); `.tool-versions`' 3.11.11 is the dev pin, chosen for 3.12's `sum()`, not for a patch level (3) |
| 3.11.14 → 3.11.18 are security releases: `http.client` bounds interim responses and trailers at 100 and reads a declared body in 1 MiB-and-doubling chunks; `http.cookiejar` refuses a negative `Version`. uv and CI's setup-python stop at 3.11.14 | — | **the port follows 3.11.18** for the stdlib it reimplements (`_pyhttp`, `_cookiejar`), proven against `python:3.11-slim` in Docker; for everything else 3.11.14 and 3.11.18 agree (3-B) |

Measured on Bun 1.4.3 (and 1.4.2 where named), 2026-12-07; the rows marked 2a on 2026-12-08, 2b on 2026-12-09. The
`worker.terminate()` row is from the plan's own measurements; every other
row was re-run while this doc was written.

## 4. Allowed to differ, and only these

1. `--help` text, the `usage:` block included.
2. argparse abbreviations (`--out` for `--output`): not supported.
   `_argparse.ts` keeps `usage:` and `error:` on stderr and exit code 2.
3. OS and library error strings embedded in a message (`[Errno 2] No such
   file or directory: …`, an `http.client` message). This includes the
   argv inside `gate`'s `Command '[…]' timed out after 120 seconds`
   (`subprocess.TimeoutExpired`'s wording, kept): the TypeScript names the
   Bun argv it started (2b-C; decided at stage 5).
4. The default User-Agent: set `evalup/<version>` explicitly.
5. Unicode-table drift between CPython's tables and ICU's.
6. Regex constructs `_pyre` refuses: flag `L`, `\N{NAME}`, atomic groups,
   possessive quantifiers, a global flag not at the start, and a character
   whose case folding differs under Unicode `i`. A suite that uses one
   becomes unscorable with a named error in 0.4.0.
7. Nesting limits: `json.loads` past 992 levels and `json.dumps` past 991
   raise RecursionError; Python's limit depends on how deep its stack
   already is.
8. Platform-bound float results: `float ** int` and `NormalDist.inv_cdf`
   follow the host's C library and FMA build, as CPython itself does, so
   a golden written on one platform is held to 4 ulps on another. Without
   `bun:ffi` they fall back to a correctly rounded `pow` and `Math.log`.
9. `strftime("%Y")` for a year below 1000 is padded to four digits
   (platform-dependent in Python; no script reaches such a year).
10. Python-only string states no input can produce: two adjacent lone
    surrogates (one astral character in JS), and a NaN dict key, which
    equals itself in `PyDict` where Python compares by identity.
11. The text of an uncaught error. Where Python dies with a traceback
    (exit 1), the TypeScript throws the same exception's name and exits 1
    with Bun's error report on stderr; the exit code and stdout match. A
    `dual` run shows such a path as a stderr mismatch, so it is proven
    under `ts` and side by side instead (2b). This includes a child's
    crash text that a parent relays into its own stdout message
    (`sim_replay`'s `convert_suite.py: …`, 4-C).
12. Bad UTF-8 on stdin. The TypeScript decodes stdin strictly, as Python
    does under a UTF-8 locale (a traceback, exit 1 on both). Under the C or
    POSIX locale Python reads it with `surrogateescape` and goes on (2b-D,
    `validate_cases --cases -`).

13. The text of a `warnings.warn` on stderr. Python prints the source
    location and, for `http.cookiejar`'s "bug!" warning, a traceback; the
    TypeScript prints the warning's category and message and the
    exception's name and message. Whether, when and how often it warns
    match (3-C).
14. A corrupt state file evalup wrote itself, past what §4.11 covers:
    invalid UTF-8 in `cookies.lwp` beyond its first 8 KiB raises
    `UnicodeDecodeError` where Python's chunked `readline` turns it into a
    warning and `LoadError` (both exit 1 in `converse`). evalup writes that
    file with mode 0600 (3-C).

15. TLS through Bun's BoringSSL, not OpenSSL (3-B), each measured:
    (a) a TLS 1.3 server that requires a client certificate sends its
    alert after the handshake; Bun reports no error, so the TypeScript
    records `connection` ("Remote end closed connection without
    response") where Python records `transport`. evalup sends no client
    certificate, so such an app fails every call either way.
    (b) BoringSSL offers no CBC-SHA2 suites and no X448, FFDHE or (by
    default) P-521 group: a server offering only those fails the
    handshake (`transport`) where Python gets a reply.
    (c) Over TLS, a server that sends a large reply and then closes with
    the request body unread (an RST): Bun has already read the reply, so
    the TypeScript gets it whole; Python, reading lazily, loses the
    unread rest (`connection`) or times out.
    (d) The trust store (owner, stage 5: Bun's behaviour is kept). Bun
    trusts its bundled roots, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and
    `SSL_CERT_DIR`, and on Linux the system store; Python trusts
    OpenSSL's default paths and the two `SSL_CERT_*` variables. Measured
    2026-12-17 (Bun 1.4.3 through `_pyhttp` and `fetch`; a private CA, a
    loopback server signed by it). Debian 13 (python:3.11-slim, 3.11.18,
    OpenSSL 3.5.9): with the CA nowhere both fail; installed into the
    system store (`update-ca-certificates`) both succeed, with or without
    `NODE_USE_SYSTEM_CA=1` or `--use-system-ca`; only in `SSL_CERT_FILE`
    or a hashed `SSL_CERT_DIR` both succeed; only in `NODE_EXTRA_CA_CERTS`
    Bun succeeds and Python fails. macOS (uv's 3.11.14, whose OpenSSL
    reads `/private/etc/ssl/cert.pem`): the same for none, the two
    `SSL_CERT_*` and `NODE_EXTRA_CA_CERTS`; `--use-system-ca` showed no
    effect (3-B). Not measured: the macOS keychain (where an MDM installs
    a company CA; neither side is known to read it) and a CA added to
    `/private/etc/ssl/cert.pem`, which Python reads and Bun may not. So a
    CA only Python trusted is one in macOS's `/private/etc/ssl/cert.pem`;
    the README tells such users to set `NODE_EXTRA_CA_CERTS`.
    (e) Library text: `_ssl.c` line numbers are 3.11.14's, and OpenSSL's
    wording varies by version (`record layer failure` in 3.5.4,
    `WRONG_VERSION_NUMBER` in 3.5.9).
16. Hosts and ports `_pyhttp` does not reproduce (3-B): a non-ASCII host
    name is refused as `transport` by name (Python's IDNA 2003 nameprep
    is not ported: `straße` is `strasse` there); macOS and Windows
    system proxy settings are not read (the `*_proxy` variables are);
    `file:`, `data:` and FTP past its connect are not ported (no evalup
    URL reaches them).
17. Timing: where Python's outcome depends on a race (a server closing
    within ~100 µs of the TLS ClientHello, EPIPE vs ECONNRESET on an
    upload), the TypeScript matches Python's usual outcome, not its
    distribution (3-B). A Ctrl-C is taken at the TypeScript's next
    checkpoint (a sleep, a lock wait, an app call, a child), so it can
    land later than Python's would; every such outcome is one Python
    gives for a slightly later Ctrl-C. `converse`'s subcommands other than
    `start` and `turn` keep Bun's default SIGINT (both die by SIGINT; a
    `.tmp` file of an atomic write may be left) (4-A). Output to a pipe
    or socket: `_common`'s writers keep CPython's buffer counts but put
    the bytes on the fd at once, so output written before a reader goes
    away has reached it where Python might still hold it and fail at exit
    (120); a print bigger than the buffer reaches the fd as one write
    where Python writes its newline at exit (4-F).
18. Function mode's worker (stage 3, #238), each measured, none reachable
    by a well-behaved app: (a) the app has no controlling terminal
    (`/dev/tty` fails, `getpass` falls back to stdin, Ctrl-Z stops the
    runner, not the app); (b) a SIGINT sent to the runner's pid alone also
    reaches the app's own child processes; SIGKILL to the runner leaves the
    worker running until its call returns; (c) an app that ends with
    `os._exit(201)` at exit reads as a clean end (201 is the worker's
    clean-exit status); (d) `__del__` runs at other times (the worker frees
    a result after encoding it, opaque objects at the end of each case);
    (e) a function result shaped like a decoded stream (an `sse` dict) with
    opaque values is read with JS truthiness where Python calls
    `bool()`/`str()`; `--probe`'s guard computes `body_key` once where
    Python may three times, and an opaque object's `__repr__` prints from
    it reach stderr, not stdout (a 403/419 body; 4-A's verification); a
    `dict` subclass with its own `items()` has it called twice; an app
    that calls `os._exit(120)` at exit after an uncaught
    KeyboardInterrupt ends the runner by SIGINT (120 is the worker's own
    failed flush) (4-F); (f) an app that rebinds or closes `sys.stdout`
    at import (the runner's own stdout is not the app's); (g) a scorer
    killed by a SIGINT sent to it alone is read as the runner's Ctrl-C;
    (h) nesting past 8,000 levels crosses as a placeholder (Python's writes
    fail near 990, §4.7); (i) a leftover `.tmp.<pid>` name and a message
    whose operand order follows Python's hash order differ by nature.

19. Command-line arguments that are not valid UTF-8 (stage 4). Python
    decodes argv with `surrogateescape`, so a byte like `\xff` becomes
    `\udcff` and the write or print that meets it fails
    (UnicodeEncodeError, exit 1, often nothing written); Bun hands the
    TypeScript U+FFFD in its place, so the value is written or printed as
    `\ufffd` and the command succeeds. The raw bytes are not reachable
    portably from Bun, and a real U+FFFD argument is valid in both.
20. A size Python cannot hold in memory (stage 4, `sim_run --max-sims`
    past 2^32): Python starts building the list and never returns; the
    TypeScript fails at once (RangeError, exit 1) after the same writes.
21. Odd file descriptors at a crash (4-F): `_common.rmtreeIgnoreErrors`
    goes by path (Bun has no `openat`/`fdopendir`), so a tree nested
    past PATH_MAX is left where Python's fds still reach (Python fails
    near 1,000 levels anyway); a crash with fd 2 a full non-blocking pipe
    exits 1 (Bun's report waits; Python 120); with fd 2 a datagram socket
    the exit check sends one empty datagram.
22. A script started through a symlinked plugin path (owner, stage 5).
    Bun resolves symlinks in `import.meta.path` where Python's `__file__`
    keeps them, so `make_plan`'s `paths.scripts_dir` (and with it
    `plan_sha256`) and `judge_run`'s `rubrics_source` in
    `simulations/judge/plan.json` name the real path. `bin/evalup`
    realpaths its root, so only a direct call through the link differs
    (measured 2026-12-17: `<link>/scripts/make_plan.py` writes
    `<link>/scripts`, the TypeScript the target's `scripts`).
23. fd 0 closed (owner, stage 5). Bun reopens it on `/dev/null`, so the
    TypeScript reads an empty stdin where Python has none:
    `write_artifact` reports "the text is empty; nothing was written"
    where Python reports "no --from and no text on stdin" (both exit 2),
    and `validate_cases --cases -` reports `-: no cases (empty input)`,
    exit 2, where Python's `sys.stdin` is None (a traceback, exit 1)
    (2a, 2b-D; re-measured 2026-12-17).
24. Closed at stage 5-A's review: a header name with a letter whose title
    case is not its upper case (`ß`, `ﬁ`, `ǆ`, 135 code points) is now
    title-cased as CPython's `capitalize()` and `title()` do
    (`_pystr.titleChar`, golden `tests-ts/golden/header_case.json`), so
    `x-ß` goes out as `X-Ss` on both sides. The number is kept so the
    lines after it keep theirs.
25. An environment value that is not UTF-8 (stage 3). Bun's `env` option
    takes strings, so where the TypeScript passes an environment
    explicitly (under a coerced C locale, `_common.spawnEnv()`; and
    `_exec`'s `BASE_ENV` variables in any locale) such a value reaches the
    child as U+FFFD where Python passes the bytes.
26. Running out of file descriptors (stage 3, a Bun bug, not fixed): after
    an EMFILE, `Bun.spawn` fails with EBADF even with 6-40 descriptors free
    again, where Python starts the command once 8 are free.
27. `convert_suite --self-check` (2b-D, by design): the TypeScript needs
    no PyYAML, so it prints `{"ok": true, "pyyaml": "_yaml11", "python":
    <bun's execPath>}` every time, with no uv re-run, where Python names
    its PyYAML version and interpreter (or re-runs under uv, or fails).
    The six `TestConvertSuiteSelfCheck` tests take either answer by
    implementation until 5-B (§11).

Anything else that differs is a bug. A porter who needs another line asks
the coordinator; it is not added in a porting PR.

## 5. Stages

| Stage | What | How | Status |
| --- | --- | --- | --- |
| 0a | `package.json`, `bunfig.toml`, `tsconfig.json`, oxlint, CI job `ts`, the oracle, this doc | serial | done |
| 0b | `_pyjson`, `_pynum`, `_pystr`, goldens from CPython 3.11 | parallel with 0c, 0d | done (#221) |
| 0c | `_pyre`, a fuzz corpus of ≥ 200k (pattern, flags, text) triples at zero differences | parallel | done (#222) |
| 0d | `_yaml11` (+ `_yaml11_scan`, a port of PyYAML's scanner and parser), `scripts/vendor/yaml.js`, `_argparse` | parallel | done (#223) |
| 1 | `_common`, `_rubric`, `_history` | serial, one porter | done (#224) |
| 2a | pilot: `run_history`, `wait_run`, `write_artifact`, `make_plan`; then fix the harness and this doc | one lane | done (#225) |
| 2b-A | `score_answer`, `score_args`, `score_routing`, `score_execution`, `score_authz`, `trajectory_match`, `detect_loops`, `normalize_trace` | lane | done (#229) |
| 2b-B | `stats`, `score_cost`, `score_agreement`, `reduce_repeats`, `candidate`, `cluster_failures` | lane | done (#232) |
| 2b-C | `gate`, `pin_baseline`, `seal_record` | lane | done (#230) |
| 2b-D | `validate_cases`, `convert_suite`, `rule_report` | lane | done (#231) |
| 2b-E | `build_review_viewer`, `judge_run` | lane | done (#228) |
| 3-A | `_sse`, `_exec` (`exec_shim` stays Python: it is the fake app) | lane | done (#235) |
| 3-B | new shared `_pyhttp` (http.client's reader and urllib's handlers on `node:net`/`node:tls`), `_jaeger` | lane | done (#234) |
| 3-C | new shared `_cookiejar` (`http.cookiejar`, `LWPCookieJar` for `converse`) | lane | done (#233) |
| 3-D | shared clean-up before `run_cases` (§11) | lane | done (#236) |
| 3 | `run_cases` (one whole-file commit: its `Runner` spans every section), `_function_worker.py`, the in-process twins | serial, after 3-A–D | done (#238) |
| 4-A | `converse`. Its three `fcntl.flock` sites are `flock(2)` through `bun:ffi` on Python's own lock files (libSystem; glibc's `libc.so.6`, then musl's), no lock on Windows as Python's `fcntl = None`, an internal error if no libc loads elsewhere. Replaces the planned `O_EXCL` lockfile: same files on disk, released by the kernel, excludes a Python `converse` | lane | done (#242) |
| 4-B | `sim_run` (after 4-A) | lane | done (#243) |
| 4-C | `sim_replay` | lane | done (#241) |
| 4-D | `prelook_fix` | lane | done (#240) |
| 4-F | follow-up: one `rmtree`, a gone reader for every CLI, run_cases' KeyboardInterrupt exit, a flaky test | lane | done (#244) |
| 5 | cutover, one PR | serial | not started |
| 6 | the remaining Python tests and fake apps to `bun:test`, one file per PR; then Python leaves CI | parallel | not started |

**A stage's exit evidence** is the suite green under `EVALUP_IMPL=ts` for
the test files it claims, with a rewrite count above zero for each (§7),
plus, for the pure CLIs, `EVALUP_IMPL=dual` at zero mismatches, **plus**
§2's grep showing every in-process call of a ported module has a
`bun:test` twin. A rewrite count above zero says one subprocess start was
rewritten; it says nothing about the same file's in-process tests, which
still check only the Python.

**Cutover gate (stage 5):** all 31 CLIs green under `EVALUP_IMPL=ts`; dual
mode and the replay over recorded state (the quickstart, and the owner's
live run directories, kept local) at zero differences; the Bun floor leg
green; one live regression run at k = 1 on the owner's app with the
TypeScript runner, infra rate 0, its recorded streams then scored offline
by both implementations with identical results. Then, in that PR:
`bin/evalup` as POSIX `sh`, `scripts/evalup.ts` (a static table, lazy
`import()`, the same `-`/`_` rule, usage text and exit 2), the SessionStart
hook `hooks/check-bun.sh`, the skills, README, CONTRIBUTING, CLAUDE.md and
the CI template moved to `bin/evalup`, `demo.py` → `demo.ts`, the tests'
`sys.executable, SCRIPTS / "x.py"` rewritten to a `cli("x")` helper,
`scripts/*.py`, `ruff.toml` and the 3.9 floor job deleted, the oracle and
this doc deleted, plugin 0.4.0.

## 6. How a script is started

```sh
bun --no-install --no-env-file --config="$root/bunfig.toml" \
  --tsconfig-override="$root/tsconfig.json" "$root/scripts/x.ts" …
```

`$root` is the plugin directory. Each flag is there for a measured reason:

- `--no-install`: a missing import is an error, never a fetch from the
  registry.
- `--no-env-file`: the user's `.env` holds the app's secrets.
- `--config=`: without it Bun reads the `bunfig.toml` of the directory it
  is started in, which is the user's project, and runs its `preload`
  inside the script. Only the `--config=<path>` spelling works: `--config
  <path>` and `-c <path>` do not run the script yet still run the cwd's
  `preload`, exit 0; and `-c=<path>` does not pin.
- `--tsconfig-override=`: without it Bun reads the `tsconfig.json` of the
  directory it is started in, and a `paths` entry whose pattern matches
  the script's path and whose target is a fixed existing file
  (`"*": ["./f.ts"]`) runs that file instead of the script, silently,
  exit 0. The common `"*": ["./src/*"]` does not (no file at the mapped
  path), and a relative import inside `scripts/` was not remapped by
  `"./*"` or by an entry naming it (`"./helper.ts"`). On Bun 1.4.2 the flag
  printed an `Internal error: directory mismatch` line on stderr on every
  run, so the floor is 1.4.3 (owner, stage 5), where it prints nothing
  (measured 2026-12-17, macOS and Linux).

So `bunfig.toml` and `tsconfig.json` ship with the plugin and are read at
runtime. A script that starts a sibling passes the four flags again with
`process.execPath`: a child started without `--config=` reads the user's
`bunfig.toml` even when its parent was pinned (measured). One helper,
`_common.scriptArgv`, builds that argv; no CLI spells the flags itself.

One thing no flag in that argv closes: **`BUN_OPTIONS`** in the user's
environment (`BUN_OPTIONS="--preload x"` still preloads). Decided at
cutover (owner, 2026-12-17): `bin/evalup` unsets it. The helper's children
need nothing more (measured 2026-12-17, Bun 1.4.3, macOS): every script
start in `scripts/` passes `spawnEnv()`, which is the environment the
process started with (or `process.env` under PEP 538's coercion); `_exec`'s
call of the user's app passes `childEnv`'s map instead (`BASE_ENV` plus the
names the plan lists), which carries `BUN_OPTIONS` only if the plan names
it, as Python's does; and no script sets `BUN_OPTIONS`. So with it set, the parent is preloaded before any
evalup code runs and stripping it from a child would close nothing; with
it unset by `bin/evalup`, no child has it. A direct `bun scripts/x.ts`
with it set is preloaded; that start is the caller's own.

## 7. The oracle

`tests/ts_oracle/` holds a `sitecustomize.py` and its module. It is on
nobody's path by default, and does nothing unless `EVALUP_IMPL` is set.

```sh
cd evalup
export PYTHONPATH="$PWD/tests/ts_oracle" EVALUP_ORACLE_LOG=/tmp/oracle.log
rm -f "$EVALUP_ORACLE_LOG"

# The Python tests drive the TypeScript CLIs:
EVALUP_IMPL=ts python3 -m unittest discover -s tests -p "test_score_cost.py"
python3 tests/ts_oracle/evalup_ts_oracle.py report "$EVALUP_ORACLE_LOG" \
  --require test_score_cost.py

# Both run, and are compared:
rm -f "$EVALUP_ORACLE_LOG"
EVALUP_IMPL=dual python3 -m unittest discover -s tests
python3 tests/ts_oracle/evalup_ts_oracle.py report "$EVALUP_ORACLE_LOG"
```

Use Python 3.11 for both (`uv run --python 3.11 python -m unittest …`).

- **`ts`**: a start of `[python, …/scripts/x.py, …]`, or of `x.py` by its
  shebang, becomes §6's argv on `x.ts` when `x.ts` exists (the script must
  be in a directory named `scripts` and not start with `_`). It covers
  `subprocess.run`, `call`, `check_call`, `check_output`, `Popen` and every
  `os.exec*`, in the test process and in every Python child, so a Python
  runner calls TypeScript scorers and `bin/evalup` dispatches to them.
  `EVALUP_TS_ONLY="stats,score_cost"` narrows it.
- **`dual`**: for the pure CLIs (the five scorers, `stats`, `score_cost`,
  `score_agreement`, `validate_cases`, `make_plan`, `trajectory_match`,
  `normalize_trace`, `detect_loops`, `reduce_repeats`, `cluster_failures`;
  `EVALUP_DUAL_ONLY` replaces the list) that have an `x.ts`, the TypeScript
  runs first, then the Python, and the caller gets the Python's result. A
  difference in exit code, stdout bytes or normalised stderr exits 97 with
  `EVALUP ORACLE MISMATCH` on stderr and a line in the log.
- **The report is the conclusive check**, not the suite's exit code: a test
  that expects a failure swallows exit 97, and a test file that starts no
  script passes under `ts` having proven nothing. `report` exits 1 on any
  mismatch and on a `--require`d test file with no rewrite.
- **What it cannot reach:** `python -c`, `python -m`, and a module a test
  imports in-process. Those tests are ported with their module (§2).
- **Limits of `dual`:** both sides run in one working directory, so a CLI
  that refuses to overwrite its own output, or prints a timestamp (other
  than a run-id stamp, below), shows as a mismatch; take it off the list with `EVALUP_DUAL_ONLY` and compare it
  under `ts` instead. The caller's timeout covers both runs, and when it
  fires it kills only the wrapper: the TS or Python child it was waiting
  on keeps running and may still write into a run or temp directory, so a
  timeout under `dual` is a failed run to rerun, never evidence. Files
  written are not compared; that is the state replay's job (stage 5).
- **stdin after an exec** (`bin/evalup`): the wrapper cannot tell whose
  stdin it inherited. It reads a regular file; a pipe or socket only if it
  shows data or EOF within `AUTO_STDIN_WAIT_S` (2 s), else neither side
  gets stdin. A pipe that sends data and then never closes still blocks,
  and data meant for the test runner itself would be read.
- **stderr normalising** drops §4's items 1 and 2 only: the `usage:` block
  before an `error:` line at exit 2, and the `.py`/`.ts` in `x.py: error:`
  (and in a subcommand's `x.py diff: error:`).
  With `-h` or `--help` in the arguments only the exit code is compared.
  Item 3 has no pattern yet: add one in `normalise_stderr` with the port
  that first meets it, naming the string.

`tests/test_ts_oracle.py` tests the oracle on a fake scripts directory. It
is part of the normal suite; the tests that start Bun skip where Bun is
absent and run in CI's `ts` job, where `EVALUP_REQUIRE_BUN=1` makes a
missing Bun a failure.

## 8. Checks

From `evalup/`, after `bun install --frozen-lockfile`:

```sh
bun run typecheck     # tsc -p tsconfig.json
bun run lint:ts       # oxlint --type-aware scripts tests-ts
bun test              # tests-ts/ only (bunfig.toml)
```

and CONTRIBUTING.md's three Python checks, unchanged. CI's `ts` job runs
the three above on the pinned Bun and on the 1.4.3 floor. Read the run
before calling anything green.

## 9. Review checklist

The reviewer gets the diff and the Python source, not the porter's summary.

1. Each `x.ts` has an `x.py` of the same name; no `.py`, skill, agent,
   README or `bin/evalup` is in the diff; no shared module is edited by a
   lane.
2. Function for function against the Python: same order of checks, same
   messages byte for byte, same exit codes, same stdout/stderr split.
3. `grep` the diff for `new RegExp`, a regex literal, `JSON.parse`,
   `JSON.stringify`, `Object.keys`, `Object.entries`, `Object.values`,
   `for (… in `, `Math.round`, `toFixed`, `toPrecision`, `.length` on text
   that can hold non-BMP characters, `.sort()` with no comparator,
   `.trim()`, `.split(/\s+/)`, `localeCompare`, `Bun.YAML`, `Date` parsing.
   Each hit is either through a `_py*` module or justified in the PR.
4. Every float Python would print as `N.0` is a `float()`; every division
   that is `/` in Python is `trueDiv` or float division, every `//` is
   floor division, and `%` on a negative number follows Python's sign.
5. Every subprocess edge is still a subprocess, started through the
   helper (§6), with the same timeout.
6. `import.meta.main`, an exported `main(argv)`, `.ts` on relative imports,
   nothing from `node_modules`.
7. Evidence: the claimed test files green under `EVALUP_IMPL=ts`, the
   report's rewrite count above zero for each, `dual` at zero mismatches
   for the pure CLIs. The coordinator re-runs these and reads the CI run.
8. Any new divergence is one of §4's, and is named in the PR.

## 10. Decisions taken in stage 0a

- **TypeScript tests live in `tests-ts/`**, the only root `bun test`
  collects. Alternative: `tests/ts/`, inside the Python suite's directory;
  rejected so that no runner ever walks the other's files.
- **The oracle is two files with a name of their own**
  (`evalup_ts_oracle.py`), because its directory goes on `PYTHONPATH` and a
  short module name there would shadow one elsewhere.
- **The `ts` job installs Python 3.11** and runs `test_ts_oracle.py`
  itself, rather than adding Bun to the three `tests` legs. Alternative:
  setup-bun in `tests`; rejected because those legs assert that the suite
  needs nothing installed.
- **`dual` runs TypeScript first and answers as Python did**, so a dual run
  of the suite behaves as the Python suite does, plus the comparison.
- **In `dual`, the program name in `x.py: error:` is normalised.** Stage 0d
  decides what `_argparse.ts` prints there; if it prints `x.py`, drop the
  normaliser.
- **`--config=<plugin>/bunfig.toml` is in the argv**, on the measurement
  the plan asked for. **`--tsconfig-override` was not**, because of what it
  prints on the 1.4.2 floor (§6). Alternative: raise the floor to 1.4.3 and
  add it; not taken then, the floor is the owner's and is shared with
  another plugin's hook. **Taken at stage 5** (owner, 2026-12-17).
- **`yaml` and `esbuild` are pinned to exact versions** in `package.json`,
  because the vendored bundle is compared byte for byte.

### Decided in stage 1

- **§6's argv helper is `_common.scriptArgv(path)`**; the caller appends
  the script's arguments. No CLI spells the flags itself.
- **`_pystr.nfc` masks to Unicode 14**, CPython 3.11's tables: a code
  point unassigned there is kept as it is and splits the text into runs
  ICU normalizes. Unmasked, 130 single code points differed from CPython;
  masked, none. It lives in `_pystr`, not `_common`, so `converse`'s
  direct `unicodedata.normalize` gets it too.
- **`_pyjson.truthy(x)` is Python's `bool(x)`** over the value model,
  `_yaml11`'s sets included. Use it for every `if x`, `x or y` and
  `not x` on a value that can be a `PyFloat`, a bigint, a dict or a set:
  a `PyFloat` 0.0 is an object, so JavaScript calls it true.
- **`_pystr.pyStr` of a date or datetime is `str()`'s isoformat** (a
  space in a datetime), no longer its repr.
- **stdout is written with `_common.writeStdout`**, which retries
  `EAGAIN`: Bun makes fd 1 non-blocking as soon as `process.stdout` is
  touched, even to read `isTTY`.

### Learned in stage 2a (the pilot)

- **A CLI that imports a helper from a CLI not yet ported keeps a marked
  copy** (`TEMPORARY:` in its header) until that CLI's stage, which
  replaces it with the import: `make_plan` copies
  `validate_cases.asserted_layers` (2b-D), `wait_run` copies
  `run_cases.plan_sha256_of` (3). A partial `x.ts` is not an option: the
  oracle starts any `x.ts` in place of `x.py`.
- **`_common.ts` holds the standard library the CLIs share** where Node
  differs: `osPath`, `makedirs` (its error names the directory that
  failed), `findExecutable`, `writeStderr`, `monotonic`. Spawn a program at
  the path `findExecutable` returns, and word an OS error with
  `osErrorStr`.
- **In-process `main()`**: `tests-ts/twins.ts`'s `captureMain` runs it with
  fd 1 captured and `process.exit` turned into a return code.
- **Prove more than the suite does**: each pilot CLI was also run against
  its Python on edge cases the suite does not reach (bad flags, OS errors,
  odd JSON), comparing exit code, stdout, stderr and files. 41 cases for
  `make_plan`, 15 for `write_artifact`, 6 OS-error runs for `run_history`;
  no difference.
- **`dual` and a default timestamp**: `make_plan` without `--run-id` stamps
  `<mode>-<UTC now>`, and the TS and Python runs straddle a second about
  one start in twenty (3 of 55 in `test_gate_and_convert`). Those starts
  differ in that stamp only. The oracle now accepts exactly that, for
  `make_plan` started without `--run-id` only (`CLOCK_STAMPED`): stdouts
  equal but for `-YYYYMMDDTHHMMSSZ` stamps, where each stamp that differs
  is a second inside the two runs' wall-clock window and TS's is not later
  than Python's (`same_but_clock`). Any other difference is a mismatch.

### Decided for stage 2b

- **A subprocess edge to a CLI not ported yet** is started with
  `_common.siblingArgv(<scripts>/x.py)` (TEMPORARY): `scriptArgv(x.ts)` when
  `x.ts` exists, else `python3 x.py` from PATH. It covers `gate` →
  `run_cases --verify` until stage 3, and `judge_run` → `convert_suite`
  until 2b-D lands. Messages keep Python's `x.py` wording. Stage 5 turns
  every call into `scriptArgv` and deletes the helper. Since stage 3 (#238 and the wrap-up)
  no TS CLI calls it: `gate` and `judge_run` use `scriptArgv`; only its own
  tests do.
- **`_difflib.ts`** is CPython 3.11's `SequenceMatcher` (no `isjunk`) and
  `unified_diff`, for `candidate` (2b-B) and `build_review_viewer` (2b-E),
  landed before the lanes: a 3,000-record golden, and 20,000 more on
  another seed at zero differences. `get_grouped_opcodes` works on a copy;
  Python's edits the matcher's cached opcodes, which no caller reads after.
- **An import from a CLI in another lane or a later stage** is a marked
  `TEMPORARY:` copy, as in 2a (`convert_suite` copies
  `run_cases.sha256_of`). An import inside the same lane is a real import.
  2b-D replaces `make_plan`'s copy of `validate_cases.asserted_layers` with
  the import.

- **`_pynum.decimalScaled` is exact** (2b-B's finding, landed shared):
  `Decimal(str)` refuses an exponent outside the maxcontext as
  InvalidOperation, and a subnormal product rounds to Etiny, so
  `1e-1000033` is a price of 0, as in CPython.
- **`build_review_viewer`'s pathlib glob and `fnmatch` stay in
  `build_review_viewer.ts`.** It is the only `Path.glob` on a user
  pattern; `sim_replay`'s `glob.glob` (stage 4) is a fixed pattern and
  does not need it. Moved to `_common` only if a second caller needs the
  same semantics.
- **`test_bin.test_finds_the_scripts_through_a_symlink`** asserts
  `usage: stats.py` in `--help`, which §4.1 lets differ: the test changes
  at cutover (§11); `_argparse` keeps printing the `.ts` name.

### Decided for stage 3 (owner, 2026-12-10)

- **No `node:http`.** The spike (132 cases against CPython 3.11) found
  Bun's llhttp strict where `http.client` is lenient: 12 malformed replies
  that Python scores as a 200 become an infra error, a scoring change. So
  `_pyhttp.ts` ports `http.client`'s response reader and urllib's request
  side, redirect and proxy handlers onto `node:net`/`node:tls`. Bun has no
  blocking network or pipe I/O, so the transport, `_exec` and the runner
  are `async`; `run_cases.ts`'s `main` returns a `Promise<number>`.
- **`invocation.mode: function` keeps Python.** It imports the user's
  Python module, which Bun cannot. `scripts/_function_worker.py` (stdlib,
  3.9-compatible) is started once at pre-flight with `$EVALUP_PYTHON` or
  `python3` on PATH (the import is its health check), in its own session,
  and takes one call per case as JSON lines on two private close-on-exec
  fds; its fds 0–2 are the runner's, so the app's prints reach the
  terminal as before. Every Python-side conversion runs in Python, and a
  result crosses in a typed encoding (tuples, non-str keys, shared and
  cyclic structure, big ints; other objects stay in the worker and are
  asked for `repr`/`str`/`bool` only when the runner needs them). When
  the app would have killed Python's runner (a non-Exception
  BaseException, `os._exit`, a signal, a status set at shutdown), the
  runner ends with the same status or signal after the same writes; its
  stdout is buffered as Python's (8,192 text layer over `st_blksize`,
  line-buffered on a tty) and written where CPython flushes it. Signals
  reach the worker's group as a terminal's would have. It is the one
  `.py` that survives the cutover; a user of function mode has a Python
  app, so has Python. Reviewed in six rounds (#238).
- **`http.cookiejar` is `_cookiejar.ts`**, a shared module, since
  `run_cases` and `converse` both use it. Its `urllib.parse` pieces merge
  with `_pyhttp`'s into one `urlsplit` before `run_cases` is ported.

## 11. Open, for the stage named

- 0d: the program name in argparse's error line (above).
- Deferred from stage 1: three in-process tests that also call a module
  not yet ported get their `bun:test` twin with that module.
  `test_run_history.TestSeries.test_the_series_rule_is_the_pairwise_rule`
  (2a: done), `test_validate_cases.TestExpectMapsToTheLayerTheRunnerScores.test_the_map_agrees_with_run_cases_applicable_layers`
  (2b-D, its `run_cases` half in 3), and
  `test_sim_replay.TestReproduce.test_a_plan_record_bound_to_the_old_hash_is_named`
  (4: done, #241).
- 2a (answered): an OS error string that reaches **stdout** (inside a
  JSON `error` field) is reproduced: `osErrorStr` matched Python for every
  one the pilot met (ENOENT, EISDIR, EACCES, ELOOP, EEXIST, and
  `mkstemp`'s EACCES, whose path is random on both sides). No oracle
  exception was added. An errno outside `osErrorStr`'s table would still
  print Bun's message.
- 5 (owner), from 2a's review: two differences a test does not reach.
  (a) Bun resolves symlinks in `import.meta.path`, Python's `__file__`
  keeps them, so `make_plan`'s `paths.scripts_dir` (and `plan_sha256`)
  differ when a script is started through a symlinked plugin path, and so
  does `judge_run`'s `rubrics_source` in `simulations/judge/plan.json`;
  `bin/evalup` realpaths its root, so only a direct call differs. (b) With
  fd 0 closed, Bun reopens it on `/dev/null`, so `write_artifact` reports
  "the text is empty" where Python reports "no --from and no text on
  stdin" (both exit 2). Likewise `validate_cases --cases -` with fd 0
  closed: Python's `sys.stdin` is None (a traceback, exit 1), the
  TypeScript reports `-: no cases (empty input)`, exit 2 (2b-D). Each is
  either added to §4 or closed at cutover. **Decided (2026-12-17), done
  (5-A):** both added to §4 (items 22 and 23).
- 5 (owner), from 3-B: **the TLS trust store.** Python trusts OpenSSL's
  default paths (on Linux, the system store a company CA is installed
  into); Bun trusts its bundled roots and `NODE_EXTRA_CA_CERTS`, and its
  `--use-system-ca` / `NODE_USE_SYSTEM_CA=1` showed no effect on macOS. An
  app signed by an internal CA may work under Python and fail under Bun.
  Not measured: the macOS keychain, and Linux's system store. **Decided
  (2026-12-17), done (5-A):** Bun's behaviour is kept; Linux's system
  store measured (Bun reads it too), §4.15(d), and a README note on
  `NODE_EXTRA_CA_CERTS`.
- 5 (owner): floor 1.4.3 plus `--tsconfig-override`, or floor 1.4.2 and
  the `tsconfig.json` case in §6 left open. And `BUN_OPTIONS`. **Decided
  (2026-12-17), done (5-A):** floor 1.4.3 and the flag in `scriptArgv`;
  `bin/evalup` unsets `BUN_OPTIONS` (5-B), the helper's children need
  nothing more (§6).
- 3, before `run_cases` (the shared clean-up): **done (#236)**: `_pyexc`,
  one `Request`/`urllib.parse` (on `_pyhttp`), `_cookiejar` as 3.11.18,
  PEP 538 at `_common`'s load (`spawnEnv()` for every spawn that inherits
  `os.environ` in Python), a NaN timeout per platform. Left, reported:
  - `_cookiejar.LoadError` extends `Error`, not `OSError` as in Python
    (stage 4, `converse`, is the one caller that catches it).
  - The Unicode errors are not `UnicodeError` subclasses, and
    `OverflowError`/`ZeroDivisionError` not `ArithmeticError` ones
    (`run_history.ts` keeps its own `ArithmeticError`).
  - `_pyhttp`'s `capitalize()` of a non-ASCII header name a user
    supplies differs from Python's (letters added after Unicode 14 and
    title-case forms such as `ß`).
  - Under a coerced C locale, an environment value that is not UTF-8
    reaches a child as U+FFFD (Bun's `env` option takes strings); so does
    one of `_exec`'s `BASE_ENV` variables in any locale.
  - A `timeout_s` that is a huge integer raises OverflowError in Python;
    `_exec` waits forever.
  - Bun, not fixed: after an EMFILE, `Bun.spawn` fails with EBADF even
    with 6–40 fds free again; Python starts the command once 8 are free.
  - **5-A, where each went:** fixed, in `shared:` commits with tests
    against CPython: `LoadError` is a `PyOSError`, the Unicode errors are
    `PyUnicodeError`s, `OverflowError`/`ZeroDivisionError` are
    `PyArithmeticError`s (`run_history`'s is that class); the huge
    `timeout_s` (it no longer waited forever: 3-D's `toNumber` already
    raised OverflowError, but before the start, so a command that could
    not start read as OverflowError, not `transport`; now after it, as
    Python); and, at 5-A's review, a header name's title case (24, closed:
    `_pystr.titleChar`). §4 lines: the non-UTF-8 environment (25), EMFILE
    (26).
- 5 (cutover), from 2b:
  - **`convert_suite --self-check`** (2b-D): the TypeScript prints
    `{"ok": true, "pyyaml": "_yaml11", "python": <bun's execPath>}` always,
    with no uv re-run, since no PyYAML is needed. Six
    `test_gate_and_convert.TestConvertSuiteSelfCheck` tests expect
    Python's answer and change at cutover, as does
    `skills/start/SKILL.md`'s PyYAML step (line 131). **5-A:** the six
    tests take the TypeScript's answer when the oracle starts
    `convert_suite.ts` (`ts_convert_suite()`), the Python's otherwise;
    5-B deletes the Python branches and the helper, and changes the
    `start` skill.
  - **`gate`'s TimeoutExpired message** (2b-C): Python's names the
    child's argv (`Command '[…]' timed out after 120 seconds`), so the
    TypeScript names `siblingArgv`'s. Either a §4 line (a library message,
    item 3) or an oracle normaliser. **5-A: a §4.3 line.** No test
    reaches the 120 s timeout, `gate` is not a `dual` CLI (it writes
    state), so a normaliser would never run, and the oracle is deleted in
    5-B; after it the argv is Bun's by construction.
  - **`test_bin`'s `usage: stats.py`** (2b-B, above). **5-A:** the test
    accepts `stats.py` or `stats.ts`; 5-B narrows it to `.ts`.
- After stage 4, a coordinator follow-up (each found by a stage-4
  review, each pre-existing or shared): **done (#244)**, plus every
  synchronous CLI's stdout/stderr meeting a gone reader as Python's:
  - `shutil.rmtree(ignore_errors=True)`: `judge_run.ts` and `sim_run.ts`
    each carry a copy that removes an empty directory it cannot open,
    which CPython's fd-based rmtree skips. One helper in `_common`.
  - `_argparse.ts`'s `exitWith` writes `--help`/`--version` straight to
    fd 1: into a pipe whose reader is gone every TypeScript CLI exits 1
    with a Bun stack, Python 120 with "Exception ignored".
  - `run_cases.ts`'s `dieAs` takes the worker's 120 before the interrupt
    check: an app's KeyboardInterrupt with stdout's reader gone exits
    120, Python dies by SIGINT.
  - `test_converse.TestReviewFindings.test_a_torn_ledger_line_keeps_the_rest`
    starts its clock after `start`, so time spent there counts against
    the 1 s interval (failed once on 3.9 CI at 0.67 s, 4-B): start it
    before `start`, as #202 did for the pacing tests.
- 5 (owner), from stage 4, Python bugs ported as they are:
  `prelook_fix`'s `write_all` catches only OSError, so any other error
  while writing `dataset.yaml` (written last) leaves a sealed case
  changed with no record; its "every file was restored" also turns CRLF
  into LF and the mode into 0644. `converse`'s `cmd_turn` reads any
  BlockingIOError as another call's lock; a non-UTF-8 `transcript.json`
  crashes `status`. `sim_run`'s `refusal` reads `results["summary"]`
  before checking `results` is a dict. **5-A:** code left alone; an
  issue drafted for the coordinator to file, with a reproducer for each
  (the `write_all` one reached end to end by a `--approved-by` that is
  not UTF-8).
- 5 (cutover): `TestSealedTemplatesStayOutOfReaders` scans the readers'
  `.py`; pointed at the `.ts` it would trip on `build_review_viewer.ts`'s
  comment "page templates" (reword it then). **5-A:** reworded, and the
  test scans the `.py` and the `.ts`; 5-B drops the `.py`.

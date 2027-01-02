// scripts/_common.ts, _rubric.ts and _history.ts against CPython 3.11: the committed goldens
// (zero differences; frozen records, their generator imported the Python:
// `git show cd11fdae:evalup/tests-ts/golden-gen/gen_common.py`), NFC over every code point, then the functions whose effect
// is on the process (exit, stdout, files, argv), compared with Python run in a subprocess where they can be.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BadJSON,
  BadRun,
  type MakedirsError,
  REGEX_TIMEOUT_S,
  RegexTimeout,
  findExecutable,
  infraRate,
  loadsStrict,
  makedirs,
  monotonic,
  nfc,
  overlayExpect,
  osErrorStr,
  osPath,
  printStderr,
  printStdout,
  refusedRegexEntries,
  rmtreeIgnoreErrors,
  runBounded,
  HARNESS_VERSION,
  SCORING_VERSION,
  scriptArgv,
} from "../scripts/_common.ts";
import { type JsonValue, type PyDict, PyValueError, dumps, get, loads, pyDict } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { SCRIPTS } from "./twins.ts";
import { RegexTimeout as PyreRegexTimeout, compile } from "../scripts/_pyre.ts";
import { checkFileRecords, checkRecord, withCapture } from "./golden-gen/check_common.ts";
import { readGolden } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden");

function runAll(records: Record<string, unknown>[]): string[] {
  return withCapture(() => {
    const bad: string[] = [];
    for (const rec of records) {
      if (rec["t"] === "files" || rec["t"] === "file" || rec["t"] === "nfc_all" || rec["t"] === "nfc_probe") continue;
      bad.push(...checkRecord(rec));
    }
    return bad;
  });
}

for (const name of ["common", "rubric", "history"]) {
  describe(`golden ${name}`, () => {
    const { header, records } = readGolden(join(GOLDEN, `${name}.jsonl.gz`));

    test("was written by CPython 3.11", () => {
      expect(header.implementation).toBe("CPython");
      expect(header.python.startsWith("3.11.")).toBe(true);
      expect(records.some((r) => r["t"] === "public")).toBe(true);
    });

    test("every call and constant matches CPython", () => {
      const bad = runAll(records);
      expect(bad.slice(0, 10)).toEqual([]);
      expect(bad.length).toBe(0);
    });

    if (name === "common") {
      test("every file reader and writer matches CPython", () => {
        const bad = withCapture(() => checkFileRecords(records));
        expect(bad.slice(0, 10)).toEqual([]);
        expect(bad.length).toBe(0);
      });
    }
  });
}

describe("nfc", () => {
  const { records } = readGolden(join(GOLDEN, "common.jsonl.gz"));

  test("every code point, alone and beside a combining mark, as CPython 3.11", () => {
    const all = records.find((r) => r["t"] === "nfc_all");
    expect(all).toBeDefined();
    const want = new Map<string, string>();
    for (const [cp, probe, out] of (all as { changes: [number, number, string][] }).changes) {
      want.set(`${cp}:${probe}`, out);
    }
    const probes = [
      (c: string) => c,
      (c: string) => c + "̴",
      (c: string) => "ͅ" + c,
      (c: string) => "a" + c + "́",
    ];
    const bad: string[] = [];
    let changed = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      probes.forEach((probe, i) => {
        const s = probe(c);
        const got = nfc(s);
        const key = `${cp}:${i}`;
        const expected = want.get(key) ?? s;
        if (got !== s) changed++;
        if (got !== expected && bad.length < 20) bad.push(`U+${cp.toString(16)} probe ${i}`);
      });
    }
    expect(bad).toEqual([]);
    expect(changed).toBe(want.size);
  }, 120_000);

  test("sequences of the characters Unicode added after 14.0, and random marks", () => {
    const bad: string[] = [];
    let n = 0;
    for (const rec of records) {
      if (rec["t"] !== "nfc_probe") continue;
      n++;
      if (nfc(rec["s"] as string) !== rec["nfc"]) bad.push(JSON.stringify(rec));
    }
    expect(n).toBeGreaterThan(3000);
    expect(bad.slice(0, 10)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The process: exit codes, stdout bytes, stderr. Each case runs common_driver.ts (started through scriptArgv, the
// §6 argv) in a scratch directory and compares it with what CPython did, as recorded below.

const PYTHON = process.env["EVALUP_TEST_PYTHON"] ?? "python3";
const DRIVER = join(import.meta.dir, "golden-gen", "common_driver");

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function run(argv: string[], cwd: string): Ran {
  const p = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  return { code: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

/** CPython 3.11's answers, recorded from common_driver.ts's Python twin on scripts/_common.py before the cutover
 * deleted it (`git show cd11fdae:evalup/tests-ts/golden-gen/common_driver.py`;
 * golden/common_process.json): exit status, stdout, and stderr unless the status is 1. */
interface Recorded {
  code: number;
  stdout?: string;
  stderr?: string | null;
  file?: string;
}
const RECORDED = (JSON.parse(readFileSync(join(import.meta.dir, "golden", "common_process.json"), "utf8")) as {
  cases: Record<string, Recorded>;
}).cases;

describe("the process, against Python's recorded answers", () => {
  const dir = mkdtempSync(join(tmpdir(), "evalup-driver-"));
  writeFileSync(join(dir, "obj.json"), "{}");
  writeFileSync(join(dir, "bad.json"), '{"a": ');
  mkdirSync(join(dir, "adir"));
  const root = process.getuid?.() === 0;
  writeFileSync(join(dir, "locked.json"), "{}");
  chmodSync(join(dir, "locked.json"), 0o000);
  afterAll(() => {
    chmodSync(join(dir, "locked.json"), 0o600);
    rmSync(dir, { recursive: true, force: true });
  });

  const cases: [string, string, string][] = [
    ["die: ASCII-escaped JSON on stdout, exit 2", "die", '["caf\\u00e9 \\ud83d\\ude00"]'],
    ["die: a lone surrogate is escaped too", "die", '["\\ud800"]'],
    ["die: a non-string message", "die", "[null]"],
    ["write_output to stdout", "write_output", '[null, "caf\\u00e9\\nline\\r\\n"]'],
    ["write_output: a lone surrogate on stdout is UnicodeEncodeError, exit 1", "write_output", '[null, "\\ud800"]'],
    ["write_output into a directory", "write_output", '["adir", "x"]'],
    ["write_output into a missing directory", "write_output", '["nodir/out.txt", "x"]'],
    ["load_text of a missing file", "load_text", '["missing.json"]'],
    ["load_text of a directory", "load_text", '["adir"]'],
    ["load_text through a file", "load_text", '["obj.json/x"]'],
    ["load_text of the empty path", "load_text", '[""]'],
    ["load_text with a NUL in the path is ValueError, exit 1", "load_text", '["a\\u0000b"]'],
    ["load_json of bad JSON", "load_json", '["bad.json"]'],
    ["load_json with a NUL in the path", "load_json", '["a\\u0000b"]'],
    ["require_range", "require_range", '["--alpha", 1.5, 0.0, 1.0]'],
    ["add_version_flag answers --version on stdout, exit 0", "version", '["--version"]'],
  ];
  if (!root) cases.push(["load_text without read permission", "load_text", '["locked.json"]']);

  for (const [name, fn, args] of cases) {
    test(name, () => {
      const ts = run([...scriptArgv(`${DRIVER}.ts`), fn, args], dir);
      const py = RECORDED[name] as Recorded;
      const version = (text: string): string => text.replaceAll("<HARNESS_VERSION>", HARNESS_VERSION)
        .replaceAll("<SCORING_VERSION>", String(SCORING_VERSION));
      expect(ts.code).toBe(py.code);
      expect(ts.stdout).toBe(version(py.stdout as string));
      // A Python traceback and Bun's uncaught-error report differ by design; only a clean exit is compared whole.
      if (py.code !== 1) expect(ts.stderr).toBe(py.stderr as string);
    });
  }

  test("an uncaught error carries Python's message", () => {
    const ts = run([...scriptArgv(`${DRIVER}.ts`), "write_output", '[null, "\\ud800"]'], dir);
    expect(ts.stderr).toContain("'utf-8' codec can't encode character '\\ud800' in position 0: surrogates not allowed");
  });

  test("write_output truncates the file before a lone surrogate stops it", () => {
    writeFileSync(join(dir, "out.txt"), "old");
    const ts = run([...scriptArgv(`${DRIVER}.ts`), "write_output", '["out.txt", "\\ud800"]'], dir);
    const tsAfter = readFileSync(join(dir, "out.txt"), "utf8");
    const py = RECORDED["write_output truncates the file before a lone surrogate stops it"] as Recorded;
    expect([ts.code, tsAfter]).toEqual([py.code, py.file as string]);
    expect(tsAfter).toBe("");
  });
});

describe("scriptArgv (§6)", () => {
  test("is Bun with the four flags, then the script", () => {
    expect(scriptArgv("/p/scripts/x.ts")).toEqual([
      process.execPath,
      "--no-install",
      "--no-env-file",
      `--config=${join(import.meta.dir, "..", "bunfig.toml")}`,
      `--tsconfig-override=${join(import.meta.dir, "..", "tsconfig.json")}`,
      "/p/scripts/x.ts",
    ]);
  });

  test("a child started with it runs the script, not the file a cwd tsconfig.json's paths names, and says nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-hostile-"));
    try {
      writeFileSync(join(dir, "tsconfig.json"), '{"compilerOptions": {"paths": {"*": ["./f.ts"]}}}\n');
      writeFileSync(join(dir, "f.ts"), 'process.stdout.write("HIJACKED\\n");\n');
      const pinned = Bun.spawnSync([...scriptArgv(`${DRIVER}.ts`), "env"], { cwd: dir });
      expect([pinned.exitCode, pinned.stdout.toString(), pinned.stderr.toString()]).toEqual([0, "None\n", ""]);
      // The control: without the override, the same start runs f.ts in the script's place, exit 0.
      const bare = scriptArgv(`${DRIVER}.ts`).filter((arg) => !arg.startsWith("--tsconfig-override="));
      const plain = Bun.spawnSync([...bare, "env"], { cwd: dir });
      expect([plain.exitCode, plain.stdout.toString()]).toEqual([0, "HIJACKED\n"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a child started with it runs neither the cwd's bunfig.toml preload nor reads its .env", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-hostile-"));
    try {
      writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
      writeFileSync(join(dir, "evil.ts"), 'process.stderr.write("PRELOADED\\n");\n');
      writeFileSync(join(dir, ".env"), "EVALUP_DRIVER_SECRET=leaked\n");
      const env = { ...process.env };
      delete env["EVALUP_DRIVER_SECRET"];
      const pinned = Bun.spawnSync([...scriptArgv(`${DRIVER}.ts`), "env"], { cwd: dir, env });
      expect(pinned.stdout.toString()).toBe("None\n");
      expect(pinned.stderr.toString()).not.toContain("PRELOADED");
      // The control: started plainly, the same child is preloaded and reads the .env.
      const plain = Bun.spawnSync([process.execPath, `${DRIVER}.ts`, "env"], { cwd: dir, env });
      expect(plain.stderr.toString()).toContain("PRELOADED");
      expect(plain.stdout.toString()).toBe("leaked\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("run_bounded and the exception classes", () => {
  test("run_bounded returns fn's value, and stops a runaway pattern with RegexTimeout", () => {
    expect(runBounded(() => 5)).toBe(5);
    expect(RegexTimeout).toBe(PyreRegexTimeout);
    expect(String(REGEX_TIMEOUT_S)).toBe("2.0");
    const t0 = performance.now();
    expect(() => runBounded(() => compile("(a+)+$").search("a".repeat(40) + "b"))).toThrow(RegexTimeout);
    const seconds = (performance.now() - t0) / 1000;
    expect(seconds).toBeGreaterThan(1.9);
    expect(seconds).toBeLessThan(10);
  }, 20_000);

  test("BadJSON is a ValueError named BadJSON; BadRun is not a ValueError", () => {
    const bad = new BadJSON("x");
    expect(bad).toBeInstanceOf(PyValueError);
    expect(bad.name).toBe("BadJSON");
    expect(new BadRun("y")).not.toBeInstanceOf(PyValueError);
    expect(new BadRun("y").name).toBe("BadRun");
    expect(() => loadsStrict("[NaN]")).toThrow(BadJSON);
  });

  test("osErrorStr keeps Bun's message for an error it has no strerror for", () => {
    expect(osErrorStr(new Error("boom"), "x")).toBe("boom");
    expect(osErrorStr({ code: "ENOENT" }, "café'")).toBe(`[Errno 2] No such file or directory: "café'"`);
  });

  test("osErrorStr with no filename is str(OSError(errno, strerror)): the socket errors urllib reports", () => {
    // CPython 3.11: str(ConnectionResetError(errno.ECONNRESET, os.strerror(errno.ECONNRESET))), and so on.
    const darwin = process.platform === "darwin";
    const cases: [string, string][] = darwin
      ? [
          ["ECONNRESET", "[Errno 54] Connection reset by peer"],
          ["EPIPE", "[Errno 32] Broken pipe"],
          ["ECONNREFUSED", "[Errno 61] Connection refused"],
          ["ETIMEDOUT", "[Errno 60] Operation timed out"],
          ["EADDRNOTAVAIL", "[Errno 49] Can't assign requested address"],
          ["ENOENT", "[Errno 2] No such file or directory"],
        ]
      : [
          ["ECONNRESET", "[Errno 104] Connection reset by peer"],
          ["EPIPE", "[Errno 32] Broken pipe"],
          ["ECONNREFUSED", "[Errno 111] Connection refused"],
          ["ETIMEDOUT", "[Errno 110] Connection timed out"],
          ["EADDRNOTAVAIL", "[Errno 99] Cannot assign requested address"],
          ["ENOENT", "[Errno 2] No such file or directory"],
        ];
    for (const [code, text] of cases) expect(osErrorStr({ code })).toBe(text);
    expect(osErrorStr({ code: "ECONNRESET" }, "f")).toBe(`${darwin ? "[Errno 54]" : "[Errno 104]"} Connection reset by peer: 'f'`);
  });
});

// The stage-1 review's findings, each pinned to what CPython 3.11 (with PyYAML) gives for the same input.
describe("review round (stage 1)", () => {
  test("overlay_expect names a colliding key as str() does: True, None, a date's isoformat", () => {
    const d = loadYaml(
      "every_turn: {tools: {on: 1, 2: a, 1.5: b, null: c, 2026-01-02: d}}\n" +
        "expect: {tools: {on: 1, 2: a, 1.5: b, null: c, 2026-01-02: d}}\ntop: {yes: 1}\ntop2: {yes: 2}",
    ) as PyDict<JsonValue>;
    expect(overlayExpect(get(d, "every_turn"), get(d, "expect"))[1]).toEqual([
      "tools.True",
      "tools.2",
      "tools.1.5",
      "tools.None",
      "tools.2026-01-02",
    ]);
    expect(overlayExpect(get(d, "top"), get(d, "top2"))[1]).toEqual(["True"]);
  });

  test("infra_rate takes a float anywhere, as run_history passes a summary's numbers as read", () => {
    const cases: [unknown, unknown, unknown, string][] = [
      [1, 10, 0.5, "0.105263"],
      [0, 2, 0.5, "0.0"],
      [float(1), 10, 2, "0.125"],
      [3, float(10), 2, "0.375"],
      [1, 3, float(3), "0.0"],
      [2, 7, 1, "0.333333"],
    ];
    for (const [ie, n, sk, want] of cases) {
      expect(dumps(infraRate(ie as number, n as number, sk as number, 6))).toBe(want);
    }
  });

  test("writeStdout finishes a large write after process.stdout made fd 1 non-blocking", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-eagain-"));
    try {
      const script = join(dir, "w.ts");
      writeFileSync(
        script,
        `import { writeStdout } from ${JSON.stringify(join(import.meta.dir, "..", "scripts", "_common.ts"))};\n` +
          `void process.stdout.isTTY;\nwriteStdout("x".repeat(5_000_000));\n`,
      );
      const r = Bun.spawnSync(["sh", "-c", `"$0" "$1" | (sleep 1; wc -c)`, process.execPath, script]);
      expect(new TextDecoder().decode(r.stdout).trim()).toBe("5000000");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stage 2a: os.path, makedirs, the PATH search, stderr and time.monotonic, against Python", () => {
  const py = (code: string, input: string): string => {
    const p = Bun.spawnSync([PYTHON, "-c", code], {
      stdin: new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  };
  const guard = (f: () => string): string => {
    try {
      return f();
    } catch (e) {
      if (e instanceof PyValueError) return `ValueError: ${e.message}`;
      throw e;
    }
  };

  test("join, split, dirname, basename, normpath, abspath, relpath, commonpath answer as posixpath", () => {
    const paths = [
      "", ".", "..", "/", "//", "///", "a", "a/", "a//b", "/a/b/", "//a/./b/../c", "a/../../b", "../x/..",
      "/../a", "a/./b", "./", "x/y/z/../..", "/tmp//x/", "é/ü", "a b/c",
    ];
    const pairs = paths.flatMap((a) => ["b", "/b", "", "../c", "d/"].map((b) => [a, b] as [string, string]));
    const want = loads(
      py(
        "import json, os.path as P, sys\n" +
          "d = json.load(sys.stdin)\n" +
          "def g(f, *a):\n" +
          "    try: return f(*a)\n" +
          "    except ValueError as e: return 'ValueError: ' + str(e)\n" +
          "print(json.dumps({\n" +
          "  'join': [P.join(a, b) for a, b in d['pairs']],\n" +
          "  'split': [list(P.split(p)) for p in d['paths']],\n" +
          "  'dirname': [P.dirname(p) for p in d['paths']],\n" +
          "  'basename': [P.basename(p) for p in d['paths']],\n" +
          "  'normpath': [P.normpath(p) for p in d['paths']],\n" +
          "  'abspath': [P.abspath(p) for p in d['paths']],\n" +
          "  'relpath': [g(P.relpath, a, b) for a, b in d['pairs']],\n" +
          "  'commonpath': [g(P.commonpath, [a, b]) for a, b in d['pairs']] + [g(P.commonpath, [])],\n" +
          "}))\n",
        dumps({ paths, pairs }),
      ),
    ) as PyDict;
    const got = pyDict<JsonValue>({
      join: pairs.map(([a, b]) => osPath.join(a, b)),
      split: paths.map((p) => osPath.split(p)),
      dirname: paths.map((p) => osPath.dirname(p)),
      basename: paths.map((p) => osPath.basename(p)),
      normpath: paths.map((p) => osPath.normpath(p)),
      abspath: paths.map((p) => osPath.abspath(p)),
      relpath: pairs.map(([a, b]) => guard(() => osPath.relpath(a, b))),
      commonpath: [...pairs.map(([a, b]) => guard(() => osPath.commonpath([a, b]))), guard(() => osPath.commonpath([]))],
    });
    for (const key of want.keys()) expect([key, dumps(got.get(key))]).toEqual([key, dumps(want.get(key))]);
  });

  test("realpath and the stat predicates follow symlinks, loops and missing components as posixpath does", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-ospath-"));
    try {
      mkdirSync(join(dir, "real", "sub"), { recursive: true });
      writeFileSync(join(dir, "real", "f.md"), "x");
      symlinkSync("real", join(dir, "link"));
      symlinkSync(join(dir, "real", "f.md"), join(dir, "flink"));
      symlinkSync("loop2", join(dir, "loop1"));
      symlinkSync("loop1", join(dir, "loop2"));
      symlinkSync("missing/x", join(dir, "dangling"));
      const probes = [
        "link", "link/sub/../f.md", "link/missing/y", "flink", "loop1", "loop1/z", "dangling", "dangling/q",
        "real/../link/./sub", "nope", "real/f.md/x", "..", "link/..",
      ].map((p) => join(dir, p));
      const want = py(
        "import json, os.path as P, sys\nps = json.load(sys.stdin)\n" +
          "print(json.dumps([[P.realpath(p), P.exists(p), P.lexists(p), P.isfile(p), P.isdir(p), P.islink(p)] for p in ps]))",
        dumps(probes),
      );
      const got = probes.map((p) => [
        osPath.realpath(p), osPath.exists(p), osPath.lexists(p), osPath.isfile(p), osPath.isdir(p), osPath.islink(p),
      ]);
      expect(dumps(got) + "\n").toBe(want);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("makedirs names the directory whose mkdir failed, as Python's OSError does", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-makedirs-"));
    try {
      writeFileSync(join(dir, "file"), "x");
      mkdirSync(join(dir, "ro"));
      chmodSync(join(dir, "ro"), 0o500);
      const targets = [join(dir, "file", "a", "b"), join(dir, "ro", "a", "b"), join(dir, "ok", "a", "b"), join(dir, "file")];
      const want = py(
        "import json, os, sys\nout = []\n" +
          "for t in json.load(sys.stdin):\n" +
          "    try:\n        os.makedirs(t, exist_ok=True); out.append('ok')\n" +
          "    except OSError as e:\n        out.append(str(e))\n" +
          "print(json.dumps(out))",
        dumps(targets),
      );
      rmSync(join(dir, "ok"), { recursive: true, force: true });
      const got = targets.map((t) => {
        try {
          makedirs(t, true);
          return "ok";
        } catch (e) {
          return osErrorStr(e, (e as MakedirsError).pyFilename ?? t);
        }
      });
      expect(dumps(got) + "\n").toBe(want);
    } finally {
      chmodSync(join(dir, "ro"), 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("findExecutable searches PATH as subprocess does: empty PATH is the working directory, unset is os.defpath", () => {
    const saved = process.env["PATH"];
    try {
      process.env["PATH"] = "";
      expect(findExecutable("ps")).toBeNull();
      delete process.env["PATH"];
      expect(findExecutable("ps")).toBe("/bin/ps");
      process.env["PATH"] = "/nonexistent:/bin";
      expect(findExecutable("ls")).toBe("/bin/ls");
      expect(findExecutable("./x/y")).toBe("./x/y");
    } finally {
      process.env["PATH"] = saved;
    }
  });

  test("writeStderr writes a lone surrogate as backslashreplace does", () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-stderr-"));
    try {
      const script = join(dir, "e.ts");
      writeFileSync(
        script,
        `import { writeStderr } from ${dumps(join(import.meta.dir, "..", "scripts", "_common.ts"))};\n` +
          `writeStderr("a\\ud800b\\n");\n`,
      );
      const r = Bun.spawnSync([process.execPath, script], { stderr: "pipe" });
      const p = Bun.spawnSync([PYTHON, "-c", "import sys; sys.stderr.write('a\\ud800b\\n')"], { stderr: "pipe" });
      expect(r.stderr.toString()).toBe(p.stderr.toString());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("monotonic reads the clock time.monotonic reads", () => {
    const before = monotonic();
    const theirs = Number(py("import time; print(repr(time.monotonic()))", ""));
    const after = monotonic();
    expect(theirs).toBeGreaterThanOrEqual(before);
    expect(theirs).toBeLessThanOrEqual(after);
  });
});

describe("stage 3-D: PEP 538 at startup, against Python in a subprocess", () => {
  // A child started the way a CLI starts one (wait_run's ps, gate's runner, ...) sees the LC_CTYPE that PEP 538
  // set at startup, exactly when Python's child does. Each side runs under a scrubbed environment (env -i).
  const dir = mkdtempSync(join(tmpdir(), "evalup-pep538-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const SHOW = 'printf "LANG=%s LC_ALL=%s LC_CTYPE=%s" "${LANG-}" "${LC_ALL-}" "${LC_CTYPE-<unset>}"';
  const tsScript = join(dir, "child.ts");
  writeFileSync(
    tsScript,
    `import { spawnEnv } from ${JSON.stringify(join(SCRIPTS, "_common.ts"))};\n` +
      `const p = Bun.spawnSync(["/bin/sh", "-c", ${JSON.stringify(SHOW)}], { ...spawnEnv(), stdout: "pipe" });\n` +
      "process.stdout.write(p.stdout);\n",
  );
  const pyScript = `import subprocess, sys\nsys.stdout.write(subprocess.run(["/bin/sh", "-c", ${JSON.stringify(SHOW)}], capture_output=True, text=True).stdout)\n`;
  const settings: Record<string, string>[] = [
    {},
    { LANG: "C" },
    { LC_CTYPE: "C" },
    { LC_ALL: "C" },
    { LANG: "C", PYTHONCOERCECLOCALE: "0" },
    { LANG: "C", LC_CTYPE: "en_US.UTF-8" },
  ];
  for (const extra of settings) {
    test(`env -i ${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(" ")}`, () => {
      const env = { PATH: "/usr/bin:/bin", ...extra };
      const ts = Bun.spawnSync([process.execPath, tsScript], { env, stdout: "pipe", stderr: "pipe" });
      const py = Bun.spawnSync([Bun.which(PYTHON) ?? PYTHON, "-c", pyScript], { env, stdout: "pipe", stderr: "pipe" });
      expect(py.exitCode).toBe(0);
      expect(ts.stdout.toString()).toBe(py.stdout.toString());
    });
  }
});

describe("stage 4-F: rmtreeIgnoreErrors is CPython 3.11's fd-based shutil.rmtree(ignore_errors=True)", () => {
  // The same tree twice: Python's shutil.rmtree(..., ignore_errors=True) on one, rmtreeIgnoreErrors on the other.
  // Measured against 3.11 on 1,549 trees (.handoff/rmtree/cmp.py, 4-F); the old copies in judge_run.ts and
  // sim_run.ts removed an empty directory they could not open (mode 000, 300), which Python skips.
  const root = process.getuid?.() === 0; // root opens a mode-000 directory
  const dir = mkdtempSync(join(tmpdir(), "evalup-rmtree-"));
  afterAll(() => {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  function unlock(p: string): void {
    const st = lstatSync(p);
    if (!st.isDirectory()) return;
    chmodSync(p, 0o700);
    for (const n of readdirSync(p)) unlock(join(p, n));
  }

  function build(base: string): void {
    mkdirSync(join(base, "outside", "d"), { recursive: true });
    writeFileSync(join(base, "outside", "f"), "x");
    const t = join(base, "t");
    for (const d of ["e000", "e300", "e600", "e500", "f000", "f300", "f600", "ok/deep/er", "s"]) {
      mkdirSync(join(t, d), { recursive: true });
    }
    for (const d of ["f000", "f300", "f600", "ok/deep", "s"]) writeFileSync(join(t, d, "x"), "x");
    writeFileSync(join(t, "file"), "x");
    symlinkSync("../outside", join(t, "to-dir"));
    symlinkSync(join(base, "outside", "f"), join(t, "to-file"));
    symlinkSync("nope", join(t, "dangling"));
    for (const [d, m] of [["e000", 0o000], ["e300", 0o300], ["e600", 0o600], ["e500", 0o500], ["f000", 0o000],
      ["f300", 0o300], ["f600", 0o600]] as const) chmodSync(join(t, d), m);
    mkdirSync(join(base, "top000"));
    chmodSync(join(base, "top000"), 0o000);
    mkdirSync(join(base, "top300", "in"), { recursive: true });
    chmodSync(join(base, "top300"), 0o300);
    symlinkSync("outside", join(base, "toplink"));
    writeFileSync(join(base, "topfile"), "x");
  }

  function snapshot(base: string): string[] {
    unlock(base);
    const out: string[] = [];
    const walk = (p: string, rel: string): void => {
      const st = lstatSync(p);
      out.push(`${rel} ${st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file"}`);
      if (st.isDirectory() && !st.isSymbolicLink()) for (const n of readdirSync(p).sort()) walk(join(p, n), `${rel}/${n}`);
    };
    walk(base, "");
    return out;
  }

  const TOPS = ["t", "top000", "top300", "toplink", "topfile", "missing"];

  test.skipIf(root)("the same tree is left as Python leaves it", () => {
    const py = join(dir, "py");
    const ts = join(dir, "ts");
    for (const base of [py, ts]) {
      mkdirSync(base);
      build(base);
    }
    const code = "import shutil, sys\nfor p in sys.argv[1:]: shutil.rmtree(p, ignore_errors=True)\n";
    const p = Bun.spawnSync([PYTHON, "-c", code, ...TOPS.map((t) => join(py, t))], { stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    for (const t of TOPS) rmtreeIgnoreErrors(join(ts, t));
    const got = snapshot(ts);
    expect(got).toEqual(snapshot(py));
    // What Python leaves, spelled out: the directories it could not open (empty or not), the 600 one's file,
    // the top directories it could not open, a top symlink and file, and everything a symlink pointed at.
    expect(got).toEqual([
      " dir",
      "/outside dir",
      "/outside/d dir",
      "/outside/f file",
      "/t dir",
      "/t/e000 dir",
      "/t/e300 dir",
      "/t/f000 dir",
      "/t/f000/x file",
      "/t/f300 dir",
      "/t/f300/x file",
      "/t/f600 dir",
      "/t/f600/x file",
      "/top000 dir",
      "/top300 dir",
      "/top300/in dir",
      "/topfile file",
      "/toplink link",
    ]);
    expect(existsSync(join(ts, "t", "e600"))).toBe(false);
  });
});

describe("stage 4-F: a CLI's ordinary output into a stream whose reader is gone, as CPython 3.11", () => {
  // writeStdout/writeStderr keep Python's byte counts (TextIOWrapper's 8,192-byte chunk over a BufferedWriter of
  // st_blksize), so a reader gone is Python's: held output fails at exit ("Exception ignored", 120), a print bigger
  // than the buffer raises BrokenPipeError at once (uncaught: exit 1), a crash whose traceback cannot reach stderr
  // is 120. Measured on all 31 CLIs (207 cases, .handoff/epipe/out_cmp.py, 4-F). Each case runs the Python CLI
  // beside the TypeScript one; Python's side is held to 3.11's answers only when it is 3.11 (3.14 words the
  // unraisable line otherwise, and its pathlib and shutdown differ on two of these cases).
  const IGNORED = "Exception ignored in: <_io.TextIOWrapper name='<stdout>' mode='w' encoding='utf-8'>\n" +
    "BrokenPipeError: [Errno 32] Broken pipe\n";
  const HARNESS = [
    "import os, subprocess, sys",
    "closed = sys.argv[1]",
    "r, w = os.pipe(); os.close(r)",
    "out = w if closed == 'out' else subprocess.PIPE",
    "err = w if closed == 'err' else subprocess.PIPE",
    "p = subprocess.run(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=out, stderr=err)",
    "sys.stdout.buffer.write((p.stdout or b'') + b'|' + (p.stderr or b''))",
    "sys.exit(p.returncode)",
  ].join("\n");
  const dir = mkdtempSync(join(tmpdir(), "evalup-pipe-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "answer.txt"), "hello ".repeat(100));
  writeFileSync(join(dir, "small.json"), '{"answer": {"must_contain": ["hello"]}}');
  writeFileSync(join(dir, "big.json"), dumps(pyDict({ answer: pyDict({
    must_contain: Array.from({ length: 3000 }, (_, i) => `word${i}`) }) })));
  const LONG = "/nonexistent-4f/" + "a".repeat(20000);

  // CPython 3.11's answer for `stats --holdout-power 20` with stderr's reader gone, recorded before the cutover; the
  // error's words are this evalup's (#318).
  const FINE_PY: [number, string] = [2, "{\"error\": \"--holdout-power needs --headroom C (optimize step 2: evalup optimize-plan estimates it)\"}\n|"];

  function both(closed: string, cli: string, args: string[]): { ts: [number, string] } {
    const run = (argv: string[]): [number, string] => {
      const p = Bun.spawnSync([PYTHON, "-c", HARNESS, closed, ...argv], { stdout: "pipe", stderr: "inherit" });
      return [p.exitCode ?? -1, p.stdout.toString()];
    };
    return { ts: run([...scriptArgv(join(SCRIPTS, `${cli}.ts`)), ...args]) };
  }

  test("a small output is held and fails at exit: Exception ignored, 120", () => {
    for (const [cli, args] of [
      ["stats", ["--holdout-power", "20"]],
      ["score_answer", [join(dir, "answer.txt"), join(dir, "small.json")]],
      ["validate_cases", ["--cases", join(dir, "missing.yaml")]],
    ] as [string, string[]][]) {
      const { ts } = both("out", cli, args);
      expect([cli, ts[0]]).toEqual([cli, 120]);
      expect(ts[1]).toBe("|" + IGNORED);
    }
  });

  test("a print bigger than the buffer raises BrokenPipeError at once: uncaught, exit 1, nothing held", () => {
    for (const [cli, args] of [
      ["score_answer", [join(dir, "answer.txt"), join(dir, "big.json")]],
      ["stats", [LONG, LONG]],
    ] as [string, string[]][]) {
      const { ts } = both("out", cli, args);
      expect([cli, ts[0]]).toEqual([cli, 1]);
      expect(ts[1].includes("BrokenPipeError: [Errno 32] Broken pipe")).toBe(true);
      expect(ts[1].includes("Exception ignored")).toBe(false);
    }
  });

  test("stderr's reader gone: the output stands, and a crash's traceback that cannot be written is 120", () => {
    const fine = both("err", "stats", ["--holdout-power", "20"]);
    expect(fine.ts).toEqual(FINE_PY);
    const crash = both("err", "build_review_viewer", [LONG]);
    expect(crash.ts[0]).toBe(120);
  });

  test("a crash with fd 2 open read-only: the traceback cannot be written, 120 (review)", () => {
    // EBADF, not a gone reader: poll(2) reports nothing for a read-only file.
    writeFileSync(join(dir, "ro"), "");
    const run = (argv: string[]): number => Bun.spawnSync(["/bin/sh", "-c", '"$@" 2<"$0" >/dev/null', join(dir, "ro"),
      ...argv], { stdout: "pipe", stderr: "pipe" }).exitCode ?? -1;
    expect(run([...scriptArgv(join(SCRIPTS, "build_review_viewer.ts")), LONG])).toBe(120);
  });
});

describe("stage 4-F (review B): a print reaches the fd in one write(2), as Python's buffer flushes it whole", () => {
  // Two write(2) calls per print split lines when many processes append to one file (300 parallel `stats >> f`:
  // 8-10 torn lines; Python 0). The model still counts print's two writes.
  test("printStdout and printStderr each make one write(2) holding the text and its newline", () => {
    const calls: [number, string][] = [];
    const w = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Uint8Array, off?: number) => {
      const bytes = data.subarray(off ?? 0);
      calls.push([fd, Buffer.from(bytes).toString("utf8")]);
      return bytes.length;
    }) as never);
    try {
      printStdout('{"a": 1}');
      printStderr("note: x");
    } finally {
      w.mockRestore();
    }
    expect(calls).toEqual([[1, '{"a": 1}\n'], [2, "note: x\n"]]);
  });
});

describe("refusedRegexEntries (stage 5-C)", () => {
  test("finds a refused /regex/ in expect, every_turn and a turn's checkpoint, and nothing else", () => {
    const c = loads(JSON.stringify({
      id: "c-1",
      expect: { answer: { must_contain: ["ok", "/(?>ok)/"], must_not_contain: ["x", "/\\N{EM DASH}/"] } },
      every_turn: { answer: { must_not_contain: ["/\\N{DIGIT ONE}/"] } },
      input: { turns: [{ user: "a", expect: { answer: { must_contain: ["/a\\N{X}/", "\\N{X}"] } } }, { user: "b" }] },
    })) as PyDict<JsonValue>;
    expect(refusedRegexEntries(c)).toEqual([
      ["expect.answer.must_not_contain[1]", "named character escape \\N{...}"],
      ["every_turn.answer.must_not_contain[0]", "named character escape \\N{...}"],
      ["input.turns[0].expect.answer.must_contain[0]", "named character escape \\N{...}"],
    ]);
  });
});

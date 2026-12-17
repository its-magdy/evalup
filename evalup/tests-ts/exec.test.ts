// tests/test_exec.py's in-process tests, on scripts/_exec.ts: TestCheckConfig, TestEnvAndCommand, TestRun,
// TestDetachedGrandchild and TestSigterm, same names and count. The rest of the file (the ExecRunnerCase classes)
// starts run_cases and stays Python until run_cases is ported.
//
// tests/exec_shim.py stays Python: it is the app the calls start, with the interpreter twins.ts names (Python 3.11
// in CI's ts job). Two Python tests patch a module constant (mock.patch.object STDOUT_CAP_BYTES = 64,
// STDERR_KEEP_BYTES = 40); an ES module's constants cannot be patched, so their twins reach the same paths with the
// real sizes: a stdout one byte over 16 MiB, and a 64 KiB stderr window that starts 10 characters before the
// secret's end. run() is async here, so the TestRun twins await it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as ex from "../scripts/_exec.ts";
import { findExecutable, osPath } from "../scripts/_common.ts";
import { type JsonValue, type PyDict, dumps, loads, pyDict } from "../scripts/_pyjson.ts";
import { toNumber } from "../scripts/_pynum.ts";
import { pyRepr } from "../scripts/_pystr.ts";
import { PYTHON, ROOT } from "./twins.ts";

const SHIM_DIR = join(ROOT, "tests");
const SHIM = join(SHIM_DIR, "exec_shim.py");
const SECRET = "s3cret-value-0123456789";
const POSIX = process.platform !== "win32";
const PY = findExecutable(PYTHON) ?? PYTHON;
const GRACE = toNumber(ex.DRAIN_GRACE_S);

function shimArgv(...flags: string[]): string[] {
  return [PY, SHIM, ...flags];
}

interface ShimOptions {
  body?: unknown;
  timeout?: number;
  secrets?: ex.Secret[];
  env?: ex.Env;
}

function runShim(flags: string[], opts: ShimOptions = {}): Promise<ex.ExecResult> {
  return ex.run(
    shimArgv(...flags),
    PY,
    SHIM_DIR,
    opts.env ?? ex.childEnv([]),
    opts.body ?? loads('{"message": "hi"}'),
    opts.timeout ?? 10,
    opts.secrets ?? [],
  );
}

/** The ExecFailure a call rejects with. */
async function failure(p: Promise<unknown>): Promise<ex.ExecFailure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ex.ExecFailure) return e;
    throw e;
  }
  throw new Error("no ExecFailure raised");
}

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "evalup-exec-"));
}

/** Has `pid` exited (and been reaped by whoever owns it)? */
async function gone(pid: number, withinS = 5.0): Promise<boolean> {
  const deadline = performance.now() + withinS * 1000;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as { code?: unknown }).code === "ESRCH") return true;
      if ((e as { code?: unknown }).code === "EPERM") return false;
      throw e;
    }
    await Bun.sleep(50);
  }
  return false;
}

function withEnv(extra: Record<string, string>): ex.Env {
  const env = ex.childEnv([]);
  for (const [k, v] of Object.entries(extra)) env.set(k, v);
  return env;
}

const body = (r: ex.ExecResult): PyDict => r.get("body") as PyDict;

describe("TestCheckConfig", () => {
  test("test_a_sound_block", () => {
    expect(ex.checkConfig(loads('{"argv": ["node", "shim.js"], "cwd": "app", "env": ["API_KEY"]}'))).toEqual([]);
    expect(ex.checkConfig(loads('{"argv": ["./shim"], "cwd": ".."}'))).toEqual([]);
  });

  test("test_defects", () => {
    const cases: [string, string][] = [
      ["null", "must be an object"],
      ['{"argv": "node shim.js"}', "never a shell string"],
      ['{"argv": []}', "non-empty list"],
      ['{"argv": [""]}', "non-empty list"],
      ['{"argv": ["node"]}', "cwd is required"],
      ['{"argv": ["node", 3]}', "non-empty list"],
      ['{"argv": ["node", "--key=${API_KEY}"]}', "holds a ${REF}"],
      ['{"argv": ["node", "a\\u0000b"]}', "NUL"],
      ['{"argv": ["node"], "cwd": "${APP_DIR}"}', "cwd holds a ${REF}"],
      ['{"argv": ["node"], "cwd": ""}', "non-empty path"],
      ['{"argv": ["node"], "env": "API_KEY"}', "list of env var NAMES"],
      ['{"argv": ["node"], "env": ["API_KEY=abc"]}', "never a value"],
      ['{"argv": ["node"], "shell": true}', "unknown key(s)"],
    ];
    for (const [block, fragment] of cases) {
      const problems = ex.checkConfig(loads(block));
      expect(problems.some((p) => p.includes(fragment)), `${block}: ${dumps(problems)}`).toBe(true);
    }
  });
});

describe("TestEnvAndCommand", () => {
  test("test_the_child_env_is_an_allowlist", () => {
    const environ = { PATH: "/bin", HOME: "/h", API_KEY: "k", AWS_SECRET_ACCESS_KEY: "nope", EMPTY: "" };
    expect(dumps(ex.childEnv(["API_KEY", "EMPTY", "UNSET"], environ))).toBe(
      dumps(pyDict<JsonValue>({ PATH: "/bin", HOME: "/h", API_KEY: "k" })),
    );
  });

  test("test_cwd_is_absolute_even_from_a_relative_base", () => {
    expect(ex.resolveCwd("sub", "rel/state")).toBe(osPath.abspath("rel/state/sub"));
    expect(ex.resolveCwd(null, ".")).toBe(process.cwd());
  });

  test("test_cwd_resolves_against_its_base", () => {
    expect(ex.resolveCwd(null, "/app")).toBe(osPath.abspath("/app"));
    expect(ex.resolveCwd("tools/../shim", "/app")).toBe(osPath.abspath("/app/shim"));
    expect(ex.resolveCwd("/elsewhere", "/app")).toBe(osPath.abspath("/elsewhere"));
  });

  test.skipIf(!POSIX)("test_the_command_resolves_on_the_childs_path_or_cwd", () => {
    const tmp = tempdir();
    try {
      const tool = join(tmp, "bin", "shimtool");
      mkdirSync(join(tmp, "bin"));
      writeFileSync(tool, "#!/bin/sh\n");
      chmodSync(tool, 0o755);
      const env = { PATH: join(tmp, "bin") };
      expect(ex.resolveCommand("shimtool", "/", env)).toBe(tool);
      expect(ex.resolveCommand("shimtool", "/", { PATH: "/nowhere" })).toBeNull();
      expect(ex.resolveCommand("bin/shimtool", tmp, {})).toBe(tool);
      writeFileSync(join(tmp, "plain"), "x");
      expect(ex.resolveCommand("./plain", tmp, {})).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TestRun", () => {
  // _exec.run: one process per call, every failure a transport kind.

  test("test_stdin_in_json_out", async () => {
    const result = await runShim(["--tools"], { body: loads('{"message": "hello"}') });
    expect(result.get("status")).toBe(200);
    expect(body(result).get("text")).toBe("ok: hello");
    expect(body(result).get("cwd")).toBe(SHIM_DIR);
    expect(((body(result).get("tool_calls") as PyDict[])[0] as PyDict).get("name")).toBe("list_invoices");
    expect(dumps(result.get("headers"))).toBe("{}");
    // Not in the Python test: the command's stdin, stdout and stderr are pipes (FIFOs), as Popen makes them, not
    // the Unix socketpair Bun's own "pipe" stdio is. On macOS and Linux a fallback to Bun's pipes fails here.
    if (process.platform === "darwin" || process.platform === "linux") {
      const probe = await ex.run(
        ["sh", "-c", 'if [ -p /dev/stdin ] && [ -p /dev/stdout ] && [ -p /dev/stderr ]; then echo \'{"fifo": true}\'; else echo \'{"fifo": false}\'; fi'],
        "/bin/sh",
        SHIM_DIR,
        ex.childEnv([]),
        loads("{}"),
        10,
      );
      expect(body(probe).get("fifo")).toBe(true);
    }
  }, 30_000);

  test("test_failures_map_to_transport_kinds", async () => {
    const cases: [string, string, string][] = [
      ["exit", "connection", "exited 3; stderr: Traceback: boom"],
      ["badjson", "transport", "not one JSON document"],
      ["notobject", "transport", "not an object (got list)"],
      ["empty", "transport", "printed nothing"],
    ];
    for (const [flag, kind, fragment] of cases) {
      const caught = await failure(runShim(["--misbehave", flag]));
      expect(caught.kind).toBe(kind);
      expect(caught.message).toContain(fragment);
    }
  }, 30_000);

  test("test_a_command_that_cannot_start", async () => {
    const caught = await failure(ex.run(["missing-cmd"], "/nonexistent/missing-cmd", "/", pyDict<string>({}), loads("{}"), 5));
    expect(caught.kind).toBe("transport");
    expect(caught.message).toContain("could not start missing-cmd");
  });

  test.skipIf(!POSIX)("test_a_timeout_kills_the_whole_process_group", async () => {
    const dir = tempdir();
    try {
      const pidfile = join(dir, "pid");
      const started = performance.now();
      const caught = await failure(runShim(["--misbehave", "sleep", "--pidfile", pidfile], { timeout: 1.5 }));
      // Generous on purpose: a loaded CI runner is slow, and the hang this guards against was 60 s, not 2.
      expect(performance.now() - started).toBeLessThan(30_000);
      expect(caught.kind).toBe("timeout");
      expect(caught.message).toContain("timed out after 1.5s");
      // The grandchild the shim started in its group is dead too.
      expect(await gone(Number(readFileSync(pidfile, "utf8")), 20)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("test_huge_stderr_neither_blocks_nor_floods", async () => {
    const result = await runShim(["--misbehave", "stderr"]);
    expect(body(result).get("text")).toBe("ok: hi");
    const caught = await failure(runShim(["--misbehave", "stderr-exit"]));
    const message = caught.message;
    // The END of stderr, cut to QUOTE_CHARS.
    expect(message).toContain("the end of stderr");
    expect(message.length).toBeLessThan(ex.QUOTE_CHARS + 200);
  }, 30_000);

  test("test_stdout_over_the_cap_is_no_answer", async () => {
    // Python patches STDOUT_CAP_BYTES to 64; here stdout is one byte over the real cap.
    const over = ex.STDOUT_CAP_BYTES + 1;
    const caught = await failure(runShim(["--misbehave", "raw", "--raw-stdout", `{pad:${over}}`]));
    expect(caught.kind).toBe("transport");
    expect(caught.message).toContain(`stdout exceeded ${ex.STDOUT_CAP_BYTES} bytes`);
  }, 60_000);

  test("test_scrub_catches_every_quoted_form_whatever_the_length", () => {
    const value = 'ab"c\\dé';
    const text = [
      "plain " + value,
      "json " + dumps(value),
      "json8 " + dumps(value, { ensureAscii: false }),
      "repr " + pyRepr(value),
      "short 42",
    ].join(" | ");
    const out = ex.scrub(text, [
      [value, "K"],
      ["42", "TENANT"],
    ]);
    expect(out).not.toContain("ab");
    expect(out.split("${K}").length - 1).toBe(4);
    expect(out).toContain("short ${TENANT}");
  });

  test("test_a_bad_stdout_is_scrubbed_before_it_is_cut", async () => {
    // The secret straddles character 200, where the quote is cut. No dictionary words in it, so no 5 characters of
    // it occur by chance.
    const secret = "Q7zK9wX2vB8nM4pL5rT1";
    const env = withEnv({ SHIM_PLANTED: secret });
    const caught = await failure(
      runShim(["--misbehave", "raw", "--raw-stdout", "{pad:190}{planted} not json"], {
        env,
        secrets: [[secret, "SHIM_PLANTED"]],
      }),
    );
    const message = caught.message;
    expect(message).toContain("not one JSON document");
    for (let i = 0; i < secret.length - 4; i++) expect(message).not.toContain(secret.slice(i, i + 5));
  }, 30_000);

  test("test_a_secret_cut_by_the_stderr_window_does_not_leak_its_tail", async () => {
    // Python patches STDERR_KEEP_BYTES to 40; here the real 64 KiB window starts 10 characters before the secret's
    // end. What follows the secret is spaces, so strip() brings the cut piece to the end of the quote, where the
    // QUOTE_CHARS cut cannot hide it: without the drop of the longest secret form, its tail would be quoted.
    const env = withEnv({ SHIM_PLANTED: SECRET });
    const after = ex.STDERR_KEEP_BYTES - 10;
    const caught = await failure(
      runShim(["--misbehave", "raw", "--raw-stderr", "{pad:100}{planted}" + " ".repeat(after), "--code", "1"], {
        env,
        secrets: [[SECRET, "SHIM_PLANTED"]],
      }),
    );
    const message = caught.message;
    expect(message).toContain("exited 1");
    expect(message).not.toContain(SECRET.slice(-6));
  }, 30_000);

  test("test_an_integer_past_the_digit_limit_is_transport", async () => {
    // Python skips this below 3.11 (no int-digit limit); _pyjson is 3.11's, so it always runs here.
    const caught = await failure(
      runShim(["--misbehave", "raw", "--raw-stdout", '{"text": "x", "n": 1' + "0".repeat(5000) + "}"]),
    );
    expect(caught.kind).toBe("transport");
    expect(caught.message).toContain("not one JSON document");
  }, 30_000);

  test("test_a_secret_in_stderr_is_scrubbed", async () => {
    const env = withEnv({ SHIM_PLANTED: SECRET });
    const caught = await failure(runShim(["--misbehave", "echo-secret"], { env, secrets: [[SECRET, "SHIM_PLANTED"]] }));
    expect(caught.message).toContain("auth failed for ${SHIM_PLANTED}");
    expect(caught.message).not.toContain(SECRET);
  }, 30_000);
});

describe.skipIf(!POSIX)("TestDetachedGrandchild", () => {
  // A process that left the call's group (setsid) and holds its pipes may outlive the call, but must never hang it:
  // run() is bounded by timeout + DRAIN_GRACE_S on every path (review of #39).
  let dir = "";
  let pidfile = "";

  beforeEach(() => {
    dir = tempdir();
    pidfile = join(dir, "pid");
  });

  afterEach(() => {
    if (existsSync(pidfile)) {
      try {
        process.kill(Number(readFileSync(pidfile, "utf8")), "SIGKILL");
      } catch {
        // ProcessLookupError, ValueError
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function timed(flags: string[], timeout = 10): Promise<[ex.ExecResult | ex.ExecFailure, number]> {
    const started = performance.now();
    try {
      const r = await runShim(["--pidfile", pidfile, ...flags], { timeout });
      return [r, (performance.now() - started) / 1000];
    } catch (e) {
      if (!(e instanceof ex.ExecFailure)) throw e;
      return [e, (performance.now() - started) / 1000];
    }
  }

  test("test_exit_with_stdout_held_is_bounded_and_no_answer", async () => {
    const [outcome, wall] = await timed(["--detach", "both"]);
    // The grandchild holds the pipes for 30 s: anything well under that is the bound working, with room for a
    // loaded runner.
    expect(wall).toBeLessThan(GRACE + 12);
    expect(outcome).toBeInstanceOf(ex.ExecFailure);
    expect((outcome as ex.ExecFailure).kind).toBe("transport");
    expect((outcome as ex.ExecFailure).message).toContain("stdout was still open");
  }, 60_000);

  test("test_timeout_with_pipes_held_is_bounded", async () => {
    const [outcome, wall] = await timed(["--detach", "both", "--hang"], 1);
    expect(wall).toBeLessThan(1 + GRACE + 12);
    expect(outcome).toBeInstanceOf(ex.ExecFailure);
    expect((outcome as ex.ExecFailure).kind).toBe("timeout");
  }, 60_000);

  test("test_stderr_held_still_answers_with_latency_at_exit", async () => {
    const [outcome, wall] = await timed(["--detach", "stderr"]);
    expect(wall).toBeLessThan(GRACE + 12);
    expect(outcome).not.toBeInstanceOf(ex.ExecFailure);
    const result = outcome as ex.ExecResult;
    expect(body(result).get("text")).toBe("ok: hi");
    // Measured at exit, not after the grace the held stderr cost.
    expect(toNumber(result.get("latency_s") as number)).toBeLessThan(GRACE);
  }, 60_000);
});

describe.skipIf(!POSIX)("TestSigterm", () => {
  // A SIGTERM to the runner mid-call kills the call's group first, then still ends the runner by SIGTERM (#39
  // review).

  test("test_the_call_is_killed_and_the_runner_dies_by_sigterm", async () => {
    const dir = tempdir();
    try {
      const pidfile = join(dir, "pid");
      const script = join(dir, "runner.ts");
      writeFileSync(
        script,
        `import * as ex from ${JSON.stringify(join(ROOT, "scripts", "_exec.ts"))};\n` +
          `await ex.run(${JSON.stringify(shimArgv("--misbehave", "sleep", "--pidfile", pidfile))}, ` +
          `${JSON.stringify(PY)}, ${JSON.stringify(SHIM_DIR)}, ex.childEnv([]), {message: "hi"}, 60);\n`,
      );
      const runner = Bun.spawn([process.execPath, script], { cwd: dir, stdout: "inherit", stderr: "inherit" });
      try {
        const deadline = performance.now() + 30_000;
        while (!existsSync(pidfile) && performance.now() < deadline) await Bun.sleep(50);
        expect(existsSync(pidfile), "the shim never started").toBe(true);
        const grandchild = Number(readFileSync(pidfile, "utf8"));
        runner.kill("SIGTERM");
        await runner.exited;
        expect(runner.signalCode).toBe("SIGTERM");
        // The shim's own child, in the call's group, went with it.
        expect(await gone(grandchild, 20)).toBe(true);
        try {
          process.kill(grandchild, "SIGKILL");
        } catch {
          // ProcessLookupError
        }
      } finally {
        runner.kill("SIGKILL");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// Not a twin (stage 5-A, a §11 stage-3 leftover): a timeout past the float range is OverflowError where Python's
// `started + timeout` raises it, after the start. So a command that cannot start is still `transport`, and one that
// starts is killed with its group and the call raises OverflowError (CPython 3.11, measured).
describe("TestHugeTimeout", () => {
  test("a command that cannot start is transport before the timeout is read", async () => {
    let caught: unknown = null;
    try {
      await ex.run(["/nonexistent/evalup-app"], null, null, null, pyDict([]), 10n ** 400n);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ex.ExecFailure);
    expect([(caught as ex.ExecFailure).kind, (caught as Error).message]).toEqual([
      "transport",
      "could not start /nonexistent/evalup-app: FileNotFoundError: [Errno 2] No such file or directory: " +
        "'/nonexistent/evalup-app'",
    ]);
  });

  test.skipIf(!POSIX)("a command that starts is killed and the call is OverflowError", async () => {
    const t0 = performance.now();
    let caught: unknown = null;
    try {
      await ex.run(["/bin/sleep", "30"], null, null, null, pyDict([]), 10n ** 400n);
    } catch (e) {
      caught = e;
    }
    expect([(caught as Error).name, (caught as Error).message]).toEqual(["OverflowError", "int too large to convert to float"]);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

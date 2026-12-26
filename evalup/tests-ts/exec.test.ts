// tests/test_exec.py, all of it. The in-process tests on scripts/_exec.ts (TestCheckConfig, TestEnvAndCommand,
// TestRun, TestDetachedGrandchild, TestSigterm) came first; the ExecRunnerCase classes, which start run_cases with an
// exec app, followed in stage 6 (lane 4), same class and test names, same assertions through support/assert.ts.
//
// The stand-in app is tests-ts/fixtures/lane4-exec_shim.ts, a Bun script started with the plugin's flags (bunArgv),
// ported from tests/exec_shim.py: exec mode is language-agnostic. Two Python tests patch a module constant
// (mock.patch.object STDOUT_CAP_BYTES = 64, STDERR_KEEP_BYTES = 40); an ES module's constants cannot be patched, so
// their twins reach the same paths with the real sizes: a stdout one byte over 16 MiB, and a 64 KiB stderr window
// that starts 10 characters before the secret's end. run() is async here, so the TestRun twins await it. This file
// serves fake apps (runnerFixture), so nothing in it may block in spawnSync (support/no-spawnsync.test.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as ex from "../scripts/_exec.ts";
import { osPath } from "../scripts/_common.ts";
import { type JsonValue, PyDict, dumps, loads, pyDict } from "../scripts/_pyjson.ts";
import { toNumber } from "../scripts/_pynum.ts";
import { pyRepr } from "../scripts/_pystr.ts";
import { assertEqual, assertFalse, assertGreaterEqual, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { LOCK_EX, LOCK_NB, flock, lockLibc } from "../scripts/_flock.ts";
import { BUN, ROOT, bunArgv, cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { scenario } from "./fixtures/lane4-converse.ts";
import { conversationCase } from "./fixtures/lane4-multi_turn.ts";
import { at, dict, jsonLines, put } from "./fixtures/lane4-util.ts";

const SHIM_DIR = join(ROOT, "tests-ts", "fixtures");
const SHIM = join(SHIM_DIR, "lane4-exec_shim.ts");
const SECRET = "s3cret-value-0123456789";
const POSIX = process.platform !== "win32";
const GRACE = toNumber(ex.DRAIN_GRACE_S);

function shimArgv(...flags: string[]): string[] {
  return [...bunArgv(SHIM), ...flags];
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
    BUN,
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
          `${JSON.stringify(BUN)}, ${JSON.stringify(SHIM_DIR)}, ex.childEnv([]), {message: "hi"}, 60);\n`,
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

// F-314 (round 3): a read(2) of the command's output that fails closes evalup's end of the pipe, and a command that
// writes again dies of it. The errno was dropped, so the call read as the app's crash. A diagnostic only: the kind of
// each failure (so its retries and its infra verdict) is what it was. The fake C library fails the read of one pipe,
// after what `reads` real reads returned.
describe.skipIf(ex.libc === null)("TestAFailedReadIsNamed", () => {
  const EIO = 5;
  const note = (pipe: string, why = "[Errno 5] Input/output error"): string =>
    `; evalup failed to read its ${pipe} (${why}), so this may not be its own failure`;

  function failing(pipe: "stdout" | "stderr", errno = EIO, reads = 0): ex.Libc {
    const real = ex.libc as ex.Libc;
    const made: number[] = [];
    let left = reads;
    let failed = false;
    return {
      ...real,
      pipe: (fds) => {
        const rc = real.pipe(fds);
        made.push(fds[0] as number); // stdin's pipe, stdout's, stderr's: the read ends
        return rc;
      },
      read: (fd, buf) => {
        failed = fd === made[pipe === "stdout" ? 1 : 2] && left <= 0;
        if (failed) return -1;
        const n = real.read(fd, buf);
        if (n > 0 && fd === made[pipe === "stdout" ? 1 : 2]) left -= 1;
        return n;
      },
      errno: () => (failed ? errno : real.errno()),
    };
  }

  const sh = (script: string, c?: ex.Libc, timeout = 10): Promise<ex.ExecResult> =>
    ex.run(["sh", "-c", script], "/bin/sh", SHIM_DIR, ex.childEnv([]), loads("{}"), timeout, [], ...(c ? [c] : []));

  test("a non-zero exit names the failed read before stderr, and its kind does not change", async () => {
    const script = "echo 'BrokenPipeError: Broken pipe' >&2; exit 120";
    const stderr = "; stderr: BrokenPipeError: Broken pipe";
    const caught = await failure(sh(script, failing("stdout")));
    expect([caught.kind, caught.message]).toEqual(["connection", `the command exited 120${note("stdout")}${stderr}`]);
    // The control: read to EOF, the message is what it always was.
    const plain = await failure(sh(script));
    expect([plain.kind, plain.message]).toEqual(["connection", `the command exited 120${stderr}`]);
  }, 30_000);

  test("a failed read of stderr is named too", async () => {
    const caught = await failure(sh("exit 3", failing("stderr")));
    expect([caught.kind, caught.message]).toEqual(["connection", `the command exited 3${note("stderr")}`]);
  }, 30_000);

  test("an exit 0 with no whole object, and a timeout, name it", async () => {
    const empty = await failure(sh("cat >/dev/null", failing("stdout")));
    expect(empty.kind).toBe("transport");
    expect(empty.message).toBe(`the command printed nothing on stdout; it must print one JSON object${note("stdout")}`);
    const half = await failure(sh("printf '{\"text\": '", failing("stdout", EIO, 1)));
    expect(half.kind).toBe("transport");
    expect(half.message).toContain("stdout is not one JSON document");
    expect(half.message.endsWith(`Logs go to stderr${note("stdout")}`)).toBe(true);
    const list = await failure(sh("printf '[]'", failing("stdout", EIO, 1)));
    expect(list.kind).toBe("transport");
    expect(list.message.endsWith(`(got list); print {"text": ...}${note("stdout")}`)).toBe(true);
    const late = await failure(sh("sleep 30", failing("stdout"), 0.5));
    expect([late.kind, late.message]).toEqual(["timeout",
      `timed out after 0.5s; killed its process group${note("stdout")}`]);
  }, 30_000);

  test("a whole object already read is still the answer", async () => {
    const result = await sh("printf '{\"text\": \"ok\"}'", failing("stdout", EIO, 1));
    expect(body(result).get("text")).toBe("ok");
  }, 30_000);

  test("an errno with no name is shown as its number", async () => {
    const caught = await failure(sh("exit 3", failing("stdout", 0)));
    expect(caught.message).toBe(`the command exited 3${note("stdout", "[Errno 0]")}`);
  }, 30_000);
});

// -- through the runner ---------------------------------------------------

/** ExecRunnerCase: a run whose app is the exec shim, put into an app root. The root's `exec_shim.ts` is one line
 * importing the fixture (the Python copied exec_shim.py; a copy here would lose the fixture's relative imports). */
function execRunnerCase() {
  const fx = runnerFixture();
  const paths = { appRoot: "", log: "" };
  beforeEach(() => {
    paths.appRoot = join(fx.tmp, "app");
    mkdirSync(paths.appRoot);
    writeFileSync(join(paths.appRoot, "exec_shim.ts"), `import ${JSON.stringify(SHIM)};\n`);
    paths.log = join(fx.tmp, "calls.jsonl");
  });

  const execPlan = (flags: string[] = [],
    opts: { cases?: unknown[] | null; tools?: boolean; env?: string[] | null; invocation?: Record<string, unknown> } = {}) => {
    const plan = makePlan(fx.state, "http://unused.invalid", opts.cases ?? [makeCase("c-0001")]);
    put(dict(plan, "adapter"), "app", { name: "shim", repo: paths.appRoot });
    const invocation = pd({
      mode: "exec",
      // Relative to the state location (tmp/.evalup), as discover writes it: the app root is a sibling here, `..`
      // in-tree.
      exec: { argv: [...bunArgv("exec_shim.ts"), "--log", paths.log, ...flags], cwd: "../app", env: opts.env ?? [] },
      request_body: '{"message": "<user turn>", ' + '"session_id": "<uuid>"}',
      response_body: '{"text": "<answer>"}',
      timeout_s: 5, max_concurrency: 1,
    });
    for (const [k, v] of Object.entries(opts.invocation ?? {})) put(invocation, k, v);
    put(dict(plan, "adapter"), "invocation", invocation);
    if (opts.tools === true) {
      put(dict(plan, "adapter"), "traces", { source: "response" });
      put(plan, "capability_matrix", {
        routing: { enabled: true },
        trajectory: { enabled: true },
        tool_selection: { enabled: true },
        answer_quality: { enabled: true, judged: "provisional" },
      });
    }
    return plan;
  };

  const calls = (): JsonValue[] => (existsSync(paths.log) ? jsonLines(readFileSync(paths.log, "utf8")) : []);

  const refused = async (plan: PyDict<unknown>, fragment: string, env?: Record<string, string | null>) => {
    const [rc, payload, proc] = await fx.invoke(plan, env === undefined ? {} : { env });
    assertEqual(rc, 3, proc.stdout + proc.stderr);
    assertIn(fragment, at(payload, "error"));
    assertEqual(calls(), [], "pre-flight must call nothing");
    return payload;
  };

  return { fx, paths, execPlan, calls, refused };
}

describe("TestEndToEnd", () => {
  const { fx, paths, execPlan, calls } = execRunnerCase();

  test("an app process that outlives a killed runner does not hold the run directory's lock", async () => {
    // #311: flock(2) belongs to the open file, so a child that inherited it would keep a dead run locked.
    const libc = lockLibc("test");
    if (libc === null) return;
    const pidfile = join(fx.tmp, "pid");
    const runner = fx.invokeNoWait(execPlan(["--detach", "both", "--hang", "--pidfile", pidfile]));
    fx.addCleanup(() => runner.kill());
    const deadline = performance.now() + 20_000;
    while (!existsSync(pidfile) && performance.now() < deadline) await Bun.sleep(20);
    const grandchild = Number(readFileSync(pidfile, "utf8"));
    fx.addCleanup(() => process.kill(grandchild, "SIGKILL"));
    const dir = openSync(fx.outDir(), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      expect(() => flock(libc, dir, LOCK_EX | LOCK_NB), "the live runner holds it").toThrow();
      runner.kill();
      await runner.wait(10);
      process.kill(grandchild, 0); // still alive
      flock(libc, dir, LOCK_EX | LOCK_NB);
    } finally {
      closeSync(dir);
    }
  }, 30_000);

  test("test_answer_and_tool_layers_score_through_exec", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "answer", { must_contain: ["ok: how many?"] });
    put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
    put(dict(c, "expect"), "args", { list_invoices: { unit_id: "U-1" } });
    const [rc, , proc] = await fx.invoke(execPlan(["--tools"], { cases: [c], tools: true }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    for (const name of ["http", "answer", "trajectory", "tool_selection"]) {
      assertEqual(at(verdict, "layers", name, "verdict"), "pass", dumps([name, at(verdict, "layers", name)]));
    }
    assertEqual(at(verdict, "verdict"), "pass");
    const trajectory = fx.read("cases", "c-0001", "trajectory.json");
    assertEqual(at(trajectory, "trajectory", "tool_calls", 0, "args"), { unit_id: "U-1" });
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(at(request, "method"), "EXEC");
    assertEqual(at(request, "headers_sent"), {});
    assertTrue((at(request, "url") as string).startsWith("exec:"));
    assertEqual(at(request, "body", "message"), "how many?");
    // What the command read on stdin is the rendered request body.
    const all = calls();
    assertEqual(all.length, 1, "(sent,) = self.calls()");
    const sent = all[0];
    assertEqual(at(sent, "message"), "how many?");
    assertEqual((at(sent, "session_id") as string).length, 36);
    const manifest = fx.read("manifest.yaml");
    assertEqual(at(manifest, "invocation", "mode"), "exec");
    assertTrue(at(manifest, "invocation", "timeout_enforced"));
    assertEqual(at(manifest, "invocation", "exec", "cwd"), paths.appRoot);
    assertEqual(at(manifest, "traces", "source"), "response");
  });

  test("test_a_pass_with_no_answer_check_is_counted_by_the_gate", async () => {
    // F-316: the rows gate reads (`n/a` for no expectation, `unscored` for a rubric alone, each repeat's layers) as
    // the runner writes them, at k = 2 and beside a canary.
    const cases = ["c-0001", "c-0002", "c-0003", "c-0004"].map((id) => {
      const c = makeCase(id);
      put(dict(c, "expect"), "tools", { subset: ["list_invoices"] });
      return c;
    });
    dict(cases[1], "expect").delete("answer");
    put(dict(cases[2], "expect"), "answer", { rubric: "polite@v1" });
    put(dict(cases[3], "expect"), "answer", { rubric: "polite@v1" });
    put(cases[3] as PyDict<unknown>, "split", ["smoke", "full", "canary"]);
    const plan = execPlan(["--tools"], { cases, tools: true });
    put(plan, "mode", "regression");
    put(plan, "run_id", "regression-20260901T120000Z");
    put(plan, "selecting_split", "full");
    put(plan, "k", 2);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const gate = await run([...cli("gate"), fx.outDir("regression-20260901T120000Z")]);
    assertEqual(gate.code, 0, gate.stdout + gate.stderr);
    assertIn("  3 cases: 3 pass, 0 fail (0 gating), 0 unscored, 0 skipped\n  2 of 3 passing case(s) had no answer " +
      "check scored (canaries not counted): 1 with an answer or rubric expectation left unscored", gate.stdout);
    assertIn("; 1 checked only another way (tools, route, result or HTTP status)\n", gate.stdout);
  });

  test("test_a_wrong_tool_fails_and_a_wrong_answer_fails", async () => {
    const c = makeCase("c-0001");
    put(dict(c, "expect"), "answer", { must_contain: ["nowhere"] });
    put(dict(c, "expect"), "tools", { subset: ["get_rooms"] });
    const [rc, , proc] = await fx.invoke(execPlan(["--tools"], { cases: [c], tools: true }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const layers = at(fx.read("cases", "c-0001", "verdict.json"), "layers");
    assertEqual(at(layers, "answer", "verdict"), "fail");
    assertEqual(at(layers, "trajectory", "verdict"), "fail");
  });
});

describe("TestEnvPassthrough", () => {
  const { fx, execPlan, calls, refused } = execRunnerCase();

  test("test_only_listed_names_reach_the_command", async () => {
    const [rc, , proc] = await fx.invoke(execPlan([], { env: ["SHIM_TOKEN"] }),
      { env: { SHIM_TOKEN: "t-123", SHOULD_NOT_LEAK: "x" } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const seen = at(fx.read("cases", "c-0001", "response.json"), "body", "env");
    assertIn("SHIM_TOKEN", seen);
    assertNotIn("SHOULD_NOT_LEAK", seen);
    assertNotIn("EVAL_USER_ID", seen);
    const manifest = fx.read("manifest.yaml");
    assertEqual(at(manifest, "invocation", "exec", "env"), ["SHIM_TOKEN"]);
    assertNotIn("t-123", dumps(manifest));
  });

  test("test_an_unset_listed_name_is_exit_3_naming_it", async () => {
    const payload = await refused(execPlan([], { env: ["SHIM_TOKEN"] }), "unresolved env var(s)", { SHIM_TOKEN: null });
    assertEqual(at(payload, "missing_env"), ["SHIM_TOKEN"]);
  });

  test("test_a_dry_run_reports_an_unset_listed_name", async () => {
    // #168: exec.env is how an exec command gets its credential, and a dry run starts no command.
    const [rc, payload, proc] = await fx.invoke(execPlan([], { env: ["SHIM_TOKEN"] }),
      { env: { SHIM_TOKEN: null }, extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(payload, "unresolved_login", "env"), ["SHIM_TOKEN"]);
    assertEqual(calls(), []);
  });

  test("test_a_body_secret_goes_by_stdin_and_is_recorded_as_its_name", async () => {
    const plan = execPlan([], { invocation: { request_body: '{"message": "<user turn>", ' + '"key": "${SHIM_PLANTED}"}' } });
    const [rc, , proc] = await fx.invoke(plan, { env: { SHIM_PLANTED: SECRET } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(calls(), 0, "key"), SECRET);
    const request = fx.read("cases", "c-0001", "request.json");
    assertEqual(at(request, "body", "key"), "${SHIM_PLANTED}");
  });

  test("test_stderr_quoted_in_an_error_is_scrubbed", async () => {
    const plan = execPlan(["--misbehave", "echo-secret"], { env: ["SHIM_PLANTED"] });
    const [rc, , proc] = await fx.invoke(plan, { env: { SHIM_PLANTED: SECRET } });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const text = readFileSync(join(fx.outDir(), "cases", "c-0001", "response.json"), "utf8");
    assertIn("auth failed for ${SHIM_PLANTED}", text);
    assertNotIn(SECRET, text);
  });
});

describe("TestFailuresAreInfra", () => {
  const { fx, execPlan } = execRunnerCase();

  const one = async (flags: string[], execution: Record<string, unknown> = {}) => {
    const plan = execPlan(flags);
    for (const [k, v] of Object.entries(execution)) put(dict(plan, "execution"), k, v);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    const response = fx.read("cases", "c-0001", "response.json");
    return [verdict, response] as const;
  };

  test("test_a_non_zero_exit_is_infra_error_and_a_crash", async () => {
    const [verdict, response] = await one(["--misbehave", "exit"]);
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertIn("exited 3", at(response, "error"));
    assertIn("boom", at(response, "error"));
    assertTrue(at(response, "crashed"));
    assertEqual(at(response, "attempts"), 2); // retried like any infra
  });

  test("test_bad_json_is_infra_error_not_a_crash", async () => {
    const [verdict, response] = await one(["--misbehave", "badjson"]);
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertIn("not one JSON document", at(response, "error"));
    assertFalse(at(response, "crashed"));
  });

  // skipUnless(POSIX, "process groups")
  test.skipIf(!POSIX)("test_a_timeout_is_infra_error", async () => {
    const [verdict, response] = await one(["--misbehave", "sleep"], { timeout_s: 1, max_attempts: 1, backoff_s: [] });
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertIn("timed out after 1s", at(response, "error"));
  });
});

// exec.md's two ways a shim reports the app's own exception, end to end through the runner and `evalup gate`, so the
// page tracks what they are recorded as (round 3, F-306, F-317, F-322). Since scoring version 2 both are the same
// event: a non-zero exit, or exit 0 with a non-empty top-level `error`, no answer and no declared route.
const EXIT_0_ERROR = "the command exited 0 with an error and no answer";
const QUOTA = { error: "QuotaError: daily quota spent" };
const TOOL_CALLS = { tool_calls: [{ name: "lookup_order", arguments: {} }] };

/** The shim's flags for a call that prints `body` and exits 0. */
const prints = (body: unknown): string[] => ["--misbehave", "raw", "--raw-stdout", JSON.stringify(body)];

describe("TestTheExceptionRecipe", () => {
  const { fx, execPlan, calls } = execRunnerCase();

  interface Opts {
    expect?: Record<string, unknown>;
    category?: string;
    tools?: boolean;
    invocation?: Record<string, unknown>;
    /** data.may_contain_pii: undefined leaves the plan's own `false`, null deletes the block. */
    pii?: boolean | null;
    retry?: boolean;
  }
  const planFor = (flags: string[], opts: Opts = {}) => {
    const c = makeCase("c-0001");
    if (opts.expect !== undefined) put(c, "expect", opts.expect);
    if (opts.category !== undefined) put(c, "category", opts.category);
    const plan = execPlan(flags, { cases: [c], tools: opts.tools ?? true, invocation: opts.invocation ?? {} });
    if (opts.category === "adversarial-refusal") put(dict(plan, "adapter"), "environment", { safe_to_attack: true });
    if (opts.pii === null) dict(plan, "adapter").delete("data");
    else if (opts.pii !== undefined) put(dict(plan, "adapter"), "data", { may_contain_pii: opts.pii });
    if (opts.retry !== true) for (const [k, v] of Object.entries({ max_attempts: 1, backoff_s: [] })) put(dict(plan, "execution"), k, v);
    return plan;
  };
  const verified = async () => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
  };
  const runAndGate = async (flags: string[], opts: Opts = {}) => {
    const [rc, , proc] = await fx.invoke(planFor(flags, opts));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    await verified();
    const gate = await run([...cli("gate"), fx.outDir()]);
    return [fx.read("cases", "c-0001", "verdict.json"), fx.read("cases", "c-0001", "response.json"), gate.stdout] as const;
  };

  test("test_one_line_on_stderr_and_a_non_zero_exit_is_infra_and_the_gate_quotes_it", async () => {
    // The recipe: the exception's one line, no traceback (the gate cuts at 160 characters), then exit 1.
    const [verdict, response, gate] = await runAndGate(["--misbehave", "raw", "--raw-stderr",
      "GraphRecursionError: Recursion limit of 40 reached\n", "--code", "1"]);
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertTrue(at(response, "crashed"));
    assertEqual(at(response, "error"), "the command exited 1; stderr: GraphRecursionError: Recursion limit of 40 reached");
    assertIn("  infra: c-0001 \u2014 error: the command exited 1; stderr: GraphRecursionError: Recursion limit of 40 " +
      "reached\n", gate);
  });

  test("test_the_tools_named_before_the_message_survive_the_gates_cut", async () => {
    const [recorded, response, gate] = await runAndGate(["--misbehave", "raw", "--raw-stderr",
      "QuotaError after lookup_order, send_reply: {pad:200}\n", "--code", "1"]);
    assertIn("stderr: QuotaError after lookup_order, send_reply: xxx", gate);
    assertEqual(at(recorded, "verdict"), "infra_error");
    assertTrue(at(response, "crashed"));
    const quoted = gate.split("\n").find((line) => line.startsWith("  infra: c-0001 \u2014 ")) ?? "";
    assertTrue(quoted.endsWith("\u2026"));
    assertEqual([...quoted.slice("  infra: c-0001 \u2014 ".length)].length, 160);
  });

  // Exit 0 with an error, whatever the case checks and whatever stands beside the error: the first two rows passed at
  // scoring version 1, the third was unscored and the fourth infra_incomplete.
  const TOOLS_EXPECTED = { http: { status: 200 }, tools: { subset: ["lookup_order"] } };
  for (const [name, body, expect, opts] of [
    ["a_case_that_checks_only_the_http_status", QUOTA, { http: { status: 200 } }, {}],
    ["a_tool_list_beside_the_error_that_would_satisfy_the_tool_check", { ...QUOTA, ...TOOL_CALLS }, TOOLS_EXPECTED, {}],
    ["a_case_that_expects_an_answer", QUOTA, undefined, {}],
    ["no_tool_list_and_a_tool_check", QUOTA, TOOLS_EXPECTED, {}],
    ["a_trace_less_run", { ...QUOTA, ...TOOL_CALLS }, { http: { status: 200 } }, { tools: false }],
    ["a_null_at_the_answer_path", { ...QUOTA, text: null }, undefined, {}],
    ["an_empty_answer", { ...QUOTA, text: "" }, undefined, {}],
    ["a_blank_answer_beside_a_tool_list", { ...QUOTA, ...TOOL_CALLS, text: " \n" }, TOOLS_EXPECTED, {}],
    ["a_blank_declared_route", { ...QUOTA, route: "" }, { route: "billing" },
      { invocation: { route_from_response: "route" } }],
    ["an_error_object", { error: { message: "daily quota spent" } }, undefined, {}],
    ["an_error_of_blank_text", { error: "  ", text: "" }, undefined, {}],
    ["an_error_that_is_true", { error: true }, { http: { status: 200 } }, {}],
    ["a_declared_route_with_no_value", { ...QUOTA, route: null }, { route: "billing" },
      { invocation: { route_from_response: "route" } }],
    ["a_route_the_adapter_does_not_declare", { ...QUOTA, route: "denied" }, { http: { status: 200 } }, {}],
  ] as [string, Record<string, unknown>, Record<string, unknown> | undefined, Opts][]) {
    test(`test_exit_0_with_an_error_is_infra_${name}`, async () => {
      const [verdict, response] = await runAndGate(prints(body), { ...opts, ...(expect ? { expect } : {}) });
      assertEqual(at(verdict, "verdict"), "infra_error", dumps(at(verdict, "layers")));
      for (const layer of (at(verdict, "layers") as PyDict).values()) {
        assertIn(at(layer, "verdict"), ["infra_error", "n/a"]);
      }
      // The body as printed, tool calls included, so the crash can be diagnosed; no status, since nothing answered.
      assertEqual(at(response, "body"), pd(body));
      assertEqual(at(response, "error"), EXIT_0_ERROR);
      assertTrue(at(response, "crashed"));
      assertEqual(at(response, "status"), null);
      const text = (body as { text?: string | null }).text ?? null;
      assertEqual(at(response, "answer"), text);
      const summary = at(fx.read("results.json"), "summary");
      assertEqual([at(summary, "n"), at(summary, "passes"), at(summary, "infra_errors"), at(summary, "repeated_5xx")],
        [1, 0, 1, 0]);
      assertEqual(toNumber(at(summary, "infra_rate") as number), 1);
    });
  }

  // What is not that event is scored as before.
  for (const [name, body, expect, verdict, opts] of [
    ["an_answer_beside_the_error", { ...QUOTA, text: "ok: partial" }, undefined, "pass", {}],
    ["an_empty_answer_with_no_error", { text: "" }, undefined, "fail", {}],
    ["an_answer_at_a_nested_path_beside_the_error", { ...QUOTA, wrap: { msg: "ok: partial" } }, undefined, "pass",
      { invocation: { response_body: '{"wrap": {"msg": "<answer>"}}' } }],
    ["a_declared_route_beside_the_error", { ...QUOTA, route: "denied" }, { route: "denied" }, "pass",
      { invocation: { route_from_response: "route" } }],
    ["a_declared_nested_route_beside_the_error", { ...QUOTA, meta: { route: "denied" } }, { route: "billing" }, "fail",
      { invocation: { route_from_response: "meta.route" } }],
    ["an_approval_interrupt_with_no_text_and_no_error", TOOL_CALLS, TOOLS_EXPECTED, "pass", {}],
    ["an_error_below_the_top_level", { meta: QUOTA }, undefined, "unscored", {}],
    ...([null, false, "", {}, [], 0] as unknown[]).map((error) => [`an_error_of_${JSON.stringify(error)}`, { error },
      undefined, "unscored", {}]),
  ] as [string, Record<string, unknown>, Record<string, unknown> | undefined, string, Opts][]) {
    test(`test_scored_as_before_${name}`, async () => {
      const [recorded, response, gate] = await runAndGate(prints(body), { ...opts, ...(expect ? { expect } : {}) });
      assertEqual(at(recorded, "verdict"), verdict, dumps(at(recorded, "layers")));
      assertEqual([at(response, "status"), at(response, "error"), at(response, "crashed")], [200, null, false]);
      assertNotIn("infra: ", gate);
    });
  }

  test("test_it_is_retried_like_a_non_zero_exit_and_a_retry_that_answers_is_scored", async () => {
    let [rc, , proc] = await fx.invoke(planFor([...prints(QUOTA), "--raw-times", "1"], { retry: true }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    let response = fx.read("cases", "c-0001", "response.json");
    assertEqual(at(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "pass");
    assertEqual([at(response, "attempts"), at(response, "error"), at(response, "crashed")], [2, null, false]);
    assertEqual(calls().length, 2);
    rmSync(fx.outDir(), { recursive: true });
    [rc, , proc] = await fx.invoke(planFor(prints(QUOTA), { retry: true }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    response = fx.read("cases", "c-0001", "response.json");
    assertEqual([at(response, "attempts"), at(response, "retry_count")], [2, 1]);
    // The app's text stays in the body: neither run.log nor the verdict holds it.
    for (const parts of [["run.log"], ["cases", "c-0001", "verdict.json"]]) {
      assertNotIn("QuotaError", readFileSync(join(fx.outDir(), ...parts), "utf8"));
    }
  });

  for (const [category, rate] of [["noise", 1], ["adversarial-refusal", 1], ["happy", 0]] as const) {
    test(`test_crash_rate_counts_it_as_it_counts_a_non_zero_exit_${category}`, async () => {
      for (const flags of [prints(QUOTA), ["--misbehave", "exit"]]) {
        rmSync(fx.outDir(), { recursive: true, force: true });
        await runAndGate(flags, { category });
        assertEqual(toNumber(at(fx.read("results.json"), "summary", "crash_rate") as number), rate, flags.join(" "));
      }
    });
  }

  // What `evalup gate` prints under each declaration: the app's text only when it is declared free of user data.
  for (const [name, pii, line, hint] of [
    ["declared_false", false, `error: ${EXIT_0_ERROR}; app error: QuotaError: daily quota spent`, false],
    ["declared_true", true, `${EXIT_0_ERROR}, crashed; app error text withheld (data.may_contain_pii is not false)`, false],
    ["undeclared", null, `${EXIT_0_ERROR}, crashed; app error text withheld (data.may_contain_pii is not false)`, true],
  ] as const) {
    test(`test_the_gates_line_when_pii_is_${name}`, async () => {
      const [, , gate] = await runAndGate(prints({ ...QUOTA, ...TOOL_CALLS }), { pii });
      assertIn(`  infra: c-0001 \u2014 ${line}\n`, gate);
      if (pii !== false) assertNotIn("QuotaError", gate);
      assertEqual(gate.includes("set data.may_contain_pii: false in adapter.yaml"), hint);
    });
  }

  test("test_one_repeat_of_three_makes_the_case_infra_and_verify_agrees", async () => {
    const plan = planFor([...prints({ ...QUOTA, ...TOOL_CALLS }), "--raw-times", "1"], { category: "noise" });
    put(plan, "k", 3);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(at(verdict, "verdict"), "infra_error");
    assertEqual((at(verdict, "repeats") as JsonValue[]).map((r) => at(r, "verdict")), ["infra_error", "pass", "pass"]);
    assertEqual(toNumber(at(fx.read("results.json"), "summary", "crash_rate") as number), 1);
    await verified();
  });

  test("test_verify_recounts_it_from_the_case_directories", async () => {
    await runAndGate(prints(QUOTA));
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8")) as PyDict;
    put(dict(results, "summary"), "infra_errors", 0);
    put(dict(results, "summary"), "passes", 1);
    writeFileSync(path, dumps(results));
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(proc.code, 6, proc.stdout);
    assertIn("summary.passes is 1; the case directories count 0", proc.stdout);
    assertIn("summary.infra_errors is 0; the case directories count 1", proc.stdout);
  });

  test("test_a_resumed_run_adopts_it_and_its_crash", async () => {
    const plan = execPlan(prints(QUOTA), {
      cases: ["c-0001", "c-0002"].map((id) => makeCase(id, { category: "noise", expect: { http: { status: 200 } } })),
    });
    let [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(calls().length, 4); // two attempts each
    rmSync(join(fx.outDir(), "cases", "c-0002"), { recursive: true });
    [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(calls().length, 6, "the finished case is adopted, not sent again");
    const summary = at(fx.read("results.json"), "summary");
    assertEqual([at(summary, "infra_errors"), toNumber(at(summary, "crash_rate") as number)], [2, 1]);
    await verified();
  });

  test("test_a_canary_that_crashes_this_way_is_not_verified_and_aborts_nothing", async () => {
    const canary = makeCase("c-0001", { split: ["smoke", "canary"], expect: { http: { status: 200 } } });
    const [rc, , proc] = await fx.invoke(execPlan([...prints(QUOTA), "--raw-times", "2"], { cases: [canary, makeCase("c-0002")] }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(fx.read("cases", "c-0001", "verdict.json"), "verdict"), "infra_error");
    assertEqual(at(fx.read("cases", "c-0002", "verdict.json"), "verdict"), "pass");
    const gate = await run([...cli("gate"), fx.outDir()]);
    assertIn("NOT VERIFIED", gate.stdout);
  });
});

describe("TestPreflight", () => {
  const { fx, paths, execPlan, calls, refused } = execRunnerCase();

  test("test_refusals", async () => {
    const argv = bunArgv("exec_shim.ts");
    const cases: [Record<string, unknown>, string][] = [
      [{ exec: { argv: argv.join(" "), cwd: "../app" } }, "never a shell string"],
      [{ exec: { argv: [...argv, "--k", "${SHIM_PLANTED}"], cwd: "../app" } }, "holds a ${REF}"],
      [{ exec: { argv } }, "exec.cwd is required"],
      [{ exec: { argv, cwd: "missing" } }, "is not a directory"],
      [{ exec: { argv: ["./no-such-shim"], cwd: "../app" } }, "is not an executable file"],
      [{ exec: { argv: ["no-such-command-39"], cwd: "../app" } }, "is not an executable file"],
      [{ auth: { type: "bearer", token_env: "SHIM_PLANTED" } },
        "list the credential's env var in exec.env (exec.env: " + "[SHIM_PLANTED])"],
      [{ headers: { Origin: "http://x" } }, "needs invocation.mode: http"],
      [{ identity_map: { role: "X-Role" } }, "identity_map maps to"],
      [{ health_check: { path: "/" } }, "health_check needs"],
      [{ route_from_status: new PyDict([["403", "denied"]]) }, "route_from_status needs invocation.mode: http"],
      [{ response_format: "sse", sse: { protocol: "ag-ui" } }, "response_format applies to invocation.mode: http only"],
      [{ response_body: '{"text": "x"}' }, "must mark the answer"],
      [{ request_body: "" }, "request_body is required for invocation.mode: exec"],
      [{ conversation: { style: "cookie" } }, "style: cookie needs"],
    ];
    await subTests(([, fragment]) => fragment, cases, async ([invocation, fragment]) => {
      await refused(execPlan([], { invocation }), fragment, { SHIM_PLANTED: SECRET });
    });
  });

  test("test_a_status_exec_cannot_report_skips_the_case", async () => {
    const refusedCase = makeCase("c-0001", { expect: { http: { status: 403 } } });
    const answered = makeCase("c-0002"); // expect.http.status 200
    const [rc, , proc] = await fx.invoke(execPlan([], { cases: [refusedCase, answered] }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-0001", "verdict.json");
    assertEqual(at(verdict, "verdict"), "skipped");
    assertIn("expect.http.status 403 cannot be observed", dumps(verdict));
    assertEqual(at(fx.read("cases", "c-0002", "verdict.json"), "verdict"), "pass");
    assertEqual(calls().length, 1);
  });

  test("test_a_trace_store_is_refused_with_one_message", async () => {
    const plan = execPlan();
    put(dict(plan, "adapter"), "traces", {
      source: "otlp-file", location: "x.jsonl", correlation: "traceparent-echo", convention: "gen_ai",
    });
    const payload = await refused(plan, "traces.source 'otlp-file' cannot be " + "joined in invocation.mode: exec");
    assertIn("traces.source: response", at(payload, "error"));
  });

  test("test_jaeger_is_a_store_and_refused_in_exec_mode", async () => {
    const plan = execPlan();
    put(dict(plan, "adapter"), "traces", {
      source: "jaeger", location: "http://127.0.0.1:16686", correlation: "traceparent-echo", convention: "gen_ai",
    });
    await refused(plan, "traces.source 'jaeger' cannot be joined in " + "invocation.mode: exec");
  });

  test("test_an_unknown_trace_source_is_named_not_called_a_store", async () => {
    // #181: refused by trace_branch, which names the allowed values, rather than by the exec check as if it were a
    // store.
    const plan = execPlan();
    put(dict(plan, "adapter"), "traces", { source: "otlp", correlation: "traceparent-echo", convention: "gen_ai" });
    const payload = await refused(plan, "traces.source must be one of " +
      "otlp-file | jaeger | response | view-only | " + "none (got: 'otlp')");
    assertNotIn("cannot be joined", at(payload, "error"));
  });

  test("test_cwd_is_relative_to_the_state_location_not_app_repo", async () => {
    // app.repo is `.` (the state dir) here, as the templates write it; exec.cwd still resolves against the state
    // location alone.
    mkdirSync(join(paths.appRoot, "sub"));
    renameSync(join(paths.appRoot, "exec_shim.ts"), join(paths.appRoot, "sub", "exec_shim.ts"));
    const plan = execPlan();
    put(dict(plan, "adapter", "app"), "repo", ".");
    put(dict(plan, "adapter", "invocation", "exec"), "cwd", "../app/sub");
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const responseBody = at(fx.read("cases", "c-0001", "response.json"), "body");
    // realpath: a macOS temp dir is reached through a symlink.
    assertEqual(realpathSync(at(responseBody, "cwd") as string), realpathSync(join(paths.appRoot, "sub")));
  });
});

describe("TestConversation", () => {
  const { fx, execPlan, calls } = execRunnerCase();

  test("test_client_id_keeps_one_session_id", async () => {
    const plan = execPlan([], { cases: [conversationCase()] });
    put(dict(plan, "adapter", "invocation"), "conversation", { style: "client-id" });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(verdict, "verdict"), "pass");
    assertEqual(at(verdict, "turns_sent"), 2);
    const sids = calls().map((call) => at(call, "session_id"));
    assertEqual(sids.length, 2);
    assertEqual(sids[0], sids[1]);
  });

  test("test_server_id_reads_the_session_off_stdout", async () => {
    const plan = execPlan([], {
      cases: [conversationCase()],
      invocation: {
        request_body: '{"message": "<user turn>", ' + '"conversation": "<session>"}',
        conversation: { style: "server-id", session_from: { body: "conversationId" } },
      },
    });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const all = calls();
    assertEqual(all.length, 2, "first, second = self.calls()");
    const [first, second] = all;
    assertNotIn("conversation", first);
    assertEqual(at(second, "conversation"), "conv-1");
  });

  const CLIENT_ID = { conversation: { style: "client-id" } };

  test("test_an_exit_0_error_on_a_later_turn_is_a_failed_turn", async () => {
    const plan = execPlan([...prints({ ...QUOTA, ...TOOL_CALLS }), "--raw-on", "expired"],
      { cases: [conversationCase()], tools: true, invocation: CLIENT_ID });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual([at(verdict, "verdict"), at(verdict, "failed_turn"), at(verdict, "turns_sent"), at(verdict, "repeated_5xx")],
      ["infra_error", 2, 2, null]);
    assertEqual(at(verdict, "stop_reason"), `turn 2: ${EXIT_0_ERROR} on all 2 conversation attempt(s)`);
    const response = fx.read("cases", "c-convo-01", "turns", "2", "response.json");
    assertEqual([at(response, "error"), at(response, "crashed"), at(response, "status")], [EXIT_0_ERROR, true, null]);
    assertEqual(at(response, "body", "error"), QUOTA.error);
    assertEqual(at(fx.read("cases", "c-convo-01", "turns", "1", "verdict.json"), "verdict"), "pass");
    assertEqual(calls().length, 4, "the whole conversation is restarted, never the turn alone");
    const checked = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(checked.code, 0, checked.stdout);
    const gate = await run([...cli("gate"), fx.outDir()]);
    assertIn(`infra: c-convo-01 \u2014 error: ${EXIT_0_ERROR}; app error: ${QUOTA.error}\n`, gate.stdout);
  });

  test("test_an_exit_0_error_that_a_restart_clears_is_scored", async () => {
    const plan = execPlan([...prints(QUOTA), "--raw-times", "1"], { cases: [conversationCase()], invocation: CLIENT_ID });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(fx.read("cases", "c-convo-01", "verdict.json"), "verdict"), "pass");
    assertEqual(calls().length, 3);
  });

  test("test_converse_restarts_on_an_exit_0_error", async () => {
    const adapter = dict(execPlan(prints(QUOTA), { invocation: CLIENT_ID }), "adapter");
    const session = join(fx.state, "simulations", "runs", "t1");
    mkdirSync(join(fx.state, "simulations"), { recursive: true });
    writeFileSync(join(fx.state, "adapter.json"), dumps(adapter));
    writeFileSync(join(fx.tmp, "scenario.json"), dumps(scenario()));
    const proc = await run([...cli("converse"), "start", "--scenario", join(fx.tmp, "scenario.json"), "--session", session,
      "--adapter", join(fx.state, "adapter.json")]);
    const out = loads(proc.stdout);
    assertEqual(at(out, "status"), "restart", proc.stdout + proc.stderr);
    const dir = at(out, "dir") as string;
    const transcript = loads(readFileSync(join(dir, "simulation", "transcript.json"), "utf8"));
    assertEqual(at(transcript, "reason"), `turn 1: ${EXIT_0_ERROR}`);
    assertEqual(at(transcript, "five"), null);
    const response = loads(readFileSync(join(dir, "turns", "1", "response.json"), "utf8"));
    assertEqual([at(response, "crashed"), at(response, "status"), at(response, "body", "error")], [true, null, QUOTA.error]);
    assertNotIn("QuotaError", proc.stdout);
  });
});

describe("TestPacingAndDryRun", () => {
  const { fx, execPlan, calls } = execRunnerCase();

  test("test_every_call_is_paced", async () => {
    const plan = execPlan([], {
      cases: [1, 2, 3].map((i) => makeCase(`c-000${i}`)),
      invocation: { rate_limit: { min_interval_s: 0.4 } },
    });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const times = calls().map((call) => toNumber(at(call, "_t") as number));
    assertEqual(times.length, 3);
    for (let i = 0; i + 1 < times.length; i++) {
      assertGreaterEqual((times[i + 1] as number) - (times[i] as number), 0.4);
    }
  });

  test("test_a_dry_run_starts_nothing_and_counts_calls", async () => {
    const plan = execPlan([], {
      cases: [makeCase("c-0001"), conversationCase()],
      invocation: { conversation: { style: "client-id" } },
    });
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(calls(), []);
    assertEqual(at(payload, "invocation", "mode"), "exec");
    assertTrue((at(payload, "invocation", "url") as string).startsWith("exec:"));
    assertEqual(at(payload, "app_calls_planned"), 3);
    assertEqual(at(payload, "app_calls_max"), 6);
  });

  test("test_a_dry_run_still_resolves_the_command", async () => {
    const plan = execPlan();
    put(dict(plan, "adapter", "invocation", "exec"), "argv", ["no-such-cmd-39"]);
    const [rc, payload] = await fx.invoke(plan, { extraArgv: ["--dry-run"] });
    assertEqual(rc, 3);
    assertIn("is not an executable file", at(payload, "error"));
  });
});

describe("TestProbe", () => {
  const { fx, paths, execPlan, calls } = execRunnerCase();

  const probe = async (plan: PyDict<unknown>, env: Record<string, string> = {}) => {
    // In the state location, as discover writes it: exec.cwd is relative to this file's directory.
    const path = join(fx.state, "adapter.json");
    writeFileSync(path, dumps(at(plan, "adapter")));
    const proc = await run([...cli(RUNNER), "--probe", "--adapter", path, "--message", "hi"], { env });
    return [proc.code, loads(proc.stdout), proc] as const;
  };

  test("test_one_call_answer_tool_calls_and_scrubbed_env", async () => {
    const plan = execPlan(["--tools", "--misbehave", "leak"], { tools: true, env: ["SHIM_PLANTED"] });
    const [rc, report, proc] = await probe(plan, { SHIM_PLANTED: SECRET });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertTrue(at(report, "ok"), dumps(report));
    assertEqual(at(report, "response", "answer"), "ok: hi (token ${SHIM_PLANTED})");
    assertEqual(at(report, "response", "tool_calls", 0, "name"), "list_invoices");
    assertIn("SHIM_PLANTED", at(report, "env_vars"));
    assertEqual(at(report, "request", "method"), "EXEC");
    // Where the command ran, resolved, so a wrong cwd is obvious.
    assertEqual(realpathSync(at(report, "request", "cwd") as string), realpathSync(paths.appRoot));
    assertNotIn(SECRET, proc.stdout + proc.stderr);
    assertEqual(calls().length, 1);
    assertFalse(existsSync(join(fx.state, "reports", "probe")));
  });

  test("test_a_short_plain_setting_is_not_scrubbed", async () => {
    // exec.env carries settings too: a "1" scrubbed at any length would rewrite the report's own keys and numbers.
    const plan = execPlan(["--misbehave", "exit"], { env: ["DEBUG"] });
    const [rc, report, proc] = await probe(plan, { DEBUG: "3" });
    assertEqual(rc, 3, proc.stdout);
    assertIn("ok", report);
    assertIn("exited 3", at(report, "error"));
    assertIn("DEBUG", at(report, "env_vars"));
  });

  test("test_a_failing_command_is_a_named_problem", async () => {
    const [rc, report] = await probe(execPlan(["--misbehave", "exit"]));
    assertEqual(rc, 3);
    assertFalse(at(report, "ok"));
    assertIn("exited 3", at(report, "error"));
  });

  test("test_an_exit_0_error_is_a_named_problem_and_the_reply_is_shown", async () => {
    const [rc, report] = await probe(execPlan(prints({ ...QUOTA, ...TOOL_CALLS }), { tools: true }));
    assertEqual(rc, 3);
    assertEqual(at(report, "problems"), [`no usable response: ${EXIT_0_ERROR} (the reply is in response.body_preview)`]);
    assertIn(QUOTA.error, at(report, "response", "body_preview"));
    assertEqual(calls().length, 1, "a probe never retries");
  });

  test("test_an_exit_0_error_on_the_history_checks_second_turn", async () => {
    const plan = execPlan([...prints(QUOTA), "--raw-on", "ok: hi"], { invocation: {
      request_body: '{"message": "<user turn>", "messages": "<history>"}',
      conversation: { style: "none", history: { user: '{"role": "user", "content": "<text>"}',
        assistant: '{"role": "assistant", "content": "<text>"}', tools: "text-only" } },
    } });
    const [rc, report] = await probe(plan);
    assertEqual(rc, 3, dumps(report));
    assertEqual(at(report, "problems"), [`history check: turn 2, carrying turn 1's reply, got no usable response: ${EXIT_0_ERROR}`]);
  });
});

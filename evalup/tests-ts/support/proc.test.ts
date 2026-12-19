// support/proc.ts: the argv builders, run/start/runSync as subprocess gave them, and the property the module exists
// for: a child started with `run` reaches an app in this process.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpApp } from "./http.ts";
import { BUN, SCRIPTS, TimeoutExpired, bunArgv, cli, decodeText, reapAll, run, start, useCleanups } from "./proc.ts";

/** argv for a Bun one-liner. */
const js = (code: string): string[] => [BUN, "-e", code];

describe("cli and bunArgv", () => {
  test("the .py and .ts spellings and the bare name are one CLI", () => {
    const want = bunArgv(join(SCRIPTS, "run_cases.ts"));
    expect(cli("run_cases")).toEqual(want);
    expect(cli("run_cases.py")).toEqual(want);
    expect(cli("run_cases.ts")).toEqual(want);
    expect(cli(join(SCRIPTS, "run_cases.py"))).toEqual(want);
  });

  test("the pinned flags come before the script", () => {
    const argv = bunArgv("/x/y.ts");
    expect(argv[0]).toBe(BUN);
    expect(argv.slice(1, 3)).toEqual(["--no-install", "--no-env-file"]);
    expect(argv[3]).toStartWith("--config=");
    expect(argv[4]).toStartWith("--tsconfig-override=");
    expect(argv[5]).toBe("/x/y.ts");
  });

  test("a CLI answers --help through cli()", async () => {
    const p = await run([...cli("gate"), "--help"]);
    expect(p.code).toBe(0);
    expect(p.stdout).toContain("usage:");
  });
});

describe("run", () => {
  test("code, stdout and stderr", async () => {
    const p = await run(js("process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"));
    expect(p).toMatchObject({ code: 3, stdout: "out", stderr: "err" });
  });

  test("universal newlines in the text, the bytes untouched", async () => {
    const p = await run(js(String.raw`process.stdout.write("a\r\nb\rc\n")`));
    expect(p.stdout).toBe("a\nb\nc\n");
    expect([...p.stdoutBytes]).toEqual([...Buffer.from("a\r\nb\rc\n")]);
  });

  test("output that is not UTF-8 throws, as text=True raised UnicodeDecodeError", async () => {
    let err: unknown;
    try {
      await run(js("process.stdout.write(Buffer.from([0x61, 0xff]))"));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError);
    expect(() => decodeText(new Uint8Array([0xc3]))).toThrow();
    expect(decodeText(Buffer.from("\u00e9\r\n"))).toBe("\u00e9\n");
  });

  test("env lays over the environment; null deletes; cleanEnv starts empty", async () => {
    process.env.EVALUP_PROC_TEST = "inherited";
    try {
      const show = js("process.stdout.write(JSON.stringify([process.env.EVALUP_PROC_TEST ?? null, process.env.EXTRA ?? null]))");
      expect((await run(show)).stdout).toBe('["inherited",null]');
      expect((await run(show, { env: { EXTRA: "x" } })).stdout).toBe('["inherited","x"]');
      expect((await run(show, { env: { EVALUP_PROC_TEST: null } })).stdout).toBe("[null,null]");
      const keys = await run(js("process.stdout.write(Object.keys(process.env).filter(k => k === 'EVALUP_PROC_TEST' || k === 'ONLY').join(','))"),
        { cleanEnv: true, env: { ONLY: "1" } });
      expect(keys.stdout).toBe("ONLY");
    } finally {
      delete process.env.EVALUP_PROC_TEST;
    }
  });

  test("cwd and input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evalup-proc-"));
    try {
      const p = await run(js("process.stdout.write(process.cwd() + '|' + require('fs').readFileSync(0, 'utf8'))"),
        { cwd: dir, input: "piped" });
      expect(p.stdout).toBe(`${realpathSync(dir)}|piped`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("without input, stdin is at its end at once", async () => {
    const p = await run(js("process.stdout.write(String(require('fs').readFileSync(0).length))"));
    expect(p.stdout).toBe("0");
  });

  test("timeoutS kills the child and rejects with TimeoutExpired", async () => {
    const t0 = Date.now();
    let err: unknown;
    try {
      await run(js("setTimeout(() => {}, 30000)"), { timeoutS: 0.3 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TimeoutExpired);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  test("a signal is a negative return code, as Popen.returncode", async () => {
    const p = await run(js("process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)"));
    expect(p.code).toBe(-15);
  });

  test("a child reaches an app served by this process (what spawnSync cannot do)", async () => {
    const app = await new HttpApp(() => ({ status: 200, headers: [["Content-Length", "2"]], body: "hi" })).start();
    try {
      const p = await run(js(`fetch(${JSON.stringify(app.baseUrl)}).then(r => r.text()).then(t => process.stdout.write(t))`),
        { timeoutS: 10 });
      expect(p.stdout).toBe("hi");
    } finally {
      await app.close();
    }
  });
});

describe("start", () => {
  test("readline, poll, wait and the rest through communicate", async () => {
    const child = start(js(String.raw`process.stdout.write("one\r\ntwo\n"); setTimeout(() => { process.stdout.write("three\n"); process.stderr.write("e"); process.exit(4) }, 200)`));
    expect(child.pid).toBeGreaterThan(0);
    expect(await child.readline()).toBe("one\n");
    expect(child.poll()).toBeNull();
    expect(await child.readline("stdout", 5)).toBe("two\n");
    const rest = await child.communicate(10);
    expect(rest).toMatchObject({ code: 4, stdout: "three\n", stderr: "e" });
    expect(child.poll()).toBe(4);
    expect(await child.readline()).toBe("");
  });

  test("communicate's timeout covers the pipes: a grandchild holding them open does not outlast it", async () => {
    // Sol's review of #255: the deadline stopped when the direct child exited, and a 0.5 s timeout returned after
    // the grandchild's 2 s. The shell prints its grandchild's pid, exits at once, and leaves it holding both pipes.
    const child = start(["/bin/sh", "-c", "sleep 5 & echo $!"]);
    const grandchild = Number((await child.readline("stdout", 5)).trim());
    try {
      const started = performance.now();
      let caught: unknown;
      try {
        await child.communicate(0.5);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TimeoutExpired);
      expect(performance.now() - started).toBeLessThan(4000); // the grandchild sleeps 5 s
    } finally {
      try {
        process.kill(grandchild, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  test("a last line without a newline, then the end", async () => {
    const child = start(js("process.stdout.write('tail')"));
    expect(await child.readline()).toBe("tail");
    expect(await child.readline()).toBe("");
  });

  test("wait's timeout leaves the child running; terminate ends it with -15", async () => {
    const child = start(js("setTimeout(() => {}, 30000)"));
    let err: unknown;
    try {
      await child.wait(0.2);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TimeoutExpired);
    expect(child.poll()).toBeNull();
    child.terminate();
    expect(await child.wait(10)).toBe(-15);
    child.terminate(); // a signal to a child that has gone does nothing
  });

  test("readline's timeout", async () => {
    const child = start(js("setTimeout(() => {}, 30000)"));
    let err: unknown;
    try {
      await child.readline("stdout", 0.2);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TimeoutExpired);
    child.kill();
    expect(await child.wait()).toBe(-9);
  });

  test("reapAll kills what is still running", async () => {
    const child = start(js("setTimeout(() => {}, 30000)"));
    await reapAll();
    expect(child.poll()).toBe(-9);
  });
});

describe("useCleanups", () => {
  const order: string[] = [];
  const cleanups = useCleanups();
  let child: ReturnType<typeof start> | null = null;

  test("registers clean-ups and a child", () => {
    cleanups.add(() => order.push("first added"));
    cleanups.add(() => order.push("last added"));
    child = start(js("setTimeout(() => {}, 30000)"));
  });

  test("ran them last-added first, and reaped the child", () => {
    expect(order).toEqual(["last added", "first added"]);
    expect(child?.poll()).toBe(-9);
  });
});

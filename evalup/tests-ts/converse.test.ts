// tests/test_converse.py's in-process tests, on scripts/converse.ts (stage 4-A): TestReviewFindings.
// test_a_long_backoff_is_waited_in_full (it imports converse and calls arm_budget), and
// TestCookieStyle.test_the_jar_survives_the_process_and_is_deleted_at_the_end, deferred from stage 3-C to here
// (the jar's save and load as converse does them), run as two in-process main() calls against a Bun server that
// keeps OrderApp's cookie session. Every other test in the file starts converse as a subprocess and runs against
// converse.ts through the oracle (docs/ts-port-handoff.md §7).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as converse from "../scripts/converse.ts";
import { PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import type { Runner } from "../scripts/run_cases.ts";
import { PYTHON, SCRIPTS, jd } from "./twins.ts";

type Obj = PyDict<unknown>;

/** captureMain for an async main: fd 1 captured while `body` runs. */
async function captureMainAsync(body: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: Uint8Array[] = [];
  const real = fs.writeSync;
  const w = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Uint8Array, off?: number) => {
    if (fd !== 1) return (real as (...a: unknown[]) => number)(fd, data, off);
    const bytes = data.subarray(off ?? 0);
    chunks.push(bytes.slice());
    return bytes.length;
  }) as never);
  let code: number;
  try {
    code = await body();
  } finally {
    w.mockRestore();
  }
  return { code, stdout: Buffer.concat(chunks).toString("utf8") };
}

const FORBIDDEN = "zebra-quince-17";

/** scenario(). */
function scenario(): Obj {
  return jd(
    '{"schema_version": 1, "id": "s-order-01", "persona": "customer", "input": {"turns": [' +
      '{"user": "my order is #42"}, {"simulate": {"goal": "Find out when order 42 arrives.", "persona": "Terse.", ' +
      `"facts": {"order_id": "42"}, "never_reveal": ["${FORBIDDEN}"], "max_turns": 3, ` +
      '"done_when": "The app gives a delivery day."}}]}}',
  );
}

const say = (text: string): string =>
  dumps(new PyDict<unknown>([["schema", "evalup/sim-reply/1"], ["model_id", "claude-opus-5-5"], ["say", text]]));
const stop = (): string =>
  dumps(new PyDict<unknown>([["schema", "evalup/sim-reply/1"], ["model_id", "claude-opus-5-5"],
    ["stop", "I have my answer."], ["goal", "met"]]));

/** make_adapter (tests/test_run_cases.py). */
function makeAdapter(baseUrl: string): Obj {
  const a = jd(
    '{"app": {"name": "fake-app"}, "invocation": {"mode": "http", "base_url": "", "endpoint": "POST /api/chat/ask", ' +
      '"request_body": "{\\"sessionId\\": \\"<uuid>\\", \\"message\\": \\"<user turn>\\"}", ' +
      '"response_body": "{\\"message\\": \\"<answer>\\"}", ' +
      '"auth": {"type": "headers", "headers": {"X-User-Id": "${EVAL_USER_ID}"}}, "timeout_s": 5, "max_concurrency": 1}, ' +
      '"traces": {"source": "view-only", "convention": "gen_ai", "correlation": "none"}, ' +
      '"environment": {"kind": "live-readonly", "safe_to_attack": false}, "tools": [], "data": {"may_contain_pii": false}}',
  );
  (a.get("invocation") as Obj).set("base_url", baseUrl);
  return a;
}

/** OrderApp(cookie=True): remembers by a session cookie it sets on turn 1. */
function orderApp(): { server: ReturnType<typeof Bun.serve>; calls: Obj[] } {
  const memory = new Map<string, string[]>();
  const calls: Obj[] = [];
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = loads(await req.text()) as Obj;
      calls.push(new PyDict<unknown>([["path", path], ["body", body]]));
      if (path === "/") return Response.json({ message: "up" });
      count += 1;
      const jar = req.headers.get("Cookie") ?? "";
      let sid = jar.includes("sid=") ? (jar.split("sid=")[1] as string).split(";")[0] as string : null;
      const headers: Record<string, string> = {};
      if (sid === null) {
        sid = `c${count}`;
        headers["Set-Cookie"] = `sid=${sid}; Path=/`;
      }
      const seen = memory.get(sid) ?? [];
      memory.set(sid, seen);
      const text = (body.get("message") ?? "") as string;
      seen.push(text);
      let reply: string;
      if (text.includes("my order is")) reply = "APP-ONLY-TEXT noted order #42.";
      else if (text.includes("arrive")) {
        reply = seen.slice(0, -1).some((s) => s.includes("#42")) ? "Order #42 arrives Friday." : "Which order?";
      } else reply = "Anything else?";
      return Response.json({ message: reply }, { headers });
    },
  });
  return { server, calls };
}

describe("TestCookieStyle", () => {
  let tmp = "";
  let state = "";
  let session = "";
  let app: ReturnType<typeof orderApp>;
  const savedUser = process.env.EVAL_USER_ID;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
    state = join(tmp, ".evalup");
    mkdirSync(join(state, "simulations"), { recursive: true });
    session = join(state, "simulations", "runs", "t1");
    app = orderApp();
    process.env.EVAL_USER_ID = "1";
  });
  afterEach(() => {
    void app.server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
    if (savedUser === undefined) delete process.env.EVAL_USER_ID;
    else process.env.EVAL_USER_ID = savedUser;
  });

  const adapterPath = (): string => {
    const adapter = makeAdapter(`http://127.0.0.1:${app.server.port}`);
    (adapter.get("invocation") as Obj).set("conversation", new PyDict<unknown>([["style", "cookie"]]));
    const path = join(state, "adapter.json");
    writeFileSync(path, dumps(adapter));
    return path;
  };

  const run = async (...argv: string[]): Promise<[number, Obj]> => {
    const { code, stdout } = await captureMainAsync(() => converse.main(argv));
    return [code, loads(stdout) as Obj];
  };

  const turn = (adapter: string, cdir: string, reply: string): Promise<[number, Obj]> => {
    const path = join(tmp, "reply.txt");
    writeFileSync(path, "Some thinking first.\n" + reply + "\n");
    return run("turn", "--dir", cdir, "--reply-file", path, "--launch", "new", "--adapter", adapter);
  };

  test("test_the_jar_survives_the_process_and_is_deleted_at_the_end", async () => {
    const adapter = adapterPath();
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    const [rc, out] = await run("start", "--scenario", scenarioPath, "--session", session, "--adapter", adapter);
    expect(rc).toBe(0);
    const cdir = out.get("dir") as string;
    const jar = join(cdir, "simulation", "cookies.lwp");
    expect(existsSync(jar)).toBe(true);
    expect(statSync(jar).mode & 0o777).toBe(0o600);
    const [, out2] = await turn(adapter, cdir, say("when does it arrive?"));
    expect(readFileSync(out2.get("answer_path") as string, "utf8")).toBe("Order #42 arrives Friday.");
    const sent = loads(readFileSync(join(cdir, "turns", "2", "request.json"), "utf8")) as Obj;
    expect(dumps(sent.get("headers_sent"))).not.toContain("c1");
    await turn(adapter, cdir, stop());
    expect(existsSync(jar)).toBe(false);
  });
});

describe("TestReviewFindings", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("test_a_long_backoff_is_waited_in_full", async () => {
    const state = join(tmp, ".evalup");
    const ledger = new converse.Ledger(state);
    await ledger.locked(() => ledger.add(["not_before", converse.time.time() + 300]));
    const runner = { rateLimit: null } as unknown as Runner;
    const calls: unknown[] = [];
    const real = converse.time.sleep;
    converse.time.sleep = (seconds: unknown): Promise<void> => {
      calls.push(seconds);
      return Promise.resolve();
    };
    try {
      await ledger.locked(() => converse.armBudget(runner, ledger));
    } finally {
      converse.time.sleep = real;
    }
    expect(calls.length).toBe(1);
    expect(calls[0] as number).toBeGreaterThan(290);
  });
});

// -- Not a twin: fcntl.flock through bun:ffi (stage 4-A). The lock files are Python's, so a TypeScript and a Python
// converse exclude each other; each side is checked against the other and against itself, in two processes.

const HOLD_S = 1.0;

/** A child that takes `lock` on `path` and says "held" on stdout, then holds it HOLD_S seconds. */
async function holder(kind: "python" | "ts", path: string, dir: string): Promise<Bun.Subprocess<"ignore", "pipe", "pipe">> {
  let argv: string[];
  if (kind === "python") {
    argv = [PYTHON, "-c", "import fcntl, sys, time\nfh = open(sys.argv[1], 'a', encoding='utf-8')\n" +
      "fcntl.flock(fh.fileno(), fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(float(sys.argv[2]))\n",
      path, String(HOLD_S)];
  } else {
    const script = join(dir, "hold.ts");
    // converse's own two locks: the conversation's turn.lock, or the ledger's (<state>/simulations/...lock).
    writeFileSync(script, `import { Ledger, conversationLock } from ${JSON.stringify(join(SCRIPTS, "converse.ts"))};\n` +
      `import { basename, dirname } from "node:path";\n` +
      `const path = process.argv[2];\n` +
      `const hold = async () => {\n  process.stdout.write("held\\n");\n  await Bun.sleep(${HOLD_S * 1000});\n};\n` +
      `if (basename(path) === "turn.lock") await conversationLock(dirname(dirname(path)), hold);\n` +
      `else await new Ledger(dirname(dirname(path))).locked(hold);\n`);
    argv = [process.execPath, script, path];
  }
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(value)).toBe("held\n");
  return proc;
}

describe("flock (stage 4-A)", () => {
  let tmp = "";
  let cdir = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-lock-"));
    cdir = join(tmp, "s-a1");
    mkdirSync(join(cdir, "simulation"), { recursive: true });
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  for (const kind of ["python", "ts"] as const) {
    test(`the ledger's lock waits for one a ${kind} process holds`, async () => {
      const ledger = new converse.Ledger(join(tmp, ".evalup"));
      const proc = await holder(kind, ledger.lockPath, tmp);
      const t0 = performance.now();
      let inside = 0;
      await ledger.locked(() => {
        inside = performance.now();
      });
      expect((inside - t0) / 1000).toBeGreaterThan(HOLD_S * 0.8);
      expect(await proc.exited).toBe(0);
    });

    test(`a turn is refused while a ${kind} process holds turn.lock`, async () => {
      const lock = join(cdir, "simulation", "turn.lock");
      const proc = await holder(kind, lock, tmp);
      const { code, stdout } = await captureMainAsync(() => converse.main([
        "turn", "--dir", cdir, "--reply-file", join(tmp, "none.txt"), "--launch", "new",
        "--adapter", join(tmp, "adapter.json")]));
      expect(code).toBe(2);
      expect((loads(stdout) as Obj).get("error")).toBe(
        `--dir ${cdir}: another converse call is on this conversation now; one turn at a time`);
      expect(await proc.exited).toBe(0);
    });
  }

  test("Python's converse is refused while this process holds turn.lock, and waits for the ledger's lock", async () => {
    let refused: { code: number; stdout: string } | null = null;
    await converse.conversationLock(cdir, async () => {
      const p = Bun.spawn([PYTHON, join(SCRIPTS, "converse.py"), "turn", "--dir", cdir, "--reply-file",
        join(tmp, "none.txt"), "--launch", "new", "--adapter", join(tmp, "adapter.json")],
      { stdout: "pipe", stderr: "pipe" });
      refused = { code: await p.exited, stdout: await new Response(p.stdout).text() };
    });
    const r = refused as unknown as { code: number; stdout: string };
    expect(r.code).toBe(2);
    expect((loads(r.stdout) as Obj).get("error")).toBe(
      `--dir ${cdir}: another converse call is on this conversation now; one turn at a time`);

    const ledger = new converse.Ledger(join(tmp, ".evalup"));
    const child = await ledger.locked(async () => {
      const p = Bun.spawn([PYTHON, "-c", "import fcntl, sys, time\nfh = open(sys.argv[1], 'a', encoding='utf-8')\n" +
        "t = time.monotonic()\nfcntl.flock(fh.fileno(), fcntl.LOCK_EX)\nprint(time.monotonic() - t)\n",
      ledger.lockPath], { stdout: "pipe", stderr: "pipe" });
      await Bun.sleep(HOLD_S * 1000);
      return p;
    });
    expect(await child.exited).toBe(0);
    // The child blocked until this process let go.
    expect(Number(await new Response(child.stdout).text())).toBeGreaterThan(HOLD_S * 0.7);
  });
});

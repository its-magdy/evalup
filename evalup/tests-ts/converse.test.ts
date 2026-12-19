// tests/test_converse.py's in-process tests, on scripts/converse.ts (stage 4-A): TestReviewFindings.
// test_a_long_backoff_is_waited_in_full (it imports converse and calls arm_budget), and
// TestCookieStyle.test_the_jar_survives_the_process_and_is_deleted_at_the_end, deferred from stage 3-C to here
// (the jar's save and load as converse does them), run as two in-process main() calls against a Bun server that
// keeps OrderApp's cookie session. Every other test in the file starts converse as a subprocess; they moved to
// converse_b.test.ts in stage 6 (lane 4), which serves a fake app and so may not sit beside this file's spawnSync.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";

import * as converse from "../scripts/converse.ts";
import { PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import type { Runner } from "../scripts/run_cases.ts";
import { PYTHON, SCRIPTS, jd } from "./twins.ts";
import { scriptArgv } from "../scripts/_common.ts";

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

// Not a twin: main's `except Exception` over the cookie jar's load (stage 4-A). LoadError is an OSError subclass
// (in _cookiejar.ts too since stage 5-A); it is not caught before main, which words it by its Python class.
// The expected texts are CPython 3.11's for the same files (.handoff/statecmp-4-A.py).
describe("LoadError and OSError from the jar (stage 4-A)", () => {
  let tmp = "";
  let app: ReturnType<typeof orderApp>;
  const savedUser = process.env.EVAL_USER_ID;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
    mkdirSync(join(tmp, ".evalup", "simulations"), { recursive: true });
    app = orderApp();
    process.env.EVAL_USER_ID = "1";
  });
  afterEach(() => {
    void app.server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
    if (savedUser === undefined) delete process.env.EVAL_USER_ID;
    else process.env.EVAL_USER_ID = savedUser;
  });

  /** A cookie conversation started, its jar then replaced by `spoil`, and the next turn's output. */
  const spoiled = async (spoil: (jar: string) => void): Promise<[number, string, string]> => {
    const adapter = makeAdapter(`http://127.0.0.1:${app.server.port}`);
    (adapter.get("invocation") as Obj).set("conversation", new PyDict<unknown>([["style", "cookie"]]));
    const adapterPath = join(tmp, ".evalup", "adapter.json");
    writeFileSync(adapterPath, dumps(adapter));
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    const started = await captureMainAsync(() => converse.main(["start", "--scenario", scenarioPath, "--session",
      join(tmp, ".evalup", "simulations", "runs", "t1"), "--adapter", adapterPath]));
    expect(started.code).toBe(0);
    const cdir = (loads(started.stdout) as Obj).get("dir") as string;
    const jar = join(cdir, "simulation", "cookies.lwp");
    spoil(jar);
    const reply = join(tmp, "reply.txt");
    writeFileSync(reply, say("when does it arrive?") + "\n");
    const { code, stdout } = await captureMainAsync(() => converse.main(["turn", "--dir", cdir, "--reply-file", reply,
      "--launch", "new", "--adapter", adapterPath]));
    return [code, (loads(stdout) as Obj).get("error") as string, jar];
  };

  test("a jar that is not an LWP file is LoadError", async () => {
    const [code, error, jar] = await spoiled((p) => writeFileSync(p, "nothing\n"));
    expect(code).toBe(1);
    expect(error).toBe(`internal error: LoadError: '${jar}' does not look like a Set-Cookie3 (LWP) format file`);
  });

  test("a line with no domain is LoadError", async () => {
    const [code, error, jar] = await spoiled((p) =>
      writeFileSync(p, '#LWP-Cookies-2.0\nSet-Cookie3: a=b; path="/"; version=0\n'));
    expect(code).toBe(1);
    expect(error).toBe(`internal error: LoadError: invalid Set-Cookie3 format file '${jar}': ` +
      "'a=b; path=\"/\"; version=0'");
  });

  test("a jar that is a directory is IsADirectoryError", async () => {
    const [code, error, jar] = await spoiled((p) => {
      rmSync(p);
      mkdirSync(p);
    });
    expect(code).toBe(1);
    expect(error).toBe(`internal error: IsADirectoryError: [Errno 21] Is a directory: '${jar}'`);
  });

  // root reads a file whatever its mode (CI containers), as Python's root does.
  test.skipIf(process.getuid?.() === 0)("an unreadable jar is PermissionError", async () => {
    let path = "";
    const [code, error, jar] = await spoiled((p) => {
      path = p;
      fs.chmodSync(p, 0);
    });
    fs.chmodSync(path, 0o600);
    expect(code).toBe(1);
    expect(error).toBe(`internal error: PermissionError: [Errno 13] Permission denied: '${jar}'`);
  });
});

// Not a twin: private_files() (stage 4-A): umask 0o077 while the body runs, the caller's umask back after it.
describe("private files (stage 4-A)", () => {
  test("files made inside are 0600 from the start, and the umask is restored", () => {
    const tmp = mkdtempSync(join(tmpdir(), "converse-"));
    const old = process.umask(0);
    try {
      const made = join(tmp, "made");
      converse.privateFiles(() => fs.closeSync(fs.openSync(made, "w")));
      expect(statSync(made).mode & 0o777).toBe(0o600);
      expect(process.umask(0)).toBe(0);
      const outside = join(tmp, "outside");
      fs.closeSync(fs.openSync(outside, "w"));
      expect(statSync(outside).mode & 0o777).toBe(0o666);
      expect(() => converse.privateFiles(() => {
        throw new Error("boom");
      })).toThrow("boom");
      expect(process.umask(0)).toBe(0);
      const state = join(tmp, "state.json");
      converse.writePrivate(state, new PyDict<unknown>([["session_id", "x"]]));
      expect(statSync(state).mode & 0o777).toBe(0o600);
      expect(readFileSync(state, "utf8")).toBe('{\n  "session_id": "x"\n}\n');
    } finally {
      process.umask(old);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Not a twin: function mode (stage 4-A, review F1). converse.py ran pre-flight and each send under
// contextlib.redirect_stdout(sys.stderr), and its send_turn reached body_key only after response.json was written, so
// the app's own __repr__ never ran for a 403 or a 5xx body. The expected outputs are CPython 3.11's (statecmp-4-A.py,
// "function mode: a 5xx keyed as Python keys it").
describe("function mode's prints (stage 4-A)", () => {
  const APP = "import atexit\nprint('IMPORT-PRINT')\natexit.register(lambda: print('ATEXIT-PRINT'))\n" +
    "class O:\n    def __repr__(self):\n        print('REPR-PRINT')\n        return 'O()'\n" +
    "def handle(request):\n    print('CALL-PRINT')\n    t = request['messages'][-1]['content']\n" +
    "    if '503' in t:\n        return {'status': 503, 'text': 'busy', 'extra': {1: 'a', 'b': (2, 3)}}\n" +
    "    if '403' in t:\n        return {'status': 403, 'text': 'no', 'o': O()}\n" +
    "    return 'ok ' + t\n";
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-fn-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const cli = (...argv: string[]): { code: number; stdout: string; stderr: string } => {
    const p = Bun.spawnSync([...scriptArgv(join(SCRIPTS, "converse.ts")), ...argv], { stdout: "pipe", stderr: "pipe", cwd: tmp,
      env: { ...process.env, EVALUP_PYTHON: PYTHON, EVAL_USER_ID: "1" } });
    return { code: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  };

  test("the app prints to stderr, its __repr__ is never called, its atexit prints after the JSON", () => {
    const state = join(tmp, ".evalup");
    mkdirSync(join(state, "simulations"), { recursive: true });
    mkdirSync(join(tmp, "app"));
    writeFileSync(join(tmp, "app", "fn5.py"), APP);
    const adapter = makeAdapter("http://127.0.0.1:9");
    const inv = adapter.get("invocation") as Obj;
    inv.set("mode", "function");
    inv.set("entrypoint", "fn5:handle");
    inv.set("request_body", '{"messages": "<history>"}');
    inv.set("conversation", jd('{"style": "none", "history": {"preset": "openai"}}'));
    adapter.set("app", jd(`{"name": "fake", "repo": ${JSON.stringify(join(tmp, "app"))}}`));
    const adapterPath = join(state, "adapter.json");
    writeFileSync(adapterPath, dumps(adapter));
    const session = join(state, "simulations", "runs", "t1");
    const reply = join(tmp, "r.txt");
    const turnIn = (sid: string, word: string): { code: number; stdout: string; stderr: string } => {
      const scen = scenario();
      scen.set("id", sid);
      writeFileSync(join(tmp, `${sid}.json`), dumps(scen));
      const started = cli("start", "--adapter", adapterPath, "--scenario", join(tmp, `${sid}.json`), "--session", session);
      expect(started.code).toBe(0);
      expect(started.stderr).toBe("IMPORT-PRINT\nCALL-PRINT\n");
      expect(started.stdout.endsWith("}\nATEXIT-PRINT\n")).toBe(true);
      writeFileSync(reply, say(`now ${word}`) + "\n");
      return cli("turn", "--adapter", adapterPath, "--dir", join(session, `${sid}-a1`), "--reply-file", reply,
        "--launch", "new");
    };
    const five = turnIn("s-five", "503");
    expect(five.code).toBe(4);
    expect(five.stderr).toBe("IMPORT-PRINT\nCALL-PRINT\n");
    const t = loads(readFileSync(join(session, "s-five-a1", "simulation", "transcript.json"), "utf8")) as Obj;
    // body_key fell back to repr(body) (sort_keys cannot order 1 and 'b'), as Python's did.
    expect(dumps(t.get("five"))).toBe(
      '[503, "' + new Bun.CryptoHasher("sha256").update(
        "{'status': 503, 'text': 'busy', 'extra': {1: 'a', 'b': (2, 3)}}").digest("hex") + '", 2]');
    const guard = turnIn("s-guard", "403");
    expect(guard.code).toBe(1);
    expect(guard.stderr).toBe("IMPORT-PRINT\nCALL-PRINT\n");
    expect(guard.stdout).toBe('{\n  "error": "internal error: TypeError: Object of type O is not JSON serializable"\n}\n' +
      "ATEXIT-PRINT\n");
  });
});

// Not a twin: stdout whose reader is gone (stage 4-A, review F2). Python's print waits in sys.stdout's buffer and
// the interpreter's end fails to flush it: "Exception ignored" and status 120, for a small output and for one big
// enough to be written (and fail) mid-run. Printed by CPython 3.11 for the same calls.
describe("a stdout whose reader is gone (stage 4-A)", () => {
  const IGNORED = "Exception ignored in: <_io.TextIOWrapper name='<stdout>' mode='w' encoding='utf-8'>\n" +
    "BrokenPipeError: [Errno 32] Broken pipe\n";
  /** argv run with fd 1 a pipe whose read end is closed (Python makes the pipe; Bun cannot). */
  const brokenPipe = (...argv: string[]): { code: number; stderr: string } => {
    const p = Bun.spawnSync([PYTHON, "-c", "import os, subprocess, sys\nr, w = os.pipe()\nos.close(r)\n" +
      "p = subprocess.run(sys.argv[1:], stdout=w, stderr=subprocess.PIPE)\nprint(p.returncode)\n" +
      "sys.stdout.write(p.stderr.decode())\n", ...scriptArgv(join(SCRIPTS, "converse.ts")), ...argv],
    { stdout: "pipe", stderr: "pipe" });
    const [code, ...rest] = p.stdout.toString().split("\n");
    return { code: Number(code), stderr: rest.join("\n") };
  };

  test("a small output and a big one both end in 120", () => {
    const tmp = mkdtempSync(join(tmpdir(), "converse-pipe-"));
    try {
      expect(brokenPipe("status", "--session", join(tmp, "none"))).toEqual({ code: 120, stderr: IGNORED });
      expect(brokenPipe("status", "--dir", join(tmp, "none"))).toEqual({ code: 120, stderr: IGNORED });
      const session = join(tmp, "sess");
      for (let i = 0; i < 150; i++) {
        const dir = join(session, `s${String(i).padStart(3, "0")}-a1`, "simulation");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "transcript.json"), dumps(jd(
          '{"scenario_id": "s", "attempt": 1, "status": "stopped", "simulator": {"model_id": "claude-opus-5-5"}, ' +
          '"turns": [], "replies": [{"launch": "new", "sim_tokens": 5}], "sim_tokens": 5}')));
      }
      expect(brokenPipe("status", "--session", session)).toEqual({ code: 120, stderr: IGNORED });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Not a twin (stage 4-F): a function-mode app's KeyboardInterrupt on the opening turn while stdout's reader is gone.
// Python's one process prints the traceback, fails to flush stdout ("Exception ignored", Py_FinalizeEx's 120) and
// dies by SIGINT (exit_sigint); the worker's own 120 used to be taken for converse's status first.
describe("a KeyboardInterrupt with stdout's reader gone (stage 4-F)", () => {
  const PY311 = Bun.spawnSync([PYTHON, "-c", "import sys; print(sys.version_info[:2] == (3, 11))"], { stdout: "pipe" })
    .stdout.toString().trim() === "True";
  const IGNORED = "Exception ignored in: <_io.TextIOWrapper name='<stdout>' mode='w' encoding='utf-8'>\n" +
    "BrokenPipeError: [Errno 32] Broken pipe\n";
  const brokenPipe = (cwd: string, argv: string[]): { code: number; stderr: string } => {
    const p = Bun.spawnSync([PYTHON, "-c", "import os, subprocess, sys\nr, w = os.pipe()\nos.close(r)\n" +
      "p = subprocess.run(sys.argv[1:], stdout=w, stderr=subprocess.PIPE)\nprint(p.returncode)\n" +
      "sys.stdout.write(p.stderr.decode())\n", ...argv],
    { stdout: "pipe", stderr: "pipe", cwd, env: { ...process.env, EVALUP_PYTHON: PYTHON, EVAL_USER_ID: "1" } });
    const [code, ...rest] = p.stdout.toString().split("\n");
    return { code: Number(code), stderr: rest.join("\n") };
  };

  test("function mode: start dies by SIGINT after the Exception ignored, as Python's", () => {
    const tmp = mkdtempSync(join(tmpdir(), "converse-kbi-"));
    try {
      writeFileSync(join(tmp, "kbiapp.py"), "import sys\ndef handle(request):\n    sys.__stdout__.write('RAW\\n')\n" +
        "    raise KeyboardInterrupt\n");
      const adapter = makeAdapter("http://127.0.0.1:9");
      const inv = adapter.get("invocation") as Obj;
      inv.set("mode", "function");
      inv.set("entrypoint", "kbiapp:handle");
      inv.set("request_body", '{"messages": "<history>"}');
      inv.set("conversation", jd('{"style": "none", "history": {"preset": "openai"}}'));
      adapter.set("app", jd(`{"name": "fake", "repo": ${JSON.stringify(tmp)}}`));
      const results: { code: number; stderr: string }[] = [];
      for (const impl of ["ts"]) {
        const state = join(tmp, impl, ".evalup");
        mkdirSync(join(state, "simulations"), { recursive: true });
        writeFileSync(join(state, "adapter.json"), dumps(adapter));
        writeFileSync(join(tmp, "s.json"), dumps(scenario()));
        const args = ["start", "--adapter", join(state, "adapter.json"), "--scenario", join(tmp, "s.json"),
          "--session", join(state, "simulations", "runs", "t1")];
        results.push(brokenPipe(tmp, [...scriptArgv(join(SCRIPTS, "converse.ts")), ...args]));
      }
      const [ts] = results as [{ code: number; stderr: string }];
      expect(ts.code).toBe(-2); // Python's converse died by SIGINT too (measured before the cutover)
      // The worker prints the unraisable line, in its Python's words (3.14: "while flushing sys.stdout:").
      const tail = ts.stderr.slice(ts.stderr.lastIndexOf("KeyboardInterrupt\n"));
      expect(tail.startsWith("KeyboardInterrupt\nException ignored ")).toBe(true);
      expect(tail.endsWith("\nBrokenPipeError: [Errno 32] Broken pipe\n")).toBe(true);
      if (PY311) expect(tail).toBe("KeyboardInterrupt\n" + IGNORED);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Not a twin: `status --dir ""` (stage 4-A, review F3): an empty --dir is false, so Python reads --session, which is
// None, and os.path.abspath(None) raises; its text is CPython 3.11's.
describe("status --dir with an empty value (stage 4-A)", () => {
  test("is os.path.abspath(None)'s TypeError", async () => {
    const { code, stdout } = await captureMainAsync(() => converse.main(["status", "--dir", ""]));
    expect(code).toBe(1);
    expect(stdout).toBe('{\n  "error": "internal error: TypeError: expected str, bytes or os.PathLike object, not ' +
      'NoneType"\n}\n');
  });
});

// #246: a transcript that is not UTF-8 is as unreadable as one cut short: exit 2, not an internal error.
describe("status on an unreadable transcript (#246)", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
    mkdirSync(join(tmp, "simulation"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  for (const [what, bytes, why] of [
    ["not UTF-8", Buffer.from('{"status": "\xff"}', "latin1"),
      "'utf-8' codec can't decode byte 0xff in position 12: invalid start byte"],
    ["cut short", Buffer.from('{"status": '), "Expecting value: line 1 column 12 (char 11)"],
  ] as const) {
    test(`a transcript ${what} is exit 2`, async () => {
      writeFileSync(join(tmp, "simulation", "transcript.json"), bytes);
      const { code, stdout } = await captureMainAsync(() => converse.main(["status", "--dir", tmp]));
      expect(code).toBe(2);
      expect((loads(stdout) as Obj).get("error")).toBe(`--dir ${tmp}: no readable simulation/transcript.json (${why})`);
    });
  }
});

// #246 (the #252 review): the session-wide read counts a transcript that is not UTF-8 as unreadable, as a cut-short
// one, instead of throwing.
test("conversationsIn reads a transcript that is not UTF-8 as unreadable (#246)", () => {
  const session = mkdtempSync(join(tmpdir(), "converse-"));
  try {
    for (const [name, bytes] of [
      ["a-bad", Buffer.from('{"status": "\xff"}', "latin1")],
      ["b-cut", Buffer.from('{"status": ')],
    ] as const) {
      mkdirSync(join(session, name, "simulation"), { recursive: true });
      writeFileSync(join(session, name, "simulation", "transcript.json"), bytes);
    }
    expect(converse.conversationsIn(session)).toEqual([["a-bad", null], ["b-cut", null]]);
  } finally {
    rmSync(session, { recursive: true, force: true });
  }
});

// Not a twin: a hand-edited transcript (stage 4-A, review F4): Python's TypeError for its `+=`, worded for the
// operator and the operands (CPython 3.11's texts, the review's edit.py).
describe("a hand-edited transcript's += (stage 4-A)", () => {
  let tmp = "";
  let app: ReturnType<typeof orderApp>;
  const savedUser = process.env.EVAL_USER_ID;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
    mkdirSync(join(tmp, ".evalup", "simulations"), { recursive: true });
    app = orderApp();
    process.env.EVAL_USER_ID = "1";
  });
  afterEach(() => {
    void app.server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
    if (savedUser === undefined) delete process.env.EVAL_USER_ID;
    else process.env.EVAL_USER_ID = savedUser;
  });

  test("int += str and str += int", async () => {
    const adapterPath = join(tmp, ".evalup", "adapter.json");
    writeFileSync(adapterPath, dumps(makeAdapter(`http://127.0.0.1:${app.server.port}`)));
    const adapter = loads(readFileSync(adapterPath, "utf8")) as Obj;
    (adapter.get("invocation") as Obj).set("conversation", new PyDict<unknown>([["style", "client-id"]]));
    writeFileSync(adapterPath, dumps(adapter));
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    const session = join(tmp, ".evalup", "simulations", "runs", "t1");
    const started = await captureMainAsync(() => converse.main(["start", "--scenario", scenarioPath, "--session",
      session, "--adapter", adapterPath]));
    expect(started.code).toBe(0);
    const cdir = (loads(started.stdout) as Obj).get("dir") as string;
    const tpath = join(cdir, "simulation", "transcript.json");
    const edit = (key: string, value: string): void => {
      const t = loads(readFileSync(tpath, "utf8")) as Obj;
      t.set(key, loads(value));
      writeFileSync(tpath, dumps(t));
    };
    const error = (out: { stdout: string }): unknown => (loads(out.stdout) as Obj).get("error");
    edit("replies", '[{"launch": "new", "sim_tokens": "x"}]');
    expect(error(await captureMainAsync(() => converse.main(["status", "--session", session])))).toBe(
      "internal error: TypeError: unsupported operand type(s) for +=: 'int' and 'str'");
    edit("replies", "[]");
    edit("sim_tokens", '"x"');
    const reply = join(tmp, "reply.txt");
    writeFileSync(reply, say("when does it arrive?") + "\n");
    expect(error(await captureMainAsync(() => converse.main(["turn", "--dir", cdir, "--reply-file", reply, "--launch",
      "new", "--sim-tokens", "5", "--adapter", adapterPath])))).toBe(
      'internal error: TypeError: can only concatenate str (not "int") to str');
  });
});

// Not a twin: the C library flock(2) comes from (stage 4-A, review F5). glibc, then musl (Alpine); on Windows no
// lock, as Python's fcntl = None; anywhere else with none loaded, a loud internal error, never a run unlocked.
describe("the C library for flock (stage 4-A)", () => {
  test("glibc's name first, then musl's; libSystem on macOS", () => {
    expect(converse.libcCandidates("linux", "arm64")).toEqual(
      ["libc.so.6", "libc.musl-aarch64.so.1", "/lib/ld-musl-aarch64.so.1", "libc.so"]);
    expect(converse.libcCandidates("linux", "x64")[1]).toBe("libc.musl-x86_64.so.1");
    expect(converse.libcCandidates("darwin", "arm64")).toEqual(["/usr/lib/libSystem.B.dylib"]);
  });

  test("this platform's loads, and a name that is no library is skipped", () => {
    expect(converse.loadLibc(["/nonexistent/libc.so.9"])).toBeNull();
    const libc = converse.loadLibc(["/nonexistent/libc.so.9", ...converse.libcCandidates()]);
    expect(libc).not.toBeNull();
    expect(converse.lockLibc()).not.toBeNull();
  });

  test("none loaded: no lock on Windows, an error elsewhere", () => {
    expect(converse.lockLibc("win32", null)).toBeNull();
    expect(() => converse.lockLibc("linux", null)).toThrow(
      "converse cannot lock: no C library with flock(2) could be loaded (tried libc.so.6, ");
    try {
      converse.lockLibc("linux", null);
    } catch (e) {
      expect(converse.pyErrorText(e)).toStartWith("RuntimeError: converse cannot lock");
    }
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

  // #246: only taking turn.lock words an EAGAIN as another call's; one from anywhere in the turn is not.
  test("an EAGAIN inside the turn is not worded as another call's lock", async () => {
    const eagain = new converse.FlockError(osConstants.errno.EAGAIN, "Resource temporarily unavailable");
    expect(eagain.name).toBe("BlockingIOError");
    const s = spyOn(converse, "loadOpen").mockImplementation(() => {
      throw eagain;
    });
    let got: unknown = null;
    try {
      await converse.cmdTurn({ dir: cdir } as unknown as Parameters<typeof converse.cmdTurn>[0]);
    } catch (e) {
      got = e;
    } finally {
      s.mockRestore();
    }
    expect(got).toBe(eagain);
  });

  // Python's converse was also refused while this process held turn.lock (checked until the cutover deleted it).
  test("another process's flock(2) waits for the ledger's lock", async () => {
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

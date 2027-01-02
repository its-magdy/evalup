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
/** `attributes`: what its session cookie carries after the value. */
function orderApp(attributes = "; Path=/"): { server: ReturnType<typeof Bun.serve>; calls: Obj[] } {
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
        headers["Set-Cookie"] = `sid=${sid}${attributes}`;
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
    const state = join(cdir, "simulation", "state.json");
    const saved = loads(readFileSync(state, "utf8")) as Obj;
    expect(dumps(saved.get("cookies"))).toBe('[{"name": "sid", "value": "c1", "domain": "127.0.0.1", "hostOnly": true, ' +
      '"path": "/", "secure": false, "expires": null}]');
    expect(statSync(state).mode & 0o777).toBe(0o600);
    const [, out2] = await turn(adapter, cdir, say("when does it arrive?"));
    expect(readFileSync(out2.get("answer_path") as string, "utf8")).toBe("Order #42 arrives Friday.");
    const sent = loads(readFileSync(join(cdir, "turns", "2", "request.json"), "utf8")) as Obj;
    expect(dumps(sent.get("headers_sent"))).not.toContain("c1");
    await turn(adapter, cdir, stop());
    expect(existsSync(state)).toBe(false);
  });

  test("a --timeout-s that is no number of seconds is refused before anything is sent or written", async () => {
    const adapter = adapterPath();
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    for (const value of ["nan", "inf", "-5"]) {
      const [rc, out] = await run("start", "--scenario", scenarioPath, "--session", session, "--adapter", adapter,
        `--timeout-s=${value}`);
      expect([rc, app.calls.length, existsSync(session)]).toEqual([3, 0, false]);
      expect(out.get("error") as string).toContain("the command's timeout flag) must be a plain number of seconds above 0");
    }
  });

  test("under may_contain_pii: true a session is git-ignored, wherever it is (#316)", async () => {
    const adapter = adapterPath();
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    const start = async (to: string): Promise<string> => {
      const [rc, out] = await run("start", "--scenario", scenarioPath, "--session", to, "--adapter", adapter);
      expect(rc).toBe(0);
      return out.get("dir") as string;
    };
    const [sims, elsewhere] = [join(state, "simulations", ".gitignore"), join(state, "simulations", "other")];
    const cdir = await start(session);
    expect([existsSync(sims), existsSync(join(state, ".gitignore"))]).toEqual([false, false]);

    const doc = loads(readFileSync(adapter, "utf8")) as Obj;
    doc.set("data", new PyDict<unknown>([["may_contain_pii", true]]));
    writeFileSync(adapter, dumps(doc));
    // Refused, and nothing left behind that would stop the start once the file is right.
    const fresh = join(state, "simulations", "runs", "t2");
    mkdirSync(sims);
    const [code, refused] = await run("start", "--scenario", scenarioPath, "--session", fresh, "--adapter", adapter);
    expect([code, existsSync(fresh)]).toEqual([2, false]);
    expect(refused.get("error") as string).toContain("cannot git-ignore the raw answers");
    rmSync(sims, { recursive: true });
    await start(fresh);
    // Refused at the conversation's own .gitignore, in a directory that was there before: its files are kept.
    const old = join(state, "simulations", "old");
    const [dir, own] = [join(old, "s-order-01-a1"), join(old, "s-order-01-a1", ".gitignore")];
    mkdirSync(own, { recursive: true });
    writeFileSync(join(dir, "notes.md"), "mine");
    expect((await run("start", "--scenario", scenarioPath, "--session", old, "--adapter", adapter))[0]).toBe(2);
    expect([readFileSync(join(dir, "notes.md"), "utf8"), existsSync(join(dir, "simulation"))]).toEqual(["mine", false]);
    rmSync(own, { recursive: true });
    expect(await start(old)).toBe(dir);
    writeFileSync(sims, "mine.txt"); // no final newline
    const wanted = "/runs/\n/checks/\n*.html\nmine.txt";
    // A session an older evalup started: its next turn is enough.
    expect((await turn(adapter, cdir, say("when does it arrive?")))[0]).toBe(0);
    expect(readFileSync(sims, "utf8")).toBe(wanted);
    expect(existsSync(join(cdir, ".gitignore"))).toBe(false);
    // Outside runs/ only the conversation's own directory: --session may be a folder with files for git in it.
    for (const to of [elsewhere, join(state, "simulations"), join(state, "reports")]) {
      if (to.endsWith("reports")) mkdirSync(to);
      const own = await start(to);
      expect(readFileSync(sims, "utf8")).toBe(wanted);
      expect(readFileSync(join(own, ".gitignore"), "utf8")).toBe("*\n");
    }
    expect(existsSync(join(elsewhere, ".gitignore"))).toBe(false);
    expect(readFileSync(join(state, "reports", ".gitignore"), "utf8"))
      .toBe("*/cases/\n*/judge/\n*/simulations/\n*/run.log\n*.html\n");
    expect(readFileSync(join(state, ".gitignore"), "utf8")).toBe("/work/\n");
  });
});

// The app's session lives in a cookie: losing it would be another conversation, with nothing to show for it.
describe("the cookies between two turns", () => {
  let tmp = "";
  let app: ReturnType<typeof orderApp>;
  const savedUser = process.env.EVAL_USER_ID;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "converse-"));
    mkdirSync(join(tmp, ".evalup", "simulations"), { recursive: true });
    process.env.EVAL_USER_ID = "1";
  });
  afterEach(() => {
    void app.server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
    if (savedUser === undefined) delete process.env.EVAL_USER_ID;
    else process.env.EVAL_USER_ID = savedUser;
  });

  const run = async (...argv: string[]): Promise<[number, Obj]> => {
    const { code, stdout } = await captureMainAsync(() => converse.main(argv));
    return [code, loads(stdout) as Obj];
  };

  /** A conversation started with an app whose cookie carries `attributes`: its directory, and its next turn. */
  const started = async (attributes?: string): Promise<[string, (reply: string) => Promise<[number, Obj]>]> => {
    app = orderApp(attributes);
    const adapter = makeAdapter(`http://127.0.0.1:${app.server.port}`);
    (adapter.get("invocation") as Obj).set("conversation", new PyDict<unknown>([["style", "cookie"]]));
    const adapterPath = join(tmp, ".evalup", "adapter.json");
    writeFileSync(adapterPath, dumps(adapter));
    const scenarioPath = join(tmp, "scenario.json");
    writeFileSync(scenarioPath, dumps(scenario()));
    const [code, out] = await run("start", "--scenario", scenarioPath, "--session",
      join(tmp, ".evalup", "simulations", "runs", "t1"), "--adapter", adapterPath);
    expect(code).toBe(0);
    const cdir = out.get("dir") as string;
    return [cdir, (reply) => {
      const path = join(tmp, "reply.txt");
      writeFileSync(path, reply + "\n");
      return run("turn", "--dir", cdir, "--reply-file", path, "--launch", "new", "--adapter", adapterPath);
    }];
  };

  test.each(["; Path=/; Max-Age", "; Path=/; Expires=Wed, 09 Foo 2030 10:00:00 GMT", "; Path=/; Max-Age=300000000000"])(
    "the session survives `sid=...%s`", async (attributes) => {
      const [, turn] = await started(attributes);
      const [code, out] = await turn(say("when does it arrive?"));
      expect(code).toBe(0);
      expect(readFileSync(out.get("answer_path") as string, "utf8")).toBe("Order #42 arrives Friday.");
    });

  test("a conversation an older evalup started stops before a line is sent or counted; a stop still ends it", async () => {
    const [cdir, turn] = await started();
    const [state, old] = [join(cdir, "simulation", "state.json"), join(cdir, "simulation", "cookies.lwp")];
    const saved = loads(readFileSync(state, "utf8")) as Obj;
    saved.delete("cookies");
    writeFileSync(state, dumps(saved));
    writeFileSync(old, '#LWP-Cookies-2.0\nSet-Cookie3: sid=c1; path="/"; domain="127.0.0.1"; path_spec; discard; version=0\n');
    const transcript = readFileSync(join(cdir, "simulation", "transcript.json"), "utf8");
    const calls = app.calls.length;
    const [code, out] = await turn(say("when does it arrive?"));
    expect(code).toBe(2);
    expect(out.get("error") as string).toContain("an older evalup started this conversation");
    expect(out.get("error") as string).toContain("`evalup converse abandon --dir` and start the scenario again");
    expect([app.calls.length, readFileSync(join(cdir, "simulation", "transcript.json"), "utf8")]).toEqual([calls, transcript]);
    expect((await turn(stop()))[1].get("status")).toBe("stopped");
    expect([existsSync(state), existsSync(old)]).toEqual([false, false]);
  });

  test("cookies that are missing or edited stop it too, and no message holds a value", async () => {
    const [cdir, turn] = await started();
    const state = join(cdir, "simulation", "state.json");
    const calls = app.calls.length;
    for (const cookies of [undefined, null, "sid=hush", ["sid=hush"], [new PyDict<unknown>([["name", "sid"], ["value", "hush\r\nX: 1"]])]]) {
      const saved = loads(readFileSync(state, "utf8")) as Obj;
      if (cookies === undefined) saved.delete("cookies");
      else saved.set("cookies", cookies);
      writeFileSync(state, dumps(saved));
      const [code, out] = await turn(say("when does it arrive?"));
      expect([code, app.calls.length]).toEqual([2, calls]);
      expect(out.get("error") as string).toContain("the cookies in simulation/state.json are missing or not as evalup saved them");
      expect(dumps(out)).not.toContain("hush");
    }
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

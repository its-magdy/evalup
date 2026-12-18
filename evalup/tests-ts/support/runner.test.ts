// support/runner.ts: the builders write what the Python suite's _fx_runner.py wrote, byte for byte (key order
// included), and runnerFixture runs the real runner against its FakeApp. The Python's answers were recorded in
// golden/fx_python.json before stage 6 deleted tests/; until then each was computed live.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PyDict, dumps } from "../../scripts/_pyjson.ts";
import { assertEqual, assertIsNone } from "./assert.ts";
import { RUN_ID, SCRIPTS, makeAdapter, makeCase, makePlan, okResponder, otlp, pd, runnerFixture, span, update }
  from "./runner.ts";

const RECORDED = (JSON.parse(readFileSync(join(import.meta.dir, "..", "golden", "fx_python.json"), "utf8")) as
  { runner: Record<string, string> }).runner;
/** json.dumps of a Python expression over _fx_runner's names, as recorded. make_plan's scripts_dir was the
 *  recording checkout's absolute path; the file holds <SCRIPTS> there, and this checkout's path goes back in. */
const py = async (expr: string): Promise<string> => {
  const v = RECORDED[expr];
  if (v === undefined) throw new Error(`no recorded answer for ${expr}`);
  return v.split("<SCRIPTS>").join(dumps(SCRIPTS).slice(1, -1));
};

describe("the builders match _fx_runner.py", () => {
  test("make_case, with and without overrides", async () => {
    expect(dumps(makeCase("c-0001"))).toBe(await py('make_case("c-0001")'));
    expect(dumps(makeCase("c-2", { split: ["full"], gating: false, extra: { z: 1, a: 2 } })))
      .toBe(await py('make_case("c-2", split=["full"], gating=False, extra={"z": 1, "a": 2})'));
  });

  test("make_adapter merges a dict override one level deep", async () => {
    expect(dumps(makeAdapter("http://127.0.0.1:1"))).toBe(await py('make_adapter("http://127.0.0.1:1")'));
    expect(dumps(makeAdapter("http://h", { invocation: { timeout_s: 9, conversation: { style: "client-id" } },
      tools: ["t"], traces: { source: "response" }, added: 1 })))
      .toBe(await py('make_adapter("http://h", invocation={"timeout_s": 9, "conversation": {"style": "client-id"}}, ' +
        'tools=["t"], traces={"source": "response"}, added=1)'));
  });

  test("make_plan, its cases and overrides", async () => {
    expect(dumps(makePlan("/s/.evalup", "http://h"))).toBe(await py('make_plan("/s/.evalup", "http://h")'));
    expect(dumps(makePlan("/s", "http://h", [makeCase("a"), makeCase("b")], { k: 3, mode: "full", new_key: null })))
      .toBe(await py('make_plan("/s", "http://h", cases=[make_case("a"), make_case("b")], k=3, mode="full", new_key=None)'));
  });

  test("span and otlp, attributes in order, a None attribute left out", async () => {
    const spans = [
      span("t1", "s1", "invoke_agent", "router"),
      span("t1", "s2", "execute_tool", "list", { start: 3, end: 5, attrs: { "gen_ai.usage.input_tokens": 12, gone: null, "k": "v" } }),
      span("t1", "s3", "chat", "m", { start: 1.5 }),
    ];
    expect(dumps(otlp(spans))).toBe(await py('otlp([span("t1", "s1", "invoke_agent", "router"), ' +
      'span("t1", "s2", "execute_tool", "list", start=3, end=5, **{"gen_ai.usage.input_tokens": 12, "gone": None, "k": "v"}), ' +
      'span("t1", "s3", "chat", "m", start=1.5)])'));
  });

  test("ok_responder, pd and update", async () => {
    expect(dumps(okResponder())).toBe(await py("ok_responder(None, None, None)").then((s) => s.replace(/^\[/, "[")));
    const d = pd({ a: 1, b: { c: [{ d: 2 }] } });
    expect(d).toBeInstanceOf(PyDict);
    expect(((d.get("b") as PyDict<unknown>).get("c") as PyDict<unknown>[])[0]).toBeInstanceOf(PyDict);
    expect(dumps(update(pd({ a: 1, b: 2 }), { c: 3, a: 9 }))).toBe('{"a": 9, "b": 2, "c": 3}');
  });
});

describe("runnerFixture", () => {
  const fx = runnerFixture();

  test("a smoke run against the FakeApp", async () => {
    expect(existsSync(join(fx.state, "reports"))).toBe(true);
    const [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertIsNone(payload, "exit 0 prints nothing on stdout");
    expect(existsSync(join(fx.outDir(), "manifest.yaml"))).toBe(true);
    expect(fx.outDir()).toBe(join(fx.state, "reports", RUN_ID));
    expect(fx.app.calls.some((c) => c.path === "/api/chat/ask")).toBe(true);
    const call = fx.app.calls.find((c) => c.path === "/api/chat/ask");
    assertEqual(call?.headers.get("X-User-Id"), "1");
    expect(fx.read("cases", "c-0001", "verdict.json")).toBeInstanceOf(PyDict);
  });

  test("invoke's env: null deletes a key", async () => {
    const [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl), { env: { EVAL_USER_ID: null } });
    expect(rc).not.toBe(0);
    expect(dumps(payload) + proc.stderr).toContain("EVAL_USER_ID");
  });

  test("invokeNoWait gives the Popen form", async () => {
    const child = fx.invokeNoWait(makePlan(fx.state, fx.app.baseUrl));
    const done = await child.communicate(60);
    expect(done.code).toBe(0);
  });
});

describe("runnerFixture with a responder", () => {
  const fx = runnerFixture((path) => (path === "/api/chat/ask" ? [500, pd({ error: "down" }), {}] : [200, pd({}), {}]));

  test("the class's responder answers", async () => {
    await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
    // max_attempts 2: the 500 is retried once.
    expect(fx.app.calls.filter((c) => c.path === "/api/chat/ask").length).toBe(2);
  });
});

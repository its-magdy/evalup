// #306: one odd reply never ends a run, nor the --resume of it. What evalup can clean or name it does on intake
// (scripts/_reply.ts); any other exception on a case is that case's infra_error, with its reason, and the run goes on.
// What ends a run on purpose still ends it.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { REPLY_MAX_DEPTH, loadReply, strictNumbers, unheld, wellFormed } from "../scripts/_reply.ts";
import { writeExchange } from "../scripts/run_cases.ts";
import { responseUsage } from "../scripts/score_cost.ts";
import { type Dict, at, dict, put } from "./fixtures/lane4-util.ts";
import { TRACE, withConversation } from "./fixtures/lane4-multi_turn.ts";
import { HttpApp } from "./support/http.ts";
import { ROOT, bunArgv, cli, run } from "./support/proc.ts";
import { RUNNER, RUN_ID, makeCase, makePlan, otlp, runnerFixture, span } from "./support/runner.ts";

const nested = (levels: number): string => "[".repeat(levels) + "]".repeat(levels);
const event = (o: Record<string, unknown>): string => `data: ${JSON.stringify(o)}\n\n`;
const FINISHED = event({ type: "RUN_FINISHED" });

/** What the app says to each message: [content type, body]. An unhashable messageId is a reply nothing on intake
 * handles, so it reaches the runner as an exception. */
const REPLIES: Record<string, [string, string]> = {
  fine: ["application/json", `{"message": "ok", "t": "${TRACE}"}`],
  drop: ["drop", ""],
  half: ["application/json", '{"message": "ok \\ud83d", "k\\ude00": ["\\ud83d\\ude00", "\\udc00"]}'],
  deep: ["application/json", `{"message": "ok", "x": ${nested(1200)}}`],
  nan: ["application/json", '{"message": "ok", "score": NaN, "a/b~": [1.0, Infinity, {"low": -Infinity}], "text": "NaN", "big": 1e999}'],
  "nan answer": ["application/json", '{"message": NaN}'],
  "stream nan": ["text/event-stream", 'data: {"type": "RUN_ERROR", "message": "no", "code": NaN}\n\n'],
  long: ["application/json", `{"message": "ok", "x": ${"7".repeat(5000)}}`],
  "stream fine": ["text/event-stream", event({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "ok" }) + FINISHED],
  "stream halves": ["text/event-stream", 'data: {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "ok \\ud83d"}\n\n' +
    'data: {"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "\\ude00 \\ud83d"}\n\n' +
    `data: {"type": "CUSTOM", "value": ${nested(1200)}}\n\n` + FINISHED],
  "stream broken": ["text/event-stream", event({ type: "TEXT_MESSAGE_CONTENT", messageId: { a: 1 }, delta: "ok" }) + FINISHED],
};
/** The reply to the nth request for one text: a wrong answer, then one evalup throws on, then a right one. */
const SEQUENCE: Record<string, string[]> = { "stream wrong, broken, fine": ["stream wrong", "stream broken", "stream fine"],
  "stream dropped, broken": ["drop", "stream broken"], "stream dropped, broken again": ["drop", "stream broken"] };
REPLIES["stream wrong"] = ["text/event-stream", event({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "nope" }) + FINISHED];
REPLIES["traced fine"] = ["application/json", JSON.stringify({ message: "ok", t: TRACE })];
REPLIES["traced wrong"] = ["application/json", JSON.stringify({ message: "nope", t: TRACE })];
const BROKEN = "evalup could not process this case (TypeError: unhashable type: 'dict')";

function oddFixture() {
  const fx = runnerFixture();
  const asked: string[] = [];
  let onCall: (text: string) => void = () => {};
  /** A plan over one single-turn case per text, or a conversation for a list of texts. */
  const planOf = async (texts: (string | string[])[], overrides: Record<string, unknown> = {}): Promise<Dict> => {
    asked.length = 0;
    onCall = () => {};
    const app = new HttpApp((req) => {
      const text = req.body.length > 0 ? get(loads(Buffer.from(req.body).toString()) as PyDict, "message") as string : "fine";
      if (req.body.length > 0) {
        asked.push(text);
        onCall(text);
      }
      const [type, body] = REPLIES[SEQUENCE[text]?.[asked.filter((t) => t === text).length - 1] ?? text] as [string, string];
      if (type === "drop") return { status: null };
      return { status: 200, headers: [["Content-Type", type], ["Content-Length", String(Buffer.byteLength(body))]], body };
    });
    await app.start();
    fx.addCleanup(() => app.close());
    const cases = texts.map((t, i) => {
      const c = makeCase(`c-${i + 1}`);
      put(c, "input", Array.isArray(t) ? { turns: t.map((user) => ({ user })) } : { messages: [{ role: "user", content: t }] });
      return c;
    });
    const plan = makePlan(fx.state, app.baseUrl, cases, overrides);
    put(dict(plan, "execution"), "infra_rate_abort", 1);
    if (texts.flat().some((t) => t.startsWith("stream"))) {
      const invocation = dict(plan, "adapter", "invocation");
      put(invocation, "response_format", "sse");
      put(invocation, "sse", { protocol: "ag-ui" });
      put(invocation, "response_body", '{"text": "<answer>"}');
    }
    if (texts.some((t) => Array.isArray(t))) withConversation(plan, { style: "client-id" });
    return plan;
  };
  const verdicts = (): JsonValue[] => fx.jsonl("verdicts.jsonl").map((r) => at(r, "verdict"));
  const verified = async (): Promise<number> => (await run([...cli(RUNNER), "--verify", fx.outDir()])).code;
  return { fx, asked, planOf, verdicts, verified, setOnCall: (f: (text: string) => void) => void (onCall = f) };
}

describe("wellFormed and loadReply", () => {
  test("half a pair is U+FFFD wherever it is, a whole pair stays, and a clean value is not copied", () => {
    const odd = loads('{"a\\ud83d": ["\\ude00x", {"b": "\\ud83d\\ude00"}], "n": 1.0}');
    expect(dumps(wellFormed(odd), { ensureAscii: false })).toBe('{"a\ufffd": ["\ufffdx", {"b": "\u{1f600}"}], "n": 1.0}');
    const clean = loads('{"a": ["x", {"b": [1, 1.0, null, NaN]}]}');
    expect(wellFormed(clean)).toBe(clean);
  });

  test("the deepest reply loadReply takes is one a response.json can hold", () => {
    for (const inner of ["1", ""]) {
      const levels = REPLY_MAX_DEPTH + (inner === "" ? 1 : 0); // an empty innermost list costs dumps nothing
      const text = (n: number): string => "[".repeat(n) + inner + "]".repeat(n);
      dumps(new Map([["body", loadReply(text(levels))]]), { indent: 2 });
      let caught: unknown = null;
      try {
        loadReply(text(levels + 1));
      } catch (e) {
        caught = e;
      }
      expect(unheld(caught)).toBe("it is nested more than 990 levels deep");
    }
  });
});

describe("strictNumbers", () => {
  test("a record without one is the same object, and one with it is not changed", () => {
    const clean = loads('{"a": ["NaN", {"b": [1, 1.0, null, true, -0.0, 1e308]}], "c": {}, "d": []}') as PyDict<unknown>;
    expect(strictNumbers(clean)).toBe(clean);
    const odd = loads('{"a": [NaN]}') as PyDict<unknown>;
    expect(dumps(strictNumbers(odd))).toBe('{"a": ["NaN"], "non_finite": {"count": 1, "at": ["/a/0"]}}');
    expect(dumps(odd)).toBe('{"a": [NaN]}');
  });

  test("every one is counted and replaced, the first 20 are placed", () => {
    const out = strictNumbers(loads(`{"a": [${Array(25).fill("NaN").join(", ")}]}`) as PyDict<unknown>);
    expect(at(out, "non_finite", "count")).toBe(25);
    expect((at(out, "non_finite", "at") as unknown[]).length).toBe(20);
    expect(at(out, "a", 24)).toBe("NaN");
  });
});

describe("a repeat's usage", () => {
  const fx = runnerFixture();
  test("is priced beside a NaN, and a NaN token count is unusable, not absent", () => {
    const usageOf = (body: string): unknown => {
      writeExchange(fx.tmp, loads(`{"request": {}, "response": {"body": ${body}}}`) as PyDict<unknown>);
      return responseUsage(join(fx.tmp, "response.json"));
    };
    expect(usageOf('{"score": NaN, "usage": {"input_tokens": 3, "output_tokens": 2}}')).toEqual([[null, 3n, 2n, false, null, null]]);
    expect(usageOf('{"usage": {"input_tokens": NaN, "output_tokens": 2}}')).toEqual([[null, 0n, 2n, true, null, null]]);
  });
});

describe("an odd reply", () => {
  const { fx, planOf, verdicts, verified } = oddFixture();
  const strict = (...path: string[]): unknown => JSON.parse(readFileSync(join(fx.outDir(), ...path, "response.json"), "utf8"));

  test("with a NaN or an infinity in it is written as JSON that says so, and scored as it came (#327)", async () => {
    const plan = await planOf(["nan", "fine", "nan answer", ["nan", "fine"]], { k: 2 });
    put(dict((plan.get("cases") as Dict[])[2], "expect"), "answer", { must_contain: ["NaN"] });
    expect((await fx.invoke(plan))[0]).toBe(0);
    expect(verdicts()).toEqual(["pass", "pass", "pass", "pass"]);
    const body = { message: "ok", score: "NaN", "a/b~": [1, "Infinity", { low: "-Infinity" }], text: "NaN", big: "Infinity" };
    const nonFinite = { count: 4, at: ["/body/score", "/body/a~1b~0/1", "/body/a~1b~0/2/low", "/body/big"] };
    for (const dir of ["cases/c-1", "cases/c-1/repeats/2", "cases/c-4/turns/1", "cases/c-4/repeats/2/turns/1"]) {
      expect(strict(dir)).toMatchObject({ body, non_finite: nonFinite, answer: "ok" });
    }
    expect(strict("cases/c-3")).toMatchObject({ body: { message: "NaN" }, answer: "NaN", non_finite: { count: 1, at: ["/body/message"] } });
    expect(readFileSync(join(fx.outDir(), "cases", "c-3", "answer.txt"), "utf8")).toBe("NaN");
    const fine = strict("cases/c-2") as Record<string, unknown>;
    expect(Object.keys(fine)).toEqual(["case_id", "repeat", "status", "latency_s", "attempts", "retry_count", "body", "answer",
      "trace_id", "error", "crashed"]);
    expect(await verified()).toBe(0);
  });

  test("with a NaN in a stream is written as JSON too", async () => {
    expect((await fx.invoke(await planOf(["stream nan"])))[0]).toBe(0);
    expect(verdicts()).toEqual(["unscored"]);
    expect(strict("cases/c-1")).toMatchObject({ body: { error: { code: "NaN" } }, non_finite: { count: 1, at: ["/body/error/code"] } });
    expect(await verified()).toBe(0);
  });

  test("is recorded, cleaned or named, and the cases after it run", async () => {
    const [rc, , proc] = await fx.invoke(await planOf(["half", "deep", "long", "fine"]));
    expect([rc, proc.stderr.includes("WARNING")]).toEqual([0, false]);
    expect(verdicts()).toEqual(["pass", "unscored", "unscored", "pass"]);
    expect(dumps(at(fx.read("cases", "c-1", "response.json"), "body"), { ensureAscii: false }))
      .toBe('{"message": "ok \ufffd", "k\ufffd": ["\u{1f600}", "\ufffd"]}');
    for (const [id, why] of [["c-2", "it is nested more than 990 levels deep"], ["c-3", "it holds an integer of more than 4,300 digits"]] as const) {
      const body = at(fx.read("cases", id, "response.json"), "body");
      expect(at(body, "raw")).toStartWith('{"message": "ok", "x": ');
      expect(at(body, "not_read_as_json")).toBe(why);
      expect(at(fx.read("cases", id, "verdict.json"), "layers", "answer", "reason"))
        .toBe(`the reply was not read as JSON: ${why}; no answer to score`);
    }
    expect(await verified()).toBe(0);
  });

  test("in a stream: the halves two deltas split are joined, one left over is replaced, a deep frame is a bad frame", async () => {
    const [rc] = await fx.invoke(await planOf(["stream halves", "stream fine"]));
    expect(rc).toBe(0);
    const response = fx.read("cases", "c-1", "response.json");
    expect(at(response, "answer")).toBe("ok \u{1f600} \ufffd");
    expect(at(response, "body", "sse", "bad_frames")).toBe(1);
    expect(verdicts()).toEqual(["pass", "pass"]);
  });

  test("in exec mode: half a pair is replaced, and a reply one level past the limit is a failed call", async () => {
    const plan = await planOf(["half", "deep", "fine"]);
    const shim = join(fx.tmp, "shim.sh");
    writeFileSync(shim, `#!/bin/sh\nread -r b\ncase "$b" in\n*half*) printf '%s' '{"message": "ok \\ud83d"}';;\n` +
      `*deep*) printf '%s' '{"message": "ok", "x": ${"[".repeat(990)}1${"]".repeat(990)}}';;\n*) printf '{"message": "ok"}';;\nesac\n`);
    chmodSync(shim, 0o755);
    put(dict(plan, "adapter"), "invocation", {
      mode: "exec", exec: { argv: [shim], cwd: ".." }, request_body: '{"message": "<user turn>"}',
      response_body: '{"message": "<answer>"}', auth: { type: "none" }, max_concurrency: 1,
    });
    const [rc, , proc] = await fx.invoke(plan);
    expect([rc, proc.stderr.includes("WARNING")]).toEqual([0, false]);
    expect(verdicts()).toEqual(["pass", "infra_error", "pass"]);
    expect(at(fx.read("cases", "c-1", "response.json"), "answer")).toBe("ok \ufffd");
    expect(at(fx.read("cases", "c-2", "response.json"), "error")).toContain("stdout is not one JSON document (RecursionError");
  });
});

describe("an exception on a case", () => {
  const { fx, asked, planOf, verdicts, verified, setOnCall } = oddFixture();

  test("is its infra_error, with the reason in the record, results, run.log, stderr and gate", async () => {
    const [rc, , proc] = await fx.invoke(await planOf(["stream broken", "stream fine"]));
    expect(rc).toBe(0);
    expect(verdicts()).toEqual(["infra_error", "pass"]);
    expect(proc.stderr).toContain(`WARNING: case c-1: ${BROKEN}; recorded as infra_error, and the run goes on\n`);
    const response = fx.read("cases", "c-1", "response.json");
    expect([at(response, "error"), at(response, "status"), at(response, "crashed")]).toEqual([BROKEN, null, false]);
    expect(at(fx.read("cases", "c-1", "request.json"), "sent")).toBe(true);
    const verdict = fx.read("cases", "c-1", "verdict.json");
    expect([at(verdict, "layers", "http", "reason"), at(verdict, "layers", "answer", "reason")]).toEqual([BROKEN, BROKEN]);
    const summary = at(fx.read("results.json"), "summary");
    expect([at(summary, "attempted"), at(summary, "infra_errors"), dumps(at(summary, "infra_rate"))]).toEqual([2, 1, "0.5"]);
    const logged = fx.jsonl("run.log").find((r) => at(r, "event") === "case_error");
    expect(at(logged, "error")).toBe(BROKEN);
    expect(at(logged, "traceback")).toContain("_sse.ts");
    expect(await verified()).toBe(0);
    const gate = await run([...cli("gate"), fx.outDir()]);
    expect([gate.code, gate.stdout.includes(`infra: c-1 \u2014 error: ${BROKEN}`)]).toEqual([1, true]);
  });

  test("at k = 3, in a conversation, and with a result to extract: every artifact --verify asks for is there", async () => {
    const plan = await planOf(["stream broken", ["stream fine", "stream broken"], "stream fine"], { k: 3 });
    put(dict((plan.get("cases") as Dict[])[0], "expect"), "result", { rows: 1 });
    const [rc, , proc] = await fx.invoke(plan);
    expect([rc, proc.stdout]).toEqual([0, ""]);
    expect(verdicts()).toEqual(["infra_error", "infra_error", "pass"]);
    expect(readdirSync(join(fx.outDir(), "cases", "c-1", "repeats")).sort()).toEqual(["1", "2", "3"]);
    expect(at(fx.read("cases", "c-1", "actual.json"), "missing")).toBe(true);
    const talk = fx.read("cases", "c-2", "verdict.json");
    expect([at(talk, "multi_turn"), at(talk, "turns_sent"), at(talk, "stop_reason")]).toEqual([true, 0, BROKEN]);
    expect(at(fx.read("cases", "c-2", "request.json"), "turn")).toBe(2);
    expect(await verified()).toBe(0);
  });

  test("fails its own repeat only: another repeat's fail is the verdict, and a canary's still ends the run", async () => {
    const plan = await planOf(["stream wrong, broken, fine", "stream fine"], { k: 3 });
    const [rc, , proc] = await fx.invoke(plan);
    expect([rc, asked.length]).toEqual([0, 6]);
    expect(proc.stderr).toContain(`WARNING: case c-1, repeat 2: ${BROKEN}; recorded as infra_error`);
    expect(verdicts()).toEqual(["fail", "pass"]);
    const verdict = fx.read("cases", "c-1", "verdict.json");
    expect([0, 1, 2].map((i) => at(verdict, "repeats", i, "verdict"))).toEqual(["fail", "infra_error", "pass"]);
    expect(["1", "2", "3"].map((n) => at(fx.read("cases", "c-1", "repeats", n, "response.json"), "answer"))).toEqual(["nope", null, "ok"]);
    expect(await verified()).toBe(0);
    expect((await run([...cli("gate"), fx.outDir()])).code).toBe(1);

    const canary = await planOf(["stream wrong, broken, fine", "stream fine"], { k: 3 });
    put((canary.get("cases") as Dict[])[0] as Dict, "split", ["smoke", "canary"]);
    rmSync(fx.outDir(), { recursive: true });
    const [code, payload] = await fx.invoke(canary);
    expect([code, asked.length]).toEqual([4, 3]);
    expect(at(payload, "error")).toContain("canary c-1 scored fail");
  });

  test("in a conversation too, and while a repeat is scored", async () => {
    const talk = await planOf([["stream fine", "stream wrong, broken, fine"], "stream fine"], { k: 3 });
    expect((await fx.invoke(talk))[0]).toBe(0);
    const repeats = (id: string): JsonValue[] => [0, 1, 2].map((i) => at(fx.read("cases", id, "verdict.json"), "repeats", i, "verdict"));
    expect([verdicts()[0], ...repeats("c-1")]).toEqual(["fail", "fail", "infra_error", "pass"]);
    expect(at(fx.read("cases", "c-1", "verdict.json"), "repeats", 1, "turns_sent")).toBe(0);
    expect(await verified()).toBe(0);

    rmSync(fx.outDir(), { recursive: true });
    const plan = await planOf(["fine", "fine"], { k: 3 });
    const p = await patched(plan, 'const real2 = this.scoreLayers; this.scoreLayers = function (c, record, ...rest) {\n' +
      '    if (record.get("error") === null && record.get("request").get("repeat") === 2) throw new RangeError("scoring");\n' +
      '    return real2.call(this, c, record, ...rest);\n  };\n  try { return await real.call(this, c); } finally { this.scoreLayers = real2; }');
    expect([p.code, asked.length]).toEqual([0, 6]);
    expect([verdicts()[0], ...repeats("c-1")]).toEqual(["infra_error", "pass", "infra_error", "pass"]);
    expect(at(fx.read("cases", "c-1", "repeats", "2", "request.json"), "sent")).toBe(true);
    expect(await verified()).toBe(0);
  });

  test("keeps the attempts made before it, and a dropped one still counts as a crash", async () => {
    const plan = await planOf(["stream dropped, broken", ["stream fine", "stream dropped, broken again"]]);
    for (const c of plan.get("cases") as Dict[]) put(c, "category", "noise");
    expect((await fx.invoke(plan))[0]).toBe(0);
    for (const id of ["c-1", "c-2"]) {
      const response = fx.read("cases", id, "response.json");
      expect([id, at(response, "error"), at(response, "attempts"), at(response, "retry_count"), at(response, "crashed")])
        .toEqual([id, BROKEN, 2, 1, true]);
    }
    const rate = (): string => dumps(at(fx.read("results.json"), "summary", "crash_rate"));
    expect(rate()).toBe("1.0");
    expect((await fx.invoke(plan, { extraArgv: ["--resume"] }))[0]).toBe(0);
    expect(rate()).toBe("1.0");
  });

  test("in the trace store costs the trace layers only: a wrong answer is still a fail", async () => {
    for (const [k, how] of [[3, "bytes"], [1, "bytes"], [3, "throws"], [1, "throws"]] as const) {
      const plan = await planOf(["traced wrong", "traced fine"], { k });
      rmSync(fx.outDir(), { recursive: true, force: true });
      const store = join(fx.tmp, "spans.json");
      // The span's tool is named with a byte that is not UTF-8.
      const spans = dumps(otlp([span(TRACE, "aaaaaaaaaaaaaaaa", "execute_tool", "caf@")]));
      writeFileSync(store, Buffer.from(spans).map((byte) => (byte === 0x40 ? 0xc3 : byte)));
      put(dict(plan, "adapter"), "traces", { source: "otlp-file", convention: "gen_ai", correlation: "response-field:t",
        location: store, completeness: { quiescence_ms: 10, max_wait_s: 1 } });
      put(dict(plan, "adapter", "invocation"), "health_check", { method: "GET", path: "/", expect_status: [200] });
      if (how === "bytes") {
        const [rc, , proc] = await fx.invoke(plan);
        expect([k, how, rc, proc.stderr.includes("WARNING"), proc.stdout]).toEqual([k, how, 0, false, ""]);
      } else {
        const p = await patched(plan, 'this.settleStore = this.collectTrace = () => { throw new TypeError("store"); }; return real.call(this, c);');
        expect([k, how, p.code]).toEqual([k, how, 0]);
        if (k === 1) expect(at(fx.read("cases", "c-1", "verdict.json"), "trace", "reason")).toBe("evalup could not read the trace (TypeError: store)");
      }
      expect([k, how, ...verdicts()]).toEqual([k, how, "fail", "pass"]);
      expect(await verified()).toBe(0);
    }
  });

  test("before anything was sent is recorded as not sent", async () => {
    const plan = await planOf(["fine"]);
    const [rc, , proc] = await fx.invoke(plan, { env: { EVAL_USER_ID: "caf\u0113-token" } });
    expect([rc, asked.length, verdicts()]).toEqual([0, 0, ["infra_error"]]);
    const request = fx.read("cases", "c-1", "request.json");
    expect([at(request, "sent"), at(request, "sent_at")]).toEqual([false, null]);
    expect(proc.stderr).not.toContain("-token");
  });

  test("does not say what the app said when its data may be personal", async () => {
    const plan = await planOf(["stream broken", "stream fine"]);
    put(dict(plan, "adapter"), "data", { may_contain_pii: true });
    const [rc, , proc] = await fx.invoke(plan);
    expect(rc).toBe(0);
    expect(proc.stderr).toContain("WARNING: case c-1: evalup could not process this case (TypeError); recorded");
    expect(proc.stderr).not.toContain("unhashable");
  });

  test("does not name a sealed case", async () => {
    const plan = await planOf(["stream broken", "stream fine"]);
    for (const c of plan.get("cases") as Dict[]) put(c, "split", ["holdout"]);
    put(plan, "mode", "holdout");
    put(plan, "run_id", "holdout-20260908T120000Z");
    put(plan, "selecting_split", "holdout");
    const [rc, , proc] = await fx.invoke(plan);
    expect(rc).toBe(0);
    expect(proc.stderr).toContain("WARNING: case <a sealed holdout case>: evalup could not process this case (TypeError);");
    expect(proc.stderr).not.toContain("c-1");
  });

  test("a run the old crash left behind resumes: the finished case is kept, the odd one recorded, the rest run", async () => {
    for (const [odd, verdict] of [["stream broken", "infra_error"], ["stream halves", "pass"]] as const) {
      const plan = await planOf(["stream fine", odd, "stream fine"]);
      rmSync(fx.outDir(), { recursive: true, force: true });
      expect((await fx.invoke(plan))[0]).toBe(0);
      // 0.6.0 ended here: c-2 with an expect.json and a half-written file, no verdict, and c-3 never begun.
      for (const name of readdirSync(join(fx.outDir(), "cases", "c-2"))) {
        if (name !== "expect.json") rmSync(join(fx.outDir(), "cases", "c-2", name));
      }
      writeFileSync(join(fx.outDir(), "cases", "c-2", "response.json.tmp.1"), "");
      rmSync(join(fx.outDir(), "cases", "c-3"), { recursive: true });
      asked.length = 0;
      const [rc, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
      expect([rc, proc.stdout]).toEqual([0, ""]);
      expect(asked).toEqual([odd, "stream fine"]);
      expect(verdicts()).toEqual(["pass", verdict, "pass"]);
      expect(existsSync(join(fx.outDir(), "cases", "c-2", "response.json.tmp.1"))).toBe(false);
      // And again: the recorded case is done, and counted as a run without a stop counts it.
      asked.length = 0;
      expect((await fx.invoke(plan, { extraArgv: ["--resume"] }))[0]).toBe(0);
      expect([asked.length, at(fx.read("results.json"), "summary", "attempted")]).toEqual([0, 3]);
      expect(await verified()).toBe(0);
    }
  });

  test("counts toward the infra-rate abort", async () => {
    const plan = await planOf([...Array<string>(9).fill("stream broken"), "stream fine"]);
    put(dict(plan, "execution"), "infra_rate_abort", 0.25);
    const [rc, payload] = await fx.invoke(plan);
    expect([rc, asked.length]).toEqual([5, 8]);
    expect(at(payload, "error")).toContain("infra verdicts are 100%");
  });

  test.skipIf(process.getuid?.() === 0)("a disk that takes no write ends the run, and no later case is sent", async () => {
    const plan = await planOf(["fine", "fine"]);
    const dir = join(fx.outDir(), "cases", "c-1");
    fx.addCleanup(() => existsSync(dir) && chmodSync(dir, 0o755));
    setOnCall(() => chmodSync(dir, 0o555));
    const [rc, payload] = await fx.invoke(plan);
    expect([rc, asked.length]).toEqual([1, 1]);
    expect(at(payload, "error")).toStartWith("internal error: ");
    expect(existsSync(join(dir, "verdict.json"))).toBe(false);
  });

  /** run_cases with `executeCase` replaced for c-1: it runs `body` (which throws). */
  const patched = async (plan: Dict, body: string): Promise<{ code: number; signal: unknown; stdout: string; stderr: string }> => {
    const script = join(fx.tmp, "patched.ts");
    const planPath = join(fx.tmp, "plan.json");
    writeFileSync(planPath, dumps(plan));
    writeFileSync(script, `import * as rc from ${JSON.stringify(join(ROOT, "scripts", "run_cases.ts"))};\n` +
      `import { PyOSError } from ${JSON.stringify(join(ROOT, "scripts", "_pyexc.ts"))};\nvoid PyOSError;\n` +
      `const real = rc.Runner.prototype.executeCase;\n` +
      `rc.Runner.prototype.executeCase = async function (c) {\n  if (c.get("id") !== "c-1") return real.call(this, c);\n  ${body}\n};\n` +
      `process.exit(await rc.main(process.argv.slice(2)));\n`);
    const p = await run([...bunArgv(script), "--plan", planPath, "--out", fx.outDir(RUN_ID)], { env: { EVAL_USER_ID: "abcd-secret" } });
    return p as never;
  };

  test("a refusal, an abort, a Ctrl-C and an OSError are not contained; any other exception is", async () => {
    for (const [body, code] of [
      ['throw new rc.RunnerExit(4, "canary");', 4],
      ['throw new rc.PyBaseExit("KeyboardInterrupt", "KeyboardInterrupt\\n", false);', 1],
      ['throw new PyOSError("[Errno 28] No space left on device", 28);', 1],
      ['throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", errno: -28 });', 1],
    ] as const) {
      const plan = await planOf(["fine", "fine"]);
      rmSync(fx.outDir(), { recursive: true, force: true });
      const p = await patched(plan, body);
      expect([body, p.code, asked.length, p.stderr.includes("recorded as infra_error")]).toEqual([body, code, 0, false]);
    }
  });

  test("what the case had counted is counted as --resume will count it, and a secret in the message is not written", async () => {
    const plan = await planOf(["fine", "fine"]);
    const p = await patched(plan, 'this.attempted += 1; this.crashes += 1; this.scorerErrors += 2; this.routingRows.push(new Map());\n' +
      '  throw new RangeError("bad header value abcd-secret \\ud83d");');
    expect(p.code).toBe(7); // the scorer calls that failed did fail
    const summary = (): JsonValue => at(fx.read("results.json"), "summary");
    const first = dumps(summary());
    expect([at(summary(), "attempted"), dumps(at(summary(), "crash_rate")), at(summary(), "scorer_errors")]).toEqual([2, "0.0", 2]);
    expect(at(fx.read("cases", "c-1", "request.json"), "sent")).toBe(false);
    const error = at(fx.read("cases", "c-1", "response.json"), "error");
    expect(error).toBe("evalup could not process this case (RangeError: bad header value ${EVAL_USER_ID} \ufffd)");
    expect(readFileSync(join(fx.outDir(), "run.log"), "utf8")).not.toContain("abcd-secret");
    expect(p.stderr).not.toContain("abcd-secret");
    const again = await fx.invoke(plan, { extraArgv: ["--resume"], env: { EVAL_USER_ID: "abcd-secret" } });
    expect([again[0], dumps(summary())]).toEqual([7, first]);
  });
});

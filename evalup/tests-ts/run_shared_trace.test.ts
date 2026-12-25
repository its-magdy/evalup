// #195: a single-turn case whose trace id is not its own (stage 6, lane 1: ported from
// tests/test_run_shared_trace.py, deleted).
//
// docs/runner-contract.md §7: when a response's trace id was already returned earlier in the run -- by another
// repeat of the case, or by an earlier case -- every trace-dependent layer of the repeat is `unscorable`, naming the
// id, and it reads no trace. The conversation rule (multi_turn's TestSharedTraceId) is the one being followed.
// Distinct ids must leave a run byte for byte as it was.
import { beforeEach, describe, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";

import { type JsonValue, PyDict, compareCodePoints, dumps, loads } from "../scripts/_pyjson.ts";
import { splitlines } from "../scripts/_pystr.ts";
import { getIn, setIn } from "./fixtures/lane1-util.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { bunArgv, run } from "./support/proc.ts";
import {
  type FakeReply, type Invoked, type InvokeOptions, type RunnerFixture, SCRIPTS, makeCase, makePlan, otlp, pd,
  runnerFixture, span,
} from "./support/runner.ts";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const OTHER = "5bf92f3577b34da6a3ce929d0e0e4737";
const THIRD = "6bf92f3577b34da6a3ce929d0e0e4738";
const HEALTH = "7bf92f3577b34da6a3ce929d0e0e4739";
const TRACE_LAYERS = ["trajectory", "tool_selection", "loops", "authz"];

/** SharedTraceCase: a traced run whose app answers each case request with the next id `use()` names (the health
 * check gets HEALTH), over a store holding one list_invoices call for every id. The body carries the same call for a
 * `traces.source: response` run; a store-read run ignores it. */
interface SharedTraceCase {
  fx: RunnerFixture;
  readonly spans: string;
  use(ids: Iterable<string>): void;
  tracedPlan(cases: PyDict<unknown>[], k?: number): PyDict<unknown>;
  runOk(plan: PyDict<unknown>, opts?: InvokeOptions): Promise<JsonValue | null>;
  assertShared(layers: JsonValue, ...needles: string[]): void;
}

function sharedTraceCase(): SharedTraceCase {
  let sent: Iterator<string> = [][Symbol.iterator]();
  const responder = (path: string): FakeReply => {
    const calls = [{ name: "list_invoices", arguments: "{}" }];
    let tid = HEALTH;
    if (path !== "/health") {
      // next(cls.sent): an exhausted iterator raised StopIteration in the handler, which dropped the connection.
      const n = sent.next();
      if (n.done) throw new Error("StopIteration");
      tid = n.value;
    }
    return [200, pd({ message: "ok", traceId: tid, tool_calls: calls }), {}];
  };
  const fx = runnerFixture(responder);
  const sc: SharedTraceCase = {
    fx,
    get spans() {
      return join(fx.tmp, "spans.json");
    },
    use(ids) {
      sent = ids[Symbol.iterator]();
    },
    tracedPlan(cases, k = 1) {
      for (const c of cases) {
        setIn(c, "expect", "tools", { subset: ["list_invoices"] });
        setIn(c, "expect", "route", "units");
      }
      const plan = makePlan(fx.state, fx.app.baseUrl, cases, { k });
      setIn(plan, "adapter", "traces", {
        source: "otlp-file", convention: "gen_ai",
        correlation: "response-field:traceId",
        location: sc.spans,
        completeness: { quiescence_ms: 10, max_wait_s: 2 },
      });
      setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/health", expect_status: [200] });
      setIn(plan, "capability_matrix", "trajectory", { enabled: true });
      return plan;
    },
    async runOk(plan, opts = {}) {
      const [rc, payload, proc]: Invoked = await fx.invoke(plan, opts);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      return payload;
    },
    assertShared(layers, ...needles) {
      for (const name of TRACE_LAYERS) {
        if (name === "authz" || name === "tool_selection") {
          // Not asserted by these cases: n/a stays n/a.
          assertEqual(getIn(layers, name, "verdict"), "n/a", name);
          continue;
        }
        assertEqual(getIn(layers, name, "verdict"), "unscorable", name);
        for (const needle of ["same trace id", ...needles]) assertIn(needle, getIn(layers, name, "blocked_by"), name);
      }
    },
  };
  beforeEach(() => {
    const items = [TRACE, OTHER, THIRD, HEALTH].flatMap((tid, n) => [
      span(tid, `aaaaaaaaaaaaaa${n}1`, "invoke_agent", "units"),
      span(tid, `aaaaaaaaaaaaaa${n}2`, "execute_tool", "list_invoices"),
    ]);
    writeFileSync(sc.spans, dumps(otlp(items)));
    sc.use([]);
  });
  return sc;
}

const verdictOf = (fx: RunnerFixture, caseId: string): JsonValue => fx.read("cases", caseId, "verdict.json");

describe("TestRepeatsShareOneId", () => {
  // (a) k = 3, one id for all three: the one wait read every repeat's spans under it, so no repeat -- the first
  // included -- is attributable.
  const sc = sharedTraceCase();
  const fx = sc.fx;

  test("test_every_repeat_is_unscorable_and_reads_no_trace", async () => {
    sc.use([TRACE, TRACE, TRACE]);
    await sc.runOk(sc.tracedPlan([makeCase("c-0001")], 3));
    const verdict = verdictOf(fx, "c-0001");
    await subTests((r: JsonValue) => `repeat=${String(getIn(r, "n"))}`, getIn(verdict, "repeats") as JsonValue[],
      (repeat) => {
        sc.assertShared(getIn(repeat, "layers"), TRACE, "repeats 1, 2, 3");
        // The answer still scores: honest degradation, not a lost case. Routing read no trace, and nothing else
        // declares a route, so it is unscored with the shared reason.
        assertEqual(getIn(repeat, "layers", "answer", "verdict"), "pass");
        assertEqual(getIn(repeat, "layers", "routing", "verdict"), "unscored");
        assertIn("same trace id", getIn(repeat, "layers", "routing", "reason"));
        assertEqual(getIn(repeat, "verdict"), "pass");
      });
    assertFalse(getIn(verdict, "trace", "collected"));
    assertIn("same trace id", getIn(verdict, "trace", "reason"));
    assertFalse(existsSync(join(fx.outDir(), "cases", "c-0001", "trace.json")));
  });

  test("test_only_the_repeats_holding_the_repeated_id_are_marked", async () => {
    sc.use([TRACE, OTHER, TRACE]);
    await sc.runOk(sc.tracedPlan([makeCase("c-0001")], 3));
    const repeats = getIn(verdictOf(fx, "c-0001"), "repeats");
    sc.assertShared(getIn(repeats, 0, "layers"), "repeats 1, 3");
    sc.assertShared(getIn(repeats, 2, "layers"), "repeats 1, 3");
    assertEqual(getIn(repeats, 1, "layers", "trajectory", "verdict"), "pass");
    assertEqual(getIn(repeats, 1, "layers", "loops", "verdict"), "pass");
    assertEqual(getIn(repeats, 1, "layers", "routing", "observed_from"), "trace");
  });
});

describe("TestCasesShareOneId", () => {
  // (b) k = 1, a later case returns an earlier case's id.
  const sc = sharedTraceCase();
  const fx = sc.fx;

  test("test_the_later_case_is_unscorable_and_the_first_keeps_its_scores", async () => {
    sc.use([TRACE, OTHER, TRACE]);
    await sc.runOk(sc.tracedPlan([makeCase("c-0001"), makeCase("c-0002"), makeCase("c-0003")]));
    const first = verdictOf(fx, "c-0001");
    // The first holder read the store before the later case was sent: its verdict is final, and it was its own
    // spans it read.
    assertEqual(getIn(first, "layers", "trajectory", "verdict"), "pass");
    assertTrue(getIn(first, "trace", "collected"));
    assertEqual(getIn(verdictOf(fx, "c-0002"), "layers", "trajectory", "verdict"), "pass");
    const third = verdictOf(fx, "c-0003");
    sc.assertShared(getIn(third, "layers"), TRACE, "case c-0001");
    assertEqual(getIn(third, "verdict"), "pass");
    assertFalse(getIn(third, "trace", "collected"));
  });

  test("test_a_resumed_run_catches_an_id_an_adopted_case_returned", async () => {
    // §8: a resume reaches the verdicts a straight run would. c-0002's verdict.json is removed, so --resume adopts
    // c-0001 and sends c-0002 again, in a process that never saw c-0001's response.
    sc.use([TRACE, TRACE]);
    const plan = sc.tracedPlan([makeCase("c-0001"), makeCase("c-0002")]);
    await sc.runOk(plan);
    unlinkSync(join(fx.outDir(), "cases", "c-0002", "verdict.json"));
    sc.use([TRACE]);
    await sc.runOk(plan, { extraArgv: ["--resume"] });
    assertEqual(getIn(verdictOf(fx, "c-0001"), "layers", "trajectory", "verdict"), "pass");
    sc.assertShared(getIn(verdictOf(fx, "c-0002"), "layers"), TRACE, "case c-0001");
  });
});

// TestDistinctIdsUnchanged: (c) Distinct ids: the run tree is byte for byte what it was with the rule switched off,
// the per-run fields in VOLATILE aside. TestDistinctIdsUnchangedAtK3 inherits its test with other cases().

/** What differs between two runs of one plan anyway: the client id minted per request, and the clock. */
const VOLATILE = new Set(["sessionId", "latency_s", "sent_at", "started_at"]);

function stripVolatile(value: JsonValue): JsonValue {
  if (value instanceof PyDict) {
    const out = new PyDict<JsonValue>();
    for (const [key, item] of value) if (!VOLATILE.has(key)) out.set(key, stripVolatile(item));
    return out;
  }
  if (Array.isArray(value)) return value.map(stripVolatile);
  return value;
}

/** Every file under `root`, sorted as Path objects sort (by their parts). */
function rglobFiles(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .map((rel) => join(root, rel))
    .filter((p) => statSync(p).isFile());
}

/** tree(root): relative path -> parsed, volatile-stripped JSON (a .jsonl as its lines), or the raw bytes (as a
 * latin1 string, so == compares them byte for byte); run.log left out. */
function tree(root: string): PyDict<JsonValue> {
  const out = new PyDict<JsonValue>();
  const files = rglobFiles(root).sort((a, b) => compareCodePoints(relative(root, a), relative(root, b)));
  for (const path of files) {
    if (basename(path) === "run.log") continue;
    const raw = readFileSync(path);
    const key = relative(root, path);
    const suffix = extname(path);
    if (suffix === ".json" || suffix === ".yaml") out.set(key, stripVolatile(loads(raw.toString("utf8"))));
    else if (suffix === ".jsonl") {
      out.set(key, splitlines(raw.toString("utf8")).filter((l) => l.trim() !== "").map((l) => stripVolatile(loads(l))));
    } else out.set(key, `bytes:${raw.toString("latin1")}`);
  }
  return out;
}

function distinctIds(cases: () => [PyDict<unknown>[], number]): { sc: SharedTraceCase; body: () => Promise<void> } {
  const sc = sharedTraceCase();
  const fx = sc.fx;

  /** A copy of scripts/ whose runner never finds a shared id: the behaviour before #195, by construction. */
  const scriptsWithoutTheRule = (): string => {
    const plugin = join(fx.tmp, "plugin-before");
    const copy = join(plugin, "scripts");
    cpSync(SCRIPTS, copy, { recursive: true, filter: (src) => basename(src) !== "__pycache__" });
    // A script starts the next with its plugin's own bunfig.toml and tsconfig.json, beside scripts/
    // (CONTRIBUTING.md, "How a script is started").
    for (const name of ["bunfig.toml", "tsconfig.json"]) copyFileSync(join(SCRIPTS, "..", name), join(plugin, name));
    const runner = join(copy, "run_cases.ts");
    const text = readFileSync(runner, "utf8");
    const call = "const shared = this.sharedTraceReasons(records);";
    assertEqual(text.split(call).length - 1, 1);
    // Its scorers stay the plan's, so the plan is one; the runner refuses any but its own.
    const own = "osPath.realpath(scriptsDir) !== osPath.realpath(import.meta.dir)";
    assertEqual(text.split(own).length - 1, 1);
    writeFileSync(runner, text.replace(call, "const shared = records.map(() => null);").replace(own, "false"));
    return copy;
  };

  /** One run of the same plan; only the runner executed differs (the scorers it calls are the plan's, so the plan
   * hash is one). */
  const runTree = async (outRoot: string, scriptsDir = SCRIPTS): Promise<PyDict<JsonValue>> => {
    sc.use([TRACE, OTHER, THIRD]);
    const [cs, k] = cases();
    const plan = sc.tracedPlan(cs, k);
    const planPath = join(fx.tmp, "plan.json");
    writeFileSync(planPath, dumps(plan));
    const out = join(outRoot, plan.get("run_id") as string);
    const proc = await run([...bunArgv(join(scriptsDir, "run_cases.ts")), "--plan", planPath, "--out", out],
      { env: { EVAL_USER_ID: "1" } });
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    return tree(out);
  };

  const body = async (): Promise<void> => {
    const before = await runTree(join(fx.tmp, "before"), scriptsWithoutTheRule());
    const after = await runTree(join(fx.tmp, "after"));
    // The trajectory layer really ran, so the comparison covers it.
    const verdict = after.get("cases/c-0001/verdict.json");
    assertEqual(getIn(verdict, "layers", "trajectory", "verdict"), "pass");
    assertEqual([...before.keys()].sort(compareCodePoints), [...after.keys()].sort(compareCodePoints));
    await subTests((key: string) => `file=${key}`, [...before.keys()], (key) => {
      assertEqual(getIn(before, key), getIn(after, key));
    });
  };
  return { sc, body };
}

describe("TestDistinctIdsUnchanged", () => {
  const { body } = distinctIds(() => [[makeCase("c-0001"), makeCase("c-0002")], 1]);

  test("test_a_distinct_id_run_matches_the_run_without_the_rule", body);
});

describe("TestDistinctIdsUnchangedAtK3", () => {
  // (c) again with k = 3: three repeats, three ids, one wait.
  const { body } = distinctIds(() => [[makeCase("c-0001")], 3]);

  test("test_a_distinct_id_run_matches_the_run_without_the_rule", body);
});

describe("TestNotCollected", () => {
  // (d) The rule needs a collected trace: trace-less runs and `traces.source: response` never meet it.
  const sc = sharedTraceCase();
  const fx = sc.fx;

  test("test_a_trace_less_run_is_untouched_by_a_reused_id", async () => {
    sc.use([TRACE, TRACE, TRACE, TRACE]);
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001"), makeCase("c-0002")], { k: 2 });
    setIn(plan, "adapter", "invocation", "health_check", { method: "POST", path: "/health", expect_status: [200] });
    await sc.runOk(plan);
    for (const caseId of ["c-0001", "c-0002"]) {
      const verdict = verdictOf(fx, caseId);
      assertEqual(getIn(verdict, "verdict"), "pass");
      assertFalse(getIn(verdict, "trace", "expected"));
    }
    const all = rglobFiles(fx.outDir()).filter((p) => p.endsWith(".json")).map((p) => readFileSync(p, "utf8")).join("");
    assertNotIn("same trace id", all);
  });

  test("test_a_response_trace_is_its_own_whatever_id_the_body_carries", async () => {
    // Its spans are built from the response itself, under an id the runner mints per response, so a constant id
    // field shares nothing. Every request, whatever the run sends before the cases, too.
    sc.use({ *[Symbol.iterator]() { for (;;) yield TRACE; } });
    const cases = [makeCase("c-0001"), makeCase("c-0002")];
    for (const c of cases) setIn(c, "expect", "tools", { subset: ["list_invoices"] });
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, { k: 2 });
    setIn(plan, "adapter", "traces", { source: "response" });
    setIn(plan, "capability_matrix", "trajectory", { enabled: true });
    await sc.runOk(plan);
    for (const caseId of ["c-0001", "c-0002"]) {
      const verdict = verdictOf(fx, caseId);
      for (const repeat of getIn(verdict, "repeats") as JsonValue[]) {
        assertEqual(getIn(repeat, "layers", "trajectory", "verdict"), "pass", `('${caseId}', ${String(getIn(repeat, "n"))})`);
      }
      assertTrue(getIn(verdict, "trace", "collected"));
    }
  });
});

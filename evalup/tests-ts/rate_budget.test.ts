// The declared rate budget, adapter.invocation.rate_limit (#76). The budget paces every app call the runner makes,
// retries included, so a rate-limited app never sees more than N calls in a window. With no budget declared,
// nothing the runner sends or writes changes.
//
// TestRateBudgetUnit and TestRateLimitValidation are in-process, on scripts/run_cases.ts (stage 3). drive() draws
// from tests-ts/pyrandom.ts, Python's random.Random, so each seed's calls and latencies are the ones the Python test
// drew. TestPacedRun starts the runner as a subprocess against a real HTTP server (stage 6, lane 1: ported from
// tests/test_rate_budget.py, deleted).
import { describe, expect, test } from "bun:test";

import { join } from "node:path";
import { type JsonValue, type PyDict, float, loads } from "../scripts/_pyjson.ts";
import { readText, splitlines } from "../scripts/_pystr.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { getIn, monotonic, setIn, shlexSplit, sortedKeys } from "./fixtures/lane1-util.ts";
import { PyRandom } from "./pyrandom.ts";
import {
  assertEqual, assertFalse, assertGreaterEqual, assertIn, assertLessEqual, assertNotIn, assertTrue,
} from "./support/assert.ts";
import { FakeApp, type FakeReply, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { jd } from "./twins.ts";

/** FakeClock: a clock that moves only when the budget sleeps or a call takes time. */
class FakeClock {
  now = 1000.0;
  readonly call = (): number => this.now;
  readonly sleep = (seconds: number): void => {
    expect(seconds).toBeGreaterThan(0);
    this.now += seconds;
  };
}

/** most_in_any_window. */
function mostInAnyWindow(timesIn: readonly number[], window: number): number {
  const times = [...timesIn].sort((a, b) => a - b);
  let best = 0;
  for (const t of times) best = Math.max(best, times.filter((u) => t <= u && u < t + window).length);
  return best;
}

describe("TestRateBudgetUnit", () => {
  /** drive: `calls` calls with random latencies through one budget; (start, finish) per call. */
  const drive = async (spec: PyDict, calls: number, seed: number): Promise<[number, number][]> => {
    const clock = new FakeClock();
    const rng = new PyRandom(seed);
    const budget = new run_cases.RateBudget(spec, clock.call, clock.sleep);
    const spans: [number, number][] = [];
    const send = (): string => {
      const start = clock.now;
      clock.now += rng.choice([0.0, 0.01, 0.3, 2.0, 7.5]);
      spans.push([start, clock.now]);
      if (rng.random() < 0.3) throw new run_cases.TransportError("timeout", "timed out");
      return "ok";
    };
    for (let i = 0; i < calls; i++) {
      try {
        await budget.call(send);
      } catch (e) {
        if (!(e instanceof run_cases.TransportError)) throw e;
      }
      clock.now += rng.choice([0.0, 0.0, 0.5, 3.0]);
    }
    return spans;
  };

  test("test_no_window_receives_more_than_n", async () => {
    for (let seed = 0; seed < 25; seed++) {
      const spans = await drive(jd('{"requests": 4, "window_s": 10}'), 60, seed);
      expect(spans.length).toBe(60);
      for (const pick of [0, 1]) expect(mostInAnyWindow(spans.map((s) => s[pick] as number), 10)).toBeLessThanOrEqual(4);
      for (let i = 0; i < spans.length - 4; i++) {
        expect((spans[i + 4] as [number, number])[0] - (spans[i] as [number, number])[1]).toBeGreaterThanOrEqual(10 - 1e-9);
      }
    }
  });

  test("test_min_interval_runs_from_the_previous_finish", async () => {
    for (let seed = 0; seed < 10; seed++) {
      const spans = await drive(jd('{"min_interval_s": 3}'), 30, seed);
      for (let i = 0; i + 1 < spans.length; i++) {
        expect((spans[i + 1] as [number, number])[0] - (spans[i] as [number, number])[1]).toBeGreaterThanOrEqual(3 - 1e-9);
      }
    }
  });

  test("test_both_forms_hold_at_once", async () => {
    const spans = await drive(jd('{"min_interval_s": 1, "requests": 3, "window_s": 20}'), 40, 7);
    expect(mostInAnyWindow(spans.map(([s]) => s), 20)).toBeLessThanOrEqual(3);
    for (let i = 0; i + 1 < spans.length; i++) {
      expect((spans[i + 1] as [number, number])[0] - (spans[i] as [number, number])[1]).toBeGreaterThanOrEqual(1 - 1e-9);
    }
  });

  test("test_the_first_call_never_waits", async () => {
    const clock = new FakeClock();
    const budget = new run_cases.RateBudget(jd('{"requests": 1, "window_s": 600}'), clock.call, clock.sleep);
    expect(await budget.call(() => "x")).toBe("x");
    expect(clock.now).toBe(1000.0);
    expect(budget.waitS()).toBe(600);
  });

  test("test_floor", () => {
    const n = (x: unknown): number => (x as { value: number }).value;
    const budget = new run_cases.RateBudget(jd('{"requests": 20, "window_s": 600}'));
    expect(n(budget.floorS(20))).toBe(0);
    expect(n(budget.floorS(21))).toBe(600);
    expect(n(budget.floorS(60))).toBe(1200);
    expect(n(budget.floorS(61))).toBe(1800);
    const both = new run_cases.RateBudget(jd('{"min_interval_s": 40, "requests": 20, "window_s": 600}'));
    expect(n(both.floorS(21))).toBe(800);
    expect(n(both.floorS(1))).toBe(0);
    expect(n(new run_cases.RateBudget(jd('{"min_interval_s": 2, "requests": 20, "window_s": 600}')).floorS(25))).toBe(608);
    // floor_s is a float, as Python's float(floor).
    expect(budget.floorS(20)).toEqual(float(0));
  });

  test("test_floor_is_what_the_budget_does", async () => {
    for (const spec of ['{"min_interval_s": 2, "requests": 20, "window_s": 600}',
      '{"min_interval_s": 40, "requests": 20, "window_s": 600}', '{"requests": 3, "window_s": 10}',
      '{"min_interval_s": 1.5}']) {
      for (const calls of [1, 2, 3, 4, 7, 21, 25, 41]) {
        const clock = new FakeClock();
        const budget = new run_cases.RateBudget(jd(spec), clock.call, clock.sleep);
        const starts: number[] = [];
        for (let i = 0; i < calls; i++) await budget.call(() => starts.push(clock.now));
        const floor = (budget.floorS(calls) as { value: number }).value;
        expect(Math.abs((starts.at(-1) as number) - (starts[0] as number) - floor)).toBeLessThan(5e-8);
      }
    }
  });
});

describe("TestRateLimitValidation", () => {
  const assertRefused = (block: unknown, fragment: string): void => {
    let caught: unknown = null;
    try {
      run_cases.validateRateLimit(block);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(run_cases.RunnerExit);
    expect((caught as run_cases.RunnerExit).code).toBe(run_cases.EXIT_INPUT);
    expect((caught as run_cases.RunnerExit).message).toContain(fragment);
  };

  test("test_accepted", () => {
    for (const block of [null, jd('{"min_interval_s": 2}'), jd('{"requests": 20, "window_s": 600}'),
      jd('{"min_interval_s": 0.5, "requests": 1, "window_s": 1}')]) {
      run_cases.validateRateLimit(block);
    }
  });

  test("test_refused", () => {
    const cases: [unknown, string][] = [
      ["20/10m", "must be an object"],
      [jd("{}"), "declares no budget"],
      [jd('{"requests": null}'), "declares no budget"],
      [jd('{"per_minute": 5}'), "unknown key(s)"],
      [jd('{"min_interval_s": 0}'), "min_interval_s must be"],
      [jd('{"min_interval_s": -1}'), "min_interval_s must be"],
      [jd('{"min_interval_s": true}'), "min_interval_s must be"],
      [jd('{"min_interval_s": Infinity}'), "min_interval_s must be"],
      [jd('{"requests": 1, "window_s": 1e9}'), "window_s must be"],
      [jd('{"requests": 20}'), "go together"],
      [jd('{"window_s": 600}'), "go together"],
      [jd('{"requests": 0, "window_s": 600}'), "requests must be"],
      [jd('{"requests": 2.5, "window_s": 600}'), "requests must be"],
      [jd('{"requests": 20, "window_s": "600"}'), "window_s must be"],
    ];
    for (const [block, fragment] of cases) assertRefused(block, fragment);
  });
});

/** ArrivalLog: a responder that records when each request arrived and answers 429 to every third chat request, so
 * retries are part of the traffic. */
class ArrivalLog {
  readonly arrivals: number[] = [];
  asks = 0;
  readonly every: number;
  constructor(every = 3) {
    this.every = every;
  }
  readonly respond = (path: string): FakeReply => {
    this.arrivals.push(monotonic());
    if (path === "/") return [200, pd({ message: "up" }), {}];
    this.asks += 1;
    if (this.every && this.asks % this.every === 0) return [429, pd({ error: "slow down" }), {}];
    return [200, pd({ message: "ok" }), {}];
  };
}

/** The events of run.log, one JSON object per line. */
const events = (rows: JsonValue[]): JsonValue[] => rows.map((r) => getIn(r, "event"));

describe("TestPacedRun", () => {
  const fx = runnerFixture();

  const runWith = async (responder: ArrivalLog, rateLimit: unknown, opts: { cases?: number;
    extraArgv?: string[]; declareNull?: boolean } = {}): Promise<JsonValue> => {
    const app = await FakeApp.start(responder.respond);
    fx.addCleanup(() => app.close());
    const n = opts.cases ?? 4;
    const plan = makePlan(fx.state, app.baseUrl,
      Array.from({ length: n }, (_, i) => makeCase(`c-${String(i).padStart(4, "0")}`)));
    setIn(plan, "execution", "max_attempts", 3);
    setIn(plan, "execution", "backoff_s", [0, 0]);
    if (rateLimit !== null || opts.declareNull) setIn(plan, "adapter", "invocation", "rate_limit", rateLimit);
    const [rc, payload, proc] = await fx.invoke(plan, { extraArgv: opts.extraArgv ?? [] });
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return payload;
  };

  // Every line a JSON object, as run_log() read it (no blank line skipped).
  const runLog = (): JsonValue[] => splitlines(readText(join(fx.outDir(), "run.log"))).map((l) => loads(l));

  test("test_no_window_receives_more_than_n_retries_included", async () => {
    const app = new ArrivalLog();
    await runWith(app, { requests: 2, window_s: 0.5 }, { cases: 5 });
    // Health check + 5 cases, asks 3 and 6 a 429 retried: 8 calls.
    assertEqual(app.arrivals.length, 1 + 5 + 2);
    assertLessEqual(mostInAnyWindow(app.arrivals, 0.5), 2);
    const retries = runLog().filter((r) => getIn(r, "event") === "retry");
    assertEqual(retries.length, 2);
    assertTrue(events(runLog()).some((e) => e === "pace"));
    const manifest = fx.read("manifest.yaml");
    assertEqual(getIn(manifest, "invocation", "rate_limit"), { requests: 2, window_s: 0.5 });
    // Pacing is transport: the verdicts are the unpaced run's.
    assertEqual(new Set(fx.jsonl("verdicts_for_stats.jsonl").map((v) => getIn(v, "verdict"))), new Set(["pass"]));
  });

  test("test_a_conversation_restart_is_paced", async () => {
    // A 429 on a turn restarts the whole conversation (multi-turn.md §3); every resent turn is an attempt the
    // budget counts.
    const app = new ArrivalLog();
    const server = await FakeApp.start(app.respond);
    fx.addCleanup(() => server.close());
    const cases = [];
    for (let i = 0; i < 2; i++) {
      const c = makeCase(`c-convo-${String(i).padStart(2, "0")}`);
      setIn(c, "input", { turns: [{ user: "first" }, { user: "second" }] });
      cases.push(c);
    }
    const plan = makePlan(fx.state, server.baseUrl, cases);
    setIn(plan, "execution", "max_attempts", 3);
    setIn(plan, "execution", "backoff_s", [0, 0]);
    setIn(plan, "adapter", "invocation", "conversation", { style: "client-id" });
    setIn(plan, "adapter", "invocation", "rate_limit", { requests: 2, window_s: 0.5 });
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // Health check, 2 turns, then a 429 on turn 1 and both turns again.
    assertEqual(app.arrivals.length, 1 + 2 + 1 + 2);
    assertLessEqual(mostInAnyWindow(app.arrivals, 0.5), 2);
    assertTrue(runLog().some((r) => getIn(r, "event") === "retry"
      && (r as PyDict).get("restart") === "conversation"));
  });

  test("test_min_interval", async () => {
    const app = new ArrivalLog(0);
    await runWith(app, { min_interval_s: 0.2 }, { cases: 3 });
    const gaps = app.arrivals.slice(1).map((b, i) => b - (app.arrivals[i] as number));
    assertEqual(gaps.length, 3);
    assertGreaterEqual(Math.min(...gaps), 0.2);
  });

  test("test_no_budget_writes_what_it_always_did", async () => {
    const app = new ArrivalLog();
    await runWith(app, null, { cases: 5 });
    assertEqual(app.arrivals.length, 8);
    assertFalse(events(runLog()).some((e) => e === "pace"));
    const manifest = fx.read("manifest.yaml");
    assertEqual(sortedKeys(getIn(manifest, "invocation")),
      ["mode", "response_format", "sse", "timeout_enforced", "timeout_s", "url"]);
  });

  test("test_a_null_block_is_no_budget", async () => {
    const app = new ArrivalLog();
    await runWith(app, null, { cases: 5, declareNull: true });
    assertEqual(app.arrivals.length, 8);
    assertNotIn("rate_limit", getIn(fx.read("manifest.yaml"), "invocation"));
  });

  test("test_dry_run_states_the_pace", async () => {
    const payload = await runWith(new ArrivalLog(), { requests: 2, window_s: 600 },
      { cases: 5, extraArgv: ["--dry-run"] });
    assertEqual(getIn(payload, "app_calls_planned"), 5);
    assertEqual(getIn(payload, "app_calls_max"), 15);
    assertEqual(getIn(payload, "pace_floor_s"), 1200); // calls 3 and 5
    assertEqual(getIn(payload, "pace_max_s"), 7 * 600);
    assertEqual(getIn(payload, "rate_limit"), { requests: 2, window_s: 600 });
    assertIn("retries included", getIn(payload, "pace_note"));
    // #144: 1200 s fits under the 30-minute background cap.
    assertNotIn("resume_expected", payload);
  });

  test("test_a_pace_at_the_background_cap_says_a_resume_is_coming", async () => {
    // #144: 7 calls at 2 per 600 s is a 1800 s floor -- the cap itself, and latency adds to it.
    const payload = await runWith(new ArrivalLog(), { requests: 2, window_s: 600 },
      { cases: 7, extraArgv: ["--dry-run"] });
    assertEqual(getIn(payload, "pace_floor_s"), 1800);
    const block = getIn(payload, "resume_expected");
    assertEqual(getIn(block, "gap_s"), 600);
    const argv = shlexSplit(getIn(block, "command") as string);
    assertEqual(argv.slice(0, 4), ["evalup", "run-cases", "--plan", join(fx.tmp, "plan.json")]);
    assertEqual(argv.slice(4, 7), ["--out", getIn(payload, "out"), "--resume"]);
    assertEqual(argv[7], "--not-before");
    assertNotIn("--baseline-verdicts", argv);
    assertIn("no new holdout look", getIn(block, "note"));
    assertIn("600 s", getIn(block, "note"));
  });

  test("test_dry_run_without_a_budget_is_unchanged", async () => {
    const payload = await runWith(new ArrivalLog(), null, { extraArgv: ["--dry-run"] });
    for (const key of ["rate_limit", "pace_floor_s", "pace_max_s", "pace_note"]) assertNotIn(key, payload);
  });

  test("test_a_malformed_budget_is_exit_2_before_any_call", async () => {
    const app = new ArrivalLog();
    const server = await FakeApp.start(app.respond);
    fx.addCleanup(() => server.close());
    const plan = makePlan(fx.state, server.baseUrl);
    setIn(plan, "adapter", "invocation", "rate_limit", { requests: 20 });
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 2, proc.stdout + proc.stderr);
    assertIn("go together", getIn(payload, "error"));
    assertEqual(app.arrivals, []);
  });
});

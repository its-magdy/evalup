// tests/test_rate_budget.py's in-process tests, on scripts/run_cases.ts (stage 3): TestRateBudgetUnit and
// TestRateLimitValidation. The rest of the file starts the runner as a subprocess and runs against run_cases.ts
// through the oracle. drive() draws from tests-ts/pyrandom.ts, Python's random.Random, so each seed's calls and
// latencies are the ones the Python test drew.
import { describe, expect, test } from "bun:test";

import { type PyDict, float } from "../scripts/_pyjson.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { PyRandom } from "./pyrandom.ts";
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

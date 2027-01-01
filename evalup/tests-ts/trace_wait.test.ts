// #337: validate-cases --adapter warns about a quiet window a late span can outlast, or one no run can see. It never
// fails a suite for it, --strict included; a value the runner cannot compare is an error here and refused by it.
import { describe, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, dumps } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { assertEqual, assertIn, assertNotIn, assertTrue, withSubTests } from "./support/assert.ts";
import { makeAdapter, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { findingOf, findingsOf, goodCase, validateFixture } from "./fixtures/lane3-validate.ts";
import { at } from "./twins.ts";

const CODES = ["trace_wait_default", "quiescence_below_batch_delay", "max_wait_not_above_quiescence"];
const STORE = { source: "otlp-file", location: "/spans.jsonl", convention: "gen_ai", correlation: "traceparent-echo" };

describe("TestTraceWaitWarnings", () => {
  const fx = validateFixture();

  /** The findings about the wait, as [code, severity], for an adapter with these `traces`. */
  const waitFindings = async (traces: unknown, ...extra: string[]): Promise<[string[], number, JsonValue | null]> => {
    const adapter = makeAdapter("http://x", { schema_version: 1, environment: { kind: "mocked" }, traces });
    const [rc, out, err] = await fx.validate([goodCase()], "--adapter", fx.writeJson("adapter.json", adapter), ...extra);
    assertEqual(err, "");
    const found = findingsOf(out).filter((f) => CODES.includes(f.get("code") as string));
    for (const f of found) assertEqual([f.get("severity"), f.get("case_id")], ["WARN", null]);
    return [found.map((f) => f.get("code") as string), rc, out];
  };
  const store = (completeness: unknown): unknown => ({ ...STORE, completeness });

  test("test_each_wait_and_what_it_says", async () => {
    const [ZERO, LOW, NEVER] = CODES as [string, string, string];
    const cases: [unknown, string[]][] = [
      [{ quiescence_ms: 6000, max_wait_s: 30 }, []],
      [{ quiescence_ms: 5000 }, []],
      [{}, []],
      [null, []],
      [{ quiescence_ms: null, max_wait_s: null }, []],
      [{ quiescence_ms: 4999 }, [LOW]],
      [{ quiescence_ms: float(500.5) }, [LOW]],
      [{ quiescence_ms: -1 }, [LOW]],
      [{ quiescence_ms: true }, [LOW]],
      [{ quiescence_ms: 0 }, [ZERO]],
      [{ quiescence_ms: false }, [ZERO]],
      [{ quiescence_ms: "" }, [ZERO]],
      [{ max_wait_s: 0 }, [ZERO]],
      [{ max_wait_s: 6 }, [NEVER]],
      [{ max_wait_s: 7 }, []],
      [{ quiescence_ms: 30000 }, [NEVER]],
      [{ quiescence_ms: 0, max_wait_s: 3 }, [ZERO, NEVER]],
      [{ quiescence_ms: 3000, max_wait_s: 3 }, [LOW, NEVER]],
    ];
    await withSubTests(async (subTest) => {
      for (const [completeness, codes] of cases) {
        await subTest(dumps(pd(completeness)), async () => {
          for (const source of ["otlp-file", "jaeger"]) {
            for (const flags of [[], ["--strict"]]) {
              const [found, rc] = await waitFindings({ ...(store(completeness) as object), source, location: source === "jaeger" ? "http://h" : "/spans.jsonl" }, ...flags);
              assertEqual([found, rc], [codes, 0]);
            }
          }
        });
      }
    });
  });

  test("test_the_messages_name_the_value_the_default_and_what_to_set", async () => {
    const [, , low] = await waitFindings(store({ quiescence_ms: 1000 }));
    const said = findingOf(low, "quiescence_below_batch_delay").get("message") as string;
    for (const part of ["is 1000, below the 5000 ms", "a forbidden tool call", "such as 6000", "only if the app sends each span"]) {
      assertIn(part, said);
    }
    const [, , never] = await waitFindings(store({ max_wait_s: 3 }));
    assertIn("max_wait_s (3 s) is not above quiescence_ms (6000 ms, the default)",
      findingOf(never, "max_wait_not_above_quiescence").get("message"));
    const [, , zero] = await waitFindings(store({ quiescence_ms: 0 }));
    assertIn("the default, 6000 ms, applies", findingOf(zero, "trace_wait_default").get("message"));
  });

  test("test_only_a_true_spans_sent_at_once_stops_the_batch_delay_warning_and_no_other", async () => {
    const [ZERO, LOW, NEVER] = CODES as [string, string, string];
    for (const [completeness, codes] of [[{ quiescence_ms: 500, spans_sent_at_once: true }, []],
      [{ quiescence_ms: 500, spans_sent_at_once: false }, [LOW]], [{ quiescence_ms: 500, spans_sent_at_once: null }, [LOW]],
      [{ quiescence_ms: 0, spans_sent_at_once: true }, [ZERO]],
      [{ quiescence_ms: 500, max_wait_s: float(0.5), spans_sent_at_once: true }, [NEVER]]] as [unknown, string[]][]) {
      assertEqual((await waitFindings(store(completeness))).slice(0, 2), [codes, 0]);
    }
    for (const value of ["true", 1, [true], ""]) {
      const [found, rc, out] = await waitFindings(store({ quiescence_ms: 500, spans_sent_at_once: value }));
      assertEqual([found, rc], [[LOW], 0]);
      assertEqual(findingOf(out, "bad_spans_sent_at_once").get("severity"), "WARN");
    }
  });

  test("test_an_app_with_no_store_to_wait_for_is_told_nothing", async () => {
    const low = { quiescence_ms: 0, max_wait_s: 1 };
    for (const traces of [null, {}, { source: "none", completeness: low }, { source: "view-only", completeness: low },
      { source: "response", convention: "gen_ai", correlation: "none", completeness: low }, { ...STORE, correlation: "none",
        completeness: { quiescence_ms: "3000" } }, { ...STORE, convention: "openinference", completeness: low }]) {
      const [found, rc] = await waitFindings(traces);
      assertEqual([traces, found, rc], [traces, [], 0]);
    }
  });

  test("test_errors_stay_ahead_of_it", async () => {
    const adapter = makeAdapter("http://x", { schema_version: 1, environment: { kind: "mocked" },
      traces: store({ quiescence_ms: 100 }) });
    const [rc, out] = await fx.validate([goodCase(undefined, { test_type: "NOPE" })], "--adapter",
      fx.writeJson("adapter.json", adapter));
    assertEqual([rc, fx.codes(out)], [1, ["bad_test_type", "quiescence_below_batch_delay"]]);
  });

  test("test_a_value_no_run_can_compare_is_an_error_and_not_a_warning_too", async () => {
    for (const [traces, field] of [[store({ quiescence_ms: "3000" }), "traces.completeness.quiescence_ms"],
      [store({ max_wait_s: [30] }), "traces.completeness.max_wait_s"], [store("fast"), "traces.completeness"],
      [{ ...STORE, location: 7 }, "traces.location"], ["otlp-file", "traces"]] as [unknown, string][]) {
      const [found, rc, out] = await waitFindings(traces);
      assertEqual([found, rc], [[], 1]);
      assertIn(`adapter.${field} must be`, findingOf(out, "unknown_value").get("message"));
      assertNotIn("3000", findingOf(out, "unknown_value").get("message"));
    }
  });
});

describe("TestTheRunnerAgrees", () => {
  const fx = runnerFixture();
  const dryRun = async (completeness: unknown, traces: object = {}) => {
    const spans = join(fx.tmp, "spans.jsonl");
    writeFileSync(spans, "");
    return fx.invoke(makePlan(fx.state, fx.app.baseUrl, null, {
      adapter: makeAdapter(fx.app.baseUrl, { traces: { ...STORE, location: spans, completeness, ...traces } }),
    }), { extraArgv: ["--dry-run"], env: { EVALUP_TRUST_ADAPTER: "1" } });
  };

  test("test_a_value_it_cannot_compare_is_refused_before_anything_is_sent", async () => {
    for (const [completeness, traces, field] of [[{ quiescence_ms: "3000" }, {}, "completeness.quiescence_ms"],
      [{ max_wait_s: { s: 30 } }, {}, "completeness.max_wait_s"], ["fast", {}, "completeness"], [7, {}, "completeness"],
      [{}, { location: [7] }, "location"]] as [unknown, object, string][]) {
      const [rc, payload, proc] = await dryRun(completeness, traces);
      assertEqual([rc, proc.stderr], [3, ""], proc.stdout);
      assertIn(`adapter.traces.${field} must be`, at(payload, "error"));
      assertEqual(fx.app.calls.length, 0);
    }
  });

  test("test_spans_sent_at_once_changes_nothing_in_a_run", async () => {
    const floors: unknown[] = [];
    for (const extra of [{}, { spans_sent_at_once: true }, { spans_sent_at_once: "yes" }]) {
      const [rc, payload, proc] = await dryRun({ quiescence_ms: 500, ...extra });
      assertEqual([rc, proc.stderr], [0, ""], proc.stdout);
      floors.push(at(payload, "wait_floor_s"));
    }
    assertEqual(floors, [floors[0], floors[0], floors[0]]);
  });

  test("test_what_it_took_before_it_still_takes_and_warns_where_the_validator_does", async () => {
    for (const [completeness, warned] of [[{ quiescence_ms: 0 }, false], [{ quiescence_ms: true }, false], [{ max_wait_s: false }, false],
      [{ max_wait_s: 6 }, true], [{ quiescence_ms: "" }, false], [{ quiescence_ms: 3000, max_wait_s: 3 }, true]] as [unknown, boolean][]) {
      const [rc, , proc] = await dryRun(completeness);
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual(proc.stderr.includes("is not above quiescence_ms"), warned);
      assertTrue(proc.stderr.split("is not above quiescence_ms").length <= 2);
    }
  });
});

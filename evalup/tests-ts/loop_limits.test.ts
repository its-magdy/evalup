// #308: the loop check fails a case only against a limit somebody set, and a call whose arguments the trace does not
// carry is unknown, never identical to another. No Python twin.
//
// Three parts: evalup detect-loops by itself (every way a right answer was failed, and the opposite risks), the
// profile's `loop_limits` through convert-suite and make-plan, and the runner end to end against a fake app whose
// reply lists its tool calls (`traces.source: response`): one turn, k > 1, a conversation, --verify.
import { describe, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { hasReportOnlyLoops, loopsReportOnly } from "../scripts/run_cases.ts";
import { LicenceApp, conversationFixture, licenceCase } from "./fixtures/lane4-multi_turn.ts";
import { dict, put, withItems } from "./fixtures/lane4-util.ts";
import { ScorerFixture, rep, runScript } from "./fixtures/lane2-scorer.ts";
import { assertEqual, assertIn, assertNotIn } from "./support/assert.ts";
import type { Responder } from "./support/http.ts";
import { ROOT, cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

const QUICKSTART = join(ROOT, "examples", "quickstart");

/** The row a trajectory with nothing to report has always had: no key added. */
const cleanRow = (total: number): Record<string, unknown> =>
  ({ layer: "loops", verdict: "pass", total_calls: total, findings: [], identical_repeats: [], heavy_tools: [] });

const has = (row: unknown, key: string): boolean => (row as PyDict).has(key);

// The trajectories, as normalize-trace writes a call: `args` null when the trace carries no arguments.
const NO_ARGS = (n = 3): unknown[] => rep({ name: "get_weather", args: null }, n);
const RUNAWAY = (n = 5): unknown[] => rep({ name: "search", args: { q: "same" } }, n);
const SIX_SEARCHES = (): unknown[] => ["a", "b", "c", "d", "e", "f"].map((q) => ({ name: "search", args: { q } }));
const SIXTEEN = (): unknown[] => Array.from({ length: 16 }, (_, i) => ({ name: `tool_${i}`, args: { i } }));
const HEALTHY = (): unknown[] => [{ name: "search", args: { q: "a" } }, { name: "lookup", args: { id: 1 } }];

describe("detect-loops: arguments the trace does not carry are unknown", () => {
  const fx = new ScorerFixture();
  const loops = async (calls: unknown[], ...argv: (string | number)[]): Promise<PyDict> => {
    const [rc, out, err] = await runScript("detect_loops.py", fx.writeJson("t.json", { tool_calls: calls }), ...argv);
    assertEqual(rc, 0, err);
    return out as PyDict;
  };

  test("three calls with no arguments recorded are never identical, limit or not", async () => {
    const shapes: [string, unknown[]][] = [
      ["args absent", rep({ name: "get_weather" }, 3)],
      ["args null", NO_ARGS()],
      ["unparsed argument JSON", rep({ name: "get_weather", args: { _unparsed: true } }, 3)],
      ["a mix of the three", [{ name: "get_weather" }, { name: "get_weather", args: null },
        { name: "get_weather", args: { _unparsed: true } }]],
    ];
    for (const [what, calls] of shapes) {
      for (const argv of [[], ["--repeat-threshold", 3], ["--repeat-threshold", 2, "--call-budget", 15]]) {
        const out = await loops(calls, ...argv);
        assertEqual(out, { ...cleanRow(3), args_unknown: 3 }, `${what} ${argv.join(" ")}`);
      }
    }
  });

  test("an empty argument object is an answer: three such calls are identical", async () => {
    for (const empty of [{}, ""]) {
      const calls = rep({ name: "get_time", args: empty }, 3);
      let out = await loops(calls, "--repeat-threshold", 3);
      assertEqual(at(out, "verdict"), "fail");
      assertEqual(at(out, "findings"), ["identical-repeat-loop"]);
      assertEqual(at(out, "identical_repeats", 0, "count"), 3);
      assertEqual(has(out, "args_unknown"), false);
      out = await loops(calls);
      assertEqual(at(out, "verdict"), "pass");
      assertEqual(at(out, "report_only"), ["identical-repeat-loop"]);
    }
  });

  test("calls with unknown arguments do not join the known ones", async () => {
    // Two different searches and three with nothing recorded: the three were one "identical" group.
    const calls = [{ name: "search", args: { q: "a" } }, { name: "search", args: { q: "b" } },
      ...rep({ name: "search", args: null }, 3)];
    const out = await loops(calls, "--repeat-threshold", 3);
    assertEqual(out, { ...cleanRow(5), args_unknown: 3 });
    // Two identical known calls and one unknown are not three identical calls.
    const two = [...rep({ name: "search", args: { q: "a" } }, 2), { name: "search" }];
    assertEqual(await loops(two, "--repeat-threshold", 3), { ...cleanRow(3), args_unknown: 1 });
  });

  test("unknown arguments add no distinct argument set, and take none away", async () => {
    const known = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ name: "search", args: { q: i } }));
    // Five known sets and four unknown calls: before, the unknown ones were a sixth set and this was flailing.
    let out = await loops([...known(5), ...rep({ name: "search", args: null }, 4)], "--repeat-threshold", 3);
    assertEqual(out, { ...cleanRow(9), args_unknown: 4 });
    // Six known sets are flailing whatever else is unknown; `count` is every call to the tool.
    out = await loops([...known(6), ...rep({ name: "search", args: null }, 4)], "--repeat-threshold", 3);
    assertEqual(at(out, "findings"), ["possible-flailing"]);
    assertEqual(at(out, "heavy_tools"), [{ tool: "search", count: 10, distinct_arg_sets: 6 }]);
    assertEqual(at(out, "args_unknown"), 4);
  });

  test("the call budget counts every call, arguments known or not", async () => {
    const out = await loops(NO_ARGS(16), "--call-budget", 15);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "findings"), ["call-budget-exceeded"]);
    assertEqual(at(out, "args_unknown"), 16);
  });
});

describe("detect-loops: only a limit somebody set fails", () => {
  const fx = new ScorerFixture();
  const loops = async (calls: unknown[], ...argv: (string | number)[]): Promise<PyDict> => {
    const [rc, out, err] = await runScript("detect_loops.py", fx.writeJson("t.json", { tool_calls: calls }), ...argv);
    assertEqual(rc, 0, err);
    return out as PyDict;
  };

  test("with no flag every finding is reported and none fails", async () => {
    const cases: [string, unknown[], string[]][] = [
      ["six different searches", SIX_SEARCHES(), ["possible-flailing"]],
      ["a 16th call", SIXTEEN(), ["call-budget-exceeded"]],
      ["five identical calls", RUNAWAY(), ["identical-repeat-loop"]],
      ["all three", [...RUNAWAY(3), ...Array.from({ length: 13 }, (_, i) => ({ name: "search", args: { q: i } }))],
        ["identical-repeat-loop", "possible-flailing", "call-budget-exceeded"]],
    ];
    for (const [what, calls, found] of cases) {
      const out = await loops(calls);
      assertEqual(at(out, "verdict"), "pass", what);
      assertEqual(at(out, "findings"), [], what);
      assertEqual(at(out, "report_only"), found, what);
    }
    // The detail is still there to read.
    assertEqual(at(await loops(RUNAWAY()), "identical_repeats", 0, "count"), 5);
    assertEqual(at(await loops(SIX_SEARCHES()), "heavy_tools", 0, "distinct_arg_sets"), 6);
  });

  test("a limit set at the built-in value is a limit set", async () => {
    let out = await loops(RUNAWAY(3), "--repeat-threshold", 3);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "findings"), ["identical-repeat-loop"]);
    assertEqual(has(out, "report_only"), false);
    out = await loops(SIX_SEARCHES(), "--repeat-threshold", 3);
    assertEqual(at(out, "findings"), ["possible-flailing"]);
    out = await loops(SIXTEEN(), "--call-budget", 15);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "findings"), ["call-budget-exceeded"]);
  });

  test("each flag fails only what it measures", async () => {
    // A budget alone: the repeat findings stay reported.
    let out = await loops(SIX_SEARCHES(), "--call-budget", 15);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "report_only"), ["possible-flailing"]);
    out = await loops(RUNAWAY(), "--call-budget", 4);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "findings"), ["call-budget-exceeded"]);
    assertEqual(at(out, "report_only"), ["identical-repeat-loop"]);
    // A repeat threshold alone: the budget stays reported.
    out = await loops(SIXTEEN(), "--repeat-threshold", 3);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "report_only"), ["call-budget-exceeded"]);
  });

  test("a set limit keeps its meaning at other values", async () => {
    // 2 is strict: the first retry fails. 5 tolerates four identical calls and nine distinct sets.
    assertEqual(at(await loops(RUNAWAY(2), "--repeat-threshold", 2), "verdict"), "fail");
    assertEqual(await loops(RUNAWAY(4), "--repeat-threshold", 5, "--call-budget", 15), cleanRow(4));
    const nine = Array.from({ length: 9 }, (_, i) => ({ name: "search", args: { q: i } }));
    assertEqual(await loops(nine, "--repeat-threshold", 5, "--call-budget", 15), cleanRow(9));
    assertEqual(at(await loops([...nine, { name: "search", args: { q: 9 } }], "--repeat-threshold", 5), "findings"),
      ["possible-flailing"]);
    // A higher budget than the built-in one: 16 calls are inside it, and nothing is reported against 15.
    assertEqual(await loops(SIXTEEN(), "--repeat-threshold", 3, "--call-budget", 20), cleanRow(16));
    assertEqual(at(await loops(SIXTEEN(), "--call-budget", 16), "verdict"), "pass");
  });

  test("a trajectory with nothing to report has the row it always had", async () => {
    for (const argv of [[], ["--repeat-threshold", 3], ["--call-budget", 15], ["--repeat-threshold", 3, "--call-budget", 15]]) {
      assertEqual(await loops(HEALTHY(), ...argv), cleanRow(2), argv.join(" "));
      assertEqual(await loops([], ...argv), cleanRow(0), argv.join(" "));
      assertEqual(await loops(RUNAWAY(2), ...argv), cleanRow(2), argv.join(" "));
    }
  });
});

describe("loop_limits: from profile.yaml to the plan", () => {
  const fx = new ScorerFixture();

  const planWith = async (limits: unknown): Promise<[number, PyDict | null]> => {
    const doc = loads(readFileSync(join(QUICKSTART, "converted.json"), "utf8")) as PyDict;
    doc.delete("//");
    // What convert-suite writes: the profile's scoring keys, here loop_limits alone.
    doc.set("scoring", limits === undefined ? new PyDict() : new PyDict([["loop_limits", pd(limits) as JsonValue]]));
    const path = fx.path("converted.json");
    writeFileSync(path, dumps(doc));
    mkdirSync(fx.path("state"), { recursive: true });
    const [rc, out] = await runScript("make_plan.py", path, "--mode", "smoke", "--state-dir", fx.path("state"));
    return [rc, out];
  };

  test("a profile with no loop_limits writes no limit into the plan", async () => {
    for (const none of [undefined, null, {}, { repeat_threshold: null, call_budget: null }]) {
      const [rc, plan] = await planWith(none);
      assertEqual(rc, 0, String(none));
      assertEqual(has(at(plan, "scoring"), "repeat_threshold"), false);
      assertEqual(has(at(plan, "scoring"), "call_budget"), false);
    }
  });

  test("a limit the profile writes reaches the plan, the built-in values included", async () => {
    let [rc, plan] = await planWith({ repeat_threshold: 3, call_budget: 15 });
    assertEqual(rc, 0);
    assertEqual(at(plan, "scoring", "repeat_threshold"), 3);
    assertEqual(at(plan, "scoring", "call_budget"), 15);
    [rc, plan] = await planWith({ call_budget: 40 });
    assertEqual(rc, 0);
    assertEqual(at(plan, "scoring", "call_budget"), 40);
    assertEqual(has(at(plan, "scoring"), "repeat_threshold"), false);
    [rc, plan] = await planWith({ repeat_threshold: 2 });
    assertEqual(rc, 0);
    assertEqual(at(plan, "scoring", "repeat_threshold"), 2);
    assertEqual(has(at(plan, "scoring"), "call_budget"), false);
  });

  test("a loop_limits evalup cannot read stops the plan", async () => {
    const bad: [unknown, string][] = [
      [3, "got 3"], [[3, 15], "got [3, 15]"], ["3", "got '3'"],
      [{ repeat_threshold: 3, max_calls: 15 }, "unknown key(s): max_calls"],
      [{ repeat_threshold: 1 }, "repeat_threshold is 1"], [{ repeat_threshold: "3" }, "repeat_threshold is '3'"],
      [{ repeat_threshold: 2.5 }, "repeat_threshold is 2.5"], [{ repeat_threshold: true }, "repeat_threshold is True"],
      [{ call_budget: 0 }, "call_budget is 0"], [{ call_budget: -1 }, "call_budget is -1"],
    ];
    for (const [limits, said] of bad) {
      const [rc, out] = await planWith(limits);
      assertEqual(rc, 2, said);
      assertIn("profile.yaml loop_limits", at(out, "error"));
      assertIn(said, at(out, "error"));
    }
  });

  test("convert-suite carries the block as written", async () => {
    const state = fx.path("state");
    cpSync(join(QUICKSTART, ".evalup"), state, { recursive: true });
    let [rc, out, err] = await runScript("convert_suite.py", state);
    assertEqual(rc, 0, err);
    assertEqual(has(at(out, "scoring"), "loop_limits"), false);
    appendFileSync(join(state, "profile.yaml"), "\nloop_limits:\n  repeat_threshold: 3\n  call_budget: 15\n");
    [rc, out, err] = await runScript("convert_suite.py", state);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "scoring", "loop_limits"), { repeat_threshold: 3, call_budget: 15 });
  });

  test("a limit written under a name evalup does not read stops convert-suite", async () => {
    const nearMisses: [string, string][] = [
      ["loop_limit:\n  repeat_threshold: 3\n", "`loop_limit`"],
      ["Loop_Limits:\n  repeat_threshold: 3\n", "`Loop_Limits`"],
      ["loop-limits:\n  call_budget: 15\n", "`loop-limits`"],
      ["repeat_threshold: 3\n", "`repeat_threshold`"],
      ["call_budget: 15\n", "`call_budget`"],
      ["repeat_threshold: 3\ncall_budget: 15\n", "`repeat_threshold`, `call_budget`"],
      ["scoring:\n  loop_limits:\n    repeat_threshold: 3\n", "`scoring.loop_limits`"],
      ["scoring:\n  repeat_threshold: 3\n  call_budget: 15\n", "`scoring.repeat_threshold`, `scoring.call_budget`"],
      // Beside a block that is read, the stray key is still a limit that would not be set.
      ["loop_limits:\n  repeat_threshold: 3\ncall_budget: 15\n", "`call_budget`"],
    ];
    for (const [yaml, named] of nearMisses) {
      const state = fx.path(`state-${nearMisses.findIndex(([y]) => y === yaml)}`);
      cpSync(join(QUICKSTART, ".evalup"), state, { recursive: true });
      appendFileSync(join(state, "profile.yaml"), `\n${yaml}`);
      const [rc, out] = await runScript("convert_suite.py", state);
      assertEqual(rc, 2, yaml);
      assertIn("profile.yaml", at(out, "error"));
      assertIn(`${named} is not a key evalup reads`, at(out, "error"));
      assertIn("top-level `loop_limits: {repeat_threshold: N, call_budget: N}`", at(out, "error"));
    }
    // A `scoring` block of the owner's own, with no loop limit in it, is still carried past.
    const state = fx.path("state-own");
    cpSync(join(QUICKSTART, ".evalup"), state, { recursive: true });
    appendFileSync(join(state, "profile.yaml"), "\nscoring:\n  notes: ours\n");
    const [rc, out, err] = await runScript("convert_suite.py", state);
    assertEqual(rc, 0, err);
    assertEqual(has(at(out, "scoring"), "loop_limits"), false);
  });
});

/** A fake app whose answer is always right ("ok") and whose reply lists the tool calls its question names. */
const SHAPES: Record<string, unknown[]> = {
  noargs: rep({ name: "get_weather" }, 3),
  partly: [{ name: "search", arguments: { q: "a" } }, { name: "search", arguments: { q: "b" } },
    ...rep({ name: "search" }, 3)],
  sixsearch: ["a", "b", "c", "d", "e", "f"].map((q) => ({ name: "search", arguments: { q } })),
  sixteen: Array.from({ length: 16 }, (_, i) => ({ name: `tool_${i}`, arguments: { i } })),
  runaway: rep({ name: "search", arguments: { q: "same" } }, 5),
  healthy: [{ name: "search", arguments: { q: "a" } }, { name: "lookup", arguments: { id: 1 } }],
};
const toolApp: Responder = (_path, body) => {
  const message = String(get(body as PyDict, "message", ""));
  const key = Object.keys(SHAPES).find((k) => message.includes(k));
  return [200, pd({ message: "ok", tool_calls: key === undefined ? [] : SHAPES[key] }), {}];
};
const NAMES = Object.keys(SHAPES);
const caseFor = (name: string): Dict =>
  makeCase(`c-${name}`, { input: { messages: [{ role: "user", content: `please do ${name}` }] } });

/** The run's own cases, with the reply as the trace and, when given, the plan's two limits. */
function responsePlan(plan: Dict, limits: Record<string, unknown> | null): Dict {
  put(dict(plan, "adapter"), "traces", { source: "response", correlation: "none" });
  if (limits !== null) put(plan, "scoring", limits);
  return plan;
}

describe("the runner: a right answer is not failed by a limit nobody set", () => {
  const fx = runnerFixture(toolApp);
  const plan = (limits: Record<string, unknown> | null, names = NAMES): Dict =>
    responsePlan(makePlan(fx.state, fx.app.baseUrl, names.map(caseFor)), limits);
  const row = (name: string): JsonValue => at(fx.read("cases", `c-${name}`, "verdict.json"), "layers", "loops");
  const verdict = (name: string): JsonValue => at(fx.read("cases", `c-${name}`, "verdict.json"), "verdict");
  const verify = async (): Promise<[number, string]> => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    return [proc.code, proc.stdout];
  };

  test("no limit: every case passes, the findings are in the row, the summary and a note", async () => {
    const [rc, , proc] = await fx.invoke(plan(null));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    for (const name of NAMES) {
      assertEqual(verdict(name), "pass", name);
      assertEqual(at(row(name), "verdict"), "pass", name);
      assertEqual(at(row(name), "findings"), [], name);
    }
    assertEqual(row("noargs"), { ...cleanRow(3), args_unknown: 3 });
    assertEqual(row("partly"), { ...cleanRow(5), args_unknown: 3 });
    assertEqual(at(row("sixsearch"), "report_only"), ["possible-flailing"]);
    assertEqual(at(row("sixteen"), "report_only"), ["call-budget-exceeded"]);
    assertEqual(at(row("runaway"), "report_only"), ["identical-repeat-loop"]);
    assertEqual(row("healthy"), cleanRow(2));
    const results = fx.read("results.json");
    assertEqual(at(results, "summary", "failures"), 0);
    assertEqual(at(results, "summary", "passes"), NAMES.length);
    assertEqual(at(results, "summary", "loops_report_only"),
      { cases: 3, case_ids: ["c-runaway", "c-sixsearch", "c-sixteen"] });
    assertIn("NOTE: the loop check found repeated or many tool calls in 3 case(s) and failed none for it: " +
      "c-runaway, c-sixsearch, c-sixteen.", proc.stderr);
    assertIn("No limit is set, so it measured at its own (3 identical calls, 6 distinct argument sets on one tool, " +
      "more than 15 calls);", proc.stderr);
    assertIn("set `loop_limits` in profile.yaml", proc.stderr);
    // What the manifest records is that no limit was set.
    assertEqual(at(fx.read("manifest.yaml"), "scoring", "repeat_threshold"), null);
    assertEqual(at(fx.read("manifest.yaml"), "scoring", "call_budget"), null);
    assertEqual((await verify())[0], 0);
  });

  test("--verify recounts the report-only cases from the case directories", async () => {
    await fx.invoke(plan(null, ["runaway", "healthy"]));
    assertEqual((await verify())[0], 0);
    const path = join(fx.outDir(), "results.json");
    const results = loads(readFileSync(path, "utf8")) as PyDict;
    (at(results, "summary") as PyDict).set("loops_report_only", null);
    writeFileSync(path, dumps(results));
    const [rc, out] = await verify();
    assertEqual(rc, 6, out);
    assertIn("summary.loops_report_only is not what the case directories hold: 1 case(s)", out);
  });

  test("limits set, at the built-in values: a runaway loop fails though its answer is right", async () => {
    const [rc, , proc] = await fx.invoke(plan({ repeat_threshold: 3, call_budget: 15 }));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    for (const [name, found] of [["runaway", "identical-repeat-loop"], ["sixsearch", "possible-flailing"],
      ["sixteen", "call-budget-exceeded"]] as const) {
      assertEqual(at(fx.read("cases", `c-${name}`, "verdict.json"), "layers", "answer", "verdict"), "pass", name);
      assertEqual(at(row(name), "verdict"), "fail", name);
      assertEqual(at(row(name), "findings"), [found], name);
      assertEqual(has(row(name), "report_only"), false, name);
      assertEqual(verdict(name), "fail", name);
    }
    // Arguments nobody recorded are still not a loop, and a healthy case is as it was.
    for (const name of ["noargs", "partly"]) {
      assertEqual(row(name), { ...cleanRow(name === "noargs" ? 3 : 5), args_unknown: 3 });
      assertEqual(verdict(name), "pass", name);
    }
    assertEqual(row("healthy"), cleanRow(2));
    assertEqual(verdict("healthy"), "pass");
    const results = fx.read("results.json");
    assertEqual(at(results, "summary", "failures"), 3);
    assertEqual(at(results, "summary", "loops_report_only"), null);
    assertNotIn("NOTE: the loop check", proc.stderr);
    assertEqual(at(fx.read("manifest.yaml"), "scoring", "repeat_threshold"), 3);
    assertEqual((await verify())[0], 0);
  });

  test("one limit set: it fails what it measures and the rest is reported", async () => {
    const [rc, , proc] = await fx.invoke(plan({ call_budget: 15 }, ["sixteen", "sixsearch", "runaway"]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(verdict("sixteen"), "fail");
    assertEqual(at(row("sixteen"), "findings"), ["call-budget-exceeded"]);
    assertEqual(verdict("sixsearch"), "pass");
    assertEqual(at(row("sixsearch"), "report_only"), ["possible-flailing"]);
    assertEqual(verdict("runaway"), "pass");
    assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"),
      { cases: 2, case_ids: ["c-runaway", "c-sixsearch"] });
    // The note names the limit that is not set, and does not say that none is.
    assertIn("in 2 case(s) and failed none for it: c-runaway, c-sixsearch. No `repeat_threshold` is set, so repeated " +
      "calls were measured at its own limit (3 identical calls, 6 distinct argument sets on one tool);", proc.stderr);
    assertIn("set `repeat_threshold` under `loop_limits` in profile.yaml", proc.stderr);
    assertNotIn("No limit is set", proc.stderr);
    assertNotIn("15 calls", proc.stderr);
  });

  test("the other limit set: the note names the call budget as the one that is not", async () => {
    const [rc, , proc] = await fx.invoke(plan({ repeat_threshold: 3 }, ["sixteen", "sixsearch", "runaway"]));
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(verdict("sixsearch"), "fail");
    assertEqual(verdict("runaway"), "fail");
    assertEqual(verdict("sixteen"), "pass");
    assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"), { cases: 1, case_ids: ["c-sixteen"] });
    assertIn("in 1 case(s) and failed none for it: c-sixteen. No `call_budget` is set, so the number of calls was " +
      "measured at its own limit (more than 15 calls);", proc.stderr);
    assertIn("set `call_budget` under `loop_limits` in profile.yaml", proc.stderr);
    assertNotIn("No limit is set", proc.stderr);
    assertNotIn("identical calls", proc.stderr);
  });

  test("a healthy run is what it was: the same rows, no summary entry, no note", async () => {
    for (const limits of [null, { repeat_threshold: 3, call_budget: 15 }]) {
      rmSync(fx.outDir(), { recursive: true, force: true });
      const [rc, , proc] = await fx.invoke(plan(limits, ["healthy"]));
      assertEqual(rc, 0, proc.stdout + proc.stderr);
      assertEqual(row("healthy"), cleanRow(2));
      assertEqual(verdict("healthy"), "pass");
      assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"), null);
      assertNotIn("NOTE: the loop check", proc.stderr);
    }
  });

  test("k > 1: every repeat is scored alike", async () => {
    let p = plan(null, ["runaway", "healthy"]);
    put(p, "k", 3);
    let [rc, , proc] = await fx.invoke(p);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    let v = fx.read("cases", "c-runaway", "verdict.json");
    assertEqual(at(v, "verdict"), "pass");
    for (const n of [0, 1, 2]) {
      assertEqual(at(v, "repeats", n, "verdict"), "pass");
      assertEqual(at(v, "repeats", n, "layers", "loops", "report_only"), ["identical-repeat-loop"]);
    }
    assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"), { cases: 1, case_ids: ["c-runaway"] });
    assertEqual((await verify())[0], 0);

    rmSync(fx.outDir(), { recursive: true, force: true });
    p = plan({ repeat_threshold: 3 }, ["runaway", "healthy"]);
    put(p, "k", 3);
    [rc, , proc] = await fx.invoke(p);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    v = fx.read("cases", "c-runaway", "verdict.json");
    assertEqual(at(v, "verdict"), "fail");
    for (const n of [0, 1, 2]) assertEqual(at(v, "repeats", n, "layers", "loops", "verdict"), "fail");
    assertEqual(verdict("healthy"), "pass");
  });

  test("a limit the plan cannot mean stops the run before any case", async () => {
    const bad: [Record<string, unknown>, string][] = [
      [{ repeat_threshold: 1 }, "scoring.repeat_threshold must be an integer >= 2"],
      [{ repeat_threshold: "3" }, "scoring.repeat_threshold must be an integer >= 2"],
      [{ repeat_threshold: true }, "scoring.repeat_threshold must be an integer >= 2"],
      [{ call_budget: 0 }, "scoring.call_budget must be an integer >= 1"],
      [{ call_budget: 1.5 }, "scoring.call_budget must be an integer >= 1"],
    ];
    for (const [limits, said] of bad) {
      const [rc, payload] = await fx.invoke(plan(limits, ["healthy"]));
      assertEqual(rc, 2, said);
      assertIn(said, at(payload, "error"));
      assertEqual(fx.app.calls.length, 0);
    }
  });
});

describe("the runner: a conversation's turns follow the same rule", () => {
  const { fx, start, planFor, runOk } = conversationFixture();

  /** The licence app, with five identical tool calls on turn 1 and none on turn 2. */
  const loopingOnTurnOne = async (limits: Record<string, unknown> | null): Promise<Dict> => {
    const licences = new LicenceApp();
    const app = await start(async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      const first = String(get(body as PyDict, "message", "")).includes("licences for");
      return [status, withItems(payload, { tool_calls: first ? SHAPES["runaway"] : [] }), extra];
    });
    return responsePlan(planFor(app, [licenceCase()]), limits);
  };

  test("no limit: the turn's finding is reported and the conversation passes", async () => {
    await runOk(await loopingOnTurnOne(null));
    const v = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(v, "verdict"), "pass");
    assertEqual(at(v, "layers", "t1.loops", "verdict"), "pass");
    assertEqual(at(v, "layers", "t1.loops", "report_only"), ["identical-repeat-loop"]);
    assertEqual(at(v, "layers", "t2.loops"), cleanRow(0));
    assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"), { cases: 1, case_ids: ["c-convo-01"] });
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir()]);
    assertEqual(proc.code, 0, proc.stdout);
  });

  test("a limit set: the turn fails and so does the conversation", async () => {
    await runOk(await loopingOnTurnOne({ repeat_threshold: 3 }));
    const v = fx.read("cases", "c-convo-01", "verdict.json");
    assertEqual(at(v, "layers", "t1.loops", "verdict"), "fail");
    assertEqual(at(v, "layers", "t1.loops", "findings"), ["identical-repeat-loop"]);
    assertEqual(at(v, "layers", "t1.answer", "verdict"), "pass");
    assertEqual(at(v, "verdict"), "fail");
    assertEqual(at(v, "failed_turn"), 1);
    assertEqual(at(fx.read("results.json"), "summary", "loops_report_only"), null);
  });
});

describe("summary.loops_report_only", () => {
  const loopsRow = (reportOnly: string[] | null): Dict =>
    pd({ layer: "loops", verdict: "pass", findings: [], ...(reportOnly === null ? {} : { report_only: reportOnly }) });

  test("a row on any repeat or turn counts; a holdout case is counted, never named", () => {
    const flat = pd({ case_id: "a", layers: { http: { verdict: "pass" }, loops: loopsRow(["possible-flailing"]) } });
    const clean = pd({ case_id: "b", layers: { loops: loopsRow(null) } });
    const repeat = pd({ case_id: "c", layers: { loops: loopsRow(null) },
      repeats: [{ n: 1, layers: { loops: loopsRow(null) } }, { n: 2, layers: { loops: loopsRow(["call-budget-exceeded"]) } }] });
    const turn = pd({ case_id: "d", layers: { "t1.loops": loopsRow(null), "t2.loops": loopsRow(["identical-repeat-loop"]) } });
    const sealed = pd({ case_id: "e", holdout: true, layers: { loops: loopsRow(["possible-flailing"]) } });
    const other = pd({ case_id: "f", layers: { answer: { verdict: "pass", report_only: ["x"] }, loops: "n/a" } });
    assertEqual([flat, clean, repeat, turn, sealed, other].map((v) => hasReportOnlyLoops(v)),
      [true, false, true, true, true, false]);
    assertEqual(loopsReportOnly([clean, other]), null);
    assertEqual(loopsReportOnly([turn, flat, clean, repeat, sealed, other]), { cases: 4, case_ids: ["a", "c", "d"] });
  });

  test("a verdict.json of the wrong shape holds none, and never throws: --verify names it elsewhere", () => {
    const row = loopsRow(["possible-flailing"]);
    const damaged: unknown[] = [null, 7, "x", [], pd({}), pd({ layers: "x" }), pd({ layers: ["x"] }), pd({ layers: { loops: "x" } }),
      pd({ layers: { loops: { report_only: null } } }), pd({ layers: { loops: { report_only: [] } } }),
      pd({ repeats: 7, layers: 7 }), pd({ repeats: "x" }), pd({ repeats: ["x"] }), pd({ repeats: [{ layers: "x" }] }),
      pd({ repeats: [{ n: 1 }], layers: { loops: row } })];
    assertEqual(damaged.map((v) => hasReportOnlyLoops(v)), damaged.map(() => false));
    // A damaged `repeats` leaves the case's own rows to read.
    assertEqual(hasReportOnlyLoops(pd({ repeats: 7, layers: { loops: row } })), true);
    assertEqual(hasReportOnlyLoops(pd({ repeats: [], layers: { loops: row } })), true);
  });
});

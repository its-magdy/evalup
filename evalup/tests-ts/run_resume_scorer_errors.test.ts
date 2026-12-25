// #298: a killed and resumed run ends with the scorer_errors, exit code and gate result the same run has when nothing
// stops it, and `--verify` recounts the scorer errors and the manifest's cases from the run directory.
//
// The count is one per failed scorer CALL. A case's rows can show fewer calls than were made (one failed normalizer is
// copied onto each trajectory row; a restarted conversation drops the turns it had scored), so each of those has a
// case here.
import { describe, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, dumps, float, get, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { scorerErrorsOnRows } from "../scripts/run_cases.ts";
import { conversationCase, withConversation } from "./fixtures/lane4-multi_turn.ts";
import { type Dict, at, dict, put, writeJson } from "./fixtures/lane4-util.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import type { FakeReply } from "./support/http.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture, stdoutJson } from "./support/runner.ts";

const STRAIGHT = "smoke-20260908T120000Z";
const RESUMED = "smoke-20260908T120001Z";
/** The user text whose first call never gets an answer: the runner is killed while it waits. */
const HOLD = "hold the line";

/** A single-turn case asking `text`. */
const ask = (id: string, text: string, expect: Record<string, unknown> | null = null): Dict => {
  const c = makeCase(id, { input: { messages: [{ role: "user", content: text }] } });
  if (expect !== null) put(c, "expect", expect);
  return c;
};
/** score_answer exits 2 on a must_contain that is not a list. */
const MALFORMED = { answer: { must_contain: "ok" } };

interface Outcome {
  rc: number;
  scorerErrors: JsonValue;
  gate: number;
  verify: number;
}

function resumeFixture() {
  let holding = false;
  let held: (() => void) | null = null;
  /** Requests so far whose text is the key, over every run of the test. */
  let asked = new Map<string, number>();
  let answer: (text: string, nth: number) => FakeReply = () => [200, pd({ message: "ok" }), {}];
  const fx = runnerFixture(async (path, body) => {
    if (path === "/") return [200, pd({ message: "up", traceId: "f".repeat(32) }), {}];
    const text = get(body as Dict, "message", "") as string;
    if (holding && text === HOLD) {
      held?.();
      await new Promise(() => {});
    }
    const nth = (asked.get(text) ?? 0) + 1;
    asked.set(text, nth);
    return answer(text, nth);
  });

  const verify = async (runId: string): Promise<[number, JsonValue | null]> => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir(runId)]);
    return [proc.code, stdoutJson(proc.stdout)];
  };
  const readRun = (runId: string, ...parts: string[]): JsonValue => loads(readText(join(fx.outDir(runId), ...parts)));
  const summary = (runId: string, key: string): JsonValue => at(readRun(runId, "results.json"), "summary", key);
  const outcome = async (runId: string, rc: number): Promise<Outcome> => ({
    rc,
    scorerErrors: summary(runId, "scorer_errors"),
    gate: (await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir(runId)])).code,
    verify: (await verify(runId))[0],
  });
  const planOf = (runId: string, cases: Dict[], change: (plan: Dict) => void = () => {}): Dict => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, { run_id: runId });
    put(dict(plan, "execution"), "infra_rate_abort", float(1));
    withConversation(plan, { style: "client-id" });
    change(plan);
    return plan;
  };
  /** Starts the plan and SIGKILLs the runner while the app holds the HOLD case's first call. */
  const kill = async (plan: Dict): Promise<void> => {
    holding = true;
    asked = new Map();
    const reached = new Promise<void>((resolve) => {
      held = resolve;
    });
    const proc = fx.invokeNoWait(plan);
    fx.addCleanup(() => proc.kill());
    await Promise.race([reached, proc.wait(25).then((rc) => {
      throw new Error(`the runner ended (exit ${rc}) before the held case`);
    })]);
    proc.kill("SIGKILL");
    await proc.wait(10);
    holding = false;
  };
  const straight = async (cases: Dict[], change?: (plan: Dict) => void): Promise<Outcome> => {
    asked = new Map();
    const [rc] = await fx.invoke(planOf(STRAIGHT, cases, change));
    return outcome(STRAIGHT, rc);
  };
  const killedThenResumed = async (cases: Dict[], change?: (plan: Dict) => void): Promise<Outcome> => {
    const plan = planOf(RESUMED, cases, change);
    await kill(plan);
    const [rc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    return outcome(RESUMED, rc);
  };
  return {
    fx, verify, readRun, summary, planOf, kill, straight, killedThenResumed,
    answers(fn: typeof answer): void {
      answer = fn;
    },
  };
}

describe("TestResumeKeepsScorerErrors", () => {
  const { fx, readRun, summary, verify, planOf, kill, straight, killedThenResumed, answers } = resumeFixture();

  /** Both runs of the same suite, which must end alike, with `errors` failed scorer calls. */
  const assertSame = async (cases: () => Dict[], errors: number, change?: (plan: Dict) => void, rc = 7): Promise<void> => {
    const want: Outcome = { rc, scorerErrors: errors, gate: 1, verify: rc === 6 ? 6 : 0 };
    assertEqual(await straight(cases(), change), want, "uninterrupted");
    assertEqual(await killedThenResumed(cases(), change), want, "killed, then resumed");
  };

  test("a malformed case scored before the kill still fails the gate after the resume", async () => {
    await assertSame(() => [ask("c-0001", "one", MALFORMED), ask("c-0002", HOLD), ask("c-0003", "three")], 1);
  }, 60_000);

  for (const k of [1, 3]) {
    test(`a killed and resumed run at k = ${k} ends as the uninterrupted one`, async () => {
      answers(() => [200, pd({ message: "ok" }), {}]);
      // The malformed single-turn case and both malformed turns are adopted; the last case is malformed too and is
      // scored by the resume, so an adopted error and a new one are each counted once.
      const suite = (): Dict[] => [
        ask("c-0001", "one"), ask("c-0002", "two", MALFORMED),
        conversationCase("c-0003", [{ user: "first", expect: MALFORMED }, { user: "second" }], { expect: MALFORMED }),
        ask("c-0004", HOLD), ask("c-0005", "five", MALFORMED),
      ];
      await assertSame(suite, 4 * k, (plan) => put(plan, "k", k));
    }, 120_000);
  }

  test("a case the kill cut short is counted once, by the resume that redoes it", async () => {
    // Turn 1 of the held conversation was scored (and failed to score) before the kill; its case has no verdict.json.
    const suite = (): Dict[] => [
      ask("c-0001", "one"),
      conversationCase("c-0002", [{ user: "first", expect: MALFORMED }, { user: HOLD }], { expect: { answer: { must_contain: ["ok"] } } }),
    ];
    await assertSame(suite, 1);
  }, 60_000);

  test("a clean run is still clean after a kill and a resume", async () => {
    const suite = (): Dict[] => [ask("c-0001", "one"), ask("c-0002", HOLD), ask("c-0003", "three")];
    const want: Outcome = { rc: 0, scorerErrors: 0, gate: 0, verify: 0 };
    assertEqual(await straight(suite()), want);
    assertEqual(await killedThenResumed(suite()), want);
    assertNotIn("scorer_errors_dropped", readText(join(fx.outDir(RESUMED), "cases", "c-0001", "verdict.json")));
  }, 60_000);

  test("one failed normalizer is one error, though every trajectory row carries it", async () => {
    // A store whose text holds every id but is not JSON: pre-flight's join passes and normalize_trace exits 2.
    const spans = join(fx.tmp, "spans.json");
    const id = (text: string, nth: number): string =>
      Buffer.from(`${text}-${nth}`).toString("hex").padEnd(32, "0").slice(0, 32);
    writeFileSync(spans, `not json ${"f".repeat(32)} ` +
      ["one", "two", HOLD].flatMap((t) => [1, 2, 3].map((n) => id(t, n))).join(" "));
    answers((text, nth) => [200, pd({ message: "ok", traceId: id(text, nth) }), {}]);
    const tools = { answer: { must_contain: ["ok"] }, tools: { subset: ["list_invoices"] } };
    const suite = (): Dict[] => [ask("c-0001", "one", tools), ask("c-0002", HOLD)];
    await assertSame(suite, 6, (plan) => {
      put(plan, "k", 3);
      put(dict(plan, "adapter"), "traces", {
        source: "otlp-file", convention: "gen_ai", correlation: "response-field:traceId", location: spans,
        completeness: { quiescence_ms: 10, max_wait_s: 2 },
      });
      put(dict(plan, "adapter", "invocation"), "health_check", { method: "GET", path: "/", expect_status: [200] });
      put(dict(plan, "capability_matrix"), "trajectory", { enabled: true });
      // Exit 6, not 7: such a repeat has a trace and no trajectory.json, which the completeness check already reports.
    }, 6);
    // --verify counts calls too: were it counting rows, the summary's 6 would be too few.
    assertNotIn("scorer_errors", dumps((await verify(RESUMED))[1]));
    const layers = at(readRun(RESUMED, "cases", "c-0001", "verdict.json"), "repeats", 0, "layers");
    for (const name of ["trajectory", "loops"]) assertEqual(at(layers, name, "scorer"), "normalize_trace.py", name);
  }, 60_000);

  test("an error on a turn a restarted conversation dropped is kept", async () => {
    // Turn 2's first call is a 500, so the conversation restarts: turn 1 fails to score twice and is recorded once.
    answers((text, nth) => (text === "second" && nth === 1 ? [500, pd({ message: "busy" }), {}] : [200, pd({ message: "ok" }), {}]));
    const suite = (): Dict[] => [
      conversationCase("c-0001", [{ user: "first", expect: MALFORMED }, { user: "second" }], { expect: { answer: { must_contain: ["ok"] } } }),
      ask("c-0002", HOLD),
    ];
    await assertSame(suite, 2);
    const verdict = readRun(RESUMED, "cases", "c-0001", "verdict.json") as Dict;
    assertEqual(scorerErrorsOnRows(verdict), 1);
    assertEqual(at(verdict, "scorer_errors_dropped"), 1);
    // Resumed once more when nothing is left to run, it says the same.
    const again = await fx.invoke(loads(readText(join(fx.tmp, "plan.json"))) as Dict, { extraArgv: ["--resume"] });
    assertEqual([again[0], summary(RESUMED, "scorer_errors")], [7, 2]);
    // --verify counts the dropped one as well.
    const results = readRun(RESUMED, "results.json");
    dict(results, "summary").set("scorer_errors", 1);
    writeJson(join(fx.outDir(RESUMED), "results.json"), results);
    assertEqual(at((await verify(RESUMED))[1], "missing_artifacts"),
      ["results.json (summary.scorer_errors is 1; the run directory records 2)"]);
  }, 60_000);

  test("a run cut off before its last case fails --verify and the gate, naming no case", async () => {
    answers(() => [200, pd({ message: "ok" }), {}]);
    const cases = ["one", "two", HOLD, "four", "five", "six"].map((text, i) => ask(`c-000${i + 1}`, text));
    const plan = planOf(RESUMED, cases);
    await kill(plan);
    const [rc, payload] = await verify(RESUMED);
    assertEqual(rc, 6);
    assertEqual(at(payload, "missing_artifacts"),
      ["cases/ (4 of the 6 cases in manifest.yaml have no readable verdict.json)"]);
    assertEqual((await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir(RESUMED)])).code, 1);
    const [resumed, , proc] = await fx.invoke(plan, { extraArgv: ["--resume"] });
    assertEqual(resumed, 0, proc.stdout + proc.stderr);
    assertEqual((await verify(RESUMED))[0], 0);
    assertEqual(summary(RESUMED, "n"), 6);
  }, 60_000);
});

describe("TestVerifyRecountsScorerErrors", () => {
  const { fx, verify, readRun, straight, answers } = resumeFixture();
  const rewrite = (change: (summary: Dict) => void): void => {
    const results = readRun(STRAIGHT, "results.json");
    change(dict(results, "summary"));
    writeJson(join(fx.outDir(STRAIGHT), "results.json"), results);
  };

  test("a summary with fewer errors than the case directories fails; one with more does not", async () => {
    // What 0.5.1 wrote after a kill and a resume: the malformed case's error is on disk and not in the summary.
    await straight([ask("c-0001", "one"), ask("c-0002", "two", MALFORMED)]);
    rewrite((s) => s.set("scorer_errors", 0));
    const [rc, payload] = await verify(STRAIGHT);
    assertEqual(rc, 6);
    assertEqual(at(payload, "missing_artifacts"),
      ["results.json (summary.scorer_errors is 0; the run directory records 1)"]);
    // 0.5.1 did not record a dropped turn's error, so its summary can honestly hold more than the rows show.
    rewrite((s) => s.set("scorer_errors", 2));
    assertEqual((await verify(STRAIGHT))[0], 0);
    // A run from before the count existed is not measured against it.
    rewrite((s) => s.delete("scorer_errors"));
    assertEqual((await verify(STRAIGHT))[0], 0);
  });

  test("a run-level scorer's error is recounted, and does not fail the run's own check", async () => {
    // stats.ts refuses two runs with no case in common, after every case is scored.
    await straight([ask("c-0009", "nine")]);
    const plan = makePlan(fx.state, fx.app.baseUrl, [ask("c-0001", "one")], { run_id: RESUMED });
    const [rc, , proc] = await fx.invoke(plan,
      { extraArgv: ["--baseline-verdicts", join(fx.outDir(STRAIGHT), "verdicts_for_stats.jsonl")] });
    assertEqual(rc, 7, proc.stdout + proc.stderr);
    assertEqual(at(readRun(RESUMED, "comparison.json"), "verdict"), "error");
    assertEqual(at(readRun(RESUMED, "results.json"), "summary", "scorer_errors"), 1);
    assertEqual((await verify(RESUMED))[0], 0);
    const results = readRun(RESUMED, "results.json");
    dict(results, "summary").set("scorer_errors", 0);
    writeJson(join(fx.outDir(RESUMED), "results.json"), results);
    assertEqual((await verify(RESUMED))[0], 6);
    // A report that is not a file is reported missing and never opened: reading this pipe would block.
    const report = join(fx.outDir(RESUMED), "comparison.json");
    rmSync(report);
    assertEqual((await run(["mkfifo", report])).code, 0);
    assertEqual(at((await verify(RESUMED))[1], "missing_artifacts"),
      ["comparison.json (--baseline-verdicts was passed)"]);
  });

  test("an error in the routing or the reliability report is recounted", async () => {
    answers(() => [200, pd({ message: "ok" }), {}]);
    const routed = ask("c-0001", "one", { http: { status: 200 }, route: "units" });
    const done = await straight([routed], (plan) => {
      put(plan, "k", 3);
      put(dict(plan, "adapter", "invocation"), "route_from_status", { 200: "units" });
    });
    assertEqual(done, { rc: 0, scorerErrors: 0, gate: 0, verify: 0 });
    for (const name of ["routing_report.json", "reliability.json"]) {
      const path = join(fx.outDir(STRAIGHT), name);
      const report = readText(path);
      writeFileSync(path, '{"verdict": "error"}');
      const [rc, payload] = await verify(STRAIGHT);
      assertEqual([rc, at(payload, "missing_artifacts")],
        [6, ["results.json (summary.scorer_errors is 0; the run directory records 1)"]], name);
      writeFileSync(path, report);
    }
    assertEqual((await verify(STRAIGHT))[0], 0);
  }, 60_000);

  test("a normalizer that failed on each turn of a conversation is one error per turn", async () => {
    // As above, a store that holds the ids and is not JSON. The two turns are one repeat.
    const spans = join(fx.tmp, "spans.json");
    const ids = new Map([["first", "a".repeat(32)], ["second", "b".repeat(32)]]);
    writeFileSync(spans, `not json ${"f".repeat(32)} ${[...ids.values()].join(" ")}`);
    answers((text) => [200, pd({ message: "ok", traceId: ids.get(text) }), {}]);
    const tools = { answer: { must_contain: ["ok"] }, tools: { subset: ["list_invoices"] } };
    const ran = await straight(
      [conversationCase("c-0001", [{ user: "first", expect: tools }, { user: "second" }], { expect: tools })],
      (plan) => {
        put(dict(plan, "adapter"), "traces", {
          source: "otlp-file", convention: "gen_ai", correlation: "response-field:traceId", location: spans,
          completeness: { quiescence_ms: 10, max_wait_s: 2 },
        });
        put(dict(plan, "adapter", "invocation"), "health_check", { method: "GET", path: "/", expect_status: [200] });
        put(dict(plan, "capability_matrix"), "trajectory", { enabled: true });
      });
    assertEqual(ran.scorerErrors, 2);
    rewrite((s) => s.set("scorer_errors", 1));
    assertIn("results.json (summary.scorer_errors is 1; the run directory records 2)",
      at((await verify(STRAIGHT))[1], "missing_artifacts"));
  }, 60_000);

  test("an aborted run stopped early on purpose, so it still verifies", async () => {
    answers(() => [200, pd({ message: "ok" }), {}]);
    const canary = ask("c-0001", "one", { answer: { must_contain: ["never said"] } });
    put(canary, "split", ["canary", "smoke"]);
    const aborted = await straight([canary, ask("c-0002", "two"), ask("c-0003", "three")]);
    assertEqual(aborted, { rc: 4, scorerErrors: 0, gate: 1, verify: 0 });
    answers(() => [500, pd({ message: "down" }), {}]);
    const plan = makePlan(fx.state, fx.app.baseUrl,
      Array.from({ length: 10 }, (_, i) => ask(`c-00${i + 10}`, `ask ${i}`)), { run_id: RESUMED });
    assertEqual((await fx.invoke(plan))[0], 5);
    assertEqual((await verify(RESUMED))[0], 0);
  }, 60_000);

  test("a run directory with no readable results.json is reported, not crashed on", async () => {
    await straight([ask("c-0001", "one", MALFORMED)]);
    rmSync(join(fx.outDir(STRAIGHT), "results.json"));
    const [rc, payload] = await verify(STRAIGHT);
    assertEqual([rc, at(payload, "missing_artifacts")], [6, ["results.json"]]);
    rmSync(join(fx.outDir(STRAIGHT), "verdicts.jsonl"));
    for (const text of ["[1]", "1", '"hello"', '{"summary": 1}', '{"summary": [1]}']) {
      writeFileSync(join(fx.outDir(STRAIGHT), "results.json"), text);
      const [code, found] = await verify(STRAIGHT);
      assertEqual([code, at(found, "missing_artifacts")], [6, ["verdicts.jsonl"]], text);
    }
  });

  test("a malformed results.json beside an intact verdicts.jsonl is reported, not crashed on", async () => {
    answers(() => [200, pd({ message: "ok" }), {}]);
    await straight([ask("c-0001", "one"), ask("c-0002", "two")]);
    const changed = (change: (results: Dict) => void): string => {
      const results = readRun(STRAIGHT, "results.json") as Dict;
      change(results);
      return dumps(results);
    };
    const rowsWith = (row: unknown): string => changed((r) => (at(r, "cases") as unknown[]).push(row));
    const badRow = "results.json (1 of the 3 rows in cases are not objects with a case_id string)";
    // The text of results.json, and the first problem --verify names.
    const shapes: [string, string][] = [
      ["[]", "results.json (not a JSON object: list)"],
      ["1", "results.json (not a JSON object: int)"],
      ["null", "results.json (not a JSON object: NoneType)"],
      ['{"summary": "x"}', "results.json (summary is not an object: str)"],
      ["{}", "results.json (no row for completed case c-0001)"],
      [changed((r) => r.set("summary", [1])), "results.json (summary is not an object: list)"],
      [changed((r) => r.delete("summary")), "results.json (summary.n is None; the case directories count 2)"],
      [changed((r) => dict(r, "summary").set("canaries", "x")),
        "results.json (summary.canaries is 'x'; the case directories count {'n': 0, 'passed': 0})"],
      [changed((r) => r.set("cases", 1)), "results.json (cases is not a list: int)"],
      [changed((r) => r.set("cases", pd({ "c-0001": "pass" }))), "results.json (cases is not a list: dict)"],
      [rowsWith("c-0001"), badRow],
      [rowsWith(null), badRow],
      [rowsWith(pd({ verdict: "pass" })), badRow],
      [rowsWith(pd({ case_id: ["c-0001"] })), badRow],
    ];
    const path = join(fx.outDir(STRAIGHT), "results.json");
    await subTests(([text]) => text.slice(0, 40), shapes, async ([text, want]) => {
      writeFileSync(path, text);
      const proc = await run([...cli(RUNNER), "--verify", fx.outDir(STRAIGHT)]);
      assertEqual([proc.code, at(stdoutJson(proc.stdout), "missing_artifacts", 0)], [6, want]);
      assertNotIn("internal error", proc.stdout + proc.stderr);
      assertNotIn("    at ", proc.stderr);
      assertEqual(readText(path), text);
    });
    // The gate runs the same check.
    writeFileSync(path, '{"summary": "x"}');
    const gate = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir(STRAIGHT)]);
    assertNotIn("internal error", gate.stdout + gate.stderr);
    assertTrue(gate.code !== 0);
  }, 60_000);

  test("a lost case directory is counted, and a manifest that lists no cases is not judged", async () => {
    answers(() => [200, pd({ message: "ok" }), {}]);
    await straight([ask("c-0001", "one"), ask("c-0002", "two")]);
    rmSync(join(fx.outDir(STRAIGHT), "cases", "c-0002"), { recursive: true });
    const [rc, payload] = await verify(STRAIGHT);
    assertEqual(rc, 6);
    assertIn("cases/ (1 of the 2 cases in manifest.yaml have no readable verdict.json)", at(payload, "missing_artifacts"));
    const manifest = readRun(STRAIGHT, "manifest.yaml") as Dict;
    // An id that is not a string names no case directory, whatever its type.
    for (const id of [["c-0001"], pd({ id: "c-0001" }), 1, null]) {
      dict(manifest, "cases", 0).set("id", id);
      writeJson(join(fx.outDir(STRAIGHT), "manifest.yaml"), manifest);
      const [code, found] = await verify(STRAIGHT);
      assertEqual(code, 6);
      assertIn("cases/ (2 of the 2 cases in manifest.yaml have no readable verdict.json)", at(found, "missing_artifacts"));
    }
    manifest.delete("cases");
    writeJson(join(fx.outDir(STRAIGHT), "manifest.yaml"), manifest);
    assertFalse(dumps((await verify(STRAIGHT))[1]).includes("in manifest.yaml"));
  });
});

describe("TestScorerErrorsOnRows", () => {
  const error = (scorer: string): Dict => pd({ verdict: "error", scorer });
  const verdict = (layers: Record<string, unknown>, repeats: Record<string, unknown>[] | null = null): Dict =>
    pd({ verdict: "unscored", layers, repeats: repeats?.map((l) => ({ layers: l })) ?? null });

  test("one per failed call", async () => {
    const lost = error("normalize_trace.py");
    const rows: [string, Dict, number][] = [
      ["none", verdict({ http: { verdict: "pass" }, answer: { verdict: "fail" } }), 0],
      ["two scorers", verdict({ answer: error("score_answer.py"), execution: error("score_execution.py") }), 2],
      ["one normalizer on four rows", verdict({ trajectory: lost, tool_selection: lost, loops: lost, authz: lost }), 1],
      ["a normalizer per turn", verdict({ "t1.loops": lost, "t1.authz": lost, "t2.loops": lost, "t2.answer": error("score_answer.py") }), 3],
      ["repeats, not the copy of one of them", verdict({ answer: error("score_answer.py") },
        [{ answer: error("score_answer.py") }, { answer: { verdict: "pass" } }, { loops: lost, authz: lost }]), 2],
    ];
    await subTests(([name]) => name, rows, ([, row, want]) => assertEqual(scorerErrorsOnRows(row), want));
    assertTrue(rows.length > 0);
  });
});

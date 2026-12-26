// #344: `--verify` compares a results.json row's `layers` with its verdict.json's. gate --baseline reads the row's, so
// a damaged one passed for a failure the baseline already had. #350: at k > 1 the rule reads the `repeats` in each
// verdict.json, which `--verify` compares with repeats/<n>/verdict.json.
import { describe, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { conversationCase, withConversation } from "./fixtures/lane4-multi_turn.ts";
import { type Dict, at, dict, put, writeJson } from "./fixtures/lane4-util.ts";
import { assertEqual, assertIn, assertNotIn, subTests } from "./support/assert.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture, stdoutJson } from "./support/runner.ts";

const BASE = "smoke-20260901T120000Z";
const NOW = "smoke-20260901T120001Z";
const HOLDOUT = "holdout-20260901T120000Z";

function layersFixture() {
  const reply = { status: 200, message: "nope" };
  const fx = runnerFixture((path) => [path === "/" ? 200 : reply.status, pd({ message: reply.message }), {}]);
  const read = (runId: string, ...parts: string[]): JsonValue => loads(readText(join(fx.outDir(runId), ...parts)));
  /** --verify's exit code and problems; it never crashes. */
  const verify = async (runId: string): Promise<[number, JsonValue]> => {
    const proc = await run([...cli(RUNNER), "--verify", fx.outDir(runId)]);
    assertNotIn("internal error", proc.stdout + proc.stderr);
    return [proc.code, at(stdoutJson(proc.stdout), "missing_artifacts")];
  };
  const gate = async (): Promise<[number, string]> => {
    const proc = await run([...cli(join(SCRIPTS, "gate.ts")), fx.outDir(NOW), "--baseline", fx.outDir(BASE)]);
    return [proc.code, proc.stdout + proc.stderr];
  };
  const invoke = async (runId: string, cases: Dict[], change: (plan: Dict) => void = () => {}): Promise<void> => {
    const plan = makePlan(fx.state, fx.app.baseUrl, cases, { run_id: runId });
    change(plan);
    const [rc, , proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
  };
  /** The baseline fails `answer`; the current run fails `http` too. */
  const bothRuns = async (k: number): Promise<void> => {
    reply.message = "nope";
    for (const [runId, status] of [[BASE, 200], [NOW, 403]] as const) {
      reply.status = status;
      await invoke(runId, [makeCase("c-0001")], (plan) => put(plan, "k", k));
    }
    reply.status = 200;
  };
  /** Rewrites results.json from its first text, so each change stands alone. */
  const editor = (runId: string, ...parts: string[]) => {
    const path = join(fx.outDir(runId), ...parts);
    const original = readText(path);
    return {
      edit(change: (doc: Dict) => void): void {
        const doc = loads(original) as Dict;
        change(doc);
        writeJson(path, doc);
      },
      restore: (): void => writeFileSync(path, original),
    };
  };
  return { fx, reply, read, verify, gate, invoke, bothRuns, editor };
}

/** The issue's six edits of a row whose layers are http and answer, and what --verify says of each. */
const EDITS: [string, (row: Dict) => unknown, string][] = [
  ["a string", (r) => r.set("layers", "x"), "layers is not an object: str"],
  ["null", (r) => r.set("layers", null), "layers is not an object: NoneType"],
  ["a list", (r) => r.set("layers", []), "layers is not an object: list"],
  ["removed", (r) => r.delete("layers"), "layers is not an object: NoneType"],
  ["emptied", (r) => r.set("layers", new PyDict()), "layers differ from its verdict.json on "],
  ["http relabelled", (r) => dict(r, "layers").set("http", "pass"), "layers differ from its verdict.json on http"],
  ["a layer added", (r) => dict(r, "layers").set("c-secret", "fail"), "layers holds 1 its verdict.json does not"],
];

describe("TestVerifyRowLayers", () => {
  const { fx, reply, read, verify, gate, invoke, bothRuns, editor } = layersFixture();

  for (const k of [1, 3]) {
    test(`a damaged row fails --verify and closes gate --baseline at k = ${k}`, async () => {
      await bothRuns(k);
      assertEqual(await verify(NOW), [0, []]);
      const [rc, text] = await gate();
      assertEqual(rc, 1);
      assertIn("1 on a new layer", text);
      const results = editor(NOW, "results.json");
      await subTests(([name]) => name, EDITS, async ([, change, want]) => {
        results.edit((doc) => change(dict(doc, "cases", 0)));
        const [code, problems] = await verify(NOW);
        assertEqual([code, (problems as string[]).length], [6, 1]);
        assertIn(`results.json (c-0001: ${want}`, at(problems, 0));
        assertNotIn("c-secret", dumps(problems));
        assertEqual((await gate())[0], 1);
      });
    }, 60_000);
  }

  test("a damaged baseline row is refused", async () => {
    await bothRuns(1);
    const results = editor(BASE, "results.json");
    results.edit((doc) => dict(doc, "cases", 0, "layers").set("http", "fail"));
    assertEqual((await verify(BASE))[0], 6);
    const [rc, text] = await gate();
    assertEqual(rc, 2);
    assertIn("c-0001: layers differ from its verdict.json on http", text);
    // A second row for the same case is read by the gate too, so the first is not hidden behind it.
    results.edit((doc) => {
      const rows = at(doc, "cases") as unknown[];
      rows.unshift(pd({ case_id: "c-0001", verdict: "fail", gating: true, layers: { http: "fail" } }));
    });
    assertEqual((await gate())[0], 2);
  }, 60_000);

  test("runs the runner wrote still verify", async () => {
    reply.message = "ok";
    for (const [runId, k] of [[BASE, 1], [NOW, 3]] as const) {
      await invoke(runId, [
        makeCase("c-0001"), conversationCase("c-0002"),
        makeCase("c-0003", { category: "adversarial-refusal" }),
        makeCase("c-0004", { expect: { answer: { must_contain: ["never said"], rubric: "tone" } } }),
        makeCase("c-0005", { split: ["smoke", "canary"] }),
      ], (plan) => {
        put(plan, "k", k);
        withConversation(plan, { style: "client-id" });
      });
      assertEqual(await verify(runId), [0, []]);
      const rows = at(read(runId, "results.json"), "cases") as JsonValue[];
      const row = (id: string): JsonValue => rows.find((r) => get(r as Dict, "case_id") === id) as JsonValue;
      assertEqual(at(row("c-0002"), "layers", "t1.http"), "pass");
      assertEqual(at(row("c-0003"), "verdict"), "skipped");
      assertIn("unjudged", at(row("c-0004"), "layers", "judged"));
    }
  }, 60_000);

  test("a verdict.json with malformed layers is reported, not crashed on", async () => {
    await bothRuns(1);
    const verdict = editor(NOW, "cases", "c-0001", "verdict.json");
    const shapes: [unknown, string][] = [
      ["x", "layers is not an object: str"], [[], "layers is not an object: list"],
      [null, "layers is not an object: NoneType"], [1, "layers is not an object: int"],
      [{ http: "pass", routing: "pass" }, "2 of the 2 layers are not objects"],
      [{ http: { verdict: "fail" }, routing: ["pass"] }, "1 of the 2 layers are not objects"],
    ];
    await subTests(([value]) => dumps(pd(value)), shapes, async ([value, want]) => {
      verdict.edit((doc) => doc.set("layers", pd(value)));
      assertEqual(await verify(NOW), [6, [`cases/c-0001/verdict.json (${want})`]]);
      assertEqual((await gate())[0], 1);
    });
  }, 60_000);

  test("a sealed case is never named, nor its layers", async () => {
    reply.message = "ok";
    await invoke(HOLDOUT, [makeCase("c-0001", { split: ["holdout"] })], (plan) => {
      put(plan, "mode", "holdout");
      put(plan, "selecting_split", "holdout");
    });
    assertEqual(await verify(HOLDOUT), [0, []]);
    const verdict = editor(HOLDOUT, "cases", "c-0001", "verdict.json");
    verdict.edit((doc) => doc.set("layers", pd({ "c-secret": "c-secret" })));
    assertEqual(await verify(HOLDOUT),
      [6, ["cases/<a sealed holdout case>/verdict.json (1 of the 1 layers are not objects)"]]);
    verdict.restore();
    const results = editor(HOLDOUT, "results.json");
    results.edit((doc) => (at(doc, "cases") as unknown[]).push(pd({ case_id: "c-0001", verdict: "pass", layers: "x" })));
    const [rc, problems] = await verify(HOLDOUT);
    assertEqual(rc, 6);
    assertEqual((problems as string[]).length, 1);
    assertNotIn("c-0001", dumps(problems));
    assertEqual(readText(join(fx.outDir(HOLDOUT), "results.json")).includes("c-0001"), true);
  });
});

const DIFFER = "repeats differ from repeats/<n>/verdict.json for n = ";

/** Sets every repeat's `layers`. */
const allLayers = (value: unknown) => (doc: Dict): void => {
  for (const repeat of at(doc, "repeats") as Dict[]) repeat.set("layers", pd(value));
};

/** Damage to the current run's verdict.json at k = 3, and what --verify says of each. */
const REPEATS_EDITS: [string, (doc: Dict) => unknown, string][] = [
  ["layers a string", allLayers("x"), `${DIFFER}1, 2, 3`],
  ["layers null", allLayers(null), `${DIFFER}1, 2, 3`],
  ["layers a list", allLayers([]), `${DIFFER}1, 2, 3`],
  ["layers emptied", allLayers({}), `${DIFFER}1, 2, 3`],
  ["layers only http: pass", allLayers({ http: "pass" }), `${DIFFER}1, 2, 3`],
  ["layers removed from one", (d) => dict(d, "repeats", 1).delete("layers"), `${DIFFER}2`],
  ["http relabelled in one", (d) => dict(d, "repeats", 1, "layers", "http").set("verdict", "pass"), `${DIFFER}2`],
  ["a verdict relabelled", (d) => dict(d, "repeats", 1).set("verdict", "unscored"), `${DIFFER}2`],
  ["two swapped", (d) => (at(d, "repeats") as unknown[]).reverse(), `${DIFFER}1, 3`],
  ["an entry not an object", (d) => { (at(d, "repeats") as unknown[])[1] = "c-secret"; }, `${DIFFER}2`],
  ["a string", (d) => d.set("repeats", "c-secret"), "repeats is not a list: str"],
  ["a number", (d) => d.set("repeats", 5), "repeats is not a list: int"],
  ["an object", (d) => d.set("repeats", new PyDict()), "repeats is not a list: dict"],
  ["null", (d) => d.set("repeats", null), "repeats is not a list: NoneType"],
  ["removed", (d) => d.delete("repeats"), "repeats is not a list: NoneType"],
  ["emptied", (d) => d.set("repeats", []), "repeats holds 0 entries, expected k = 3"],
  ["one dropped", (d) => (at(d, "repeats") as unknown[]).splice(1, 1), "repeats holds 2 entries, expected k = 3"],
];

describe("TestVerifyRepeats", () => {
  const { fx, reply, verify, gate, invoke, editor } = layersFixture();

  /** Both runs fail `answer` in every repeat; the current one also fails `http`, in repeat 2 alone. */
  const issueRuns = async (): Promise<void> => {
    reply.message = "nope";
    await invoke(BASE, [makeCase("c-0001")], (plan) => put(plan, "k", 3));
    let sent = 0;
    Object.defineProperty(reply, "status", { configurable: true, get: () => (++sent === 2 ? 403 : 200) });
    try {
      await invoke(NOW, [makeCase("c-0001")], (plan) => put(plan, "k", 3));
    } finally {
      Object.defineProperty(reply, "status", { configurable: true, writable: true, enumerable: true, value: 200 });
    }
  };

  test("damaged repeats fail --verify and close gate --baseline", async () => {
    await issueRuns();
    assertEqual([await verify(BASE), await verify(NOW)], [[0, []], [0, []]]);
    const [rc, text] = await gate();
    assertEqual(rc, 1);
    assertIn("1 on a new layer", text);
    const verdict = editor(NOW, "cases", "c-0001", "verdict.json");
    await subTests(([name]) => name, REPEATS_EDITS, async ([, change, want]) => {
      verdict.edit(change);
      assertEqual(await verify(NOW), [6, [`cases/c-0001/verdict.json (${want})`]]);
      assertEqual((await gate())[0], 1);
    });
    verdict.restore();

    const base = editor(BASE, "cases", "c-0001", "verdict.json");
    base.edit((doc) => {
      for (const repeat of at(doc, "repeats") as Dict[]) dict(repeat, "layers", "http").set("verdict", "fail");
    });
    assertEqual(await verify(BASE), [6, [`cases/c-0001/verdict.json (${DIFFER}1, 2, 3)`]]);
    assertEqual((await gate())[0], 2);
    base.restore();
    assertEqual((await gate())[0], 1);
  }, 120_000);

  test("a repeat's own verdict.json missing, unreadable or edited is reported", async () => {
    await issueRuns();
    const path = join(fx.outDir(NOW), "cases", "c-0001", "repeats", "2", "verdict.json");
    const original = readText(path);
    const gone = ["cases/c-0001/repeats/2/verdict.json (missing or unreadable)"];
    for (const text of ["{", "[".repeat(200_000)]) {
      writeFileSync(path, text);
      assertEqual(await verify(NOW), [6, gone]);
    }
    rmSync(path);
    assertEqual(await verify(NOW), [6, gone]);
    for (const text of ["[]", original.replace('"fail"', '"pass"')]) {
      writeFileSync(path, text);
      assertEqual(await verify(NOW), [6, [`cases/c-0001/verdict.json (${DIFFER}2)`]]);
    }
  }, 60_000);

  test("a case with no repeats may hold none", async () => {
    reply.message = "nope";
    await invoke(BASE, [makeCase("c-0001")]);
    await invoke(NOW, [makeCase("c-0001"), makeCase("c-0003", { category: "adversarial-refusal" })],
      (plan) => put(plan, "k", 3));
    const planted = [pd({ n: 1, verdict: "fail", layers: { http: { verdict: "fail" } } })];
    for (const [runId, caseId] of [[BASE, "c-0001"], [NOW, "c-0003"]] as const) {
      const verdict = editor(runId, "cases", caseId, "verdict.json");
      await subTests((value) => dumps(value), [planted, []], async (value) => {
        verdict.edit((doc) => doc.set("repeats", value));
        assertEqual(await verify(runId),
          [6, [`cases/${caseId}/verdict.json (repeats is not null: list, for a case with no repeats)`]]);
      });
      verdict.edit((doc) => doc.delete("repeats"));
      assertEqual(await verify(runId), [0, []]);
    }
  }, 60_000);

  test("a conversation's damaged repeats are reported, not crashed on", async () => {
    reply.message = "ok";
    await invoke(NOW, [conversationCase("c-0002")], (plan) => {
      put(plan, "k", 3);
      withConversation(plan, { style: "client-id" });
    });
    assertEqual(await verify(NOW), [0, []]);
    const verdict = editor(NOW, "cases", "c-0002", "verdict.json");
    const edits: [string, (doc: Dict) => unknown, string][] = [
      ["a number", (d) => d.set("repeats", 5), "repeats is not a list: int"],
      ["an n not its place", (d) => dict(d, "repeats", 1).set("n", "c-secret"), `${DIFFER}2`],
      ["a turn's layer relabelled", (d) => dict(d, "repeats", 1, "layers", "t1.http").set("verdict", "fail"),
        `${DIFFER}2`],
    ];
    await subTests(([name]) => name, edits, async ([, change, want]) => {
      verdict.edit(change);
      assertEqual(await verify(NOW), [6, [`cases/c-0002/verdict.json (${want})`]]);
    });
  }, 60_000);

  test("a run a canary aborted still verifies", async () => {
    reply.message = "nope";
    const plan = makePlan(fx.state, fx.app.baseUrl, [makeCase("c-0001", { split: ["smoke", "canary"] }),
      makeCase("c-0002")], { run_id: NOW });
    put(plan, "k", 3);
    const [rc] = await fx.invoke(plan);
    assertEqual(rc === 0, false);
    assertEqual(await verify(NOW), [0, []]);
    const verdict = editor(NOW, "cases", "c-0001", "verdict.json");
    verdict.edit(allLayers(null));
    assertIn(DIFFER, dumps((await verify(NOW))[1]));
  }, 60_000);

  test("a sealed case is never named, nor what its repeats hold", async () => {
    reply.message = "ok";
    await invoke(HOLDOUT, [makeCase("c-0001", { split: ["holdout"] })], (plan) => {
      put(plan, "mode", "holdout");
      put(plan, "selecting_split", "holdout");
      put(plan, "k", 3);
    });
    assertEqual(await verify(HOLDOUT), [0, []]);
    const verdict = editor(HOLDOUT, "cases", "c-0001", "verdict.json");
    const shown = "cases/<a sealed holdout case>";
    await subTests(([name]) => name, [
      ...REPEATS_EDITS.filter(([name]) => name !== "http relabelled in one"), // it passed here already
      ["layers naming it", allLayers({ "c-0001": "c-0001" }), `${DIFFER}1, 2, 3`],
    ] as typeof REPEATS_EDITS, async ([, change, want]) => {
      verdict.edit(change);
      assertEqual(await verify(HOLDOUT), [6, [`${shown}/verdict.json (${want})`]]);
    });
    verdict.restore();
    rmSync(join(fx.outDir(HOLDOUT), "cases", "c-0001", "repeats", "3", "verdict.json"));
    assertEqual(await verify(HOLDOUT), [6, [`${shown}/repeats/3/verdict.json (missing or unreadable)`]]);
  }, 60_000);
});

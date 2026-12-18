// TestTrajectoryAnyOf, from tests/test_scorers.py: the golden check (in-process since the port: it imports
// trajectory_match and calls its main()), and the rest of the class, ported in stage 6 (lane 2), which starts
// trajectory_match as a subprocess. The rest of test_scorers.py is in scorers_b.test.ts (TestNoOpKeepRate) and
// scorers_c/_d/_e.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads, pyDict } from "../scripts/_pyjson.ts";
import { main as trajectoryMatchMain } from "../scripts/trajectory_match.ts";
import { ROOT, at, captureMain, withTempFile } from "./twins.ts";
import { assertEqual, assertIn, assertIsNone } from "./support/assert.ts";
import { type Payload, ScorerFixture, runScript } from "./fixtures/lane2-scorer.ts";

describe("TestTrajectoryAnyOf", () => {
  // expect.tools.any_of (#51): a list of alternatives, each a multiset.
  const fx = new ScorerFixture();
  const runAnyOf = (names: string[], tools: unknown): Promise<[number, Payload, string]> => runScript(
    "trajectory_match.py",
    fx.writeJson("t.json", { tool_calls: names.map((n) => ({ name: n, args: {} })) }),
    fx.writeJson("e.json", { tools }));

  test("test_passes_on_either_alternative", async () => {
    for (const [names, matched] of [[["a"], 0], [["b"], 1], [["x", "b"], 1]] as [string[], number][]) {
      const [rc, out] = await runAnyOf(names, { any_of: [["a"], ["b"]] });
      assertEqual([rc, at(out, "verdict")], [0, "pass"], dumps(names));
      assertEqual(at(out, "mode"), "any_of");
      assertEqual(at(out, "detail", "matched"), matched);
      assertEqual(at(out, "pr_alternative"), matched);
    }
  });

  test("test_fails_when_no_alternative_is_met", async () => {
    const [, out] = await runAnyOf(["c"], { any_of: [["a"], ["b"]] });
    assertEqual(at(out, "verdict"), "fail");
    assertIsNone(at(out, "detail", "matched"));
    assertEqual(at(out, "recall"), 0.0);
  });

  test("test_alternative_is_a_multiset", async () => {
    let [, out] = await runAnyOf(["a"], { any_of: [["a", "a"]] });
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "detail", "missing"), ["a"]);
    [, out] = await runAnyOf(["a", "a"], { any_of: [["a", "a"]] });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_anded_with_subset", async () => {
    const tools = { subset: ["s"], any_of: [["a"], ["b"]] };
    assertEqual(at((await runAnyOf(["a"], tools))[1], "verdict"), "fail");
    assertEqual(at((await runAnyOf(["s"], tools))[1], "verdict"), "fail");
    let [, out] = await runAnyOf(["s", "b"], tools);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "detail", "expected"), ["s", "b"]);
    assertEqual([at(out, "precision"), at(out, "recall")], [1.0, 1.0]);
    // The same tool in both is ONE requirement, not two calls: each part is met on its own, so the pair needs the
    // max count.
    [, out] = await runAnyOf(["s"], { subset: ["s"], any_of: [["s"], ["b"]] });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_forbidden_still_applies", async () => {
    const [, out] = await runAnyOf(["a", "w"], { any_of: [["a"], ["b"]], forbidden: ["w"] });
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "forbidden_violations"), ["w"]);
  });

  test("test_pr_names_the_alternative_that_matched", async () => {
    // Alternative 1 is met; precision/recall come from it, not from alternative 0 nor from the union of both.
    let [, out] = await runAnyOf(["b", "c", "x"], { any_of: [["a"], ["b", "c"]] });
    assertEqual(at(out, "pr_alternative"), 1);
    assertEqual([at(out, "precision"), at(out, "recall")], [0.6667, 1.0]);
    // None met: the closest one (fewest missing, first on a tie).
    [, out] = await runAnyOf(["b"], { any_of: [["a", "c"], ["b", "c"]] });
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "pr_alternative"), 1);
    assertEqual(at(out, "recall"), 0.5);
  });

  test("test_input_errors", async () => {
    for (const tools of [
      { any_of: ["a", "b"] }, // flat list
      { any_of: [["a"], "b"] }, // half flat
      { any_of: "a" },
      { any_of: [] },
      { any_of: [[]] }, // empty alternative
      { any_of: [["a"], []] },
      { any_of: null },
      { any_of: [[1]] },
      { any_of: [["a"]], order: ["a"] },
      { any_of: [["a"]], subset: [] }]) {
      const [rc, out] = await runAnyOf(["a"], tools);
      assertEqual(rc, 2, dumps(tools));
      assertIn("error", out, dumps(tools));
    }
  });

  test("test_without_any_of_output_is_byte_identical", () => {
    // Every case WITHOUT any_of prints exactly what it printed before any_of existed. trajectory_golden.json holds
    // main's stdout and exit code (as of 2026-11-21, before #51) over a matrix of trajectories x expectations: every
    // mode, forbidden, NFC, errored calls with and without --fail-on-errored-calls, and each malformed shape.
    const golden = loads(readFileSync(join(ROOT, "tests-ts", "golden", "trajectory_golden.json"), "utf8")) as JsonValue[];
    expect(golden.length).toBeGreaterThan(200);
    const failures: string[] = [];
    withTempFile("t.json", "", (t) => {
      const e = join(dirname(t), "e.json");
      for (const row of golden) {
        const r = row as PyDict;
        writeFileSync(t, dumps(pyDict<JsonValue>({ tool_calls: r.get("tool_calls") as JsonValue })));
        writeFileSync(e, dumps(r.get("expect")));
        const flags = r.get("flags") as string[];
        const got = captureMain(() => trajectoryMatchMain([t, e, ...flags]));
        if (got.code !== r.get("rc") || got.stdout !== r.get("stdout")) {
          failures.push(`expect=${dumps(r.get("expect"))} flags=${dumps(flags)} calls=${dumps(r.get("tool_calls"))}`);
        }
      }
    });
    expect(failures).toEqual([]);
  });
});

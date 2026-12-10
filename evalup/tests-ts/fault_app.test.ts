// tests/test_fault_app.py's in-process test of converse (TestScenarios.test_converse_accepts_each_one), on
// scripts/converse.ts (stage 4-A). The rest of the file runs the faultdesk example app (Python, the fixture) and
// starts converse as a subprocess, through the oracle (docs/ts-port-handoff.md §7).
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { scenarioProblems } from "../scripts/converse.ts";
import { type PyDict, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { ROOT } from "./twins.ts";

const SIMULATIONS = join(ROOT, "examples", "faultdesk", ".evalup", "simulations");

describe("TestScenarios", () => {
  test("test_converse_accepts_each_one", () => {
    const names = readdirSync(SIMULATIONS).filter((n) => n.startsWith("s-") && n.endsWith(".json")).sort();
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const doc = loads(readText(join(SIMULATIONS, name))) as PyDict<unknown>;
      expect(scenarioProblems(doc)).toEqual([]);
      expect(doc.get("id")).toBe(name.slice(0, -".json".length));
    }
  });
});

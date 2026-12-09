// tests/test_scorers.py's in-process tests, on the lane 2b-A scorers: TestTrajectoryAnyOf's golden check, which
// imports trajectory_match and calls its main(). The rest of the file starts the scorers as subprocesses and runs
// against the .ts ports through the oracle (docs/ts-port-handoff.md §7).
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads, pyDict } from "../scripts/_pyjson.ts";
import { main as trajectoryMatchMain } from "../scripts/trajectory_match.ts";
import { ROOT, captureMain, withTempFile } from "./twins.ts";

describe("TestTrajectoryAnyOf", () => {
  test("test_without_any_of_output_is_byte_identical", () => {
    // Every case WITHOUT any_of prints exactly what it printed before any_of existed. trajectory_golden.json holds
    // main's stdout and exit code (as of 2026-11-21, before #51) over a matrix of trajectories x expectations: every
    // mode, forbidden, NFC, errored calls with and without --fail-on-errored-calls, and each malformed shape.
    const golden = loads(readFileSync(join(ROOT, "tests", "trajectory_golden.json"), "utf8")) as JsonValue[];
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

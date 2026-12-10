// tests/test_pin_baseline.py's in-process tests (TestPinNotes), on scripts/pin_baseline.ts. TestPinBaseline starts
// pin_baseline as a subprocess; under the oracle those starts run pin_baseline.ts (docs/ts-port-handoff.md §7).
import { describe, expect, test } from "bun:test";

import { notesFor } from "../scripts/pin_baseline.ts";
import { jd } from "./twins.ts";

describe("TestPinNotes", () => {
  // The notes, without a run on disk: a red run pins, and says so.
  const RESULTS = jd(
    '{"exit_code": 0, "cases": [{"case_id": "c-1", "gating": true, "verdict": "fail", "layers": {"answer": "fail"}}],' +
      ' "summary": {"status": "ok", "n": 1, "passes": 0, "failures": 1, "gating_failures": 1}}',
  );

  test("test_a_closed_gate_is_named", () => {
    const notes = notesFor(
      jd('{"run_id": "regression-20261120T000000Z", "k": 3, "mode": "regression", "dataset_version": 4}'),
      RESULTS,
      null,
      false,
    );
    expect(notes.some((n) => n.includes("gate is CLOSED") && n.includes("c-1"))).toBe(true);
    expect(notes).toContain("later diffs against this baseline need k=3");
    expect(notes.some((n) => n.includes("--k 1"))).toBe(false);
  });

  test("test_an_older_dataset_than_the_replaced_pointer_is_named", () => {
    const notes = notesFor(
      jd('{"run_id": "regression-20261120T000000Z", "k": 3, "mode": "regression", "dataset_version": 2}'),
      RESULTS,
      jd('{"run_id": "regression-20261121T000000Z", "dataset_version": 3}'),
      false,
    );
    expect(notes.some((n) => n.includes("OLDER"))).toBe(true);
  });
});

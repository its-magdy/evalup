// tests/test_agreement.py's in-process tests of run_cases (stage 3): TestJudgedGate, run_cases.py's half of the
// judge-calibration gate, on scripts/run_cases.ts. TestSidecar.test_write_emits_the_schema_the_runner_checks reads
// two run_cases constants only (JUDGE_CALIBRATION_SCHEMA, HARNESS_VERSION) beside a score_agreement subprocess, so
// it has no twin; the oracle runs it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type JsonValue, PyDict, dumps } from "../scripts/_pyjson.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { SCRIPTS, jd } from "./twins.ts";

describe("TestJudgedGate", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-judged-gate-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const NOT_GIVEN = Symbol("not given");

  const runner = (sidecar: PyDict | null = null, ledgerName = "judge/calibration.json", rubric = "billing_answer-v2",
    declared: string | null | typeof NOT_GIVEN = NOT_GIVEN): run_cases.Runner => {
    if (sidecar !== null) {
      const path = join(tmp, ledgerName);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, dumps(sidecar));
    }
    const paths = new PyDict<JsonValue>([
      ["scripts_dir", SCRIPTS], ["state_dir", tmp], ["holdout_ledger", "datasets/holdout-looks.jsonl"],
    ]);
    if (declared !== NOT_GIVEN) {
      if (declared !== null) paths.set("judge_calibration", declared);
    } else {
      paths.set("judge_calibration", ledgerName);
    }
    const plan = jd('{"plan_version": 1, "run_id": "r", "mode": "regression", "k": 1, "gate": "soft", ' +
      '"selecting_split": "regression", "paths": null, "cases": [{"id": "c1", "expect": {"answer": {"rubric": ""}}}], ' +
      '"execution": {}, "adapter": {}, "capability_matrix": {}, ' +
      '"manifest_extra": {"judge": {"model": null, "status": "calibrated"}}}');
    plan.set("paths", paths);
    (((((plan.get("cases") as JsonValue[])[0] as PyDict).get("expect") as PyDict).get("answer")) as PyDict)
      .set("rubric", rubric);
    return new run_cases.Runner(plan, join(tmp, "out"));
  };

  const goodSidecar = (overrides: Record<string, JsonValue> = {}): PyDict => {
    const sidecar = new PyDict<JsonValue>([
      ["schema", run_cases.JUDGE_CALIBRATION_SCHEMA], ["status", "calibrated"], ["rubrics_measured", ["billing_answer"]],
    ]);
    for (const [k, v] of Object.entries(overrides)) sidecar.set(k, v);
    return sidecar;
  };

  test("test_a_hand_set_flag_no_longer_opens_the_gate", () => {
    const reason = runner(null, undefined, undefined, null).unjudgedReason() as string;
    expect(reason).toContain("judge calibration not recorded");
    expect(reason).toContain("score_agreement.py");
  });

  test("test_a_backed_flag_defers_to_the_skill", () => {
    expect(runner(goodSidecar()).unjudgedReason()).toBe("deferred to skill");
  });

  test("test_a_missing_sidecar_file_is_a_reason_not_an_exception", () => {
    expect(runner().unjudgedReason() as string).toContain("unreadable");
  });

  test("test_a_sidecar_that_says_uncalibrated_keeps_the_gate_shut", () => {
    expect(runner(goodSidecar({ status: "uncalibrated" })).unjudgedReason() as string)
      .toContain("judge not calibrated per");
  });

  test("test_a_v1_sidecar_still_serves_the_runner", () => {
    expect(runner(goodSidecar({ schema: "evalup/judge-calibration/1" })).unjudgedReason()).toBe("deferred to skill");
  });

  test("test_a_foreign_schema_is_refused", () => {
    expect(runner(goodSidecar({ schema: "something/else" })).unjudgedReason() as string).toContain("schema");
  });

  test("test_a_rubric_this_run_uses_but_nobody_measured_is_refused", () => {
    const reason = runner(goodSidecar(), undefined, "refund_policy-v1").unjudgedReason() as string;
    expect(reason).toContain("measured no rubric");
    expect(reason).toContain("refund_policy-v1");
  });

  test("test_the_version_pin_does_not_break_the_match", () => {
    for (const measured of [["billing_answer"], ["billing_answer-v2"]]) {
      expect(runner(goodSidecar({ rubrics_measured: measured })).unjudgedReason()).toBe("deferred to skill");
    }
  });

  test("test_smoke_mode_still_short_circuits_before_any_of_this", () => {
    const r = runner(goodSidecar());
    r.plan.set("mode", "smoke");
    r.judgeGate = null;
    expect(r.unjudgedReason()).toBe("mode: smoke");
  });

  test("test_an_uncalibrated_profile_is_unchanged", () => {
    const r = runner(goodSidecar());
    ((r.plan.get("manifest_extra") as PyDict).get("judge") as PyDict).set("status", "uncalibrated");
    expect(r.unjudgedReason()).toBe("judge not calibrated");
  });

  test("test_the_gate_is_computed_once_per_run", () => {
    const r = runner(goodSidecar());
    expect(r.unjudgedReason()).toBe("deferred to skill");
    unlinkSync(join(tmp, "judge", "calibration.json"));
    expect(r.unjudgedReason()).toBe("deferred to skill");
  });
});

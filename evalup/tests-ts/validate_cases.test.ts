// validate_cases' in-process tests, ported from the Python suite: TestConversationCases (of _common, on
// scripts/_common.ts, its lint half run through validate_cases.ts's main in-process) and
// TestExpectMapsToTheLayerTheRunnerScores (of validate_cases.ts and _common.ts). The tests that run the script as a
// subprocess are in validate_cases_b.test.ts and validate_cases_c.test.ts (stage 6).
//
// test_the_map_agrees_with_run_cases_applicable_layers also calls run_cases.applicable_layers: its run_cases half
// (each expect key's layer is applicable for a case carrying only that key) joined it in stage 3.
import { describe, expect, test } from "bun:test";

import { MATRIX_KEY_OF_LAYER, conversationTurns, overlayExpect } from "../scripts/_common.ts";
import { PyDict, dumps, items, loads, pyEq, values } from "../scripts/_pyjson.ts";
import { applicableLayers } from "../scripts/run_cases.ts";
import { LAYERS, LAYER_OF_EXPECT, main } from "../scripts/validate_cases.ts";
import { at, captureMain, jd, withTempFile } from "./twins.ts";

const ALL_LAYERS_ENABLED = jd(
  '{"capability_matrix": {"routing": {"enabled": true}, "tool_selection": {"enabled": true}, ' +
    '"trajectory": {"enabled": true}, "execution": {"enabled": true}, "authz": {"enabled": true}, ' +
    '"answer_quality": {"enabled": true}}}',
);

/** good_case(case_id, **overrides) */
function goodCase(caseId = "billing-happy-0000abcd", overrides: PyDict = new PyDict()): PyDict {
  const c = jd(
    '{"schema_version": 1, "id": "", "category": "happy", "split": ["full"], "test_type": "MFT", ' +
      '"template_id": "invoice_lookup", "instantiation_params": {"customer": "acme"}, ' +
      '"input": {"messages": [{"role": "user", "content": "hi"}]}, ' +
      '"expect": {"answer": {"must_contain": ["invoice"]}}, "no_op_expectation": "fail", "gating": true, ' +
      '"review": {"status": "accepted", "by": "mohamed"}}',
  );
  c.set("id", caseId);
  for (const [k, v] of overrides) c.set(k, v);
  return c;
}

/** conversation(case_id, turns=None, **overrides) */
function conversation(overrides: PyDict, caseId = "c-convo-0001"): PyDict {
  const c = goodCase(caseId, overrides);
  c.set(
    "input",
    jd(
      '{"turns": [{"user": "show me the licences for the Cairo team", "expect": {"route": "licences"}}, ' +
        '{"user": "only the expired ones"}]}',
    ),
  );
  return c;
}

/** ValidateTest.validate(cases) with the all-enabled matrix; the finding codes. */
function codes(cases: PyDict[]): string[] {
  return withTempFile("all-enabled.json", dumps(ALL_LAYERS_ENABLED), (caps) =>
    withTempFile("cases.json", dumps(cases), (path) => {
      const { stdout } = captureMain(() => main(["--cases", path, "--capabilities", caps]));
      return (at(loads(stdout), "findings") as PyDict[]).map((f) => f.get("code") as string);
    }),
  );
}

describe("TestConversationCases", () => {
  test("test_every_turn_forbidden_unions_with_a_turns_own", () => {
    // #173: a turn may forbid one more tool beside every_turn's; the lists union (a stricter check), and only
    // forbidden does.
    const c = conversation(
      jd(
        '{"every_turn": {"tools": {"forbidden": ["delete"]}}, ' +
          '"expect": {"answer": {"must_contain": ["invoice"]}, "tools": {"forbidden": ["update", "delete"]}}}',
      ),
    );
    expect(codes([c])).not.toContain("every_turn_collision");
    const final = overlayExpect(c.get("every_turn"), c.get("expect"));
    expect(pyEq(final[0], jd('{"answer": {"must_contain": ["invoice"]}, "tools": {"forbidden": ["delete", "update"]}}'))).toBe(
      true,
    );
    expect(final[1]).toEqual([]);
    // What the runner scores: every turn's expect, the union on the last.
    const turns = conversationTurns(c) ?? [];
    expect(pyEq(turns.map(([, e]) => at(e, "tools", "forbidden")), [["delete"], ["delete", "update"]])).toBe(true);
    // Not a list on one side: still a collision, never a guess.
    expect(overlayExpect(jd('{"tools": {"forbidden": ["delete"]}}'), jd('{"tools": {"forbidden": "update"}}'))[1]).toEqual([
      "tools.forbidden",
    ]);
    // Another forbidden-named key elsewhere keeps the collision rule.
    expect(
      overlayExpect(jd('{"authz": {"forbidden_record_ids": ["a"]}}'), jd('{"authz": {"forbidden_record_ids": ["b"]}}'))[1],
    ).toEqual(["authz.forbidden_record_ids"]);
  });
});

describe("TestExpectMapsToTheLayerTheRunnerScores", () => {
  test("test_the_map_agrees_with_run_cases_applicable_layers", () => {
    // For each [key, layer] of LAYER_OF_EXPECT, `layer` is in {MATRIX_KEY_OF_LAYER[name] for name in
    // run_cases.applicable_layers({"expect": {key: {}}}, trace_collected=True)}.
    for (const [key, layer] of items(LAYER_OF_EXPECT)) {
      const case_ = new PyDict([["expect", new PyDict([[key, new PyDict()]])]]);
      const applicable = new Set(applicableLayers(case_, true).map((name) => MATRIX_KEY_OF_LAYER.get(name)));
      expect([key, applicable.has(layer)]).toEqual([key, true]);
    }
    const matrixKeys = new Set(values(MATRIX_KEY_OF_LAYER));
    // Every layer the linter counts as graded is a key the runner honours: one it did not would be disabled in the
    // lint and scored in the run.
    for (const layer of LAYERS) expect(matrixKeys.has(layer)).toBe(true);
  });
});

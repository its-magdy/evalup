// tests/test_validate_cases.py's in-process tests of _common (TestConversationCases), on scripts/_common.ts. The
// lint half still runs validate_cases.py (Python) until validate_cases is ported (stage 2b-D).
//
// test_the_map_agrees_with_run_cases_applicable_layers also reads _common.MATRIX_KEY_OF_LAYER, beside
// run_cases.applicable_layers and validate_cases' maps; it moves with those modules.
import { describe, expect, test } from "bun:test";

import { conversationTurns, overlayExpect } from "../scripts/_common.ts";
import { PyDict, dumps, loads, pyEq } from "../scripts/_pyjson.ts";
import { at, jd, runPython, withTempFile } from "./twins.ts";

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
      const { stdout } = runPython("validate_cases.py", ["--cases", path, "--capabilities", caps]);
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

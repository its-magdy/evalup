// tests/test_multi_turn.py's in-process tests of run_cases (stage 3), on scripts/run_cases.ts: TestSessionPlaceholder
// (render_template) and TestRollUpUnion (roll_up). TestTurnTree's three tests read two constants only (TURN_FILES,
// TURN_TRACE_FILES) beside runner subprocesses, so they have no twin; the oracle runs them.
import { describe, expect, test } from "bun:test";

import { PyDict, pyEq } from "../scripts/_pyjson.ts";
import * as run_cases from "../scripts/run_cases.ts";
import { jd } from "./twins.ts";

describe("TestSessionPlaceholder", () => {
  const template = (): PyDict =>
    jd('{"conversationId": "<session>", "message": "<user turn>", "note": "sid=<session>", "list": ["<session>"]}');

  test("test_unset_session_drops_the_key", () => {
    const body = run_cases.renderTemplate(template(),
      new PyDict<unknown>([["<user turn>", "hi"], ["<session>", null]])) as PyDict;
    expect(body.has("conversationId")).toBe(false);
    expect(body.get("note")).toBe("sid=");
    expect(body.get("message")).toBe("hi");
  });

  test("test_set_session_is_rendered", () => {
    const body = run_cases.renderTemplate(template(),
      new PyDict<unknown>([["<user turn>", "hi"], ["<session>", "abc"]])) as PyDict;
    expect(body.get("conversationId")).toBe("abc");
    expect(body.get("note")).toBe("sid=abc");
    expect(pyEq(body.get("list"), ["abc"])).toBe(true);
  });
});

describe("TestRollUpUnion", () => {
  const v = (verdict: string): PyDict<unknown> => new PyDict<unknown>([["verdict", verdict]]);
  const layers = (pairs: [string, string][]): PyDict<unknown> =>
    new PyDict<unknown>(pairs.map(([name, verdict]) => [name, v(verdict)]));

  test("test_http_alone_on_every_turn_is_a_pass", () => {
    expect(run_cases.rollUp(layers([["t1.http", "pass"], ["t2.http", "pass"]]), null)).toBe("pass");
  });

  test("test_loops_and_http_do_not_carry_an_unscored_turn", () => {
    expect(run_cases.rollUp(layers([["t1.http", "pass"], ["t1.loops", "pass"], ["t2.http", "pass"],
      ["t2.answer", "unscored"]]), null)).toBe("unscored");
  });

  test("test_a_checkpoint_fail_fails_the_union", () => {
    expect(run_cases.rollUp(layers([["t1.routing", "fail"], ["t2.answer", "pass"]]), null)).toBe("fail");
  });
});

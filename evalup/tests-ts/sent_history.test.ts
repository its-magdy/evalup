// tests/test_sent_history.py's in-process tests of _history (TestRender's two _history.render tests,
// TestRepeatedIds), on scripts/_history.ts. TestRender's two run_cases.render_template tests move with run_cases
// (stage 3).
import { describe, expect, test } from "bun:test";

import { checkConfig, render, repeatedIds } from "../scripts/_history.ts";
import { type JsonValue, type PyDict, pyEq } from "../scripts/_pyjson.ts";
import { j, jd } from "./twins.ts";

describe("TestRender", () => {
  test("test_inserted_text_is_never_scanned", () => {
    const out = render(
      jd('{"t": "said: <text> (<message id>)", "whole": "<text>"}'),
      jd('{"<text>": "<message id> <uuid>", "<message id>": "m1"}'),
    );
    expect(pyEq(out, jd('{"t": "said: <message id> <uuid> (m1)", "whole": "<message id> <uuid>"}'))).toBe(true);
  });

  test("test_a_typed_value_stays_typed", () => {
    const out = render(jd('{"args": "<arguments>", "s": "a=<arguments>"}'), jd('{"<arguments>": {"q": 1}}'));
    expect(pyEq(out, jd('{"args": {"q": 1}, "s": "a={\\"q\\": 1}"}'))).toBe(true);
  });
});

describe("TestRepeatedIds", () => {
  const config = (history: PyDict): PyDict => {
    const [cfg, problems] = checkConfig(history, history, null, true);
    expect(problems).toEqual([]);
    return cfg as PyDict;
  };

  test("test_a_nested_id_path_and_its_positions", () => {
    const cfg = config(
      jd(
        '{"user": "{\\"meta\\": {\\"key\\": \\"<message id>\\"}, \\"text\\": \\"<text>\\"}", ' +
          '"assistant": "{\\"meta\\": {\\"key\\": \\"<message id>\\"}, \\"text\\": \\"<text>\\"}"}',
      ),
    );
    const entries = j(
      '[{"meta": {"key": "u"}}, {"meta": {"key": "a"}}, {"meta": {"key": "a"}}, {"meta": {"key": "u"}}, {"meta": {}}]',
    ) as JsonValue[];
    expect(
      pyEq(repeatedIds(cfg, entries), j('[{"id": "u", "entries": [0, 3]}, {"id": "a", "entries": [1, 2]}]')),
    ).toBe(true);
  });

  test("test_a_template_with_no_message_id_has_none", () => {
    const cfg = config(jd('{"preset": "openai"}'));
    const entry = jd('{"role": "user", "content": "x"}');
    expect(repeatedIds(cfg, [entry, entry])).toEqual([]);
  });
});

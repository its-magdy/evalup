// tests/test_sent_history.py's in-process tests: of _history (TestRender's two _history.render tests,
// TestRepeatedIds), on scripts/_history.ts, and TestRender's two run_cases.render_template tests, on
// scripts/run_cases.ts (stage 3).
import { describe, expect, test } from "bun:test";

import { checkConfig, render, repeatedIds } from "../scripts/_history.ts";
import { type JsonValue, PyDict, pyEq } from "../scripts/_pyjson.ts";
import { renderTemplate } from "../scripts/run_cases.ts";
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

  test("test_request_template_renders_history_as_a_typed_value", () => {
    const body = renderTemplate(jd('{"messages": "<history>", "note": "<uuid>"}'),
      new PyDict<unknown>([["<history>", j('[{"role": "user", "content": "<uuid>"}]')], ["<uuid>", "u-1"]]));
    expect(pyEq(body, jd('{"messages": [{"role": "user", "content": "<uuid>"}], "note": "u-1"}'))).toBe(true);
  });

  test("test_inserted_user_text_is_not_scanned_again", () => {
    const body = renderTemplate(jd('{"prompt": "<request id> User: <user turn>"}'),
      new PyDict<unknown>([["<user turn>", "what is a <request id> or <case id>?"], ["<request id>", "r-1"],
        ["<case id>", "c-1"]]));
    expect(pyEq(body, jd('{"prompt": "r-1 User: what is a <request id> or <case id>?"}'))).toBe(true);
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

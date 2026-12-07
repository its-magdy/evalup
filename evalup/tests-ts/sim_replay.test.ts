// tests/test_sim_replay.py's tests that call _common.replay_sha256 / replay_sha256_before_hashed in-process
// (TestValidatorRules), on scripts/_common.ts. The hash is computed here and checked by validate_cases.py, still
// Python until stage 2b-D: so these also prove the TypeScript hash is the one Python accepts.
//
// test_a_plan_record_bound_to_the_old_hash_is_named calls sim_replay.load_draft in-process too; it moves with
// sim_replay (stage 4).
import { describe, expect, test } from "bun:test";

import { replaySha256, replaySha256BeforeHashed } from "../scripts/_common.ts";
import { type PyDict, dumps, pyDict } from "../scripts/_pyjson.ts";
import { at, jd, runPython, withTempFile } from "./twins.ts";

describe("TestValidatorRules", () => {
  const lint = (c: PyDict): string =>
    withTempFile("suite.json", dumps(pyDict({ cases: [c] })), (path) => {
      const { stdout, stderr } = runPython("validate_cases.py", ["--cases", path, "--no-capabilities"]);
      return stdout + stderr;
    });

  const base = (over: PyDict): PyDict => {
    const c = jd(
      '{"id": "r-x", "split": ["full"], "gating": false, "test_type": "MFT", "template_id": null, ' +
        '"review": {"status": "pending"}, "provenance": {"replay_of": "s-a1"}, ' +
        '"input": {"turns": [{"user": "a"}, {"user": "b"}]}, "expect": {"answer": {"must_contain": ["x"]}}}',
    );
    for (const [k, v] of over) c.set(k, v);
    return c;
  };

  test("test_the_check_is_bound_to_the_case", () => {
    const c = base(jd('{"review": {"status": "accepted", "by": "Pat"}}'));
    expect(lint(c)).toContain("replay_unchecked");
    (at(c, "provenance") as PyDict).set("check", pyDict({ reproduced: true, case_sha256: replaySha256(c) }));
    expect(lint(c)).not.toContain("replay_unchecked");
    // The acceptance edit itself (review, gating) and a label do not break it: the check is bound to what the run
    // executed.
    c.set("gating", true);
    c.set("category", "ambiguous");
    c.set("notes", "edited after the check");
    expect(lint(c)).not.toContain("replay_unchecked");
    c.set("expect", jd('{"answer": {"must_contain": ["y"]}}'));
    expect(lint(c)).toContain("replay_unchecked");
    (at(c, "expect") as PyDict).delete("answer");
    c.set("expect", jd('{"answer": {"must_contain": ["x"]}}'));
    (at(c, "input", "turns", 1) as PyDict).set("user", "c");
    expect(lint(c)).toContain("replay_unchecked");
  });

  test("test_a_check_bound_to_the_old_hash_is_named", () => {
    // #189: still replay_unchecked, but the message names the old binding and the current hash; a changed case
    // gets the old one.
    const c = base(jd('{"review": {"status": "accepted", "by": "Pat"}}'));
    (at(c, "provenance") as PyDict).set(
      "check",
      pyDict({ reproduced: true, case_sha256: replaySha256BeforeHashed(c) }),
    );
    let out = lint(c);
    expect(out).toContain("replay_unchecked");
    expect(out).toContain("before REPLAY_HASHED");
    expect(out).toContain(replaySha256(c));
    (at(c, "input", "turns", 1) as PyDict).set("user", "c");
    out = lint(c);
    expect(out).toContain("replay_unchecked");
    expect(out).not.toContain("before REPLAY_HASHED");
  });
});

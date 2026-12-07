// tests/test_prelook_fix.py's in-process test of _rubric (TestPrelookFix), on scripts/_rubric.ts.
import { describe, expect, test } from "bun:test";

import { rubricFindings } from "../scripts/_rubric.ts";
import { jd } from "./twins.ts";

describe("TestPrelookFix", () => {
  test("test_the_opaque_rubric_id_is_a_legal_one", () => {
    expect(rubricFindings(jd('{"rubric_id": "ho-5e1d0c2a", "version": 1}'), "ho-5e1d0c2a")).toEqual([]);
  });
});

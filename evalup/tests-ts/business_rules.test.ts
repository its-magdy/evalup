// tests/test_business_rules.py's in-process tests of _rubric (TestCriterionRule), on scripts/_rubric.ts.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { type PyDict, loads, pyDict, pyEq } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { criterionRules, rubricFindings } from "../scripts/_rubric.ts";
import { ROOT, at } from "./twins.ts";

const CONVERTED = join(ROOT, "examples", "quickstart", "converted.json");

function converted(): PyDict {
  return loads(readText(CONVERTED)) as PyDict;
}

describe("TestCriterionRule", () => {
  // copy.deepcopy(converted()["rubrics"][0]["frontmatter"]): a fresh parse is a deep copy.
  const front = (): PyDict => at(converted(), "rubrics", 0, "frontmatter") as PyDict;

  test("test_the_quickstart_criterion_names_its_rule", () => {
    expect(pyEq(criterionRules(front()), pyDict({ no_unsupported_claim: "grounded-only" }))).toBe(true);
    expect(rubricFindings(front()).filter((f) => f[0] === "ERROR")).toEqual([]);
  });

  test("test_a_rule_is_one_id_and_one_criterion_per_rule", () => {
    for (const bad of [3, "", "two ids"]) {
      const f = front();
      (at(f, "criteria", 0) as PyDict).set("rule", bad);
      expect(new Set(rubricFindings(f).filter((x) => x[0] === "ERROR").map((x) => x[1]))).toContain(
        "rubric_criterion",
      );
    }
    const f = front();
    (at(f, "criteria", 0) as PyDict).set("rule", "grounded-only");
    const messages = rubricFindings(f)
      .filter((x) => x[0] === "ERROR")
      .map((x) => x[2]);
    expect(messages.some((m) => m.includes("one criterion per rule"))).toBe(true);
  });
});

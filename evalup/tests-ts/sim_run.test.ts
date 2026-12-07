// tests/test_sim_run.py's in-process test of _rubric (TestShippedFiles), on scripts/_rubric.ts. The Python test
// parses the frontmatter with PyYAML (and skips without it); this one with _yaml11, PyYAML's port.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { type PyDict, pyEq } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import { rubricFindings } from "../scripts/_rubric.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { ROOT } from "./twins.ts";

describe("TestShippedFiles", () => {
  const rubric = (v: string): string => join(ROOT, "rubrics", "goal-reached", v, "goal-reached.md");
  const V1 = rubric("v1");
  const V2 = rubric("v2");
  const V3 = rubric("v3");
  const V4 = rubric("v4");

  test("test_every_rubric_is_valid", () => {
    for (const [path, version] of [
      [V1, 1],
      [V2, 2],
      [V3, 3],
      [V4, 4],
    ] as const) {
      const text = readText(path);
      const front = loadYaml(text.split("---")[1] as string) as PyDict;
      expect(pyEq(front.get("version"), version)).toBe(true);
      expect(rubricFindings(front, "goal-reached")).toEqual([]);
    }
  });
});

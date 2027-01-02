// Ported from tests/test_strict_json.py (stage 6, lane 2).
//
// Inputs json.loads handles in ways a JSONDecodeError handler never sees.
//
// All three came out of the 2026-09 audit, and all three are closed in ONE place (`_common.loads_strict`), so they
// are tested through real CLIs: the promise is the `{"error": ...}` / exit-2 contract at the process boundary, not
// a helper's return value.
import { afterEach, beforeEach, describe, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, loads } from "../scripts/_pyjson.ts";
import { DOTALL, search } from "../scripts/_pyre.ts";
import { assertEqual, assertFalse, assertIn, assertNotIn, failTest, subTests } from "./support/assert.ts";
import { SCRIPTS, cli, run as runProc } from "./support/proc.ts";
import { at } from "./twins.ts";

async function run(script: string, ...argv: string[]): Promise<[number, string, string]> {
  const p = await runProc([...cli(join(SCRIPTS, script)), ...argv], { timeoutS: 60 });
  return [p.code, p.stdout, p.stderr];
}

describe("TestStrictJson", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-strict-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const write = (name: string, text: string): string => {
    const path = join(tmp, name);
    writeFileSync(path, text, "utf8");
    return path;
  };

  const assertCleanExit2 = async (script: string, ...argv: string[]): Promise<JsonValue> => {
    const [rc, out, err] = await run(script, ...argv);
    assertNotIn("Traceback", err, err);
    assertEqual(rc, 2, out + err);
    assertIn("error", loads(out));
    return at(loads(out), "error");
  };

  test("test_non_finite_numbers_are_refused_at_the_door", async () => {
    await subTests("constant", ["NaN", "Infinity", "-Infinity"], async (constant) => {
      const suite = write("s.json", '[{"id": "c-1", "expect": {"result": {"scalar": ' + constant + "}}}]");
      const error = await assertCleanExit2("validate_cases.py", "--cases", suite, "--no-capabilities");
      assertIn("is not JSON", error);
    });
  });

  test("test_the_runner_refuses_a_plan_carrying_one", async () => {
    const plan = write("plan.json", '{"run_id": NaN}');
    const error = await assertCleanExit2("run_cases.py", "--plan", plan, "--out", join(tmp, "out"));
    assertIn("is not JSON", error);
    assertFalse(existsSync(join(tmp, "out")));
  });

  test("test_a_jsonl_row_carrying_one_is_refused_with_its_line_number", async () => {
    const rows = write("r.jsonl", '{"case_id": "c-1", "verdict": "pass"}\n' +
      '{"case_id": "c-2", "verdict": "pass", "score": NaN}\n');
    const error = await assertCleanExit2("reduce_repeats.py", rows);
    assertIn("is not JSON", error);
    assertIn(":2:", error);
  });

  test("test_nesting_past_the_recursion_limit_is_not_a_traceback", async () => {
    const suite = write("deep.json", "[".repeat(200_000) + "]".repeat(200_000));
    await assertCleanExit2("validate_cases.py", "--cases", suite, "--no-capabilities");
  });

  test("test_an_integer_past_the_digit_limit_is_not_a_traceback", async () => {
    const suite = write("big.json", '[{"id": ' + "9".repeat(100_000) + "}]");
    await assertCleanExit2("validate_cases.py", "--cases", suite, "--no-capabilities");
  });

  test("test_the_viewer_renders_a_run_that_holds_a_nan", async () => {
    // An app RESPONSE can carry a NaN no input check polices. Emitted bare it made the page's JSON.parse throw and
    // the whole viewer render nothing; the embedded block must parse STRICTLY.
    const kase = join(tmp, "cases", "c-1");
    mkdirSync(kase, { recursive: true });
    writeFileSync(join(kase, "verdict.json"),
      '{"case_id": "c-1", "trace_id": "t1", "verdict": "fail", ' +
      '"layers": {"execution": "fail"}, ' +
      '"answer": {"expected": NaN, "actual": -Infinity}}', "utf8");
    // manifest.yaml + cases/ is a run directory, so no --glob is needed: the viewer used to fail by default on the
    // layout `run` writes.
    writeFileSync(join(tmp, "manifest.yaml"), "{}", "utf8");
    const out = join(tmp, "v.html");
    const [rc, stdout, err] = await run("build_review_viewer.py", tmp, "-o", out);
    assertEqual(rc, 0, stdout + err);
    const page = readFileSync(out, "utf8");
    const m = search('id="trace-data">(.*?)</script>', page, DOTALL);
    if (m === null) failTest("no trace-data block in the page");
    const block = m.group(1) as string;

    const refuse = (name: string): never => failTest(`bare ${name} in the embedded JSON`);
    const records = at(loads(block, { parseConstant: refuse }), "records") as JsonValue[];
    assertEqual(records.length, 1);
  });
});

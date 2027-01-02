// support/example.ts and support/helpdesk.ts against what the Python helpers answered: the plan ExampleCase built and
// HelpdeskApp's answers. The quickstart's run and the fragments it cites are example.test.ts's. HelpdeskApp's wire was
// compared byte for byte with the Python HelpdeskApp's by support/parity.test.ts until stage 6 deleted both;
// support/http.test.ts covers the core.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { assertEqual } from "./assert.ts";
import { EXAMPLE, RUN_ID, exampleFixture, loadConverted, planFrom } from "./example.ts";
import { ANSWERS, OUT_OF_SCOPE } from "./helpdesk.ts";
import { ROOT } from "./proc.ts";

/** What the Python suite's _fx_example.py answered (golden/fx_python.json). */
const RECORDED = (JSON.parse(readFileSync(join(import.meta.dir, "..", "golden", "fx_python.json"), "utf8")) as {
  example: {
    answers: string;
    build_plan: { template: string; converted: string; base_url: string; state: string; scripts_dir: string; plan: string };
  };
}).example;

describe("exampleFixture", () => {
  const fx = exampleFixture();

  test("buildPlan is ExampleCase.build_plan", () => {
    // ExampleCase.build_plan's answer, recorded with its inputs (the quickstart's files as they were then, a fixed
    // base_url, state and plugin root) before stage 6 deleted tests/; until then it was computed live, on the
    // committed files. buildPlan is planFrom on the committed files.
    const rec = RECORDED.build_plan;
    const want = planFrom(loads(rec.template) as PyDict<unknown>, loads(rec.converted) as PyDict<unknown>,
      { baseUrl: rec.base_url, state: rec.state, scriptsDir: rec.scripts_dir });
    expect(dumps(want)).toBe(rec.plan);
    const plan = fx.buildPlan();
    expect(dumps(plan)).toBe(dumps(planFrom(loads(readFileSync(join(EXAMPLE, "plan.template.json"), "utf8")) as
      PyDict<unknown>, loadConverted(), { baseUrl: fx.app.baseUrl, state: fx.state, scriptsDir: join(ROOT, "scripts") })));
    assertEqual(plan.get("run_id"), RUN_ID);
    expect(dumps(fx.buildPlan({ mode: "full", extra: 1 }))).toContain('"mode": "full"');
  });
});

describe("helpdesk.ts", () => {
  // The answers are compared with _fx_example.py's as recorded before stage 6 deleted tests/.
  test("the answers are _fx_example.py's", () => {
    const py = loads(RECORDED.answers);
    assertEqual([ANSWERS.map(([p, ...rest]) => [p.pattern, ...rest]), OUT_OF_SCOPE], py);
  });
});

// support/example.ts and support/helpdesk.ts: the plan ExampleCase built, the quickstart run on the TS HelpdeskApp,
// and the fragments the quickstart cites (lane 6). HelpdeskApp's wire was compared byte for byte with the Python
// HelpdeskApp's by support/parity.test.ts until stage 6 deleted both; support/http.test.ts covers the core.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { assertEqual } from "./assert.ts";
import { EXAMPLE, RUN_ID, exampleFixture, loadConverted, planFrom, stripComments } from "./example.ts";
import { ANSWERS, OUT_OF_SCOPE, SYSTEM_PROMPT_FRAGMENTS } from "./helpdesk.ts";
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

  test("the quickstart runs on the TS app and verifies", async () => {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    expect(fx.app.seen.length).toBeGreaterThan(0);
    const [vrc, , vproc] = await fx.verify(fx.outDir());
    assertEqual(vrc, 0, vproc.stdout + vproc.stderr);
    expect(fx.read("results.json")).toBeTruthy();
  });

  test("render breaks a rule on purpose (issue #52)", async () => {
    fx.app.render = (text) => `- ${text}`;
    const r = await fetch(`${fx.app.baseUrl}/api/chat/ask`, { method: "POST", body: '{"message": "invoice"}' });
    expect(((await r.json()) as { message: string }).message).toStartWith("- You spent");
  });
});

describe("the committed inputs", () => {
  test("loadConverted and stripComments", () => {
    const converted = loadConverted();
    expect(converted.has("cases")).toBe(true);
    const template = stripComments(loads(readFileSync(join(EXAMPLE, "plan.template.json"), "utf8")) as PyDict<unknown>);
    expect([...template.keys()].some((k) => k.startsWith("//"))).toBe(false);
  });
});

describe("helpdesk.ts", () => {
  // The fragments were compared with test_example.py's until lane 6 deleted it; they are pinned now by the test below
  // and by example.test.ts (each cited helpdesk.ts line holds one, and demo.ts answers as the suite's app does).
  // The answers are compared with _fx_example.py's as recorded before stage 6 deleted tests/.
  test("the answers are _fx_example.py's", () => {
    const py = loads(RECORDED.answers);
    assertEqual([ANSWERS.map(([p, ...rest]) => [p.pattern, ...rest]), OUT_OF_SCOPE], py);
  });

  test("each fragment is alone on its line near the top, where lane 6 will cite it", () => {
    const lines = readFileSync(join(import.meta.dir, "helpdesk.ts"), "utf8").split("\n");
    for (const f of SYSTEM_PROMPT_FRAGMENTS) {
      const n = lines.findIndex((l) => l.trim() === `${JSON.stringify(f)},`);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(10);
    }
  });
});

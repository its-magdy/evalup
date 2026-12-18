// support/example.ts and support/helpdesk.ts: the plan ExampleCase built, the quickstart run on the TS HelpdeskApp,
// and the fragments the quickstart will cite (lane 6). HelpdeskApp's wire is support/parity.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { assertEqual } from "./assert.ts";
import { EXAMPLE, RUN_ID, exampleFixture, loadConverted, stripComments } from "./example.ts";
import { ANSWERS, OUT_OF_SCOPE, SYSTEM_PROMPT_FRAGMENTS } from "./helpdesk.ts";
import { ROOT } from "./proc.ts";
import { pyEval } from "./py.ts";

const TESTS = join(ROOT, "tests");

describe("exampleFixture", () => {
  const fx = exampleFixture();

  test("buildPlan is ExampleCase.build_plan", async () => {
    const plan = fx.buildPlan();
    const want = await pyEval(
      "json.dumps(c.build_plan())",
      {
        path: TESTS,
        setup: [
          "import pathlib, types",
          "from _fx_example import ExampleCase, load_converted",
          "c = ExampleCase()",
          `c.app = types.SimpleNamespace(base_url=${JSON.stringify(fx.app.baseUrl)})`,
          `c.state = pathlib.Path(${JSON.stringify(fx.state)})`,
          "c.converted = load_converted()",
        ].join("\n"),
      },
    );
    expect(dumps(plan)).toBe(want as string);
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
  test("the answers are _fx_example.py's", async () => {
    const py = await pyEval("[[[p.pattern, s, d, a, x] for p, s, d, a, x in ANSWERS], list(OUT_OF_SCOPE)]",
      { path: TESTS, setup: "from _fx_example import ANSWERS, OUT_OF_SCOPE" });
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

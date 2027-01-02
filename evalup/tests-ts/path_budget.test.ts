// What each path after the first session costs in plugin text (#321). context_budget.test.ts holds the first session.
//
// A path is every file Claude reads in full on it: a SKILL.md and the references it sends Claude to there. Splitting a
// file in two that are both read moves nothing, so a path is capped whole. An agent's file is paid again by every launch.
// A cap sits just over the size the path had when it was cut (2027-01-02). Over it: move what is not needed on that path
// into a reference with a stated condition, or cut the reason for a rule. Raise a cap only for a rule that has to be read.
//
// Tokens are characters / 4, as #321 measured them (context_budget.test.ts counts words x 1.33).
import { describe, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { cpLen, readText } from "../scripts/_pystr.ts";
import { assertEqual, assertGreater, assertLessEqual, subTests } from "./support/assert.ts";
import { ROOT } from "./support/proc.ts";

const RUN = "skills/run/SKILL.md";
const ANALYZE = "skills/analyze/SKILL.md";
const OPTIMIZE = "skills/optimize/SKILL.md";
const run = (name: string): string => `skills/run/references/${name}.md`;
const analyze = (name: string): string => `skills/analyze/references/${name}.md`;

const PATHS: [string, string[], number][] = [
  ["a smoke run", [RUN], 2_275],
  ["a regression run", [RUN, run("run-modes")], 3_830],
  ["a judged regression run", [RUN, run("run-modes"), run("judge-pass")], 5_180],
  ["a holdout or cut-off run", [RUN, run("run-modes"), run("step-by-step")], 4_400],
  ["analyze --cluster", [ANALYZE], 2_650],
  ["analyze in the viewer", [ANALYZE, analyze("annotation-ux")], 3_700],
  ["analyze --transcripts", [ANALYZE, analyze("transcripts"), analyze("annotation-ux")], 4_150],
  ["analyze --label", [ANALYZE, analyze("label")], 3_550],
  ["analyze --unseal", [ANALYZE, analyze("unseal")], 3_100],
  ["optimize", [OPTIMIZE], 4_200],
  ["optimize, a rule questioned", [OPTIMIZE, "skills/optimize/references/loop-discipline.md"], 4_750],
  ["optimize, a special case", [OPTIMIZE, "skills/optimize/references/special-cases.md"], 5_500],
  ["help", ["skills/help/SKILL.md"], 1_230],
  ["a judge launch", ["agents/judge.md"], 1_415],
  ["a trace-analyzer launch", ["agents/trace-analyzer.md"], 975],
  // Its sha256 is in the simulator key, so a shorter one would void simulations-measured.json.
  ["a simulated-user launch", ["agents/simulated-user.md"], 1_135],
];

const tokens = (rel: string): number => cpLen(readText(join(ROOT, rel))) / 4;

describe("PathBudget", () => {
  test("each path stays under its cap", async () => {
    await subTests(([name]) => `path=${name}`, PATHS, ([, files, cap]) => {
      const sizes = files.map((rel) => [rel, Math.round(tokens(rel))] as const);
      assertLessEqual(files.reduce((n, rel) => n + tokens(rel), 0), cap, sizes.map(([rel, n]) => `${rel} ${n}`).join(", "));
    });
  });

  test("the references these skills link to exist", async () => {
    const files = [...new Set(PATHS.flatMap(([, paths]) => paths)), run("troubleshooting"), analyze("history-and-cost")];
    let links = 0;
    await subTests((rel) => `file=${rel}`, files, (rel) => {
      const named = [...readText(join(ROOT, rel)).matchAll(/\]\(([\w./-]+\.md)\)|\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+\.md)/g)];
      links += named.length;
      assertEqual(named.map(([, near, rooted]) => (near === undefined ? rooted as string : join(dirname(rel), near)))
        .filter((path) => !existsSync(join(ROOT, path))), []);
    });
    assertGreater(links, 40);
  });
});

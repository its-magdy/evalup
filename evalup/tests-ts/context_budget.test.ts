// The first session's context budget (#13): at most ~10.5k tokens of plugin text. Ported from
// tests/test_context_budget.py (stage 6, lane 6).
//
// A first `/evalup:start` runs start -> discover -> generate -> run in one session, and every file those skills
// send Claude to lands in the main context. On 2026-11-19 that was ~34k tokens before a single tool result, so the
// budget is now a test rather than a hope.
//
// The cap covers the single-turn first session, the path #12 keeps stop-free: lean start -> discover -> generate ->
// a smoke run. It does not cover every session. `conversations.md` is CONDITIONAL by design (#13 item 1): an app
// that keeps conversations pays for it on top, and so does any path that meets a CONDITIONAL file's condition.
//
// What is counted (FIRST_SESSION): the four SKILL.md files, whole, plus the references they send Claude to
// unconditionally on that path. What is not (CONDITIONAL): every other plugin file they or those references point
// at, each with the condition under which it is read -- a mode other than smoke, an adapter that declares
// conversations, a user who asks what a term means, a step lean mode defers, or a file read in a subagent's own
// context (the test-generator agent and the case-format re-read it does there).
//
// How the list stays honest: the test collects every `*.md` name the four skills and the counted references
// mention -- `${CLAUDE_PLUGIN_ROOT}/...` paths, relative links and bare file names -- and fails when one resolves to
// a plugin file in neither list. So a new reference cannot join the path without being counted or given a stated
// condition. The scan stops one level below the skills, at the counted references: the files those point at are
// looked up for one field, not read through. A name that is not a plugin file must be one of the app's own
// (APP_FILES), so a typo fails too.
//
// Tokens are measured as words x 1.33, never lines or bytes: the plugin's prose is long-lined YAML comments and
// tables, where line counts lie.
import { describe, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pyRound } from "../scripts/_pynum.ts";
import { compile } from "../scripts/_pyre.ts";
import { lstrip, readText, rsplit } from "../scripts/_pystr.ts";
import { tokens } from "./fixtures/lane6-budget.ts";
import { ROOT } from "./support/proc.ts";
import { assertEqual, assertLessEqual, withSubTests } from "./support/assert.ts";

const BUDGET_TOKENS = 10_500;

const SKILLS = ["start", "discover", "generate", "run"].map((name) => `skills/${name}/SKILL.md`);

// Read on every first session: the reason is the step that reads it.
const FIRST_SESSION = new Map<string, string>([
  ["skills/discover/references/adapter-contract.md", "discover writes adapter.yaml from it"],
  ["skills/discover/references/profile-schema.md", "discover writes profile.yaml from it"],
  ["skills/discover/references/topology-detection.md", "discover step 2's signal catalogue"],
  ["skills/generate/references/case-format.md", "generate's case schema, to review and fix what the agent wrote"],
]);

// Pointed at from the path, read only when the condition holds.
const CONDITIONAL = new Map<string, string>([
  ["skills/start/references/later-session.md", "a state location already exists"],
  ["skills/discover/references/full-procedure.md", "discover outside lean mode: patches, maturity, interview"],
  ["skills/discover/references/rerun.md", "a later discover: an existing profile.yaml, or --diff"],
  ["skills/discover/references/adapter-traces.md", "an app that exports traces to a store"],
  ["skills/discover/references/oracle.md",
    "an oracle offer (full-procedure step 5), an expect.result case, or a seeded fixture built by code " +
    "(generate §2's dump)"],
  ["skills/discover/references/interview.md",
    "discover step 7, deferred on a lean first session; the label review's rule confirmations, after the first " +
    "result"],
  ["skills/discover/references/adapters/dotnet.md", "a .NET app only"],
  ["skills/discover/references/adapters/exec.md", "an app driven through invocation.mode: exec only"],
  ["skills/generate/references/suite-sizing.md", "any suite but a first session's: quotas, holdout, canaries"],
  ["skills/generate/references/case-fields.md",
    "a case on tool order, argument scope, result rows, identity/authz or a JSON schema"],
  ["skills/generate/references/label-review.md", "a human is reviewing now, after the first result"],
  ["skills/generate/references/label-lifecycle.md",
    "after review: a wrong accepted label, a bump, a re-pin, a bulk accept, an owner not in this session, " +
    "sealing more after a look"],
  ["skills/generate/references/generation-method.md", "rationale: read only when a rule is challenged"],
  ["skills/generate/references/conversations.md", "only when the adapter declares invocation.conversation"],
  ["skills/generate/references/simulate.md", "only under generate --simulate N"],
  ["skills/run/references/run-modes.md", "before a run in any mode but smoke"],
  ["skills/run/references/step-by-step.md", "a holdout run, a suite checked without a run, or a run that was cut off"],
  ["skills/run/references/ci-gate.md", "wiring a run into CI"],
  ["skills/run/references/troubleshooting.md",
    "a rate limit, a start time or an expected resume; runner exit codes 3-7; a gate line about infra errors"],
  ["skills/run/references/judge-pass.md", "after a run in which a selected case pins a rubric"],
  ["skills/run/references/simulate-run.md", "only under run --experimental-simulate (#33 2b, experimental)"],
  ["docs/rubric-calibration.md", "analyze --label, or a rubric with `nodes:`"],
  ["docs/concepts.md", "only when the user asks what a term means"],
  ["docs/client-history.md", "client-sent history only"],
]);

// What the test-generator subagent reads on a normal batch, in its own context: its own file, the case schema, and the
// rubric's criteria form when a case needs one. `generate/SKILL.md` is never one of them.
// It also writes dataset.yaml and validates (#321): its context is a tenth of the main session's.
const GENERATOR_BUDGET_TOKENS = 5_050;
const GENERATOR_READS = ["agents/test-generator.md", "skills/generate/references/case-format.md", "docs/rubric-format.md"];
// Named by the agent or those two, each on a stated condition.
const GENERATOR_CONDITIONAL = new Map<string, string>([
  ["skills/generate/SKILL.md", "named only to say the agent never needs it"],
  ["skills/generate/references/case-fields.md", "a field case-format.md only names"],
  ["skills/generate/references/conversations.md", "the adapter declares invocation.conversation"],
  ["docs/rubric-calibration.md", "analyze --label, or a rubric with `nodes:`"],
]);

// Names the skills mention that are the app's or the state location's own files, never the plugin's.
const APP_FILES = new Set(["findings.md", "report.md", "prompts/router.md",
  "outcome.md", // optimize's, beside a candidate's record
  // the in-repo business docs discover step 3 reads (#25)
  "GLOSSARY.md", "CONTEXT.md", "AGENTS.md"]);

const MD_NAME = compile(String.raw`(\$\{CLAUDE_PLUGIN_ROOT\}/)?([\w./-]*[\w-]\.md)\b`);

/** `str(PurePosixPath(p))`: repeated slashes and `.` components collapse, a trailing slash goes; `..` stays. */
function pathStr(p: string): string {
  const lead = p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "";
  const parts = p.split("/").filter((x) => x !== "" && x !== ".");
  const s = lead + parts.join("/");
  return s === "" ? "." : s;
}

/** Files under `dir` (relative to ROOT) ending in `.md`: every level with `recursive`, as rglob/glob. */
function mdFiles(dir: string, recursive: boolean): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(join(ROOT, d))) {
      const rel = `${d}/${name}`;
      const st = statSync(join(ROOT, rel));
      if (st.isDirectory()) {
        if (recursive) walk(rel);
      } else if (name.endsWith(".md")) out.push(rel);
    }
  };
  walk(dir);
  return out;
}

function pluginMarkdown(): Set<string> {
  return new Set([...mdFiles("skills", true), ...mdFiles("docs", true), ...mdFiles("agents", false)]);
}

/** Plugin files `rel` names, and the names that resolve to none. */
function mentioned(rel: string, known: Set<string>): [Set<string>, Set<string>] {
  const path = join(ROOT, rel);
  const byBasename = new Map<string, string[]>();
  for (const k of known) {
    const base = rsplit(k, "/", 1).at(-1) as string;
    byBasename.set(base, [...(byBasename.get(base) ?? []), k]);
  }
  const found = new Set<string>();
  const unresolved = new Set<string>();
  for (const m of MD_NAME.finditer(readText(path))) {
    const rooted = m.group(1);
    const name = lstrip(m.group(2) as string, "/");
    let candidates: string[];
    if (rooted !== null) {
      candidates = [name];
    } else {
      const here = relative(ROOT, dirname(path));
      const skillDir = here.split("/").slice(0, 2).join("/");
      candidates = [`${here}/${name}`, `${skillDir}/${name}`, `skills/${name}`, name].map(pathStr);
    }
    let hit = candidates.find((c) => known.has(c)) ?? null;
    if (hit === null && rooted === null) {
      const same = byBasename.get(rsplit(name, "/", 1).at(-1) as string) ?? [];
      hit = same.length === 1 ? (same[0] as string) : null;
    }
    if (hit !== null) found.add(hit);
    else if (!APP_FILES.has(name)) unresolved.add(name);
  }
  return [found, unresolved];
}

function minus(a: Iterable<string>, ...bs: Iterable<string>[]): Set<string> {
  const out = new Set(a);
  for (const b of bs) for (const x of b) out.delete(x);
  return out;
}

describe("TestFirstSessionBudget", () => {
  test("test_every_file_on_the_path_is_counted_or_conditional", async () => {
    const known = pluginMarkdown();
    const scanned = [...SKILLS, ...FIRST_SESSION.keys()];
    const reached = new Set<string>();
    await withSubTests(async (subTest) => {
      for (const rel of scanned) {
        const [found, unresolved] = mentioned(rel, known);
        for (const f of found) reached.add(f);
        await subTest(`file=${rel}`, () => {
          assertEqual(unresolved, new Set(), "names no plugin file and is not in APP_FILES");
          const stray = minus(found, SKILLS, FIRST_SESSION.keys(), CONDITIONAL.keys());
          assertEqual(stray, new Set(),
            "a reference on the first-session path must be counted (FIRST_SESSION) or given its condition " +
            "(CONDITIONAL)");
        });
      }
      // Neither list may keep an entry nothing on the path points at.
      assertEqual(minus(FIRST_SESSION.keys(), reached), new Set());
      assertEqual(minus(CONDITIONAL.keys(), reached), new Set());
    });
  });

  test("the test generator's own reads are within budget, and name nothing else unconditionally", () => {
    const known = pluginMarkdown();
    const reached = new Set<string>();
    for (const rel of GENERATOR_READS) for (const f of mentioned(rel, known)[0]) reached.add(f);
    // case-format.md is read whole; run/SKILL.md is where its validation line sends the main session, not the agent.
    assertEqual(minus(reached, GENERATOR_READS, GENERATOR_CONDITIONAL.keys(), ["skills/run/SKILL.md"]), new Set());
    assertEqual(minus(GENERATOR_CONDITIONAL.keys(), reached), new Set());
    const total = GENERATOR_READS.reduce((a, rel) => a + (pyRound(tokens(rel)) as number), 0);
    assertLessEqual(total, GENERATOR_BUDGET_TOKENS, "the test-generator's plugin text is over budget");
  });

  test("test_first_session_load_is_within_budget", () => {
    const load = new Map([...SKILLS, ...FIRST_SESSION.keys()].map((rel) => [rel, pyRound(tokens(rel)) as number]));
    const total = [...load.values()].reduce((a, b) => a + b, 0);
    assertLessEqual(total, BUDGET_TOKENS,
      "first-session plugin text is over budget; largest first: " +
      [...load].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(", "));
  });
});

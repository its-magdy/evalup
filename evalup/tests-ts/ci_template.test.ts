// ci/github-actions.yml, the workflow template users copy (#40, item 2). Ported from tests/test_ci_template.py
// (stage 6, lane 6).
//
// ci.yml's `ci-template` job runs the template's shell steps for real (tests-ts/tools/run_template.ts). What that
// job cannot see is pinned here: the `uses:` steps it skips must be the ones the job itself runs, and the template
// must keep the shape the step runner can run faithfully.
//
// The YAML is read with _yaml11 (PyYAML's SafeLoader, plus convert_suite's refusal of a duplicate key, which none of
// these documents has), so the Python's skipUnless(PyYAML) is gone.
import { describe, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PyDict, get, loads } from "../scripts/_pyjson.ts";
import { MULTILINE, compile, escape, search } from "../scripts/_pyre.ts";
import { readText, strip } from "../scripts/_pystr.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { ROOT, run } from "./support/proc.ts";
import { assertEqual, assertGreaterEqual, assertIn, assertNotIn, assertRaises, assertRegex, assertTrue } from
  "./support/assert.ts";
import { at } from "./twins.ts";
import { TemplateError, load, readEnvFile } from "./tools/run_template.ts";

const TEMPLATE = join(ROOT, "ci", "github-actions.yml");
const CI = join(ROOT, "..", ".github", "workflows", "ci.yml");
const USES = compile(String.raw`^\s*(?:-\s+)?uses:\s*(\S+?)@(\S+)(.*)$`, MULTILINE);

/** {action: [ref, comment]}; a later `uses:` of the same action wins, as in the Python dict comprehension. */
function pins(text: string): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  for (const m of USES.findall(text) as string[][]) {
    const [action, ref, comment] = m as [string, string, string];
    out.set(action, [ref, strip(comment)]);
  }
  return out;
}

describe("TestTemplateText", () => {
  const text = readText(TEMPLATE);
  const ci = readText(CI);

  test("test_every_action_is_sha_pinned_with_its_tag", () => {
    const found = pins(text);
    assertGreaterEqual(found.size, 3);
    for (const [action, [ref, comment]] of found) {
      assertRegex(ref, "^[0-9a-f]{40}$", action);
      assertRegex(comment, String.raw`^# v\d`, action);
    }
  });

  // Dependabot bumps ci.yml, not this file (it reads only .github/workflows/): a bump there fails here until the
  // template follows. ci.yml's `ci-template` job uses every action the template does, which is also what keeps the
  // step runner's skipped steps honest.
  test("test_its_actions_are_the_ones_ci_runs_at_the_same_pins", () => {
    const ciPins = pins(ci);
    for (const [action, pin] of pins(text)) assertEqual(ciPins.get(action) ?? null, pin, action);
  });

  test("test_the_plugin_is_pinned_to_this_versions_release_tag", () => {
    // A version bump moves the pin in the same commit; publishing the release on that commit, once it is on main,
    // creates the tag. So a template copied from main names a release (CI never fetches it: run_template.ts pins
    // HEAD).
    const version = at(loads(readText(join(ROOT, ".claude-plugin", "plugin.json"))), "version") as string;
    assertRegex(text, `(?m)^  EVALUP_REF: v${escape(version)}$`);
  });

  test("test_the_hardening_lines_are_present", () => {
    for (const line of ["permissions:\n  contents: read", "runs-on: ubuntu-24.04", "persist-credentials: false",
      "timeout-minutes:", "shell: bash"]) {
      assertIn(line, text);
    }
  });

  test("test_ci_runs_it_and_ci_ok_needs_that_job", () => {
    // The ci-template job's command, which moved with the step runner (tests/run_template.py, Python + PyYAML,
    // became tests-ts/tools/run_template.ts in stage 6, lane 6).
    assertIn("bun tests-ts/tools/run_template.ts", ci);
    const m = search(String.raw`(?m)^    needs: \[(.*)\]$`, ci);
    if (m === null) throw new TypeError("'NoneType' object has no attribute 'group'");
    const needs = m.group(1) as string;
    assertIn("ci-template", needs.split(",").map((n) => strip(n)));
  });
});

describe("TestTemplateLoads", () => {
  test("test_the_step_runner_accepts_the_template", () => {
    const [env, steps] = load(readText(TEMPLATE));
    assertIn("start-app", steps.map((s) => get(s, "id", null)));
    for (const name of ["EVALUP_REPO_URL", "EVALUP_REF", "APP_HEALTH_URL"]) assertIn(name, [...env.keys()]);
    const runs = steps.filter((s) => s.has("run")).map((s) => at(s, "run") as string);
    assertTrue(runs.some((r) => r.includes('"$EVALUP" gate') && r.includes("--baseline")));
  });

  // #25: validate-cases is what refuses a gating case on a rule no human confirmed; a step that plans first lets it
  // gate. It runs under `bash -e`, so its exit 1 stops the step.
  test("test_the_suite_is_validated_before_it_is_planned", () => {
    const [, steps] = load(readText(TEMPLATE));
    const step = steps.find((s) => String(get(s, "run", "")).includes("make-plan"));
    if (step === undefined) throw new Error("StopIteration");
    const run = at(step, "run") as string;
    const order = ["convert-suite", "validate-cases", "make-plan"].map((name) => run.indexOf(`"$EVALUP" ${name}`));
    assertTrue(order.every((i) => i >= 0), String(order));
    assertEqual(order, [...order].sort((a, b) => a - b));
    const call = run.slice(order[1], order[2]);
    for (const flag of ["--cases", "--capabilities", "--profile", "--adapter"]) {
      assertIn(`${flag} "$RUNNER_TEMP/converted.json"`, call);
    }
    assertNotIn("||", call);
  });

  // #332: without --adapter, CI never says which cases the adapter makes every run skip. The recipes people copy by
  // hand must pass it too.
  test("the written recipes validate against the adapter too", () => {
    for (const [path, doc] of [[join(ROOT, "README.md"), "$work/converted.json"],
      [join(ROOT, "skills", "run", "references", "ci-gate.md"), ".evalup/work/converted.json"]] as const) {
      const lines = readText(path).replace(/\\\n\s*/g, "").split("\n");
      const calls = lines.filter((l) => /^\S*evalup"? validate-cases .*converted\.json/.test(l));
      assertGreaterEqual(calls.length, 1, path);
      for (const call of calls) {
        for (const flag of ["--cases", "--capabilities", "--profile", "--adapter"]) {
          assertIn(`${flag} ${doc}`, call.replaceAll('"', ""), path);
        }
        assertNotIn("||", call, path);
      }
    }
  });

  test("test_ci_yml_parses_and_ci_template_is_a_job", () => {
    const doc = loadYaml(readText(CI)) as PyDict<unknown>;
    assertIn("ci-template", at(doc, "jobs"));
    assertIn("ci-template", at(doc, "jobs", "ci-ok", "needs"));
  });

  // `yaml.safe_dump(doc)` of {"defaults": {"run": {"shell": shell}}, "jobs": {"j": {"steps": [step]}}}, as
  // PyYAML 6.0 wrote it (keys sorted, block style): the text `refused` hands run_template.load.
  async function refused(dumped: string): Promise<void> {
    await assertRaises(TemplateError, () => load(dumped));
  }

  test("test_what_it_cannot_run_faithfully_is_refused", async () => {
    // {"run": "echo ${{ github.ref }}"}
    await refused("defaults:\n  run:\n    shell: bash\njobs:\n  j:\n    steps:\n    - run: echo ${{ github.ref }}\n");
    // {"run": "echo hi", "if": "always()"}
    await refused("defaults:\n  run:\n    shell: bash\njobs:\n  j:\n    steps:\n    - if: always()\n      run: echo hi\n");
    // {"run": "echo hi"}, shell="sh"
    await refused("defaults:\n  run:\n    shell: sh\njobs:\n  j:\n    steps:\n    - run: echo hi\n");
    // {"name": "neither"}
    await refused("defaults:\n  run:\n    shell: bash\njobs:\n  j:\n    steps:\n    - name: neither\n");
  });
});

// #307: the template pins a release, and the release it pins when the re-run arrives (v0.6.0) has no
// `gate --rerun-list`: passed unasked, it is "unrecognized arguments", exit 2, on every run, green ones too. CI's
// run_template.ts fetches HEAD, which has the flag, so the older evalup is a stub here.
describe("TestGateStepOnAnEvalupWithoutTheRerun", () => {
  const STUB = [
    "#!/bin/sh",
    'echo "$*" >> "$STUB_LOG"',
    '[ "$1" = gate ] || { echo "evalup: unknown command $1" >&2; exit 9; }',
    "shift",
    'for a in "$@"; do',
    '  case "$a" in',
    '    --help) echo "usage: evalup gate [-h] [--baseline RUN] [--max-infra-rate R] run_dir"; exit 0 ;;',
    '    --rerun-list|--rerun) echo "evalup gate: error: unrecognized arguments: $a" >&2; exit 2 ;;',
    "  esac",
    "done",
    'echo "regression-20260902T120000Z: $STUB_VERDICT"',
    'exit "$STUB_RC"',
    "",
  ].join("\n");

  async function gateStep(env: Record<string, string>): Promise<{ code: number; out: string; summary: string; calls: string[] }> {
    const [declared, steps] = load(readText(TEMPLATE));
    const step = steps.find((s) => get(s, "name", null) === "gate");
    if (step === undefined) throw new Error("the template has no step named gate");
    const tmp = mkdtempSync(join(tmpdir(), "evalup-gate-step-"));
    try {
      const stub = join(tmp, "evalup");
      writeFileSync(stub, STUB, "utf8");
      chmodSync(stub, 0o755);
      const script = join(tmp, "step.sh");
      writeFileSync(script, at(step, "run") as string, "utf8");
      const [log, summary] = [join(tmp, "calls.log"), join(tmp, "summary.md")];
      const proc = await run(["bash", "--noprofile", "--norc", "-eo", "pipefail", script], {
        cwd: tmp,
        timeoutS: 60,
        env: { ...Object.fromEntries(declared), RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: summary, GITHUB_ENV: join(tmp, "env"),
          EVALUP: stub, EVALUP_RUN_DIR: join(tmp, "run"), STUB_LOG: log, ...env },
      });
      return { code: proc.code, out: proc.stdout + proc.stderr, summary: existsSync(summary) ? readText(summary) : "",
        calls: existsSync(log) ? readText(log).split("\n").filter((line) => line !== "") : [] };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  test("a green run is green, with a notice that re-runs need a newer evalup", async () => {
    const got = await gateStep({ STUB_VERDICT: "PASS", STUB_RC: "0" });
    assertEqual(got.code, 0, got.out);
    assertIn("regression-20260902T120000Z: PASS", got.summary);
    assertRegex(got.out, "::notice title=evalup::.*--rerun-list.*newer");
    assertTrue(got.calls.every((call) => !call.includes("--rerun")), String(got.calls));
  });

  test("a red run closes on the first answer, and nothing is re-run", async () => {
    const got = await gateStep({ STUB_VERDICT: "FAIL", STUB_RC: "1" });
    assertEqual(got.code, 1, got.out);
    assertIn("regression-20260902T120000Z: FAIL", got.summary);
    assertNotIn("before the re-run", got.summary);
    assertTrue(got.calls.every((call) => call.startsWith("gate ") && !call.includes("--rerun")), String(got.calls));
  });

  test("with EVALUP_RERUN false the gate is asked once, as before, and nothing is said of re-runs", async () => {
    const got = await gateStep({ STUB_VERDICT: "PASS", STUB_RC: "0", EVALUP_RERUN: "false" });
    assertEqual(got.code, 0, got.out);
    assertEqual(got.calls.length, 1, String(got.calls));
    assertNotIn("--rerun-list", got.out);
  });
});

describe("TestEnvFile", () => {
  test("test_both_github_env_forms", () => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-envfile-"));
    try {
      const path = join(tmp, "env");
      writeFileSync(path, "A=1=2\nB<<EOF\nx\ny\nEOF\nC=\n", "utf8");
      assertEqual(readEnvFile(path), { A: "1=2", B: "x\ny", C: "" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

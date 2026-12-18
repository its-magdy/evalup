// The quickstart example's fixtures (stage 6), ported from the Python suite's ExampleCase (tests/_fx_example.py):
// `exampleFixture` gives a `describe` what ExampleCase gave a class: a temp state directory, the HelpdeskApp up,
// the committed converted.json, and the plan run/SKILL.md SS1 builds from plan.template.json.
import { beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { readText } from "../../scripts/_pystr.ts";
import { HelpdeskApp } from "./helpdesk.ts";
import { ROOT, type RunResult, cli, run, useCleanups } from "./proc.ts";
import { type Overrides, stdoutJson, update } from "./runner.ts";

export { HelpdeskApp, ROOT };

export const EXAMPLE = join(ROOT, "examples", "quickstart");
export const STATE = join(EXAMPLE, ".evalup");
export const RUNNER = join(ROOT, "scripts", "run_cases.ts");
export const RUN_ID = "smoke-20260910T120000Z";

type Dict = PyDict<unknown>;

/** examples/quickstart/converted.json. */
export function loadConverted(): Dict {
  return loads(readText(join(EXAMPLE, "converted.json"))) as Dict;
}

/** `//` keys are documentation; SS2 makes any unknown top-level key exit 2, so they come out first. */
export function stripComments(doc: Dict): Dict {
  return new PyDict<unknown>([...doc].filter(([k]) => !k.startsWith("//")));
}

/** A deep copy, as `json.loads(json.dumps(x))`. */
function copy<T>(x: T): T {
  return loads(dumps(x)) as T;
}

/** ExampleCase.build_plan's substitution on given inputs: the parsed plan.template.json, the parsed converted.json,
 * and the three values a checkout decides. `exampleFixture().buildPlan` is this on the committed files;
 * support/example.test.ts runs it on the inputs the Python's answer was recorded on. */
export function planFrom(template: Dict, converted: Dict, at: { baseUrl: string; state: string; scriptsDir: string },
  overrides: Overrides = {}): Dict {
  const plan = stripComments(template);
  const adapter = copy(converted.get("adapter")) as Dict;
  (adapter.get("invocation") as Dict).set("base_url", at.baseUrl);
  plan.set("run_id", RUN_ID);
  const paths = plan.get("paths") as Dict;
  paths.set("scripts_dir", at.scriptsDir);
  paths.set("state_dir", at.state);
  plan.set("adapter", adapter);
  plan.set("capability_matrix", converted.get("capability_matrix"));
  plan.set("cases", converted.get("cases"));
  return update(plan, overrides);
}

export interface ExampleFixture {
  readonly tmp: string;
  readonly state: string;
  readonly app: HelpdeskApp;
  readonly converted: Dict;
  addCleanup(fn: () => unknown): void;
  /** Exactly the substitution run/SKILL.md SS1 performs: five values the template cannot commit. */
  buildPlan(overrides?: Overrides): Dict;
  /** The runner on `plan`, with HELPDESK_BASE_URL set: (returncode, stdout JSON or null, the process). */
  invoke(plan: Dict, extraArgv?: readonly string[]): Promise<[number, JsonValue | null, RunResult]>;
  /** `run_cases --verify <dir>`. */
  verify(directory: string): Promise<[number, JsonValue | null, RunResult]>;
  outDir(): string;
  read(...parts: string[]): JsonValue;
}

/** ExampleCase for a `describe`: call it once at the describe's top. */
export function exampleFixture(): ExampleFixture {
  const cleanups = useCleanups();
  let tmp = "";
  let app: HelpdeskApp | null = null;
  let converted: Dict | null = null;

  const fx: ExampleFixture = {
    get tmp() {
      return tmp;
    },
    get state() {
      return join(tmp, ".evalup");
    },
    get app() {
      if (app === null) throw new Error("exampleFixture: no app outside a test");
      return app;
    },
    get converted() {
      if (converted === null) throw new Error("exampleFixture: nothing loaded outside a test");
      return converted;
    },
    addCleanup: (fn) => cleanups.add(fn),
    buildPlan(overrides = {}) {
      return planFrom(loads(readText(join(EXAMPLE, "plan.template.json"))) as Dict, fx.converted,
        { baseUrl: fx.app.baseUrl, state: fx.state, scriptsDir: join(ROOT, "scripts") }, overrides);
    },
    async invoke(plan, extraArgv = []) {
      const planPath = join(tmp, "plan.json");
      writeFileSync(planPath, dumps(plan));
      const out = join(fx.state, "reports", plan.get("run_id") as string);
      const proc = await run([...cli(RUNNER), "--plan", planPath, "--out", out, ...extraArgv],
        { env: { HELPDESK_BASE_URL: fx.app.baseUrl } });
      return [proc.code, stdoutJson(proc.stdout), proc];
    },
    async verify(directory) {
      const proc = await run([...cli(RUNNER), "--verify", directory]);
      return [proc.code, stdoutJson(proc.stdout), proc];
    },
    outDir: () => join(fx.state, "reports", RUN_ID),
    read: (...parts) => loads(readText(join(fx.outDir(), ...parts))),
  };

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-example-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(fx.state, "reports"), { recursive: true });
    const a = await HelpdeskApp.start();
    app = a;
    cleanups.add(() => a.close());
    converted = loadConverted();
  });
  return fx;
}

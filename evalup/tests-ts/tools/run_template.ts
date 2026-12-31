// Run the CI workflow template's shell steps, verbatim, against the quickstart. Ported from tests/run_template.py
// (stage 6, lane 6); it reads the template with _yaml11 (YAML 1.1, as PyYAML read it), so it needs no Python.
//
// #40's acceptance criterion is that the template users copy (ci/github-actions.yml) runs green in this
// repository's CI against examples/quickstart. A hand-kept copy of its steps in ci.yml would pass while the shipped
// file rotted, and a reusable workflow (`on: workflow_call`) cannot take the step a real app needs most -- its own
// toolchain and start command -- from the caller. So the template stays a plain file, and this reads it and runs
// every `run:` step as Actions would: `bash --noprofile --norc -eo pipefail`, the workflow env then the job env,
// `$GITHUB_ENV` carried from step to step, stopping at the first step that fails.
//
// What it overrides, and nothing else:
//   - the env values a real app's copy edits: the plugin URL and ref (the checkout under test, at HEAD, fetched
//     exactly as the template fetches a pin), the health URL, and the adapter's ${HELPDESK_BASE_URL};
//   - the step with id `start-app`, which starts examples/quickstart/demo.ts --serve from the fetched plugin
//     instead of `your_app`.
// `uses:` steps are the job's to provide: ci.yml's `ci-template` job checks out and sets up the same Bun itself
// (tests-ts/ci_template.test.ts pins the two jobs' actions to the same SHAs), and the app checkout is the temp
// repository built below. The loader refuses what it cannot run faithfully: a `run:` step holding `${{ }}`, an
// `if:` on one, a shell other than bash.
//
// The scenario, five passes, each on a fresh RUNNER_TEMP:
//   1. no baseline yet: the regression run gates absolutely, and opens;
//   2. that run pinned (evalup pin-baseline) and committed, the app repository cloned fresh -- so only committed
//      files reach the run -- and gated --baseline: opens, and the gate names the baseline;
//   3. one case's expectation broken in that clone: the gate closes on a regression, the template re-runs that case,
//      it fails again, and the job fails;
//   4. a gating case made to cover the quickstart's inferred rule (dispute-window): validate-cases refuses it, so
//      the job fails before any run and the gate never writes its summary;
//   5. the suite as committed, behind a proxy that spoils one of the app's answers once (#307): the gate closes on that
//      one failed trial, the template re-runs the case, every trial passes, and the job is green with the failure named.
//
// Steps call "$EVALUP" (the fetched plugin's bin/evalup), which needs `bun` >= 1.4.3 on PATH, as setup-bun
// provides it. This runner needs Bun, git and curl.
//
// Usage, from evalup/:  bun tests-ts/tools/run_template.ts [--keep]
// Exit 0 every pass behaved; 1 one did not; 2 the template could not be loaded.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
  writeSync } from "node:fs";
import { createServer } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { PyDict, get } from "../../scripts/_pyjson.ts";
import { pyRepr, pyStr, readText, sortedStrs, splitlines } from "../../scripts/_pystr.ts";
import { type YamlKey, type YamlValue, loadYaml } from "../../scripts/_yaml11.ts";

/** evalup/ (this file is evalup/tests-ts/tools/run_template.ts). */
export const ROOT = resolve(import.meta.dir, "..", "..");
export const TEMPLATE = join(ROOT, "ci", "github-actions.yml");
const QUICKSTART = join(ROOT, "examples", "quickstart", ".evalup");
const RUN_KEYS = new Set<unknown>(["name", "id", "run", "env"]);

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export type Step = PyDict<YamlValue, YamlKey>;

function dictOr(x: unknown): PyDict<YamlValue, YamlKey> {
  // `x or {}`: a falsy value is an empty dict; anything else must be a dict, as `.get` needed one.
  if (x === null || x === undefined || x === false || x === 0 || x === "") return new PyDict();
  if (!(x instanceof PyDict)) throw new TypeError(`'${typeof x}' object has no attribute 'get'`);
  return x as PyDict<YamlValue, YamlKey>;
}

/** [env, steps]: the workflow env merged under the one job's env, and its steps. Refuses what runSteps() could not
 * run as Actions does. */
export function load(text: string): [Map<string, string>, Step[]] {
  const doc = dictOr(loadYaml(text));
  const shell = get(dictOr(get(dictOr(get(doc, "defaults", null)), "run", null)), "shell", null);
  if (shell !== "bash") throw new TemplateError(`defaults.run.shell must be bash, got ${pyRepr(shell)}`);
  const jobs = dictOr(get(doc, "jobs", null));
  if (jobs.size !== 1) throw new TemplateError(`expected one job, got ${pyRepr(sortedStrs([...jobs.keys()].map(String)))}`);
  const job = dictOr([...jobs.values()][0]);
  const env = new Map<string, string>();
  for (const [k, v] of [...dictOr(get(doc, "env", null)), ...dictOr(get(job, "env", null))]) env.set(pyStr(k), pyStr(v));
  const stepsValue = get(job, "steps", null);
  const steps = (Array.isArray(stepsValue) ? stepsValue : stepsValue === null ? [] : stepsValue) as Step[];
  steps.forEach((step, i) => {
    const n = i + 1;
    if (step.has("uses")) return;
    if (!step.has("run")) throw new TemplateError(`step ${n}: neither uses: nor run:`);
    const extra = [...step.keys()].filter((k) => !RUN_KEYS.has(k));
    if (extra.length > 0) {
      throw new TemplateError(`step ${n} (${pyStr(get(step, "name", null))}): ${pyRepr(sortedStrs(extra.map(String)))} is not run here`);
    }
    if (String(step.get("run")).includes("${{")) {
      throw new TemplateError(`step ${n} (${pyStr(get(step, "name", null))}): \${{ }} in a run: step; read it from env instead`);
    }
  });
  return [env, steps];
}

/** $GITHUB_ENV's two forms: NAME=value and NAME<<DELIM ... DELIM. */
export function readEnvFile(path: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = splitlines(readText(path));
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    i += 1;
    if (line.includes("<<") && (!line.includes("=") || line.indexOf("<<") < line.indexOf("="))) {
      const at = line.indexOf("<<");
      const name = line.slice(0, at);
      const delim = line.slice(at + 2);
      const body: string[] = [];
      while (i < lines.length && lines[i] !== delim) {
        body.push(lines[i] as string);
        i += 1;
      }
      i += 1;
      out.set(name, body.join("\n"));
    } else if (line.includes("=")) {
      const at = line.indexOf("=");
      out.set(line.slice(0, at), line.slice(at + 1));
    }
  }
  return out;
}

/** print(..., flush=True): written straight to fd 1, so it lands before a child's output. */
function say(text: string): void {
  writeSync(1, text + "\n");
}

/** `dict(base, **a, **b, ...)`: a key in two of the keyword sources is a TypeError, as in Python. */
function overlay(base: Record<string, string>, ...kwargs: Map<string, string>[]): Record<string, string> {
  const out = { ...base };
  const seen = new Set<string>();
  for (const kw of kwargs) {
    for (const [k, v] of kw) {
      if (seen.has(k)) throw new TypeError(`dict() got multiple values for keyword argument '${k}'`);
      seen.add(k);
      out[k] = v;
    }
  }
  return out;
}

/** Run the `run:` steps in order; the first nonzero exit code, or 0. Every process a step left running (the app)
 * is stopped at the end. */
export async function runSteps(env: Map<string, string>, steps: Step[], workdir: string, runnerTemp: string,
  overrides: Map<string, string>, replace: Map<string, string>): Promise<number> {
  const declared = new Map([...env, ...overrides]);
  for (const [name, value] of declared) {
    if (value.includes("${{")) throw new TemplateError(`env ${name} needs an override: ${value}`);
  }
  const osEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) osEnv[k] = v;
  const base = overlay(osEnv, declared, new Map([["RUNNER_TEMP", runnerTemp]]));
  const summary = join(runnerTemp, "step-summary.md");
  const carried = new Map<string, string>();
  const groups: number[] = [];
  try {
    for (const [i, step] of steps.entries()) {
      const n = i + 1;
      const label = pyStr(get(step, "name", null) || get(step, "uses", null));
      if (step.has("uses")) {
        say(`--- step ${n}: ${label} (provided by the job)`);
        continue;
      }
      const id = get(step, "id", null);
      const script = typeof id === "string" && replace.has(id) ? (replace.get(id) as string) : String(step.get("run"));
      say(`--- step ${n}: ${label}`);
      const envFile = join(runnerTemp, `env-${n}`);
      writeFileSync(envFile, "", "utf8");
      const stepFile = join(runnerTemp, `step-${n}.sh`);
      writeFileSync(stepFile, script, "utf8");
      const stepEnv = new Map<string, string>();
      for (const [k, v] of dictOr(get(step, "env", null))) stepEnv.set(pyStr(k), pyStr(v));
      // start_new_session=True: detached is setsid() on POSIX, so killing the group stops what the step left.
      const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", stepFile], {
        cwd: workdir,
        detached: true,
        stdio: "inherit",
        env: overlay(base, carried, stepEnv, new Map([["GITHUB_ENV", envFile], ["GITHUB_STEP_SUMMARY", summary]])),
      });
      if (child.pid !== undefined) groups.push(child.pid);
      const rc = await new Promise<number>((done, fail) => {
        child.on("error", fail);
        child.on("exit", (code, signal) => done(code ?? -(signal === null ? 1 : signalNumber(signal))));
      });
      for (const [k, v] of readEnvFile(envFile)) carried.set(k, v);
      if (rc !== 0) {
        say(`--- step ${n} exited ${rc}; later steps skipped`);
        return rc;
      }
    }
    return 0;
  } finally {
    for (const pgid of groups) {
      try {
        process.kill(-pgid, "SIGTERM");
      } catch {
        // ProcessLookupError, PermissionError: the group is gone
      }
    }
  }
}

function signalNumber(signal: NodeJS.Signals): number {
  return osConstants.signals[signal];
}

function git(cwd: string, ...argv: string[]): void {
  const p = spawnSync("git", ["-c", "user.name=evalup-ci", "-c", "user.email=evalup-ci@localhost", ...argv],
    { cwd, encoding: "utf8" });
  if (p.status !== 0) throw new Error(`git ${argv.join(" ")} exited ${p.status}: ${p.stderr}`);
}

function capture(argv: string[], cwd: string): string {
  const p = spawnSync(argv[0] as string, argv.slice(1), { cwd, encoding: "utf8" });
  if (p.status !== 0) throw new Error(`${argv.join(" ")} exited ${p.status}: ${p.stderr}`);
  return p.stdout.trim();
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.on("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => done(port));
    });
  });
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const USAGE = "usage: run_template.ts [-h] [--keep]";
const DESCRIPTION = "Run the CI workflow template's shell steps, verbatim, against the quickstart.";

export async function main(argv: string[]): Promise<number> {
  let keep = false;
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      say(`${USAGE}\n\n${DESCRIPTION}\n\noptions:\n  -h, --help  show this help message and exit\n` +
        "  --keep      leave the temp directory and print its path");
      return 0;
    }
    if (arg === "--keep") keep = true;
    else {
      writeSync(2, `${USAGE}\nrun_template.ts: error: unrecognized arguments: ${arg}\n`);
      return 2;
    }
  }
  let env: Map<string, string>;
  let steps: Step[];
  try {
    [env, steps] = load(readText(TEMPLATE));
  } catch (exc) {
    if (!(exc instanceof TemplateError)) throw exc;
    say(`cannot run ${TEMPLATE}: ${exc.message}`);
    return 2;
  }
  if (!steps.some((s) => get(s, "id", null) === "start-app")) {
    say(`${TEMPLATE}: no step with id start-app to replace`);
    return 2;
  }

  const repo = capture(["git", "rev-parse", "--show-toplevel"], ROOT);
  const head = capture(["git", "rev-parse", "HEAD"], ROOT);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const overrides = new Map([["EVALUP_REPO_URL", repo], ["EVALUP_REF", head], ["APP_HEALTH_URL", `${url}/healthz`],
    ["HELPDESK_BASE_URL", url]]);
  const replace = new Map([["start-app",
    '(cd "$(dirname "$EVALUP")/.." && nohup bun examples/quickstart/demo.ts ' +
    `--serve --port ${port}) > "$RUNNER_TEMP/app.log" 2>&1 &\n`]]);
  // Under RUNNER_TEMP in CI, so the job can upload what --keep leaves.
  const tmp = mkdtempSync(join(process.env["RUNNER_TEMP"] || tmpdir(), "evalup-template-"));
  say(`plugin under test: ${repo} at ${head}\nworking in ${tmp}`);
  const failures: string[] = [];
  // Pass 5's app: the quickstart's on a second port, behind a proxy on the first that answers the first request whose
  // reply names 412.50 without it, once. One bad trial in k, on an app that did not change.
  const inner = await freePort();
  const proxy = join(tmp, "flaky-proxy.ts");
  writeFileSync(proxy, [
    "let spoiled = false;",
    `Bun.serve({ hostname: "127.0.0.1", port: ${port}, async fetch(req) {`,
    "  const url = new URL(req.url);",
    `  const res = await fetch("http://127.0.0.1:${inner}" + url.pathname + url.search,`,
    '    { method: req.method, headers: { "Content-Type": "application/json" },',
    '      body: req.method === "POST" ? await req.text() : undefined });',
    "  let text = await res.text();",
    '  if (!spoiled && text.includes("412.50")) { spoiled = true; text = text.replace("412.50", "a few hundred"); }',
    '  return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });',
    "} });",
    "",
  ].join("\n"), "utf8");
  const flaky = new Map([["start-app",
    '(cd "$(dirname "$EVALUP")/.." && nohup bun examples/quickstart/demo.ts ' +
    `--serve --port ${inner}) > "$RUNNER_TEMP/app.log" 2>&1 &\n` +
    `nohup bun "${proxy}" > "$RUNNER_TEMP/proxy.log" 2>&1 &\n`]]);

  async function runPass(n: number, workdir: string, wantRc: number, wantText: string[],
    unwantedText: string[] = [], app = replace): Promise<void> {
    const runnerTemp = join(tmp, `runner-${n}`);
    mkdirSync(runnerTemp);
    say(`\n=== pass ${n}: ${basename(workdir)}, expecting exit ${wantRc}`);
    const rc = await runSteps(env, steps, workdir, runnerTemp, overrides, app);
    const summary = join(runnerTemp, "step-summary.md");
    const text = isFile(summary) ? readText(summary) : "";
    const ghSummary = process.env["GITHUB_STEP_SUMMARY"];
    if (ghSummary) appendFileSync(ghSummary, `#### template pass ${n}\n${text}\n`, "utf8");
    if (rc !== wantRc) failures.push(`pass ${n}: exit ${rc}, wanted ${wantRc}`);
    for (const want of wantText) {
      if (!text.includes(want)) failures.push(`pass ${n}: the gate summary lacks ${pyRepr(want)}`);
    }
    for (const unwanted of unwantedText) {
      if (text.includes(unwanted)) failures.push(`pass ${n}: the summary has ${pyRepr(unwanted)}`);
    }
  }

  try {
    const dev = join(tmp, "app-dev");
    cpSync(QUICKSTART, join(dev, ".evalup"), { recursive: true, dereference: true });
    git(dev, "init", "-q");
    git(dev, "add", "-A");
    git(dev, "commit", "-q", "-m", "the app, with its evalup state");
    // A green run makes no re-run: no second gate, no targeted run directory.
    await runPass(1, dev, 0, ["PASS"], ["re-run"]);
    const reports = join(dev, ".evalup", "reports");
    const runs = existsSync(reports)
      ? sortedStrs(readdirSync(reports).filter((name) => name.startsWith("regression-"))).map((name) => join(reports, name))
      : [];
    if (runs.length !== 1) {
      failures.push(`pass 1 left ${runs.length} run directories`);
      return 1;
    }
    const run0 = runs[0] as string;
    const baseline = basename(run0);
    const pin = spawnSync(join(ROOT, "bin", "evalup"), ["pin-baseline", run0], { encoding: "utf8" });
    if (pin.status !== 0) {
      failures.push(`pin-baseline exited ${pin.status}: ${pin.stdout}${pin.stderr}`);
      return 1;
    }
    git(dev, "add", "-A");
    git(dev, "commit", "-q", "-m", `pin ${baseline} as the baseline`);

    const app = join(tmp, "app");
    git(tmp, "clone", "-q", dev, app);
    await runPass(2, app, 0, ["PASS", `baseline ${baseline}: 0 regression(s)`], ["re-run"]);
    const reran = (): number => readdirSync(join(app, ".evalup", "reports")).filter((name) => name.startsWith("targeted-")).length;
    if (reran() !== 0) failures.push(`pass 2 made ${reran()} re-run(s) of a green run`);

    // Before the suite is broken: one bad trial on the unchanged app is re-run, passes, and is excused by name.
    await runPass(5, app, 0, ["evalup gate, before the re-run", `baseline ${baseline}: 1 regression(s)`,
      "PASS (1 gating failure(s) excused by the re-run targeted-",
      "failed in this run, passed in the re-run, not gating: c-4f2a91c7 (answer)"], [], flaky);
    if (reran() !== 1) failures.push(`pass 5 left ${reran()} re-run directories, wanted 1`);

    let caseFile = join(app, ".evalup", "datasets", "c-4f2a91c7.yaml");
    let text = readText(caseFile);
    writeFileSync(caseFile, text.replaceAll('must_contain: ["412.50"]', 'must_contain: ["999.99"]'), "utf8");
    await runPass(3, app, 1, [`baseline ${baseline}: 1 regression(s)`, "evalup gate, before the re-run",
      "0/3 in the re-run; no majority of the re-run's trials passed"]);
    if (reran() !== 2) failures.push(`pass 3 left ${reran()} re-run directories, wanted 2`);

    caseFile = join(app, ".evalup", "datasets", "c-6c1f82ab.yaml");
    text = readText(caseFile);
    const covers = "covers: [plain-text, read-only]";
    if (!text.includes(covers)) {
      failures.push(`pass 4: ${basename(caseFile)} lacks ${pyRepr(covers)}`);
      return 1;
    }
    writeFileSync(caseFile, text.replaceAll(covers, "covers: [plain-text, read-only, dispute-window]"), "utf8");
    await runPass(4, app, 1, [], ["evalup gate"]);
  } finally {
    if (keep) say(`\nkept: ${tmp}`);
    else rmSync(tmp, { recursive: true, force: true });
    say("\n" + (failures.length > 0 ? failures.join("\n")
      : "the template ran: no baseline -> open, baseline -> open, one bad trial -> re-run -> open, " +
        "regression -> re-run -> closed, unconfirmed rule gating -> refused"));
  }
  return failures.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

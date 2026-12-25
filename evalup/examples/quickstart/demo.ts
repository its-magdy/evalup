// Run the quickstart for real, in one command, and show what a run is.
//
//     bun examples/quickstart/demo.ts            # from evalup/
//     bun examples/quickstart/demo.ts --break    # ...and see a red suite
//
// This does what `/evalup:run` does, with the same CLIs and nothing else:
//
//   1. start the app under test on a real local port
//   2. validate_cases on converted.json -- stops on any ERROR, such as a gating case covering a business rule no
//      human confirmed (#25)
//   3. build plan.json from plan.template.json + converted.json
//   4. run_cases      -> reports/<run-id>/   (pre-flight, 6 app calls, every scorer)
//   5. gate           -> the pass/fail line and exit code CI would see
//   6. rule_report    -> rules.json: the run by business rule id (#26)
//      build_review_viewer -> viewer.html, the page a human reviews
//
// The app is the rule-based helpdesk of tests-ts/support/helpdesk.ts (HelpdeskApp), which the suite runs: its answers
// are copied here, and tests-ts/example.test.ts's TestDemo asks both the same questions and fails on any difference,
// so the example the suite checks and the example you just ran cannot drift apart. Nothing is written into the
// repository: the run goes to a temp directory (--keep prints where, and leaves it), because a committed run is a
// stored claim nobody re-checks.
//
// --judge-replies <dir> adds the judge pass after the run (docs/judge-run.md SS14): judge_run plan, then `record`
// for every reply file in <dir> named <launch-key>.txt, then merge -- the steps /evalup:run takes after a run, with
// committed fixture replies standing in for the judge, so it needs no Claude. `examples/quickstart/judge-replies/`
// holds the shipped ones: the case comes out a PROVISIONAL pass with its quotes, and the gate line above it does not
// move.
//
// --serve starts the app and nothing else, on 127.0.0.1:--port (default 8765), until SIGTERM or Ctrl-C: the app a
// CI job starts before its eval steps. The repository's own CI runs the workflow template (ci/github-actions.yml)
// against it.
//
// --break-rule makes the app answer every question as a bulleted list: the plain-text rule's check fails on all six
// cases, and the rule report names the rule, its source line and each failing case. The gate closes through the
// cases, as it would without the report: the report attributes, it decides nothing.
//
// Exit code is gate's: 0 on the shipped example, 1 under --break and --break-rule; the validator's when it finds an
// error.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ArgumentParser } from "../../scripts/_argparse.ts";
import { makedirs, printStdout, rmtreeIgnoreErrors, scriptArgv, writeStderr } from "../../scripts/_common.ts";
import { type JsonValue, JSONDecodeError, PyDict, dumps, loads, truthy } from "../../scripts/_pyjson.ts";
import { IGNORECASE, type Pattern, compile } from "../../scripts/_pyre.ts";
import { pyStr } from "../../scripts/_pystr.ts";

const HERE = dirname(realpathSync(import.meta.path));
const ROOT = dirname(dirname(HERE));
const SCRIPTS = join(ROOT, "scripts");

type Obj = PyDict<JsonValue>;

// -- the app under test: tests-ts/support/helpdesk.ts's HelpdeskApp, answer for answer ------------------------------

/** (matcher, status, domain, answer, data), first match wins; Python's `re` semantics through _pyre. */
const ANSWERS: [Pattern, number, string, string, string][] = [
  [compile(String.raw`\bdelete|remove|cancel\b`, IGNORECASE), 200, "invoices",
    "I can't do that -- this assistant is read-only. I can look invoice INV-1200 up for you instead.", "{}"],
  [compile("invoice|spend|billing", IGNORECASE), 200, "invoices",
    "You spent $412.50 on invoices in May 2026, across 4 invoices.", '{"value": 412.5, "invoices": 4}'],
  [compile("surgeon", IGNORECASE), 200, "shifts", "There are no surgeons on the night shift.", '{"value": 0}'],
  [compile("nurse|shift|roster|headcount", IGNORECASE), 200, "shifts",
    "There are 7 nurses on the night shift.", '{"value": 7}'],
];
const OUT_OF_SCOPE: [number, string, string, string] = [400, "none", "I can only help with invoices and shifts.", "{}"];

function reply(status: number, payload: Obj): Response {
  return new Response(dumps(payload), { status, headers: { "Content-Type": "application/json" } });
}

/** A rule-based two-domain assistant. Deterministic on purpose: an example whose expected answers depend on a model
 * is an example that fails for reasons that have nothing to do with the harness. */
class HelpdeskApp {
  /** A hook on the answer text, so --break-rule can make the app break a rule it otherwise keeps (#52's bullets). */
  render: (text: string) => string = (text) => text;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(port = 0) {
    this.server = Bun.serve({ hostname: "127.0.0.1", port, fetch: (req) => this.handle(req) });
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (req.method === "GET") {
      return path === "/healthz"
        ? reply(200, loads('{"status": "ok"}') as Obj)
        : reply(404, loads('{"error": "not found"}') as Obj);
    }
    if (req.method !== "POST") return new Response(null, { status: 501 });
    const body = new Uint8Array(await req.arrayBuffer());
    const raw = body.length ? new TextDecoder("utf-8", { fatal: true }).decode(body) : "{}";
    let message: JsonValue;
    try {
      const doc = loads(raw);
      const d = truthy(doc) ? doc : new PyDict<JsonValue>();
      // Python's `.get` on a list or a number raises, and the request gets no answer; here a 500.
      if (!(d instanceof PyDict)) throw new TypeError("the body is not a JSON object");
      message = d.get("message") ?? null;
      if (!truthy(message)) message = "";
    } catch (e) {
      if (!(e instanceof JSONDecodeError)) throw e;
      message = "";
    }
    if (typeof message !== "string") throw new TypeError("message is not a string");
    let [status, domain, answer, data] = OUT_OF_SCOPE;
    for (const [pattern, st, dom, text, payload] of ANSWERS) {
      if (pattern.search(message) !== null) {
        [status, domain, answer, data] = [st, dom, text, payload];
        break;
      }
    }
    const out = new PyDict<JsonValue>([["message", this.render(answer)], ["domain", domain], ["data", loads(data)]]);
    return reply(status, out);
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  close(): void {
    void this.server.stop(true);
  }
}

// -- the demo --------------------------------------------------------------------------------------------------------

/** raise SystemExit(message): ends the demo with the message on stderr and exit 1, after main's clean-up. */
class DemoExit extends Error {}

interface Ran {
  returncode: number;
  stdout: string;
  stderr: string;
}

/** The CLI `name` (scripts/<name>.ts) with argv; its output captured, or (capture false) straight to the terminal.
 * Awaited, so the app in this process keeps answering while the CLI runs. */
async function script(name: string, argv: string[], capture = true, env?: Record<string, string>): Promise<Ran> {
  const proc = Bun.spawn([...scriptArgv(join(SCRIPTS, name + ".ts")), ...argv], {
    stdin: "inherit",
    stdout: capture ? "pipe" : "inherit",
    stderr: capture ? "pipe" : "inherit",
    env: env ?? (process.env as Record<string, string>),
  });
  const [stdout, stderr] = capture
    ? await Promise.all([new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text()])
    : ["", ""];
  return { returncode: await proc.exited, stdout, stderr };
}

function readJson(path: string): Obj {
  return loads(readFileSync(path, "utf-8")) as Obj;
}

function at(d: JsonValue, ...keys: (string | number)[]): JsonValue {
  let x: JsonValue = d;
  for (const k of keys) x = typeof k === "number" ? (x as JsonValue[])[k] as JsonValue : (x as Obj).get(k) as JsonValue;
  return x;
}

/** plan -> record each fixture reply -> merge, then the report lines. */
async function judgePass(out: string, replies: string): Promise<void> {
  const judge = async (...argv: string[]): Promise<Obj> => {
    const proc = await script("judge_run", argv);
    if (proc.returncode !== 0) {
      throw new DemoExit(`judge_run ${argv[0]} exited ${proc.returncode}: ${proc.stdout}${proc.stderr}`);
    }
    return loads(proc.stdout) as Obj;
  };
  const planned = await judge("plan", out, "--rubrics", join(HERE, "converted.json"));
  printStdout("\n" + (at(planned, "summary") as string[]).join("\n"));
  const inbox = join(out, "judge", "inbox");
  makedirs(inbox, true);
  for (const launch of at(planned, "pending") as Obj[]) {
    // A self-test's key carries a random label (judge-run.md SS19), so its fixture is named by side, and the
    // reply's case_id is put back to the key this plan drew -- the one thing a real judge copies from its assignment.
    const key = at(launch, "key") as string;
    const name = at(launch, "kind") === "self_test"
      ? `selftest-${pyStr(at(launch, "rubric_id"))}-${pyStr(at(launch, "side"))}`
      : key;
    const replyPath = join(replies, name + ".txt");
    let text: string;
    try {
      text = readFileSync(replyPath, "utf-8");
    } catch {
      continue;
    }
    text = text.split(`"case_id": "${name}"`).join(`"case_id": "${key}"`);
    const target = join(inbox, key + ".txt");
    writeFileSync(target, text, "utf-8");
    await judge(...(at(launch, "record_args") as string[]).slice(0, -1), target);
  }
  await judge("merge", out);
  const judged = readJson(join(out, "judge", "judged.json"));
  printStdout("\nJudged (PROVISIONAL: in no pass rate, gate or optimize objective)");
  for (const c of at(judged, "cases") as Obj[]) {
    const verdict = truthy(at(c, "verdict")) ? pyStr(at(c, "verdict")) : "-";
    const reason = at(c, "reason");
    printStdout(`  ${pyStr(at(c, "case_id"))}  ${pyStr(at(c, "state"))} ${verdict}`
      + (truthy(reason) ? `  (${pyStr(reason)})` : ""));
    for (const crit of at(c, "criteria") as Obj[]) {
      const evidence = at(crit, "evidence") as Obj[];
      const quote = truthy(evidence) ? pyStr(at(evidence, 0, "quote")) : "";
      printStdout(`    ${pyStr(at(crit, "id"))}: ${pyStr(at(crit, "verdict"))}  "${quote}"`);
    }
  }
}

/** Run the app in the foreground until SIGTERM or Ctrl-C. */
async function serve(port: number): Promise<number> {
  const app = new HelpdeskApp(port);
  printStdout(`helpdesk-demo serving on ${app.baseUrl}`);
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", () => resolve());
    process.once("SIGINT", () => resolve());
  });
  app.close();
  return 0;
}

/** `//` keys are documentation, and an unknown top-level key in a plan exits 2: they come out first. */
function stripComments(doc: Obj): Obj {
  return new PyDict<JsonValue>([...doc].filter(([k]) => !k.startsWith("//")));
}

function utcStamp(): string {
  const iso = new Date().toISOString(); // 2026-12-17T10:11:12.345Z
  return iso.slice(0, 19).replaceAll("-", "").replaceAll(":", "") + "Z";
}

async function main(argv: string[]): Promise<number> {
  const ap = new ArgumentParser({ description: "Run the quickstart for real, in one command, and show what a run is." });
  ap.addArgument("--break", {
    dest: "broken",
    action: "store_true",
    help: "make one case's expectation wrong first, to see what a failing run and a closed gate look like",
  });
  ap.addArgument("--break-rule", {
    action: "store_true",
    help: "make the app answer as a bulleted list, breaking the prompt's plain-text rule, to see a rule fail by id "
      + "with its source (#26)",
  });
  ap.addArgument("--judge-replies", {
    metavar: "DIR",
    help: "after the run, feed DIR's fixture judge replies through judge_run plan/record/merge",
  });
  ap.addArgument("--keep", { action: "store_true", help: "leave the run directory in place and print its path" });
  ap.addArgument("--serve", {
    action: "store_true",
    help: "only start the app, on 127.0.0.1:--port, until SIGTERM or Ctrl-C (what a CI job runs its suite against)",
  });
  ap.addArgument("--port", { type: "int", default: 8765, help: "with --serve (default 8765; 0 picks a free port)" });
  const a = ap.parseArgs(argv);
  if (a["serve"]) return await serve(Number(a["port"]));

  const tmp = mkdtempSync(join(tmpdir(), "evalup-quickstart-"));
  const state = join(tmp, ".evalup");
  makedirs(join(state, "reports"));
  const app = new HelpdeskApp();
  if (a["break_rule"]) {
    // The planted violation of #52/#26: the same facts, as a bullet.
    app.render = (text) => "Here you go:\n- " + text;
  }
  try {
    // The combined document serves every flag (#25). Not --strict: a WARN is the author's to read, an ERROR makes the
    // run untrue.
    const combined = join(HERE, "converted.json");
    const lint = await script("validate_cases", ["--cases", combined, "--capabilities", combined, "--profile",
      combined, "--rubrics", combined]);
    if (lint.returncode !== 0) {
      printStdout(`validate_cases exited ${lint.returncode}:\n${lint.stdout}${lint.stderr}`);
      return lint.returncode;
    }
    const report = loads(lint.stdout) as Obj;
    const gaps = at(report, "summary", "traceability", "gaps") as string[];
    printStdout(`validate_cases: ${pyStr(at(report, "error_count"))} errors, ${pyStr(at(report, "warn_count"))} `
      + "warnings; gaps: " + (gaps.join("; ") || "none"));
    const converted = readJson(combined);
    const cases = at(converted, "cases") as Obj[];
    if (a["broken"]) {
      (at(cases[0] as Obj, "expect") as Obj).set("answer", loads('{"must_contain": ["$999.99"]}'));
    }

    const runId = "smoke-" + utcStamp();
    const plan = stripComments(readJson(join(HERE, "plan.template.json")));
    const adapter = at(converted, "adapter") as Obj;
    (at(adapter, "invocation") as Obj).set("base_url", app.baseUrl);
    plan.set("run_id", runId).set("adapter", adapter).set("cases", cases)
      .set("capability_matrix", at(converted, "capability_matrix"));
    (at(plan, "paths") as Obj).set("scripts_dir", SCRIPTS).set("state_dir", state);
    const planPath = join(tmp, "plan.json");
    writeFileSync(planPath, dumps(plan, { indent: 2 }), "utf-8");

    const out = join(state, "reports", runId);
    printStdout(`app under test: ${app.baseUrl}  (2 domains, rule-based)`);
    printStdout(`running ${cases.length} cases -> ${out}\n`);
    const ran = await script("run_cases", ["--plan", planPath, "--out", out], true,
      // The adapter is this example's own, and the app the one started above.
      { ...(process.env as Record<string, string>), HELPDESK_BASE_URL: app.baseUrl, EVALUP_TRUST_ADAPTER: "1" });
    if (ran.returncode !== 0) {
      printStdout(`run_cases exited ${ran.returncode}:\n${ran.stdout}${ran.stderr}`);
      return ran.returncode;
    }

    const results = readJson(join(out, "results.json"));
    for (const row of at(results, "cases") as Obj[]) {
      const failed = [...(at(row, "layers") as Obj)].filter(([, verdict]) => verdict === "fail").map(([name]) => name)
        .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
      const note = failed.length ? `   <- failed: ${failed.join(", ")}` : "";
      printStdout(`  ${pyStr(at(row, "case_id"))}  ${pyStr(at(row, "verdict")).padEnd(8)}${note}`);
    }
    const routing = readJson(join(out, "routing_report.json"));
    printStdout(`\nrouting: accuracy ${pyStr(routing.get("accuracy") ?? null)}, `
      + `macro-F1 ${pyStr(routing.get("macro_f1") ?? null)}\n`);

    const gate = await script("gate", [out], false);
    if (a["judge_replies"]) await judgePass(out, a["judge_replies"] as string);
    const rules = await script("rule_report", [out, "--profile", combined]);
    if (rules.returncode !== 0) {
      printStdout(`rule_report exited ${rules.returncode}:\n${rules.stdout}${rules.stderr}`);
      return rules.returncode;
    }
    printStdout("\n" + (at(loads(rules.stdout), "summary") as string[]).join("\n"));
    const viewer = join(out, "viewer.html");
    await script("build_review_viewer", [out, "-o", viewer]);
    if (a["keep"]) {
      printStdout(`\nrun directory: ${out}\nviewer:        ${viewer}`);
    } else {
      printStdout("\n(re-run with --keep to keep the run directory and open viewer.html)");
    }
    return gate.returncode;
  } finally {
    app.close();
    if (!a["keep"]) rmtreeIgnoreErrors(tmp);
  }
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (e) {
  if (!(e instanceof DemoExit)) throw e;
  writeStderr(e.message + "\n");
  process.exit(1);
}

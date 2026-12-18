// The runner fixtures (stage 6, docs/stage-6-plan.md §2, 0.3), ported from tests/_fx_runner.py: the plan builders
// with Python's key order (each dict is a PyDict, so json.dumps writes the keys as the Python literal did), the
// span builders, and `runnerFixture`, which gives a `describe` what RunnerCase gave a class.
//
//   describe("TestPlanValidation", () => {
//     const fx = runnerFixture();                       // or runnerFixture(myResponder)
//     test("test_x", async () => {
//       const [rc, payload, proc] = await fx.invoke(makePlan(fx.state, fx.app.baseUrl));
//       ...
//     });
//   });
import { beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { float } from "../../scripts/_pynum.ts";
import { pyRepr, readText, splitlines } from "../../scripts/_pystr.ts";
import { FakeApp, type FakeReply, type Responder } from "./http.ts";
import { type Child, type RunResult, SCRIPTS, cli, run, start, useCleanups } from "./proc.ts";

export { FakeApp, type FakeReply, type Responder, SCRIPTS };

/** The CLI the fixtures start (`cli(RUNNER)`). */
export const RUNNER = join(SCRIPTS, "run_cases.ts");
export const RUN_ID = "smoke-20260908T120000Z";

type Dict = PyDict<unknown>;
/** Keyword arguments: a plain object (its keys in the order written) or a PyDict. */
export type Overrides = Record<string, unknown> | Dict;

function isPlainObject(x: unknown): x is Record<string, unknown> {
  if (typeof x !== "object" || x === null) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/** A Python literal from a JS one: plain objects become PyDicts, deeply, in the order written. A test writes its
 * fixtures with this (or twins.ts's `jd`), so json.dumps sees the Python key order. */
export function pd(x: Record<string, unknown>): Dict;
export function pd(x: unknown): unknown;
export function pd(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(pd);
  if (x instanceof PyDict) return x;
  if (isPlainObject(x)) {
    const d = new PyDict<unknown>();
    for (const [k, v] of Object.entries(x)) d.set(k, pd(v));
    return d;
  }
  return x;
}

function entries(o: Overrides): [string, unknown][] {
  return o instanceof PyDict ? [...o] : Object.entries(o);
}

/** `d.update(overrides)`: a key already there keeps its place, a new one is appended. Values are taken as given
 * (a plain object becomes a PyDict). */
export function update(d: Dict, overrides: Overrides = {}): Dict {
  for (const [k, v] of entries(overrides)) d.set(k, pd(v));
  return d;
}

export function okResponder(): FakeReply {
  return [200, pd({ message: "ok" }), {}];
}

export function makeCase(caseId: string, overrides: Overrides = {}): Dict {
  const c = pd({
    id: caseId,
    unit: "billing",
    split: ["smoke", "full"],
    category: "happy",
    test_type: "MFT",
    template_id: null,
    input: { messages: [{ role: "user", content: "how many?" }] },
    expect: { http: { status: 200 }, answer: { must_contain: ["ok"] } },
    gating: true,
  });
  return update(c, overrides);
}

/** make_adapter: an override that is a dict, where the adapter's value is a dict too, is merged one level deep
 * (`dict(adapter[key], **value)`); anything else replaces the value. */
export function makeAdapter(baseUrl: string, overrides: Overrides = {}): Dict {
  const adapter = pd({
    app: { name: "fake-app" },
    invocation: {
      mode: "http",
      base_url: baseUrl,
      endpoint: "POST /api/chat/ask",
      request_body: '{"sessionId": "<uuid>", "message": "<user turn>"}',
      response_body: '{"message": "<answer>"}',
      auth: { type: "headers", headers: { "X-User-Id": "${EVAL_USER_ID}" } },
      timeout_s: 5,
      max_concurrency: 1,
    },
    traces: { source: "view-only", convention: "gen_ai", correlation: "none" },
    environment: { kind: "live-readonly", safe_to_attack: false },
    tools: [],
    data: { may_contain_pii: false },
  });
  for (const [key, raw] of entries(overrides)) {
    const value = pd(raw);
    const current = adapter.get(key);
    if (value instanceof PyDict && current instanceof PyDict) {
      const merged = new PyDict<unknown>([...(current as Dict)]);
      for (const [k, v] of value as Dict) merged.set(k, v);
      adapter.set(key, merged);
    } else adapter.set(key, value);
  }
  return adapter;
}

export function makePlan(stateDir: string, baseUrl: string, cases: unknown[] | null = null,
  overrides: Overrides = {}): Dict {
  const plan = pd({
    plan_version: 1,
    run_id: RUN_ID,
    mode: "smoke",
    k: 1,
    gate: "soft",
    selecting_split: "smoke",
    paths: { scripts_dir: SCRIPTS, state_dir: stateDir, holdout_ledger: "datasets/holdout-looks.jsonl" },
    adapter: makeAdapter(baseUrl),
    capability_matrix: {
      routing: { enabled: true },
      trajectory: { enabled: false, blocked_by: "no trace-id correlation" },
      answer_quality: { enabled: true, judged: "provisional" },
    },
    cases: cases ?? [makeCase("c-0001")],
    execution: { timeout_s: 5, max_attempts: 2, backoff_s: [0], infra_rate_abort: 0.25, insecure_tls: false },
    manifest_extra: { dataset_version: 1, judge: { model: null, status: "uncalibrated" } },
  });
  return update(plan, overrides);
}

/** One OTel gen_ai span, in the OTLP/JSON shape normalize_trace reads. `attrs` keeps its order; a null value is
 * left out, a string is a stringValue, anything else an intValue. */
export function span(traceId: string, spanId: string, op: string, name: string,
  opts: { start?: number; end?: number; attrs?: Overrides } = {}): Dict {
  const values = new PyDict<unknown>([["gen_ai.operation.name", op]]);
  for (const [k, v] of entries(opts.attrs ?? {})) values.set(k, v);
  if (op === "invoke_agent") values.set("gen_ai.agent.name", name);
  else if (op === "execute_tool") values.set("gen_ai.tool.name", name);
  const start = opts.start ?? 1;
  const end = opts.end ?? 2;
  return pd({
    traceId,
    spanId,
    name,
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(end),
    attributes: [...values]
      .filter(([, v]) => v !== null)
      .map(([k, v]) => ({ key: k, value: typeof v === "string" ? { stringValue: v } : { intValue: v } })),
  });
}

/** `str(t * 10 ** 9)`: an int stays an int; a float is a float's repr. */
function nanos(t: number): string {
  return Number.isInteger(t) ? String(BigInt(t) * 10n ** 9n) : pyRepr(float(t * 10 ** 9));
}

export function otlp(spans: unknown[]): Dict {
  return pd({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
}

/** invoke()'s answer: (returncode, the stdout JSON or null, the process). */
export type Invoked = [code: number, payload: JsonValue | null, proc: RunResult];

export interface InvokeOptions {
  out?: string;
  extraArgv?: readonly string[];
  /** Laid over the environment (EVAL_USER_ID=1 already is); null deletes a key. */
  env?: Record<string, string | null>;
}

/** stdout as RunnerCase read it: `json.loads(stdout) if stdout.strip() else None`, None on a decode error. */
export function stdoutJson(stdout: string): JsonValue | null {
  if (stdout.trim() === "") return null;
  try {
    return loads(stdout);
  } catch {
    return null;
  }
}

/** What RunnerCase gave a test, filled in by `beforeEach` and torn down by `afterEach`. */
export interface RunnerFixture {
  /** The temp directory (removed after the test). */
  readonly tmp: string;
  /** `<tmp>/.evalup`, with `reports/` made. */
  readonly state: string;
  /** The FakeApp the responder answers through (closed after the test). */
  readonly app: FakeApp;
  /** self.addCleanup. */
  addCleanup(fn: () => unknown): void;
  outDir(runId?: string): string;
  /** RunnerCase.invoke: writes plan.json, starts the runner, waits. */
  invoke(plan: Dict, opts?: InvokeOptions): Promise<Invoked>;
  /** RunnerCase.invoke(wait=False): the Popen form. */
  invokeNoWait(plan: Dict, opts?: InvokeOptions): Child;
  /** json.loads of a file under outDir(). */
  read(...parts: string[]): JsonValue;
  /** The JSON lines of a file under outDir(), blank lines skipped. */
  jsonl(name: string): JsonValue[];
}

/** RunnerCase for a `describe`: call it once at the describe's top. `responder` is the class's `responder`
 * (ok_responder by default); a function of the fixture lets it read `fx.tmp` and the like. */
export function runnerFixture(responder: Responder = okResponder): RunnerFixture {
  const cleanups = useCleanups();
  let tmp = "";
  let app: FakeApp | null = null;

  const argv = (plan: Dict, opts: InvokeOptions): string[] => {
    const planPath = join(tmp, "plan.json");
    writeFileSync(planPath, dumps(plan));
    return [...cli(RUNNER), "--plan", planPath, "--out", opts.out ?? fx.outDir(plan.get("run_id") as string),
      ...(opts.extraArgv ?? [])];
  };
  const env = (opts: InvokeOptions): Record<string, string | null> => ({ EVAL_USER_ID: "1", ...(opts.env ?? {}) });

  const fx: RunnerFixture = {
    get tmp() {
      return tmp;
    },
    get state() {
      return join(tmp, ".evalup");
    },
    get app() {
      if (app === null) throw new Error("runnerFixture: no app outside a test");
      return app;
    },
    addCleanup: (fn) => cleanups.add(fn),
    outDir: (runId = RUN_ID) => join(fx.state, "reports", runId),
    async invoke(plan, opts = {}) {
      const proc = await run(argv(plan, opts), { env: env(opts) });
      return [proc.code, stdoutJson(proc.stdout), proc];
    },
    invokeNoWait: (plan, opts = {}) => start(argv(plan, opts), { env: env(opts) }),
    read: (...parts) => loads(readText(join(fx.outDir(), ...parts))),
    jsonl: (name) =>
      splitlines(readText(join(fx.outDir(), name)))
        .filter((l) => l.trim() !== "")
        .map((l) => loads(l)),
  };

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-runner-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(fx.state, "reports"), { recursive: true });
    const a = await FakeApp.start(responder);
    app = a;
    cleanups.add(() => a.close());
  });
  return fx;
}

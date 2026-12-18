// Lane 2's fixture (stage 6): what tests/test_scorers.py's and tests/test_authz.py's `run_script` and `ScorerTest`
// gave their classes. Each scorer is exercised as a real subprocess (argv, files, exit codes), because that is its
// actual contract with the run skill. Fixtures are written with _pyjson.dumps, as json.dumps wrote them; a plain
// object goes through toPy first, so a key JavaScript would reorder is refused rather than written out of order.
import { afterEach, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type JsonValue, type PyDict, compareCodePoints, dumps, loads } from "../../scripts/_pyjson.ts";
import { PyFloat } from "../../scripts/_pynum.ts";
import { assertEqual, assertIn, assertIsNotNone, assertNotIn, toPy } from "../support/assert.ts";
import { type RunOptions, SCRIPTS, cli, run } from "../support/proc.ts";

export { SCRIPTS };

/** What json.loads made of a CLI's stdout: a dict for every scorer's answer. Read keys with twins.ts's `at`. */
export type Payload = PyDict | null;

/** `run_script(name, *argv)`: the CLI's return code, its stdout parsed as JSON (null when it is not JSON, as the
 * JSONDecodeError branch gave None), and its stderr. */
export async function runScript(name: string, ...argv: (string | number)[]): Promise<[number, Payload, string]> {
  return runScriptWith(name, argv.map(String), {});
}

/** `run_script` with run options (an environment, a working directory). */
export async function runScriptWith(name: string, argv: string[], opts: RunOptions): Promise<[number, Payload, string]> {
  const p = await run([...cli(join(SCRIPTS, name)), ...argv], opts);
  let payload: Payload;
  try {
    payload = loads(p.stdout) as PyDict;
  } catch {
    payload = null;
  }
  return [p.code, payload, p.stderr];
}

/** `ScorerTest`: a fresh temporary directory per test, and the writers its subclasses use. Call once inside the
 * `describe`; it registers the beforeEach/afterEach. */
export class ScorerFixture {
  tmp = "";

  constructor() {
    beforeEach(() => {
      this.tmp = mkdtempSync(join(tmpdir(), "evalup-scorer-"));
    });
    afterEach(() => {
      rmSync(this.tmp, { recursive: true, force: true });
    });
  }

  path(name: string): string {
    return join(this.tmp, name);
  }

  writeJson(name: string, obj: unknown): string {
    const p = this.path(name);
    writeFileSync(p, dumps(toPy(obj)), "utf8");
    return p;
  }

  writeJsonl(name: string, rows: unknown[]): string {
    const p = this.path(name);
    writeFileSync(p, rows.map((r) => dumps(toPy(r)) + "\n").join(""), "utf8");
    return p;
  }

  writeText(name: string, text: string): string {
    const p = this.path(name);
    writeFileSync(p, text, "utf8");
    return p;
  }

  /** Every scorer promises: exit 0 with a verdict, or exit 2 with a JSON {"error": ...} on stdout. Asserted
   * through one helper so no caller can check three of the four and leave the traceback case open: the run skill
   * reads a crash as an infra failure, not a data error. */
  async assertCleanError(script: string, ...argv: (string | number)[]): Promise<PyDict> {
    const [rc, out, err] = await runScript(script, ...argv);
    assertEqual(rc, 2, `${script}: expected exit 2, got ${rc}\n${err}`);
    assertIsNotNone(out, `${script}: stdout was not JSON\n${err}`);
    assertIn("error", out, `${script}: no error key\n${err}`);
    assertNotIn("Traceback", err, `${script}: crashed\n${err}`);
    return out as PyDict;
  }
}

/** `next(c for c in checks if c["check"] == name)`: throws (StopIteration) when there is none. */
export function checkNamed(out: Payload, name: string): PyDict {
  const checks = (out as PyDict).get("checks") as JsonValue[];
  const c = checks.find((x) => (x as PyDict).get("check") === name);
  if (c === undefined) throw new Error(`StopIteration: no check ${name}`);
  return c as PyDict;
}

/** `[x] * n`. */
export function rep<T>(x: T, n: number): T[] {
  return Array.from({ length: n }, () => x);
}

/** A Python float literal written into a fixture (`1.0`, `float(i)`): json.dumps writes it as `1.0`, which a JS
 * number would not. */
export function F(x: number): PyFloat {
  return new PyFloat(x);
}

/** `s.index(sub)`: raises (ValueError) where indexOf would return -1. */
export function pyIndex(s: string, sub: string): number {
  const i = s.indexOf(sub);
  if (i < 0) throw new Error(`ValueError: substring not found: ${JSON.stringify(sub)}`);
  return i;
}

/** test_scorers.py's `TestNormalizeTrace.span`: one OTLP span as the trace store holds it, in the Python dict's
 * key order. A plain object, so a test can delete or replace a key before writing it. */
export function otelSpan(traceId: string, spanId: string, op: string,
  opts: { parent?: string; extraAttrs?: unknown[]; start?: number } = {}): Record<string, unknown> {
  const start = opts.start ?? 1;
  const s: Record<string, unknown> = {
    traceId,
    spanId,
    startTimeUnixNano: String(start * 1_000_000),
    endTimeUnixNano: String(start * 1_000_000 + 500_000),
    attributes: [{ key: "gen_ai.operation.name", value: { stringValue: op } }, ...(opts.extraAttrs ?? [])],
  };
  if (opts.parent) s["parentSpanId"] = opts.parent;
  return s;
}

/** The Python floor README.md advertises. 3.9 is past upstream end-of-life (October 2025), so the floor is a
 * deliberate compatibility choice rather than a default: RHEL 9 ships 3.9 and Red Hat backports fixes for that
 * distro's lifetime, and this harness is aimed at exactly those long-lived enterprise environments. Raise it here
 * and in README.md together, never separately. */
export const PY_FLOOR = [3, 9] as const;

/** Every Python file in the package. The two whole-source guards (the floor's grammar, the blank-line run) must
 * agree on what "every source" means, or one of them silently stops covering a file the other checks.
 *
 * Stage 6: in the Python test suite this was scripts/*.py and tests/*.py. tests/ empties lane by lane and lane Z
 * deletes it, so the set is the Python that stays (plan §4.2: the function worker, faultdesk, the eval fixture
 * app and the golden generators) plus whatever is left of tests/. A superset of the old glob, never less. */
export function allSources(): string[] {
  const root = dirname(SCRIPTS);
  const out: string[] = [];
  const glob = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const n of readdirSync(dir)) if (n.endsWith(".py")) out.push(join(dir, n));
  };
  for (const d of [SCRIPTS, join(root, "tests"), join(root, "tests-ts", "golden-gen"),
    join(root, "examples", "faultdesk"), join(root, "evals", "fixtures")]) glob(d);
  return out.sort(compareCodePoints);
}

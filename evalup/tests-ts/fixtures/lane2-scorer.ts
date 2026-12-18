// Lane 2's fixture (stage 6): what tests/test_scorers.py's and tests/test_authz.py's `run_script` and `ScorerTest`
// gave their classes. Each scorer is exercised as a real subprocess (argv, files, exit codes), because that is its
// actual contract with the run skill. Fixtures are written with _pyjson.dumps, as json.dumps wrote them; a plain
// object goes through toPy first, so a key JavaScript would reorder is refused rather than written out of order.
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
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

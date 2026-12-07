// Shared pieces of the in-process test twins (docs/ts-port-handoff.md §2, "In-process tests move with their
// module"): each *.test.ts named after a tests/test_*.py file holds that file's tests that call a ported module
// in-process, under the same class and test names. Fixtures are written as JSON text and read with _pyjson, so a
// fixture's dicts are PyDicts in the order written, as Python's literals are.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";

export const ROOT = join(import.meta.dir, "..");
export const SCRIPTS = join(ROOT, "scripts");
/** The interpreter for the twins that still run a Python CLI (a part of the test not yet ported). */
export const PYTHON = process.env["EVALUP_TEST_PYTHON"] ?? "python3";

/** A fixture from JSON text: dicts are PyDicts. */
export function j(text: string): JsonValue {
  return loads(text);
}

/** A fixture dict from JSON text. */
export function jd(text: string): PyDict {
  const v = loads(text);
  if (!(v instanceof PyDict)) throw new Error("not a JSON object");
  return v;
}

/** `d[k1][k2]...` for a test that knows the path is there. */
export function at(d: unknown, ...path: (string | number)[]): JsonValue {
  let node = d as JsonValue;
  for (const k of path) {
    if (typeof k === "number" && Array.isArray(node)) node = node[k] as JsonValue;
    else if (typeof k === "string" && node instanceof PyDict) node = node.get(k) as JsonValue;
    else throw new Error(`no ${String(k)} in ${dumps(node)}`);
  }
  return node;
}

/** Python's subprocess.run([python, script, *argv]) with captured text. */
export function runPython(script: string, argv: string[]): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync([PYTHON, join(SCRIPTS, script), ...argv], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

/** Write `text` to `name` in a fresh temporary directory, run `body` with its path, then remove the directory. */
export function withTempFile<R>(name: string, text: string, body: (path: string) => R): R {
  const dir = mkdtempSync(join(tmpdir(), "evalup-twin-"));
  try {
    const path = join(dir, name);
    writeFileSync(path, text);
    return body(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

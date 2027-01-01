// Shared pieces of the in-process test twins (docs/ts-port-handoff.md §2, "In-process tests move with their
// module"): each *.test.ts named after a tests/test_*.py file holds that file's tests that call a ported module
// in-process, under the same class and test names. Fixtures are written as JSON text and read with _pyjson, so a
// fixture's dicts are PyDicts in the order written, as Python's literals are.
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptArgv } from "../scripts/_common.ts";

import { type JsonValue, PyDict, dumps, loads } from "../scripts/_pyjson.ts";

export const ROOT = join(import.meta.dir, "..");
export const SCRIPTS = join(ROOT, "scripts");
/** The interpreter for the twins that still run a Python CLI (a part of the test not yet ported). */
export const PYTHON = process.env["EVALUP_TEST_PYTHON"] ?? "python3";
/** The fixtures' adapters are the tests' own, so every CLI a test starts may act on them. trust.test.ts, whose subject
 * is the approval, takes it out again. */
process.env["EVALUP_TRUST_ADAPTER"] ??= "1";
/** evalup's per-user directory, never the developer's own. */
const CONFIG = mkdtempSync(join(tmpdir(), "evalup-test-config-"));
process.env["XDG_CONFIG_HOME"] = CONFIG;
process.on("exit", () => rmSync(CONFIG, { recursive: true, force: true }));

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

/** The CLI `name` (scripts/<name>.ts) run as a subprocess, as Python's tests start it. */
export function runCli(name: string, argv: string[]): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync([...scriptArgv(join(SCRIPTS, `${name}.ts`)), ...argv], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

/** A CLI's main(argv) run in-process, as Python's tests call module.main() under redirect_stdout: its return
 * value (or process.exit's code) and what it wrote to fd 1. */
export function captureMain(body: () => number): { code: number; stdout: string } {
  const chunks: Uint8Array[] = [];
  const real = fs.writeSync;
  const w = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Uint8Array, off?: number) => {
    if (fd !== 1) return (real as (...a: unknown[]) => number)(fd, data, off);
    const bytes = data.subarray(off ?? 0);
    chunks.push(bytes.slice());
    return bytes.length;
  }) as never);
  const e = spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
    throw new MainExit(Number(code ?? 0));
  });
  let code: number;
  try {
    code = body();
  } catch (err) {
    if (!(err instanceof MainExit)) throw err;
    code = err.code;
  } finally {
    w.mockRestore();
    e.mockRestore();
  }
  return { code, stdout: Buffer.concat(chunks).toString("utf8") };
}

class MainExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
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

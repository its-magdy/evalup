// support/py.ts: Python as a child, for tests whose subject is Python.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PyDict } from "../../scripts/_pyjson.ts";
import { assertEqual } from "./assert.ts";
import { pyEval, pyRun } from "./py.ts";

test("pyEval returns the expression's value as _pyjson reads it", async () => {
  assertEqual(await pyEval("1 + 1"), 2);
  const d = await pyEval('{"b": 1, "a": [1.0, None, True]}');
  expect(d).toBeInstanceOf(PyDict);
  expect([...(d as PyDict<unknown>).keys()]).toEqual(["b", "a"]);
  assertEqual(d, { b: 1, a: [1, null, true] });
});

test("setup and path: a module beside the tests imports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evalup-pyeval-"));
  try {
    writeFileSync(join(dir, "probe_mod.py"), "VALUE = (1, 2)\n", "utf8");
    assertEqual(await pyEval("list(m.VALUE)", { path: dir, setup: "import probe_mod as m" }), [1, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Python error throws with its stderr; pyRun gives the process", async () => {
  let err: unknown;
  try {
    await pyEval("1 / 0");
  } catch (e) {
    err = e;
  }
  expect(String(err)).toContain("ZeroDivisionError");
  const p = await pyRun(["-c", "import sys; print(sys.version_info >= (3, 9))"]);
  expect(p.stdout).toBe("True\n");
});

// Lane 4's small helpers (stage 6, docs/stage-6-plan.md §3.3): the dict operations the Python tests wrote inline
// (`d["a"]["b"]`, `d.pop(k)`, `del d[k]`, `dict(d, k=v)`), on the PyDicts _pyjson and support/runner.ts build, so
// key order stays Python's.
import { writeFileSync } from "node:fs";
import { type JsonValue, PyDict, dumps, loads } from "../../scripts/_pyjson.ts";
import { readText, splitlines } from "../../scripts/_pystr.ts";
import { pd } from "../support/runner.ts";

export type Dict = PyDict<unknown>;

/** `x[k1][k2]...` where every step must be there (Python's KeyError/IndexError otherwise). */
export function at(x: unknown, ...path: (string | number)[]): JsonValue {
  let node = x;
  for (const k of path) {
    if (typeof k === "number" && Array.isArray(node)) {
      const i = k < 0 ? node.length + k : k;
      if (i < 0 || i >= node.length) throw new Error(`IndexError: ${k} in a list of ${node.length}`);
      node = node[i];
    } else if (typeof k === "string" && node instanceof PyDict) {
      if (!node.has(k)) throw new Error(`KeyError: ${JSON.stringify(k)} (keys: ${[...node.keys()].join(", ")})`);
      node = node.get(k);
    } else throw new Error(`cannot index ${typeof node} with ${String(k)}`);
  }
  return node as JsonValue;
}

/** `at(...)` that must be a dict. */
export function dict(x: unknown, ...path: (string | number)[]): Dict {
  const v = at(x, ...path);
  if (!(v instanceof PyDict)) throw new Error(`TypeError: ${path.join(".")} is not a dict`);
  return v;
}

/** `at(...)` that must be a list. */
export function list(x: unknown, ...path: (string | number)[]): unknown[] {
  const v = at(x, ...path);
  if (!Array.isArray(v)) throw new Error(`TypeError: ${path.join(".")} is not a list`);
  return v;
}

/** `d[k] = v`: a plain object value becomes a PyDict in the order written. */
export function put(d: Dict, key: string, value: unknown): Dict {
  d.set(key, pd(value));
  return d;
}

/** `d.pop(k)`: KeyError when it is not there. */
export function pop(d: Dict, key: string): unknown {
  if (!d.has(key)) throw new Error(`KeyError: ${JSON.stringify(key)}`);
  const v = d.get(key);
  d.delete(key);
  return v;
}

/** `dict(d, **extra)`: a copy, extra keys laid over it (a key already there keeps its place). */
export function withItems(d: unknown, extra: Record<string, unknown>): Dict {
  const out = new PyDict<unknown>([...(pd(d) as Dict)]);
  for (const [k, v] of Object.entries(extra)) out.set(k, pd(v));
  return out;
}

/** `path.write_text(json.dumps(obj))`. */
export function writeJson(path: string, obj: unknown): void {
  writeFileSync(path, dumps(pd(obj)));
}

/** `json.loads(path.read_text())`. */
export function readJson(path: string): JsonValue {
  return loads(readText(path));
}

/** `[json.loads(line) for line in text.splitlines()]` (blank lines skipped when `skipBlank`). */
export function jsonLines(text: string, skipBlank = false): JsonValue[] {
  return splitlines(text).filter((l) => !skipBlank || l.trim() !== "").map((l) => loads(l));
}

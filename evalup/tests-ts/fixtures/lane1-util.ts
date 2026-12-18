// Lane 1's small helpers (stage 6, docs/stage-6-plan.md §3.3): what the runner tests did with Python's dict
// subscripts and the clock, so a ported test reads as the Python did.
import { type JsonValue, PyDict, compareCodePoints, keys } from "../../scripts/_pyjson.ts";
import { pd } from "../support/runner.ts";

/** `d[k1][k2]...[kn] = value`: every key but the last must be there (as Python's would raise), the value is taken
 * as a Python literal (a plain object becomes a PyDict). */
export function setIn(d: unknown, ...pathAndValue: [...(string | number)[], unknown]): void {
  const path = pathAndValue.slice(0, -1) as (string | number)[];
  const value = pd(pathAndValue[pathAndValue.length - 1]);
  let node = d;
  for (const k of path.slice(0, -1)) node = step(node, k);
  const last = path[path.length - 1];
  if (typeof last === "number" && Array.isArray(node)) node[last < 0 ? node.length + last : last] = value;
  else if (typeof last === "string" && node instanceof PyDict) node.set(last, value);
  else throw new Error(`cannot set ${String(last)} on ${String(node)}`);
}

/** `d[k1][k2]...`: a key that is not there throws, as Python's KeyError/IndexError did. */
export function getIn(d: unknown, ...path: (string | number)[]): JsonValue {
  let node = d;
  for (const k of path) node = step(node, k);
  return node as JsonValue;
}

function step(node: unknown, k: string | number): unknown {
  if (typeof k === "number" && Array.isArray(node)) {
    const i = k < 0 ? node.length + k : k;
    if (i < 0 || i >= node.length) throw new Error(`IndexError: list index ${k} out of range`);
    return node[i];
  }
  if (typeof k === "string" && node instanceof PyDict) {
    if (!node.has(k)) throw new Error(`KeyError: ${JSON.stringify(k)}`);
    return node.get(k);
  }
  throw new Error(`cannot index ${String(node)} with ${String(k)}`);
}

/** `del d[k]` (a missing key throws, as Python's KeyError). */
export function delIn(d: unknown, ...path: (string | number)[]): void {
  const parent = getIn(d, ...path.slice(0, -1));
  const last = path[path.length - 1];
  if (typeof last === "string" && parent instanceof PyDict && parent.has(last)) parent.delete(last);
  else throw new Error(`KeyError: ${String(last)}`);
}

/** `sorted(d)` for a dict of str keys: the keys by code point. */
export function sortedKeys(d: unknown): string[] {
  if (!(d instanceof PyDict)) throw new Error("not a dict");
  return keys<unknown>(d as PyDict<unknown>).sort(compareCodePoints);
}

/** time.monotonic(), in seconds. */
export function monotonic(): number {
  return performance.now() / 1000;
}

/** A list of dicts' values for one key, `[r[key] for r in rows]` (a row without it throws). */
export function pluck(rows: readonly JsonValue[], key: string): JsonValue[] {
  return rows.map((r) => getIn(r, key));
}

/** `r.get(key)` on a parsed row: null when absent. */
export function dget(r: unknown, key: string): JsonValue {
  if (!(r instanceof PyDict)) throw new Error("not a dict");
  return r.has(key) ? (r.get(key) as JsonValue) : null;
}

/** shlex.split(s) (POSIX mode, no comments): whitespace splits; '...' is literal; "..." keeps a backslash unless it
 * escapes $ ` " \ or a newline; a bare backslash escapes the next character. An unclosed quote throws, as
 * shlex's "No closing quotation" did. */
export function shlexSplit(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error("ValueError: No closing quotation");
      cur += s.slice(i + 1, end);
      i = end;
      inWord = true;
    } else if (ch === '"') {
      inWord = true;
      let j = i + 1;
      for (;; j++) {
        if (j >= s.length) throw new Error("ValueError: No closing quotation");
        const c = s[j] as string;
        if (c === '"') break;
        if (c === "\\" && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1] as string)) {
          cur += s[j + 1];
          j++;
        } else cur += c;
      }
      i = j;
    } else if (ch === "\\") {
      if (i + 1 >= s.length) throw new Error("ValueError: No escaped character");
      cur += s[i + 1];
      i++;
      inWord = true;
    } else if (" \t\r\n".includes(ch)) {
      if (inWord) out.push(cur);
      cur = "";
      inWord = false;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (inWord) out.push(cur);
  return out;
}

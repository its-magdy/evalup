// What an app sent, made safe to record before anything reads it (#306). No Python twin.
//
// evalup writes every reply to disk as UTF-8 JSON and reads it back. Three things a reply can hold break that, and
// each used to end the run, and every --resume of it, on that case:
//   - half of a surrogate pair (`"\ud83d"`, what slicing a string in JavaScript leaves of an emoji), which UTF-8
//     cannot encode: replaced by U+FFFD, as a byte that is not UTF-8 already is;
//   - JSON nested past what evalup writes, and an integer past the int digit limit: the reply is not read as JSON.
import {
  PyDict, type JsonValue, type PyKey, PyRecursionError, PyValueError, dumps, isFloat, loads, toNumber,
} from "./_pyjson.ts";
import { utf8Encode } from "./_pystr.ts";

/** The containers a reply may nest, an empty innermost one aside: one less than dumps writes, since response.json
 * holds the reply inside its own object. */
export const REPLY_MAX_DEPTH = 990;

/** `node` with every lone surrogate, in a value or a key, replaced by U+FFFD; `node` itself when it holds none.
 * RecursionError past `maxDepth` containers. */
export function wellFormed<T>(node: T, maxDepth = Infinity, depth = 0): T {
  if (typeof node === "string") return (node.isWellFormed() ? node : node.toWellFormed()) as T;
  const list = Array.isArray(node);
  if (!list && !(node instanceof PyDict)) return node;
  if ((list ? node.length : node.size) === 0) return node;
  if (depth >= maxDepth) throw new PyRecursionError("maximum recursion depth exceeded");
  if (list) {
    let out: unknown[] | null = null;
    (node as unknown[]).forEach((value, i) => {
      const clean = wellFormed(value, maxDepth, depth + 1);
      if (Object.is(clean, value)) return;
      out ??= [...(node as unknown[])];
      out[i] = clean;
    });
    return (out ?? node) as T;
  }
  const pairs = [...(node as PyDict<unknown, PyKey>).entries()];
  let changed = false;
  const clean = pairs.map(([key, value]): [PyKey, unknown] => {
    const pair: [PyKey, unknown] = [wellFormed(key), wellFormed(value, maxDepth, depth + 1)];
    changed ||= !Object.is(pair[0], key) || !Object.is(pair[1], value);
    return pair;
  });
  return (changed ? new PyDict<unknown, PyKey>(clean) : node) as T;
}

/** Beside the reply in a response.json: which of its numbers `strictNumbers` replaced. */
export const NON_FINITE_KEY = "non_finite";
/** How many of them it places: a reply can hold millions. */
const NON_FINITE_PLACED = 20;

/** `record` with every NaN, Infinity and -Infinity, which JSON has no number for, written as that word in a string,
 * and NON_FINITE_KEY added: how many, and the first ones' places (JSON Pointers into the file), so nobody takes the
 * string for the app's own. `record` itself when it holds none; never changed, since scorers still read it. */
export function strictNumbers(record: PyDict<unknown, PyKey>): PyDict<unknown, PyKey> {
  let count = 0;
  const at: string[] = [];
  const path: PyKey[] = [];
  const child = (key: PyKey, value: unknown): unknown => {
    path.push(key);
    const out = walk(value);
    path.pop();
    return out;
  };
  const walk = (node: unknown): unknown => {
    if (isFloat(node) && !Number.isFinite(toNumber(node))) {
      count += 1;
      if (at.length < NON_FINITE_PLACED) {
        at.push(path.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join(""));
      }
      return dumps(node);
    }
    const before = count;
    if (Array.isArray(node)) {
      const out = node.map((value: unknown, i) => child(i, value));
      return count === before ? node : out;
    }
    if (!(node instanceof PyDict)) return node;
    const pairs = [...(node as PyDict<unknown, PyKey>).entries()].map(([k, v]): [PyKey, unknown] => [k, child(k, v)]);
    return count === before ? node : new PyDict<unknown, PyKey>(pairs);
  };
  const out = walk(record) as PyDict<unknown, PyKey>;
  if (count > 0) out.set(NON_FINITE_KEY, new PyDict<unknown, PyKey>([["count", count], ["at", at]]));
  return out;
}

/** Raise what writing `node` as JSON, `depth` containers down in its file, would raise, without building the text: a
 * reply can be 64 MiB. */
export function checkWritable(node: unknown, depth = 0): void {
  if (typeof node === "string") {
    if (!node.isWellFormed()) utf8Encode(node); // UnicodeEncodeError
  } else if (Array.isArray(node) || node instanceof PyDict) {
    if ((Array.isArray(node) ? node.length : node.size) === 0) return;
    if (depth > REPLY_MAX_DEPTH) throw new PyRecursionError("maximum recursion depth exceeded");
    if (Array.isArray(node)) for (const value of node) checkWritable(value, depth + 1);
    else {
      for (const [key, value] of (node as PyDict<unknown, PyKey>).entries()) {
        checkWritable(key);
        checkWritable(value, depth + 1);
      }
    }
  } else dumps(node);
}

/** A reply's JSON, ready to record. JSONDecodeError when it is not JSON; ValueError or RecursionError when it is JSON
 * evalup cannot hold (`unheld` says which). */
export function loadReply(text: string): JsonValue {
  return wellFormed(loads(text), REPLY_MAX_DEPTH);
}

/** Why loadReply refused JSON it could not hold, or null when `e` is another exception. */
export function unheld(e: unknown): string | null {
  if (e instanceof PyRecursionError) return `it is nested more than ${REPLY_MAX_DEPTH} levels deep`;
  if (e instanceof PyValueError) return "it holds an integer of more than 4,300 digits";
  return null;
}

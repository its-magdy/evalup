// What an app sent, made safe to record before anything reads it (#306). No Python twin.
//
// evalup writes every reply to disk as UTF-8 JSON and reads it back. Three things a reply can hold break that, and
// each used to end the run, and every --resume of it, on that case:
//   - half of a surrogate pair (`"\ud83d"`, what slicing a string in JavaScript leaves of an emoji), which UTF-8
//     cannot encode: replaced by U+FFFD, as a byte that is not UTF-8 already is;
//   - JSON nested past what evalup writes, and an integer past the int digit limit: the reply is not read as JSON.
import { PyDict, type JsonValue, type PyKey, PyRecursionError, PyValueError, loads } from "./_pyjson.ts";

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

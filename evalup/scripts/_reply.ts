// What an app sent, made safe to record before anything reads it (#306). No Python twin.
//
// evalup writes every reply to disk as UTF-8 JSON and reads it back. Three things a reply can hold break that, and
// each used to end the run, and every --resume of it, on that case:
//   - half of a surrogate pair (`"\ud83d"`, what slicing a string in JavaScript leaves of an emoji), which UTF-8
//     cannot encode: replaced by U+FFFD, as a byte that is not UTF-8 already is;
//   - JSON nested past what evalup writes, and an integer past the int digit limit: the reply is not read as JSON.
//
// Before that, its bytes are turned into text (decodeReply, #310): the one place an app's reply is, over http and exec.
import {
  PyDict, type JsonValue, type PyKey, PyRecursionError, PyValueError, dumps, isFloat, loads, toNumber,
} from "./_pyjson.ts";
import { cpLen, cpSlice, lower, pyRepr, strip, utf8Decode, utf8Encode } from "./_pystr.ts";

/** Names servers write for a charset that TextDecoder does not know by them. */
const CHARSET_ALIASES = new Map([["latin-1", "latin1"], ["utf-16-le", "utf-16le"], ["utf-16-be", "utf-16be"],
  ["cp932", "shift_jis"], ["cp936", "gbk"], ["cp949", "euc-kr"], ["cp950", "big5"]]);
/** Charsets whose text is bytes that also read as UTF-8, and the byte that gives each away. */
const UTF8_LOOKALIKES: readonly (readonly [prefix: string, byte: number])[] = [["utf-16", 0x00], ["utf16", 0x00],
  ["utf-32", 0x00], ["utf32", 0x00], ["ucs-", 0x00], ["iso-10646-ucs", 0x00], ["unicode", 0x00], ["csunicode", 0x00],
  ["iso-2022-", 0x1b], ["utf-7", 0x2b], ["hz-", 0x7e]];

/** The charset a Content-Type declares, as it writes it, or null. The value may be quoted, and may hold a ";" there. */
export function declaredCharset(contentType: string): string | null {
  const parts: string[] = [""];
  let quoted = false;
  for (let i = 0; i < contentType.length; i++) {
    const ch = contentType[i] as string;
    if (ch === '"') quoted = !quoted;
    else if (quoted && ch === "\\") parts[parts.length - 1] += contentType[++i] ?? "";
    else if (ch === ";" && !quoted) parts.push("");
    else parts[parts.length - 1] += ch;
  }
  for (const part of parts.slice(1)) {
    const cut = part.indexOf("=");
    if (cut < 0 || lower(strip(part.slice(0, cut))) !== "charset") continue;
    const value = strip(strip(part.slice(cut + 1)), "'");
    if (value) return value;
  }
  return null;
}

/** Strict: throws on bytes that are not `label`. Null when evalup cannot read that charset. A BOM is kept. */
function decoderOf(label: string): TextDecoder | null {
  for (const name of [label, label.replaceAll("_", "-"), CHARSET_ALIASES.get(label.replaceAll("_", "-"))]) {
    if (name === undefined) continue;
    try {
      return new TextDecoder(name as Bun.Encoding, { fatal: true, ignoreBOM: true });
    } catch {
      // Not a name TextDecoder knows.
    }
  }
  return null;
}

/** The text of `bytes`, or null when they are not all in the decoder's charset. */
function decodeAll(decoder: TextDecoder, bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** How a reply's bytes were read when it is more than "as the UTF-8 they are", for response.json. */
export type CharsetNote = { declared: string | null; readAs: string; replaced: boolean };

/** A reply as text. `why` is set when it could not be read: `text` then has U+FFFD in it and is not to be scored. */
export type DecodedReply = { text: string; why: string | null; note: CharsetNote | null };

/** A reply's bytes as text, one leading byte order mark dropped (#310). In order:
 *   - a BOM says what the bytes are, whatever is declared;
 *   - bytes that are UTF-8 are read as UTF-8, whatever is declared: JSON and event streams are UTF-8 by their specs, and
 *     a client that reads them so (fetch) never sees a wrong header, so its app has nothing to fix;
 *   - other bytes are read in the declared charset;
 *   - none declared, or UTF-8 declared: each bad sequence is U+FFFD, and the note says so;
 *   - a declared charset evalup cannot read, or one the bytes are not in: `why`. */
export function decodeReply(bytes: Uint8Array, declared: string | null = null): DecodedReply {
  const starts = (...mark: number[]): boolean => mark.every((byte, i) => bytes[i] === byte);
  const shown = declared === null || cpLen(declared) <= 40 ? declared : `${cpSlice(declared, 0, 40)}...`;
  const loose = (body: Uint8Array): DecodedReply => {
    const text = decodeAll(decoderOf("utf-8") as TextDecoder, body);
    if (text !== null) return { text, why: null, note: null };
    return { text: utf8Decode(body, "replace"), why: null, note: { declared: shown, readAs: "utf-8", replaced: true } };
  };
  const unread = (why: string): DecodedReply => ({ text: utf8Decode(bytes, "replace"), why, note: null });
  if (starts(0xef, 0xbb, 0xbf)) return loose(bytes.subarray(3));
  const wide = starts(0xff, 0xfe) ? "utf-16le" : starts(0xfe, 0xff) ? "utf-16be" : null;
  if (wide !== null) {
    const text = decodeAll(decoderOf(wide) as TextDecoder, bytes.subarray(2));
    if (text === null) return unread(`it starts with a ${wide} byte order mark but is not ${wide}`);
    return { text, why: null, note: { declared: shown, readAs: wide, replaced: false } };
  }
  const label = declared === null ? "utf-8" : lower(declared);
  if (label.startsWith("utf-8") || label.startsWith("utf8") || label.startsWith("utf_8")) return loose(bytes);
  const mark = UTF8_LOOKALIKES.find(([prefix]) => label.replaceAll("_", "-").startsWith(prefix))?.[1];
  if (mark === undefined || !bytes.includes(mark)) {
    const text = decodeAll(decoderOf("utf-8") as TextDecoder, bytes);
    if (text !== null) {
      // Every character one byte: ASCII, which the declared charset reads the same.
      const note = text.length === bytes.length ? null : { declared: shown, readAs: "utf-8", replaced: false };
      return { text, why: null, note };
    }
  }
  let decoder = decoderOf(label);
  if (decoder === null) {
    return unread(`it declares charset ${pyRepr(shown)}, which evalup cannot read${mark === undefined ? ", and it is not UTF-8" : ""}`);
  }
  // "utf-16" does not say which byte comes first; a reply that opens with an ASCII character does.
  if (decoder.encoding === "utf-16le" && !label.endsWith("le") && bytes[0] === 0 && bytes[1] !== 0) {
    decoder = decoderOf("utf-16be") as TextDecoder;
  }
  const text = decodeAll(decoder, bytes);
  if (text === null) return unread(`it declares charset ${pyRepr(shown)}, but its bytes are not in it, nor UTF-8`);
  return { text: text.startsWith("\ufeff") ? text.slice(1) : text, why: null,
    note: { declared: shown, readAs: decoder.encoding, replaced: false } };
}

/** The reply's `charset`, only when its bytes were not simply the UTF-8 they are read as. */
export function charsetRow(note: CharsetNote | null): [string, JsonValue][] {
  if (note === null) return [];
  return [["charset", new PyDict<JsonValue>([["declared", note.declared], ["read_as", note.readAs],
    ...(note.replaced ? [["bytes_replaced", true] as [string, JsonValue]] : [])])]];
}

/** The body recorded for a reply decodeReply could not read: its text with U+FFFD in it, and why. Under a key of its
 * own, so no adapter reads an answer from it. */
export const UNDECODED_KEY = "not_decoded";
export const undecodedBody = (text: string, why: string): PyDict<JsonValue> =>
  new PyDict<JsonValue>([["undecoded", text], [UNDECODED_KEY, why]]);
/** What every message about one starts with (gate.ts looks for it). */
export const UNDECODED = "the reply could not be decoded";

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

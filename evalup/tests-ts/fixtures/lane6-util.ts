// Small helpers lane 6's ports share (stage 6, lane 6). Not a support/ module: lane-local (plan §3.1 rule 3).
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PyDict } from "../../scripts/_pyjson.ts";

/** Bytes as a latin1 string, one char per byte. support/assert.ts's assertEqual does not compare two Uint8Arrays
 * by value (two equal ones fail), so a Python `assertEqual(read_bytes(), raw)` compares these instead. */
export function bytesText(b: Uint8Array): string {
  return Buffer.from(b).toString("latin1");
}

/** Path.is_file(): follows a symlink, false when nothing is there. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Path.is_dir(). */
export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** tempfile.mkdtemp() with its removal registered on `addCleanup`. */
export function tempDir(addCleanup: (fn: () => unknown) => void, prefix = "evalup-l6-"): string {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  addCleanup(() => rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

/** `dict(d, **kw)`: a shallow copy of `d` with `kw` set, existing keys keeping their place. */
export function dictWith(d: unknown, kw: Record<string, unknown>): PyDict<unknown> {
  if (!(d instanceof PyDict)) throw new TypeError("dict() argument must be a dict");
  const out = new PyDict<unknown>([...(d as PyDict<unknown>)]);
  for (const [k, v] of Object.entries(kw)) out.set(k, v);
  return out;
}

/** `str.index(sub, start)`: the position, or a ValueError where indexOf would give -1. UTF-16 units: slice the same
 * string with them, never mix them with a _pyre match's code-point positions. */
export function strIndex(text: string, sub: string, start = 0): number {
  const i = text.indexOf(sub, start);
  if (i < 0) throw new Error(`ValueError: substring not found: ${JSON.stringify(sub)}`);
  return i;
}

/** `shlex.split(s)` (POSIX mode, no comments): whitespace splits words; `'...'` is literal; `"..."` keeps a
 * backslash unless it escapes `"` or `\`; a backslash outside quotes escapes the next character. */
export function shlexSplit(s: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let i = 0;
  const WS = " \t\r\n";
  while (i < s.length) {
    const ch = s[i] as string;
    if (WS.includes(ch)) {
      if (word !== null) words.push(word);
      word = null;
      i++;
    } else if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Error("ValueError: No closing quotation");
      word = (word ?? "") + s.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      let j = i + 1;
      let buf = "";
      for (;;) {
        if (j >= s.length) throw new Error("ValueError: No closing quotation");
        const c = s[j] as string;
        if (c === '"') break;
        if (c === "\\" && j + 1 < s.length && (s[j + 1] === '"' || s[j + 1] === "\\")) {
          buf += s[j + 1];
          j += 2;
        } else {
          buf += c;
          j++;
        }
      }
      word = (word ?? "") + buf;
      i = j + 1;
    } else if (ch === "\\") {
      if (i + 1 >= s.length) throw new Error("ValueError: No escaped character");
      word = (word ?? "") + s[i + 1];
      i += 2;
    } else {
      word = (word ?? "") + ch;
      i++;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

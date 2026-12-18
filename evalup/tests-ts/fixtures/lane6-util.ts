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

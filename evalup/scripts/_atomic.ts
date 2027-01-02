// A fresh temp file beside the one it will replace, and an fs error as the writers word it.
import { randomInt } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";

import { type MakedirsError, die, makedirs, osErrorStr, osPath } from "./_common.ts";
import { PyValueError } from "./_pyjson.ts";
import { pyRepr } from "./_pystr.ts";

/** str(OSError): with no filename, one, or two (`'a' -> 'b'`, as os.replace words it). */
export function osErrorText(e: unknown, filename: string | null, filename2: string | null = null): string {
  if (filename === null) {
    const marker = "\u0000";
    const withName = osErrorStr(e, marker);
    const suffix = `: ${pyRepr(marker)}`;
    return withName.endsWith(suffix) ? withName.slice(0, -suffix.length) : withName;
  }
  const text = osErrorStr(e, filename);
  return filename2 === null || !text.startsWith("[Errno ") ? text : `${text} -> ${pyRepr(filename2)}`;
}

const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** tempfile.mkstemp(prefix=prefix, dir=dir), with its flags (and O_NOFOLLOW) and mode 0600: [fd, path]. Throws the fs error, with the path it was opening. */
export function mkstemp(prefix: string, dir: string): [number, string] {
  const flags = fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  let last: unknown = null;
  for (let attempt = 0; attempt < 10000; attempt++) {
    let name = "";
    for (let i = 0; i < 8; i++) name += TEMP_CHARS[randomInt(TEMP_CHARS.length)];
    const file = osPath.join(dir, prefix + name);
    try {
      return [openSync(file, flags, 0o600), file];
    } catch (e) {
      (e as { pyFilename?: string }).pyFilename = file;
      if ((e as { code?: unknown }).code === "EEXIST") {
        last = e;
        continue;
      }
      throw e;
    }
  }
  throw last;
}

interface Options {
  /** The temp file's name begins with it. */
  prefix: string;
  /** The new file's permission bits; what a plain open would give when not set. */
  mode?: number | null;
  /** Make the missing directories above `path`. */
  parents?: boolean;
  /** Refuse an existing `path` rather than replace it (link never overwrites). */
  newName?: boolean;
  sync?: boolean;
  /** The refusal, given the OS's own words. */
  failed?: (why: string) => string;
}

/** Replace `path` whole through a fresh temp file (never an existing name, never a symlink), or die saying why not. */
export function replaceFile(path: string, bytes: Uint8Array, o: Options): void {
  const parent = osPath.dirname(path);
  let fd: number | null = null;
  let tmp: string | null = null;
  let failure: string | null = null;
  let named: [string | null, string?] = [parent]; // the files an error here is about
  try {
    if (o.parents) makedirs(parent, true);
    [fd, tmp] = mkstemp(o.prefix, parent);
    named = [null];
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off);
    if (o.sync) fsyncSync(fd);
    const owned = fd;
    fd = null;
    closeSync(owned);
    named = [tmp];
    chmodSync(tmp, o.mode ?? 0o666 & ~process.umask());
    named = [tmp, path];
    if (o.newName) {
      linkSync(tmp, path);
      named = [tmp];
      unlinkSync(tmp);
    } else renameSync(tmp, path);
    tmp = null;
  } catch (e) {
    if (e instanceof PyValueError || typeof (e as { code?: unknown }).code !== "string") throw e;
    const why = osErrorText(e, (e as MakedirsError).pyFilename ?? named[0], named[1]);
    failure = o.newName && (e as { code?: unknown }).code === "EEXIST" ? `refused: ${path} already exists; it was not written`
      : (o.failed ?? ((text) => `cannot write ${path}: ${text}`))(why);
  } finally {
    if (fd !== null) closeSync(fd);
    try {
      if (tmp !== null) unlinkSync(tmp);
    } catch {
      // the write's own error is the one to say
    }
  }
  if (failure !== null) die(failure);
}

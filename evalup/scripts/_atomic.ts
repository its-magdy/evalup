// A fresh temp file beside the one it will replace, and an fs error as the writers word it.
import { randomInt } from "node:crypto";
import { constants as fsConstants, openSync } from "node:fs";

import { osErrorStr, osPath } from "./_common.ts";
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

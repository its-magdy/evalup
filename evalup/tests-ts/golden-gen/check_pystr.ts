// The check of one gen_pystr.py record against scripts/_pystr.ts.
import { createHash } from "node:crypto";

import { loads } from "../../scripts/_pyjson.ts";
import { floatRepr, unicodeDigitValue } from "../../scripts/_pynum.ts";
import { SequenceMatcher, closeMatch, unifiedDiff } from "../../scripts/_difflib.ts";
import {
  casefold,
  cpLen,
  cpSlice,
  dateFromisoformat,
  decodeTextFile,
  fromEpochMicros,
  fromisoformat,
  htmlEscape,
  isAlnum,
  isAlpha,
  isDigit,
  isoformat,
  lower,
  lstrip,
  nfc,
  pyRepr,
  pyUnassigned,
  rsplit,
  rstrip,
  shlexQuote,
  sortedStrs,
  split,
  splitlines,
  strftime,
  strip,
  strptime,
  totalSeconds,
  upper,
  utf8Decode,
  utf8Encode,
} from "../../scripts/_pystr.ts";
import { errText, show } from "./golden.ts";

function attempt(f: () => string): string {
  try {
    return f();
  } catch (e) {
    return errText(e);
  }
}

/** UTF-8 with surrogatepass: a lone surrogate is encoded as the three bytes of its code point. */
function utf8Pass(s: string): Uint8Array {
  const out: number[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function flagsOf(ch: string): number {
  return (
    // str.isprintable, as repr() applies it: a printable character stays as it is (the backslash doubles)
    (pyRepr(ch).slice(1, -1) === ch || ch === "\\" ? 1 : 0) |
    (strip(ch) === "" ? 2 : 0) |
    (isAlpha(ch) ? 4 : 0) |
    (unicodeDigitValue(ch) !== undefined ? 8 : 0) |
    (isDigit(ch) ? 16 : 0) |
    (isAlnum(ch) ? 32 : 0) |
    (pyUnassigned(ch.codePointAt(0) ?? 0) ? 64 : 0)
  );
}

const CASE_FNS: Record<string, (s: string) => string> = { lower, upper, casefold };

export function checkPystr(rec: Record<string, unknown>): string[] {
  const t = String(rec["t"]);
  switch (t) {
    case "ucd": {
      const flags = Buffer.from(String(rec["flags"]), "base64");
      const bad: string[] = [];
      for (let cp = 0; cp < flags.length; cp++) {
        const got = flagsOf(String.fromCodePoint(cp));
        const want = flags[cp] ?? 0;
        if (got !== want) bad.push(`ucd U+${cp.toString(16).padStart(4, "0")}: flags got ${got} want ${want}`);
      }
      return bad;
    }
    case "casehash": {
      const block = Number(rec["block"]);
      const sha = rec["sha"] as Record<string, string>;
      const bad: string[] = [];
      for (const [name, f] of Object.entries(CASE_FNS)) {
        const parts: string[] = [];
        for (let cp = block * 4096; cp < (block + 1) * 4096; cp++) parts.push(f(String.fromCodePoint(cp)));
        const got = createHash("sha256").update(utf8Pass(parts.join("\0"))).digest("hex");
        if (got !== sha[name]) bad.push(`casehash block ${block} ${name}: differs`);
      }
      return bad;
    }
    case "case": {
      const ch = String.fromCodePoint(Number(rec["cp"]));
      const bad: string[] = [];
      for (const [name, f] of Object.entries(CASE_FNS)) {
        const got = f(ch);
        const want = String(rec[name]);
        if (got !== want) bad.push(`${name}(U+${Number(rec["cp"]).toString(16)}): got ${show(got)} want ${show(want)}`);
      }
      return bad;
    }
    case "str": {
      const s = String(rec["s"]);
      const sep = String(rec["sep"]);
      const chars = rec["chars"] === null ? null : String(rec["chars"]);
      const want = { ...(rec["out"] as Record<string, unknown>) };
      // What _pystr does not have, as no script uses it: a slice with a step, rsplit on whitespace, and isspace,
      // isprintable and isdecimal of a whole string (the `ucd` record holds all three for every code point).
      if (rec["step"] !== 1) delete want["slice"];
      delete want["rsplit1"];
      want["is"] = (want["is"] as boolean[]).slice(0, 3);
      const got: Record<string, unknown> = {
        repr: pyRepr(s),
        len: cpLen(s),
        split: split(s),
        split1: split(s, null, 1),
        splitsep: split(s, sep),
        splitsep1: split(s, sep, 1),
        rsplitsep1: rsplit(s, sep),
        strip: strip(s),
        lstrip: lstrip(s),
        rstrip: rstrip(s),
        stripc: strip(s, chars),
        rstripc: rstrip(s, chars),
        lines: splitlines(s),
        linesk: splitlines(s, true),
        lower: lower(s),
        upper: upper(s),
        casefold: casefold(s),
        slice: cpSlice(s, rec["a"] as number | null, rec["b"] as number | null),
        is: [isDigit(s), isAlnum(s), isAlpha(s)],
        shlex: shlexQuote(s),
        html: htmlEscape(s),
        nfc: nfc(s),
      };
      const bad: string[] = [];
      for (const key of Object.keys(want)) {
        if (!same(got[key], want[key])) {
          bad.push(`${key}(${show(s)}): got ${show(JSON.stringify(got[key]))} want ${show(JSON.stringify(want[key]))}`);
        }
      }
      return bad;
    }
    case "decode": {
      const bytes = Uint8Array.from(Buffer.from(String(rec["hex"]), "hex"));
      const bad: string[] = [];
      const checks: [string, () => string][] = [
        ["replace", () => utf8Decode(bytes, "replace")],
        ["strict", () => utf8Decode(bytes)],
        ["file", () => decodeTextFile(bytes)],
      ];
      for (const [key, f] of checks) {
        const got = attempt(f);
        if (got !== rec[key]) bad.push(`decode ${key} ${String(rec["hex"])}: got ${show(got)} want ${show(rec[key])}`);
      }
      return bad;
    }
    case "encode": {
      const s = String(rec["s"]);
      const got = attempt(() => Buffer.from(utf8Encode(s)).toString("hex"));
      return got === rec["out"] ? [] : [`encode ${show(s)}: got ${show(got)} want ${show(rec["out"])}`];
    }
    case "sort": {
      const got = sortedStrs(rec["xs"] as string[]);
      return same(got, rec["out"]) ? [] : [`sorted: got ${show(JSON.stringify(got))}`];
    }
    default:
      break;
  }
  let got: string;
  let what: string;
  const want = rec["out"] === null ? null : typeof rec["out"] === "string" ? rec["out"] : JSON.stringify(rec["out"]);
  switch (t) {
    case "value":
      what = `repr(${String(rec["json"])})`;
      got = pyRepr(loads(String(rec["json"])));
      break;
    case "strftime":
      if (want === null) return [];
      what = `strftime(${String(rec["us"])}, ${String(rec["fmt"])})`;
      got = strftime(fromEpochMicros(BigInt(String(rec["us"])), 0), String(rec["fmt"]));
      break;
    case "strptime":
      what = `strptime(${show(rec["s"])})`;
      got = attempt(() => isoformat(strptime(String(rec["s"]))));
      // a refused text is a ValueError; its words are evalup's own, and every caller drops them
      if (got.startsWith("ValueError: ") && want?.startsWith("ValueError: ")) return [];
      break;
    case "fromiso":
      what = `datetime.fromisoformat(${show(rec["s"])})`;
      got = attempt(() => isoformat(fromisoformat(String(rec["s"]))));
      break;
    case "dateiso":
      what = `date.fromisoformat(${show(rec["s"])})`;
      got = attempt(() => isoformat(dateFromisoformat(String(rec["s"]))));
      break;
    case "isoformat":
      what = `isoformat(${String(rec["us"])}, ${String(rec["off"])})`;
      got = isoformat(fromEpochMicros(BigInt(String(rec["us"])), rec["off"] as number | null));
      break;
    case "totalsec": {
      const [ua, oa] = rec["a"] as [string, number | null];
      const [ub, ob] = rec["b"] as [string, number | null];
      what = `total_seconds(${ua}@${String(oa)} - ${ub}@${String(ob)})`;
      got = floatRepr(totalSeconds(fromEpochMicros(BigInt(ua), oa), fromEpochMicros(BigInt(ub), ob)));
      break;
    }
    case "opcodes":
      what = `opcodes(${JSON.stringify(rec["a"])}, ${JSON.stringify(rec["b"])})`;
      got = JSON.stringify(new SequenceMatcher(rec["a"] as string[], rec["b"] as string[], false).getOpcodes());
      break;
    case "udiff":
      what = `unified_diff(${(rec["a"] as string[]).length} lines)`;
      got = JSON.stringify(unifiedDiffOf(rec));
      break;
    case "close":
      what = `get_close_matches(${show(rec["word"])}, ${JSON.stringify(rec["poss"])}, ${String(rec["n"])})`;
      // the best of them, which is what closeMatch gives, whatever n was
      got = show(closeMatch(String(rec["word"]), rec["poss"] as string[]));
      return got === show((rec["out"] as string[])[0] ?? null) ? [] : [`${what}: got ${got} want ${show(want)}`];
    default:
      return [`unknown record type ${t}`];
  }
  return got === want ? [] : [`${what}: got ${show(got)} want ${show(want)}`];
}

function unifiedDiffOf(rec: Record<string, unknown>): string[] {
  return unifiedDiff(rec["a"] as string[], rec["b"] as string[], "a/x", "b/x");
}

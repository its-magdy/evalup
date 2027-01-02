// The check of one gen_pynum.py record against scripts/_pynum.ts.
import {
  PyFloat,
  comb,
  decimalScaled,
  floatRepr,
  floorDiv,
  fmt,
  intStr,
  normalInvCdf,
  numStr,
  pyFloatFromStr,
  pyIntFromStr,
  pyPow,
  pyRound,
  pySum,
  toNumber,
  trueDiv,
} from "../../scripts/_pynum.ts";
import { errText, show } from "./golden.ts";

const view = new DataView(new ArrayBuffer(8));

/** The prefix of a platform-bound difference (a golden from another OS/CPU), not a mismatch. */
export const PLATFORM = "PLATFORM";

const HEX16 = /^[0-9a-f]{16}$/;

/** This host as gen_pynum.py names a platform: sys.platform + "-" + machine (x86_64 -> x64, aarch64 -> arm64). */
export const HOST = `${process.platform}-${process.arch}`;

export function fromBits(hex: string): number {
  view.setBigUint64(0, BigInt("0x" + hex));
  return view.getFloat64(0);
}

export function toBits(x: number): string {
  view.setFloat64(0, x);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
}

function attempt(f: () => string): string {
  try {
    return f();
  } catch (e) {
    return errText(e);
  }
}

/** An int as the porter holds it: a number when safe, else a bigint. */
function asInt(text: string): number | bigint {
  const b = BigInt(text);
  return b >= -(2n ** 53n) + 1n && b <= 2n ** 53n - 1n ? Number(b) : b;
}

/** A Python float as the porter holds it: a PyFloat when integral, else a number. */
function asFloat(x: number): number | PyFloat {
  return Number.isInteger(x) ? new PyFloat(x) : x;
}

function resultText(v: number | bigint): string {
  return typeof v === "bigint" ? v.toString() : intStr(v);
}

/** "q r", as the golden holds `a // b` and `a % b`, without the remainder; an error's text as it is. */
function quotient(out: string): string {
  return out.includes(":") ? out : (out.split(" ")[0] ?? "");
}

/** The specs fmt takes. The golden's others (fill, width, grouping, `e`, `x`, strings, bools) have no caller. */
const FMT_SPEC = /^\+?(\.\d+[f%]|(\.[1-9]\d*)?g)$/;

export function checkPynum(rec: Record<string, unknown>): string[] {
  const t = String(rec["t"]);
  let want = String(rec["out"]);
  let got: string;
  let what: string;
  switch (t) {
    case "repr": {
      const x = fromBits(String(rec["b"]));
      what = `repr(${toBits(x)})`;
      got = floatRepr(x);
      break;
    }
    case "round": {
      const x = fromBits(String(rec["b"]));
      const n = rec["n"] === null ? undefined : Number(rec["n"]);
      what = `round(${floatRepr(x)}, ${String(n)})`;
      got = attempt(() => {
        return n === undefined ? resultText(pyRound(asFloat(x))) : floatRepr(pyRound(asFloat(x), n));
      });
      break;
    }
    case "roundint": {
      const i = asInt(String(rec["i"]));
      const n = Number(rec["n"]);
      what = `round(${String(rec["i"])}, ${n})`;
      got = attempt(() => resultText(pyRound(typeof i === "bigint" ? i : BigInt(i), n)));
      break;
    }
    case "fmt": {
      const spec = String(rec["spec"]);
      if (!FMT_SPEC.test(spec) || !("b" in rec || "i" in rec)) return [];
      const value = "b" in rec ? asFloat(fromBits(String(rec["b"]))) : asInt(String(rec["i"]));
      what = `format(${show(value instanceof PyFloat ? numStr(value) : String(value))}, ${show(spec)})`;
      got = attempt(() => fmt(value, spec));
      break;
    }
    case "truediv": {
      const a = String(rec["a"]);
      const b = String(rec["b"]);
      what = `${a} / ${b}`;
      got = attempt(() => floatRepr(trueDiv(asInt(a), asInt(b))));
      break;
    }
    case "floordiv": {
      const a = asInt(String(rec["a"]));
      const b = asInt(String(rec["b"]));
      what = `${String(a)} // ${String(b)}`;
      got = attempt(() => {
        if (typeof a === "bigint" || typeof b === "bigint") {
          const x = BigInt(a);
          const y = BigInt(b);
          return floorDiv(x, y).toString();
        }
        return numStr(floorDiv(a, b));
      });
      want = quotient(want);
      break;
    }
    case "ffloordiv": {
      const a = asFloat(fromBits(String(rec["a"])));
      const b = asFloat(fromBits(String(rec["b"])));
      what = `${numStr(a)} // ${numStr(b)}`;
      got = attempt(() => floatRepr(floorDiv(a, b)));
      want = quotient(want);
      break;
    }
    case "comb": {
      what = `comb(${String(rec["n"])}, ${String(rec["k"])})`;
      got = attempt(() => comb(Number(rec["n"]), Number(rec["k"])).toString());
      break;
    }
    case "median": // no script takes one
      return [];
    case "invcdf": {
      const p = fromBits(String(rec["b"]));
      what = `inv_cdf(${floatRepr(p)})`;
      got = attempt(() => toBits(toNumber(normalInvCdf(p))));
      break;
    }
    case "pow": {
      const p = fromBits(String(rec["b"]));
      const i = Number(rec["i"]);
      what = `${floatRepr(p)} ** ${i}`;
      got = attempt(() => toBits(toNumber(pyPow(p, i))));
      break;
    }
    case "sum": {
      const xs = (rec["xs"] as string[]).map(fromBits);
      what = `sum(${xs.map(floatRepr).join(", ")})`;
      got = toBits(toNumber(pySum(xs)));
      break;
    }
    case "intstr": {
      const s = String(rec["s"]);
      what = `int(${show(s)})`;
      got = attempt(() => numStr(pyIntFromStr(s)));
      break;
    }
    case "floatstr": {
      const s = String(rec["s"]);
      what = `float(${show(s)})`;
      got = attempt(() => floatRepr(pyFloatFromStr(s)));
      break;
    }
    case "decimal": {
      const s = String(rec["s"]);
      what = `Decimal(${show(s)})`;
      const r = decimalScaled(s, 6);
      if (r.kind !== "ok") got = r.kind;
      else {
        const digits = r.value.toString();
        got = digits.length > 4000 ? `${digits.length} digits` : digits;
      }
      break;
    }
    default:
      return [`unknown record type ${t}`];
  }
  if (got === want) return [];
  // pow and inv_cdf answer with the platform's C library (and, for inv_cdf, its compiler's FMA choice). A golden
  // written on another platform is held to a few ulps there, reported apart; on its own platform, exactly.
  const plat = typeof rec["plat"] === "string" ? rec["plat"] : null;
  if (plat !== null && plat !== HOST && HEX16.test(want) && HEX16.test(got)) {
    const d = BigInt("0x" + got) - BigInt("0x" + want);
    // The golden's inv_cdf is arm64's, fused; elsewhere normalInvCdf rounds twice, as CPython does there. Measured on
    // all 2500 records: at most 6 ulps apart.
    if (t === "invcdf" && rec["fused"] === true && process.arch !== "arm64") {
      return d >= -8n && d <= 8n ? [] : [`${what}: got ${got} want ${want} (fused), more than 8 ulps apart`];
    }
    if (d >= -4n && d <= 4n) return [`${PLATFORM} ${what}: got ${got} want ${want} (golden from ${plat})`];
  }
  return [`${what}: got ${show(got)} want ${show(want)}`];
}

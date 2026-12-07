// The check of one gen_pynum.py record against scripts/_pynum.ts.
import {
  PyFloat,
  comb,
  decimalScaled,
  floatRepr,
  floorDiv,
  fmt,
  intStr,
  median,
  normalInvCdf,
  numStr,
  pyFloatFromStr,
  pyIntFromStr,
  pyMod,
  pyPow,
  pyRound,
  pySum,
  toNumber,
  trueDiv,
} from "../../scripts/_pynum.ts";
import { errText, show } from "./golden.ts";

const view = new DataView(new ArrayBuffer(8));

/** The prefix of a difference that is a proposed divergence, not a mismatch. */
export const DIVERGENCE = "DIVERGENCE(libm pow, 1 ulp)";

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

export function checkPynum(rec: Record<string, unknown>): string[] {
  const t = String(rec["t"]);
  const want = String(rec["out"]);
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
      let value: number | bigint | PyFloat | boolean | string;
      if ("b" in rec) value = asFloat(fromBits(String(rec["b"])));
      else if ("i" in rec) value = asInt(String(rec["i"]));
      else if ("bool" in rec) value = rec["bool"] === true;
      else value = String(rec["s"]);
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
          return `${floorDiv(x, y).toString()} ${pyMod(x, y).toString()}`;
        }
        return `${numStr(floorDiv(a, b))} ${numStr(pyMod(a, b))}`;
      });
      break;
    }
    case "ffloordiv": {
      const a = asFloat(fromBits(String(rec["a"])));
      const b = asFloat(fromBits(String(rec["b"])));
      what = `${numStr(a)} // ${numStr(b)}`;
      got = attempt(() => `${floatRepr(floorDiv(a, b))} ${floatRepr(pyMod(a, b))}`);
      break;
    }
    case "comb": {
      what = `comb(${String(rec["n"])}, ${String(rec["k"])})`;
      got = attempt(() => comb(Number(rec["n"]), Number(rec["k"])).toString());
      break;
    }
    case "median": {
      const xs = (rec["xs"] as number[]).map(Number);
      what = `median(${xs.join(",")})`;
      const m = median(xs);
      got = numStr(m);
      break;
    }
    case "invcdf": {
      const p = fromBits(String(rec["b"]));
      what = `inv_cdf(${floatRepr(p)})`;
      got = attempt(() => toBits(toNumber(normalInvCdf(p, 0, 1, rec["fused"] === true))));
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
  // float ** int: CPython calls the C library's pow(), which is not correctly rounded in every case (macOS's is
  // one unit in the last place off in about 1 case in 1,000 here); pyPow is correctly rounded. A one-ulp
  // difference there is the proposed divergence, reported apart; anything else is a mismatch.
  if (t === "pow" && /^[0-9a-f]{16}$/.test(want) && /^[0-9a-f]{16}$/.test(got)) {
    const d = BigInt("0x" + got) - BigInt("0x" + want);
    if (d === 1n || d === -1n) return [`${DIVERGENCE} ${what}: got ${got} want ${want}`];
  }
  return [`${what}: got ${show(got)} want ${show(want)}`];
}

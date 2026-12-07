// The check of one gen_pyjson.py record against scripts/_pyjson.ts. Used by tests-ts/pyjson.test.ts on the
// committed golden, and by tests-ts/golden-gen/check.ts on a large local fuzz file.
import { type DumpsOptions, PyValueError, dumps, loads, rawDecode } from "../../scripts/_pyjson.ts";
import { errText, show } from "./golden.ts";

// gen_pyjson.py's OPTS, in order.
export const OPTS: DumpsOptions[] = [
  {},
  { indent: 2 },
  { ensureAscii: false },
  { indent: 2, ensureAscii: false },
  { sortKeys: true },
  { indent: 2, sortKeys: true },
  { sortKeys: true, ensureAscii: false },
  { indent: 2, sortKeys: true, ensureAscii: false },
  { sortKeys: true, separators: [",", ":"], ensureAscii: false },
  { allowNan: false },
  { indent: 2, ensureAscii: false, allowNan: false },
];

function attempt(f: () => string): string {
  try {
    return f();
  } catch (e) {
    return errText(e);
  }
}

function expected(x: unknown): string {
  if (typeof x === "string") return x;
  return String((x as { error: unknown }).error);
}

function unitIndex(s: string, cp: number): number {
  let unit = 0;
  for (let i = 0; i < cp && unit < s.length; i++) {
    const c = s.charCodeAt(unit);
    unit += c >= 0xd800 && c <= 0xdbff && unit + 1 < s.length && (s.charCodeAt(unit + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  }
  return unit;
}

function cpIndex(s: string, unit: number): number {
  return Array.from(s.slice(0, unit)).length;
}

const reject = (name: string): never => {
  throw new PyValueError(`${name} is not JSON`);
};

export function checkPyjson(rec: Record<string, unknown>): string[] {
  const bad: string[] = [];
  switch (rec["t"]) {
    case "dumps": {
      const src = String(rec["src"]);
      const outs = rec["outs"] as unknown[];
      const value = loads(src);
      OPTS.forEach((opts, i) => {
        const want = expected(outs[i]);
        const got = attempt(() => dumps(value, opts));
        if (got !== want) bad.push(`dumps opts#${i} of ${show(src)}: got ${show(got)} want ${show(want)}`);
        if (typeof outs[i] === "string") {
          const again = attempt(() => dumps(loads(want), opts));
          if (again !== want) bad.push(`round trip opts#${i}: got ${show(again)} want ${show(want)}`);
        }
      });
      break;
    }
    case "loads": {
      const text = String(rec["text"]);
      const want = "out" in rec ? String(rec["out"]) : String(rec["error"]);
      const got = attempt(() => dumps(loads(text)));
      if (got !== want) bad.push(`loads ${show(text)}: got ${show(got)} want ${show(want)}`);
      break;
    }
    case "raw": {
      const text = String(rec["text"]);
      const idx = Number(rec["idx"]);
      const want = "out" in rec ? `${String(rec["out"])} @${String(rec["end"])}` : String(rec["error"]);
      const got = attempt(() => {
        const [obj, end] = rawDecode(text, unitIndex(text, idx), { parseConstant: reject });
        return `${dumps(obj)} @${cpIndex(text, end)}`;
      });
      if (got !== want) bad.push(`raw_decode ${show(text)} at ${idx}: got ${show(got)} want ${show(want)}`);
      break;
    }
    default:
      bad.push(`unknown record type ${String(rec["t"])}`);
  }
  return bad;
}

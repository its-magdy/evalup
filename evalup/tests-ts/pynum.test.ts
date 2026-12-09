// scripts/_pynum.ts against CPython 3.11: the committed golden (zero differences; pow and inv_cdf exactly when run
// on the platform that wrote it), then targeted cases. Expected values were printed by CPython 3.11.11 on macOS arm64.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  PyFloat,
  asFloat,
  comb,
  decimalScaled,
  float,
  floatRepr,
  floorDiv,
  fma,
  fmt,
  intToFloat,
  median,
  normalInvCdf,
  numStr,
  pyFloatFromStr,
  pyIntFromStr,
  pyMod,
  libmSource,
  powCorrectlyRounded,
  pyPow,
  pyRound,
  roundF,
  pySum,
  toNumber,
  trueDiv,
  unicodeDigitValue,
} from "../scripts/_pynum.ts";
import { dumps } from "../scripts/_pyjson.ts";
import { PyDateTime, totalSeconds } from "../scripts/_pystr.ts";
import { HOST, PLATFORM, checkPynum } from "./golden-gen/check_pynum.ts";
import { collect, readGolden } from "./golden-gen/golden.ts";

const GOLDEN = join(import.meta.dir, "golden", "pynum.jsonl.gz");

function fromHex(hex: string): number {
  const v = new DataView(new ArrayBuffer(8));
  v.setBigUint64(0, BigInt("0x" + hex));
  return v.getFloat64(0);
}

describe("golden", () => {
  const { header, records } = readGolden(GOLDEN);
  const all = collect(records, checkPynum);

  test("was written by CPython 3.11", () => {
    expect(header.implementation).toBe("CPython");
    expect(header.python.startsWith("3.11.")).toBe(true);
    expect(records.length).toBeGreaterThan(20000);
  });

  test("every record matches CPython", () => {
    const bad = all.filter((line) => !line.startsWith(PLATFORM));
    expect(bad.slice(0, 20)).toEqual([]);
    expect(bad.length).toBe(0);
  });

  test("pow and inv_cdf match exactly on the golden's own platform, within 4 ulps elsewhere", () => {
    const bound = all.filter((line) => line.startsWith(PLATFORM));
    const own = records.some((r) => r["plat"] === HOST);
    if (own) expect(bound).toEqual([]);
    else expect(bound.length).toBeLessThan(records.length / 50);
  });
});

describe("float results stay floats (review H1)", () => {
  test("each float-producing helper dumps as CPython's float does", () => {
    // CPython 3.11.11: json.dumps([4/2, round(3/3, 4), (a-b).total_seconds() of 5 s, median([1,3]), median([1,2,3]),
    //   round(-1.5, -400), round(1.5e300, -300), sum([1,2]), sum([1,2.0]), sum([]), 7.0//2, 0.5**1, round(2, 3),
    //   round(2.0, 3)])
    const a = new PyDateTime(2026, 1, 1, 0, 0, 5, 0, 0);
    const b = new PyDateTime(2026, 1, 1, 0, 0, 0, 0, 0);
    const got = [
      trueDiv(4, 2),
      pyRound(trueDiv(3, 3), 4),
      totalSeconds(a, b),
      median([1, 3]),
      median([1, 2, 3]),
      pyRound(-1.5, -400),
      pyRound(float(1.5e300), -300), // 1.5e300 as a bare JS number is integral, so an int: say float
      pySum([1, 2]),
      pySum([1, float(2)]),
      pySum([]),
      floorDiv(float(7), 2),
      pyPow(0.5, 1),
      pyRound(2, 3),
      roundF(2, 3),
    ];
    expect(dumps(got)).toBe("[2.0, 1.0, 5.0, 2.0, 2, -0.0, 2e+300, 3, 3.0, 0, 3.0, 0.5, 2, 2.0]");
  });

  test("a PyFloat coerces to its value and prints as Python's str", () => {
    const x = new PyFloat(1);
    expect(String(x)).toBe("1.0");
    expect(+x).toBe(1);
    expect(toNumber(asFloat(-0))).toBe(-0);
    expect(asFloat(-0)).toBeInstanceOf(PyFloat);
    expect(asFloat(0.5)).toBe(0.5);
  });
});

describe("round", () => {
  test("half to even on the exact binary value", () => {
    expect(floatRepr(Number(pyRound(0.125, 2)))).toBe("0.12");
    expect(floatRepr(Number(pyRound(2.675, 2)))).toBe("2.67");
    expect([2.5, 0.5, -0.5, 1.5].map((x) => pyRound(x))).toEqual([2, 0, 0, 2]);
    expect(Object.is(pyRound(-0.5), 0)).toBe(true);
    expect(floatRepr(Number(pyRound(-0.4, 0)))).toBe("-0.0");
    expect(floatRepr(Number(pyRound(1234.5, -1)))).toBe("1230.0");
    expect(pyRound(25n, -1)).toBe(20n);
    expect(numStr(float(Number(pyRound(0.96, 1))))).toBe("1.0");
  });

  test("non-finite input", () => {
    expect(() => pyRound(NaN)).toThrow("cannot convert float NaN to integer");
    expect(() => pyRound(Infinity)).toThrow("cannot convert float infinity to integer");
    expect(pyRound(Infinity, 2)).toBe(Infinity);
  });
});

describe("fmt", () => {
  test("the specs the scripts use", () => {
    const r = 0.73;
    expect(
      [fmt(r, ".0%"), fmt(r, ".1%"), fmt(-0.0123, "+.1%"), fmt(2 / 3, ".2f"), fmt(0.12345, ".4f")].join(" "),
    ).toBe("73% 73.0% -1.2% 0.67 0.1235");
    expect([fmt(float(2), "g"), fmt(1e-5, "g"), fmt(0.000123456789, ".6g"), fmt(123, "016x")].join(" ")).toBe(
      "2 1e-05 0.000123457 000000000000007b",
    );
    expect(fmt("ab", "<16") + "|").toBe("ab              |");
  });

  test("an int is an int, a PyFloat a float", () => {
    expect(fmt(5, "")).toBe("5");
    expect(fmt(float(5), "")).toBe("5.0");
    expect(fmt(true, "")).toBe("True");
    expect(fmt(true, ">5")).toBe("    1");
    expect(() => fmt(1.5, "d")).toThrow("Unknown format code 'd' for object of type 'float'");
  });
});

describe("numbers", () => {
  test("repr of floats", () => {
    expect([1e16, 1e-5, 0.1, -0, 5e-324, 1e22].map(floatRepr)).toEqual([
      "1e+16", "1e-05", "0.1", "-0.0", "5e-324", "1e+22",
    ]);
    expect(numStr(new PyFloat(3))).toBe("3.0");
    expect(numStr(3)).toBe("3");
    expect(numStr(2n ** 64n)).toBe("18446744073709551616");
    expect(toNumber(new PyFloat(2))).toBe(2);
  });

  test("comb and int true division are exact, then correctly rounded", () => {
    expect(floatRepr(trueDiv(comb(60, 30), comb(70, 35)))).toBe("0.00105418045652724");
    expect(floatRepr(trueDiv(10n ** 30n, 3n))).toBe("3.333333333333333e+29");
    expect(() => trueDiv(1, 0)).toThrow("division by zero");
    expect(() => intToFloat(10n ** 400n)).toThrow("int too large to convert to float");
    expect(comb(5, 7)).toBe(0n);
    expect(() => comb(-1, 2)).toThrow("n must be a non-negative integer");
  });

  test("// and % follow Python's signs; a PyFloat makes it float division", () => {
    expect([floorDiv(-7, 2), pyMod(-7, 2)]).toEqual([-4, 1]);
    expect(floatRepr(floorDiv(float(-7), 2))).toBe("-4.0");
    expect(floatRepr(pyMod(7.5, -2))).toBe("-0.5");
    expect(floorDiv(-7n, 2n)).toBe(-4n);
    expect(() => floorDiv(1, 0)).toThrow("integer division or modulo by zero");
    expect(() => pyMod(1.5, 0)).toThrow("float modulo");
  });

  test("sum is left to right, as Python 3.11 adds", () => {
    expect(floatRepr(pySum(Array.from({ length: 10 }, () => 0.1)))).toBe("0.9999999999999999");
  });

  test("float ** int is the C library's pow, as CPython's; JavaScript's ** is not", () => {
    expect(libmSource()).not.toBe("fallback");
    // CPython 3.11.11 on macOS arm64 (libm, not correctly rounded here): 0x3a69e00193a4d1a3.
    if (process.platform === "darwin") {
      expect(floatRepr(pyPow(0.7765211146585814, 242))).toBe(floatRepr(fromHex("3a69e00193a4d1a3")));
    }
    expect(floatRepr(powCorrectlyRounded(0.7765211146585814, 242))).toBe(floatRepr(fromHex("3a69e00193a4d1a4")));
    // 0.8133860354370558 ** 329 from CPython (macOS libm); JavaScript's ** gives 0x39cf2afcae1c45f9.
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, toNumber(pyPow(0.8133860354370558, 329)));
    expect(view.getBigUint64(0).toString(16)).toBe("39cf2afcae1c458e");
    expect(toNumber(pyPow(0.5, 1074))).toBe(5e-324);
    expect(() => pyPow(1e300, 2)).toThrow("(34, 'Result too large')");
  });

  test("NormalDist.inv_cdf as CPython's C computes it, fused on arm64", () => {
    expect(floatRepr(normalInvCdf(0.95, 0, 1, true))).toBe("1.6448536269514715");
    expect(floatRepr(normalInvCdf(0.8, 0, 1, true))).toBe("0.8416212335729144");
    expect(Math.abs(toNumber(normalInvCdf(0.95, 0, 1, false)) - 1.6448536269514715)).toBeLessThan(1e-15);
    expect(() => normalInvCdf(1)).toThrow("p must be in the range 0.0 < p < 1.0");
  });

  test("fma rounds once", () => {
    const a = 1 + 2 ** -30;
    expect(fma(a, a, -1)).toBe(2 ** -29 + 2 ** -60);
    expect(a * a - 1).toBe(2 ** -29);
  });
});

describe("int(str) and float(str) (review H2, M4)", () => {
  test("CPython 3.11.11's answers", () => {
    const cases: [string, string, string][] = [
      ["²", "ValueError: invalid literal for int() with base 10: '²'", "ValueError: could not convert string to float: '²'"],
      [" 1_5　", "15", "15.0"],
      ["١٢", "12", "12.0"],
      [
        "\u{11F51}",
        "ValueError: invalid literal for int() with base 10: '\\U00011f51'",
        "ValueError: could not convert string to float: '\\U00011f51'",
      ],
      ["\x1c5", "ValueError: invalid literal for int() with base 10: '\\x1c5'", "ValueError: could not convert string to float: '\\x1c5'"],
      ["1__0", "ValueError: invalid literal for int() with base 10: '1__0'", "ValueError: could not convert string to float: '1__0'"],
      ["-inF", "ValueError: invalid literal for int() with base 10: '-inF'", "-inf"],
    ];
    const run = (f: () => string): string => {
      try {
        return f();
      } catch (e) {
        return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      }
    };
    for (const [s, wantInt, wantFloat] of cases) {
      expect(run(() => numStr(pyIntFromStr(s)))).toBe(wantInt);
      expect(run(() => floatRepr(pyFloatFromStr(s)))).toBe(wantFloat);
    }
  });

  test("a digit Unicode added after 14.0 is not a digit to CPython 3.11", () => {
    expect(unicodeDigitValue("\u{11F51}")).toBe(undefined);
    expect(unicodeDigitValue("٣")).toBe(3);
    for (const ch of ["\u{11F51}", "\u{1E4F3}", "\u{116D1}"]) expect(decimalScaled(ch, 6)).toEqual({ kind: "invalid" });
  });
});

describe("decimalScaled (score_cost's price check)", () => {
  test("Decimal(str) * 10**6, then integral", () => {
    expect(decimalScaled("3e-6", 6)).toEqual({ kind: "ok", value: 3n });
    expect(decimalScaled("0.0000025", 6)).toEqual({ kind: "fractional" });
    expect(decimalScaled(" 1_0.5 ", 6)).toEqual({ kind: "ok", value: 10500000n });
    expect(decimalScaled("١٢", 6)).toEqual({ kind: "ok", value: 12000000n });
    expect(decimalScaled("1,5", 6)).toEqual({ kind: "invalid" });
    expect(decimalScaled("-1e-7", 6)).toEqual({ kind: "negative" });
    expect(decimalScaled("NaN", 6)).toEqual({ kind: "nan" });
    expect(decimalScaled("inf", 6)).toEqual({ kind: "infinite" });
    expect(decimalScaled("1000000000000000000000000000.0000001", 6)).toEqual({
      kind: "ok",
      value: 10n ** 33n,
    });
  });

  test("an exponent outside the maxcontext is invalid, and a subnormal product rounds to Etiny (CPython 3.11)", () => {
    const cases: [string, string][] = [
      ["1e-1000033", "ok"],
      ["5e-1000033", "ok"],
      ["1e-9999999", "ok"],
      ["1e-1000032", "fractional"],
      ["1e-1000027", "fractional"],
      ["1e1000000000000000000", "invalid"],
      ["1e-1999999999999999998", "invalid"],
      ["0e-1999999999999999998", "invalid"],
      ["-0e-1999999999999999998", "invalid"],
      ["1e99999999999999999999", "invalid"],
      ["1e9007199254740993", "overflow"],
      ["1e999994", "overflow"],
      ["9.99999999999999999999999999999e999993", "overflow"],
    ];
    for (const [text, kind] of cases) expect([text, decimalScaled(text, 6).kind]).toEqual([text, kind]);
    expect(decimalScaled("1e-1000033", 6)).toEqual({ kind: "ok", value: 0n });
    expect(decimalScaled("1e999993", 6)).toEqual({ kind: "ok", value: 10n ** 999999n });
  });
});

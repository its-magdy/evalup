"""Goldens for scripts/_pynum.ts from CPython 3.11.

A float travels as "b", its 16 hex digits of IEEE bits (struct ">d"), an int
as a decimal string. Each record has "t" (the operation), its inputs, and
"out": the result as text (repr/str, or bits for "invcdf", "pow", "sum"), or
"TypeName: message" when CPython raised. See _genlib.py for the format.
"""

import decimal
import math
import platform
import statistics
import struct
import sys

from _genlib import (
    SPECIAL_FLOATS,
    canon,
    cli,
    rand_float,
    rand_int,
    rand_str,
    rng,
    write,
)

# clang contracts a * b + c into one FMA in CPython's C on arm64; x86-64
# builds do not (see normalInvCdf in scripts/_pynum.ts).
FUSED = platform.machine() in ("arm64", "aarch64")
# pow() and log() come from the C library: these records are bound to this
# platform, named as Bun names it (process.platform-process.arch).
PLAT = sys.platform + "-" + {"x86_64": "x64", "aarch64": "arm64", "AMD64": "x64"}.get(
    platform.machine(), platform.machine())


def bits(x):
    return struct.pack(">d", x).hex()


def err(exc):
    return f"{type(exc).__name__}: {exc}"


def attempt(f, *args):
    try:
        return f(*args)
    except (ValueError, TypeError, OverflowError, ZeroDivisionError,
            ArithmeticError, statistics.StatisticsError) as exc:
        return err(exc)


TIES = [0.125, 0.375, 2.675, 0.5, 1.5, 2.5, -0.5, -2.5, 0.045, 1.005, 0.0125,
        1.25, 1.35, 2.5e-5, 0.285, 1.0000005, 5e-6, 0.15, 0.25, 1234.5]


def round_float(r):
    k = r.random()
    if k < 0.3:
        x = r.choice(TIES) * r.choice([1, -1, 10, 100, 0.1])
    elif k < 0.5:
        x = r.randint(-10 ** 7, 10 ** 7) / 10 ** r.randint(0, 9)
    elif k < 0.65:
        x = r.randint(0, 2 ** 20) / 2 ** r.randint(0, 24)
    else:
        x = rand_float(r)
    return x


FLOAT_SPECS = [
    ".0%", ".1%", "+.1%", ".2f", ".3f", ".4f", "g", ".6g", "e", ".3e", "f",
    ".0f", "+.2f", " .2f", "10.3f", "<10.2f", "^10.1f", "010.3f", ">12g",
    ".1g", ".2g", ".10g", ".17g", "#g", "#.3g", "%", ".2%", ",.2f", ",", "G",
    "E", "F", "z.1f", ".0e", "+g", ",g", "_.2f", "", ">10", ".15g", "d", "x",
    "*<12.3f", "=+10.2f", ".0g", "#.0f", "#.0e",
]
INT_SPECS = [
    "016x", "d", "x", "X", "#x", "o", "b", "#b", ">5", "<5", "^5", "05",
    "+d", ",", "_", "_x", ",d", ".2f", "g", ".0%", "e", "10,d", "=+8", "",
    "s", " d", "#o", ".1%",
]
STR_SPECS = ["<16", ">16", "^16", "16", ".3", "<16.2", "*^9", "", "s", "d"]


def fmt_cases(r):
    out = []
    for _ in range(4):
        x = rand_float(r) if r.random() < 0.7 else round_float(r)
        spec = r.choice(FLOAT_SPECS)
        out.append({"t": "fmt", "b": bits(x), "spec": spec,
                    "out": attempt(format, x, spec)})
    for _ in range(2):
        i = rand_int(r) if r.random() < 0.5 else r.randint(-5000, 5000)
        spec = r.choice(INT_SPECS)
        out.append({"t": "fmt", "i": str(i), "spec": spec,
                    "out": attempt(format, i, spec)})
    s = canon(rand_str(r, 20))
    spec = r.choice(STR_SPECS)
    out.append({"t": "fmt", "s": s, "spec": spec,
                "out": attempt(format, s, spec)})
    v = r.choice([True, False])
    spec = r.choice(["", "d", ">5", "x", ".1f"])
    out.append({"t": "fmt", "bool": v, "spec": spec,
                "out": attempt(format, v, spec)})
    return out


def big(r):
    k = r.random()
    if k < 0.3:
        return r.randint(-(2 ** 53), 2 ** 53)
    if k < 0.6:
        return r.randint(-(2 ** 200), 2 ** 200)
    if k < 0.8:
        return r.choice([1, -1]) * r.getrandbits(r.randint(1, 1200))
    return math.comb(r.randint(0, 400), r.randint(0, 200))


def decimal_text(r):
    k = r.random()
    if k < 0.3:
        return r.choice([
            "1_000", "1__0", "_1", "1_", " 2.5 ", " 2.5", "١٢",
            "1e-6", "-0", "+.5", "5.", "inf", "-Infinity", "nan", "sNaN",
            "NaN12", "1,5", "0x10", "１.５", "1e1_0", "1.2_3", "1E+3",
            " 2", "1 2", "\u0085 3", "\x1c3", "1 ", "1._5", "e5",
            ".", "", " ", "-", "+-1", "1e", "1e+", "0.0000025", "2.5e-6",
            "0.000001", "0.0000001", "1000000000000000000000000000.0000001",
            "1e999999", "1e999994", "1e999993", "-1e-7", "0e99999999999",
            "1." + "0" * 100, "3.000000", "12345678901234567890.123456",
            "Infinity", "-inf", "INF", "NAN", "-0.0", "00012.5", "1e-1000000",
            "\U0001D7D9", "๒.5", "1́",
            "\U00011F51", "\U0001E4F3", "\U000116D1", "1\U00011F51",
        ])
    digits = "".join(r.choice("0123456789") for _ in range(r.randint(0, 35)))
    frac = "".join(r.choice("0123456789") for _ in range(r.randint(0, 12)))
    text = r.choice(["", "-", "+"]) + digits
    if r.random() < 0.6:
        text += "." + frac
    if r.random() < 0.3:
        text += r.choice(["e", "E"]) + r.choice(["", "-", "+"]) + str(
            r.randint(0, 40))
    return text


NUM_PIECES = [
    "0", "1", "7", "12", "007", "9" * 20, "١", "٢٣", "１",
    "\U0001D7D9", "\U00011F51", "\U0001E4F3", "\U000116D1", "²", "①",
    " ", "\t", "\n", "\x0b", "\x0c", "\r", "\x1c", "\x85", "\xa0", "　",
    " ", "_", "__", "+", "-", ".", "e", "E", "e-", "e+5", "inf",
    "Infinity", "nan", "NaN", "iNF", "x", "\0", "€", "0x1", "1_000",
    ".5", "5.", "1e5", "é",
]


def num_text(r):
    return canon("".join(r.choice(NUM_PIECES) for _ in range(r.randint(0, 5))))


def decimal_case(text):
    try:
        value = decimal.Decimal(text)
    except decimal.InvalidOperation:
        return "invalid"
    if value.is_nan():
        return "nan"
    if value < 0:
        return "negative"
    try:
        scaled = value * 10 ** 6
    except decimal.Overflow:
        return "overflow"
    if scaled.is_infinite():
        return "infinite"
    if scaled != scaled.to_integral_value():
        return "fractional"
    if scaled != 0 and scaled.adjusted() >= 4000:   # past the digit limit
        return f"{scaled.adjusted() + 1} digits"
    return str(int(scaled))


def records(seed, count):
    r = rng(seed, "repr")
    for x in SPECIAL_FLOATS + [-x for x in SPECIAL_FLOATS]:
        yield {"t": "repr", "b": bits(x), "out": repr(x)}
    for _ in range(count):
        x = rand_float(r)
        yield {"t": "repr", "b": bits(x), "out": repr(x)}
    r = rng(seed, "round")
    for _ in range(count):
        x = round_float(r)
        n = r.choice([None, 0, 1, 2, 3, 4, 5, 6, 9, -1, -2, 15, 17, 20, 300,
                      330, -305, -310])
        yield {"t": "round", "b": bits(x), "n": n,
               "out": attempt(
                   lambda x, n: str(round(x) if n is None else round(x, n)),
                   x, n)}
    for _ in range(count // 10):
        i = rand_int(r)
        n = r.randint(-30, 3)
        yield {"t": "roundint", "i": str(i), "n": n, "out": str(round(i, n))}
    r = rng(seed, "fmt")
    for _ in range(count // 2):
        yield from fmt_cases(r)
    r = rng(seed, "div")
    for _ in range(count // 2):
        a, b = big(r), big(r)
        if r.random() < 0.05:
            b = 0
        yield {"t": "truediv", "a": str(a), "b": str(b),
               "out": attempt(lambda a, b: repr(a / b), a, b)}
        a, b = r.randint(-100, 100), r.choice([r.randint(-9, 9), big(r)])
        yield {"t": "floordiv", "a": str(a), "b": str(b),
               "out": attempt(lambda a, b: f"{a // b} {a % b}", a, b)}
        x, y = rand_float(r, nonfinite=False), rand_float(r, nonfinite=False)
        if r.random() < 0.3:
            y = float(r.randint(-5, 5))
        yield {"t": "ffloordiv", "a": bits(x), "b": bits(y),
               "out": attempt(lambda x, y: f"{x // y!r} {x % y!r}", x, y)}
    r = rng(seed, "comb")
    for _ in range(count // 5):
        n, k = r.randint(-2, 300), r.randint(-2, 310)
        yield {"t": "comb", "n": n, "k": k,
               "out": attempt(lambda n, k: str(math.comb(n, k)), n, k)}
    r = rng(seed, "median")
    for _ in range(count // 5):
        xs = [r.randint(-10 ** 6, 10 ** 6) for _ in range(r.randint(1, 12))]
        yield {"t": "median", "xs": xs, "out": repr(statistics.median(xs))}
    r = rng(seed, "invcdf")
    nd = statistics.NormalDist()
    for _ in range(count):
        k = r.random()
        if k < 0.3:
            p = r.random()
        elif k < 0.5:
            p = 1 - r.choice([0.05, 0.01, 0.1, 0.2, 0.025, 0.001, 0.8, 0.9]) \
                * r.random() ** 3
        elif k < 0.7:
            p = 10 ** -r.uniform(0, 300)
        elif k < 0.8:
            p = r.choice([0.95, 0.8, 0.5, 0.975, 0.99, 0.999, 0.9, 0.0, 1.0,
                          -0.1, 0.075, 0.925, 0.425 + 0.5, 0.5 - 0.425])
        else:
            p = r.uniform(0.07, 0.93)
        yield {"t": "invcdf", "b": bits(p), "fused": FUSED, "plat": PLAT,
               "out": attempt(lambda p: bits(nd.inv_cdf(p)), p)}
    r = rng(seed, "pow")
    for _ in range(count):
        p = r.random() if r.random() < 0.7 else rand_float(r, nonfinite=False)
        i = r.randint(0, 400)
        yield {"t": "pow", "b": bits(p), "i": i, "plat": PLAT,
               "out": attempt(lambda p, i: bits(p ** i), p, i)}
    r = rng(seed, "sum")
    for _ in range(count // 5):
        xs = [rand_float(r, nonfinite=False) if r.random() < 0.3 else
              r.choice([0.1, 0.2, 0.3, 1e16, -1e16, 1.0, 1e-16])
              for _ in range(r.randint(0, 30))]
        yield {"t": "sum", "xs": [bits(x) for x in xs], "out": bits(sum(xs))}
    r = rng(seed, "decimal")
    for _ in range(count // 5):
        text = canon(decimal_text(r))
        yield {"t": "decimal", "s": text, "out": decimal_case(text)}
    r = rng(seed, "numstr")
    hand = ["", " ", "1" * 4301, "1" * 4301 + "x", "-" + "1" * 4300, "1" * 4300,
            "_1", "1_", "1__0", "+_1", "1_0", " 1 ", "\u00b2", "\x1c5",
            "\u30005\u3000", "1\0", "1.5\0", " \u3000", "abc", "abc\u20ac",
            "1e5_0", "1_e5", "1._5", "1_.5", "-nan", "+inf", "infinityx",
            "x" * 300]
    for text in hand + [num_text(r) for _ in range(count)]:
        text = canon(text)
        yield {"t": "intstr", "s": text,
               "out": attempt(lambda x: repr(int(x)), text)}
        yield {"t": "floatstr", "s": text,
               "out": attempt(lambda x: repr(float(x)), text)}


def main():
    a = cli("pynum", 2500)
    n = write(a.out, "gen_pynum.py", a.seed, records(a.seed, a.count))
    print(f"{a.out}: {n} records")


if __name__ == "__main__":
    main()

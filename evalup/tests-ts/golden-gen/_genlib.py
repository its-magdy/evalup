"""Shared pieces of the stage-0b golden generators (docs/ts-port-handoff.md).

Each gen_*.py writes one gzip JSON-lines file under tests-ts/golden/: a header
line naming the generator, the seed and the exact CPython that produced it,
then one record per line. Every record is written with ensure_ascii=True, so
a lone surrogate or a control character survives the trip to Bun's
JSON.parse unchanged. Run with CPython 3.11 only (the oracle's interpreter):

    uv run --python 3.11.11 --no-project python tests-ts/golden-gen/gen_x.py

`--count` and `--seed` make the same generator the local fuzz: a large count
and another seed, written outside the repository, checked by
tests-ts/golden-gen/check.ts.
"""

import argparse
import gzip
import json
import os
import platform
import random
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
GOLDEN = os.path.join(os.path.dirname(HERE), "golden")


def require_311():
    if sys.version_info[:2] != (3, 11):
        sys.exit(f"run with CPython 3.11, not {platform.python_version()}")


def cli(name, default_count):
    require_311()
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--count", type=int, default=default_count)
    ap.add_argument("--out", default=os.path.join(GOLDEN, name + ".jsonl.gz"))
    return ap.parse_args()


def write(path, generator, seed, records):
    """Write the header and the records; return how many records."""
    n = 0
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    # mtime=0: the same seed gives the same bytes, so a regeneration diff is
    # empty unless CPython's answers changed.
    with open(path, "wb") as raw, gzip.GzipFile(
        fileobj=raw, mode="wb", mtime=0, filename=""
    ) as gz:
        header = {
            "generator": generator,
            "python": platform.python_version(),
            "implementation": platform.python_implementation(),
            "machine": platform.machine(),
            "seed": seed,
        }
        gz.write((json.dumps(header) + "\n").encode("ascii"))
        for rec in records:
            gz.write((json.dumps(rec) + "\n").encode("ascii"))
            n += 1
    return n


# --- random building blocks ------------------------------------------------

ASTRAL = [0x1F600, 0x1F4A9, 0x10000, 0x10FFFF, 0x1D11E, 0x20000, 0xE0001]
SPECIAL_BMP = [
    0x7F, 0x80, 0x85, 0xA0, 0xAD, 0x2028, 0x2029, 0x200B, 0x200E, 0xFEFF,
    0xE000, 0xF8FF, 0xFFFD, 0xFFFE, 0xFFFF, 0x1C, 0x1D, 0x1E, 0x1F, 0x3000,
    0x1680, 0x2000, 0x205F, 0x0378, 0x00DF, 0x0130, 0x03A3, 0x03C2, 0xFB01,
    0x1E9E, 0x0390, 0xAB70, 0x13A0, 0x00B2, 0x0661, 0xFF11, 0x2460, 0x4E00,
    0x0345, 0x1F88, 0x0149, 0x01F0,
]


def rand_char(r):
    k = r.random()
    if k < 0.45:
        return chr(r.randint(0x20, 0x7E))
    if k < 0.55:
        return chr(r.randint(0, 0x1F))
    if k < 0.62:
        return r.choice('"\\/\b\f\n\r\t')
    if k < 0.72:
        return chr(r.choice(SPECIAL_BMP))
    if k < 0.82:
        return chr(r.randint(0xA0, 0xD7FF))
    if k < 0.87:
        return chr(r.randint(0xE000, 0xFFFF))
    if k < 0.95:
        return chr(r.choice(ASTRAL) if r.random() < 0.5
                   else r.randint(0x10000, 0x10FFFF))
    return chr(r.randint(0xD800, 0xDFFF))   # a lone surrogate


def rand_str(r, maxlen=12):
    return "".join(rand_char(r) for _ in range(r.randint(0, maxlen)))


INT_KEYS = ["0", "1", "2", "10", "-1", "01", "1.5", "4294967294",
            "4294967295", "9007199254740993", " 1", "1e3"]


def rand_key(r):
    k = r.random()
    if k < 0.25:
        return r.choice(INT_KEYS)
    if k < 0.35:
        return r.choice(["", "a", "b", "__proto__", "constructor", "A", "aa"])
    return rand_str(r, 8)


def rand_int(r):
    k = r.random()
    if k < 0.4:
        return r.randint(-1000, 1000)
    if k < 0.6:
        return r.randint(-(2 ** 63), 2 ** 63)
    if k < 0.8:
        return r.choice([1, -1]) * (2 ** 53 + r.randint(-3, 3))
    return r.randint(-(10 ** r.randint(16, 400)), 10 ** r.randint(16, 400))


SPECIAL_FLOATS = [
    0.0, -0.0, 1.0, -1.0, 0.1, 0.5, 1.5, 2.5, 0.125, 2.675, 1e16, 1e15,
    9999999999999998.0, 1e17, 1e-4, 1e-5, 0.0001, 0.00001, 1.5e-5, 5e-324,
    2.2250738585072014e-308, 2.225073858507201e-308, 1.7976931348623157e308,
    1e22, 1e21, 1e23, 123456789012345680.0, 0.3, 1 / 3, 2 / 3, 100.0, 1e300,
    -1e-300, 4.35, 0.035, 1.005, 2.0 ** 53, 2.0 ** 63, 2.0 ** 64, 1e-7,
]


def rand_float(r, nonfinite=True):
    k = r.random()
    if k < 0.3:
        while True:
            v = struct.unpack("<d", r.getrandbits(64).to_bytes(8, "little"))[0]
            if v == v and v not in (float("inf"), float("-inf")):
                return v
    if k < 0.45:
        return r.choice(SPECIAL_FLOATS) * r.choice([1, -1])
    if k < 0.55:
        return float(r.randint(-(10 ** 6), 10 ** 6))
    if k < 0.65:
        return r.randint(-100000, 100000) / r.choice([8, 16, 1000, 100, 10, 3, 7])
    if k < 0.75:
        return r.uniform(-1, 1) * 10 ** r.randint(-30, 30)
    if k < 0.85:
        return float(r.randint(0, 2 ** 53)) * 2.0 ** r.randint(-1074, 971)
    if k < 0.9 and nonfinite:
        return r.choice([float("nan"), float("inf"), float("-inf")])
    return r.random()


def rand_value(r, depth=0, nonfinite=True):
    k = r.random()
    if depth < 4 and k < 0.18:
        return [rand_value(r, depth + 1, nonfinite)
                for _ in range(r.randint(0, 5))]
    if depth < 4 and k < 0.36:
        return {rand_key(r): rand_value(r, depth + 1, nonfinite)
                for _ in range(r.randint(0, 5))}
    if k < 0.5:
        return rand_str(r)
    if k < 0.65:
        return rand_int(r)
    if k < 0.85:
        return rand_float(r, nonfinite)
    return r.choice([None, True, False])


def rng(seed, salt):
    return random.Random(f"{seed}:{salt}")


def canon(text):
    """`text` as JavaScript can hold it: a lone high surrogate followed by a
    lone low one is two code points in Python and one astral character in
    UTF-16. No text decoded from UTF-8 has either, so join them first."""
    return text.encode("utf-16-le", "surrogatepass").decode(
        "utf-16-le", "surrogatepass")

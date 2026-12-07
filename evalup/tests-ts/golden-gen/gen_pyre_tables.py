#!/usr/bin/env python3
"""Writes scripts/_pyre_tables.ts: the character tables evalup's regex engine
(scripts/_pyre.ts) needs to agree with CPython's `re` on str patterns.

Run with the oracle interpreter (docs/ts-port-handoff.md: CPython 3.11):

    uv run --python 3.11 --no-project python \
        tests-ts/golden-gen/gen_pyre_tables.py scripts/_pyre_tables.ts

Every table is read from the running interpreter, never from a JavaScript
`\\p{...}` class: `\\w \\d \\s` from `re` itself, the simple case mappings from
the C functions `_sre` calls, the case-fix table from `re._casefix`.

Encoding, to keep the committed file small. A set is a string of base-36
numbers "gap,len gap,len ...": `gap` is the distance from the end of the
previous range (from 0 for the first), `len` the range's length. A map is
"gap,count,step,delta ...": `count` code points starting `gap` after the
previous run's last code point, `step` apart, each mapping to itself + delta.
"""
import _sre
import ctypes
import re
import sys
import unicodedata
from re import _casefix

MAX = 0x110000


def b36(n):
    if n < 0:
        return "-" + b36(-n)
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while True:
        n, r = divmod(n, 36)
        out = digits[r] + out
        if not n:
            return out


def encode_set(members):
    """members: a sorted list of code points."""
    parts, prev_end, i = [], 0, 0
    while i < len(members):
        j = i
        while j + 1 < len(members) and members[j + 1] == members[j] + 1:
            j += 1
        start, length = members[i], j - i + 1
        parts.append(f"{b36(start - prev_end)},{b36(length)}")
        prev_end = start + length
        i = j + 1
    return " ".join(parts)


def encode_map(pairs):
    """pairs: a sorted list of (code point, target), target != code point."""
    parts, prev_last, i = [], 0, 0
    while i < len(pairs):
        start, target = pairs[i]
        delta = target - start
        best_step, best_count = 1, 1
        for step in (1, 2):
            count = 1
            while (i + count < len(pairs)
                   and pairs[i + count][0] == start + count * step
                   and pairs[i + count][1] - pairs[i + count][0] == delta
                   and (step == 1 or pairs[i + count - 1][0] + 1
                        != pairs[i + count][0])):
                # a step-2 run may only skip code points that are not keys
                if step == 2 and any(
                        p[0] == start + count * step - 1
                        for p in pairs[i:i + count + 1]):
                    break
                count += 1
            if count > best_count:
                best_step, best_count = step, count
        if best_step == 2:
            # entries between the strided keys must not be keys themselves,
            # or they would be skipped: fall back to step 1 if any is
            keys = {p[0] for p in pairs[i:i + 2 * best_count]}
            if any(start + k * 2 + 1 in keys for k in range(best_count - 1)):
                best_step, best_count = 1, 1
        parts.append(f"{b36(start - prev_last)},{b36(best_count)},"
                     f"{best_step},{b36(delta)}")
        prev_last = start + (best_count - 1) * best_step
        if best_step == 1:
            i += best_count
        else:
            taken = {start + k * 2 for k in range(best_count)}
            rest = [p for p in pairs[i:] if p[0] not in taken]
            pairs = pairs[:i] + rest
    return " ".join(parts)


def decode_map(text):
    out, last = {}, 0
    for part in text.split(" "):
        gap, count, step, delta = (int(x, 36) for x in part.split(","))
        start = last + gap
        for k in range(count):
            out[start + k * step] = start + k * step + delta
        last = start + (count - 1) * step
    return out


def decode_set(text):
    out, end = [], 0
    for part in text.split(" "):
        gap, length = (int(x, 36) for x in part.split(","))
        out.extend(range(end + gap, end + gap + length))
        end = end + gap + length
    return out


def c_case(name):
    fn = getattr(ctypes.pythonapi, name)
    fn.restype = ctypes.c_uint32
    fn.argtypes = [ctypes.c_uint32]
    return fn


def wrap(name, text, width=110):
    """A TS string constant, split over lines at spaces."""
    lines, line = [], ""
    for part in text.split(" "):
        if line and len(line) + 1 + len(part) > width:
            lines.append(line + " ")
            line = part
        else:
            line = f"{line} {part}" if line else part
    lines.append(line)
    body = " +\n".join(f'  "{chunk}"' for chunk in lines)
    return f"export const {name}: string =\n{body};\n"


def main():
    out_path = sys.argv[1]
    lower_fn = _sre.unicode_tolower
    upper_fn = c_case("_PyUnicode_ToUppercase")
    for c in range(MAX):
        # the cross-check that makes the ctypes read trustworthy
        assert _sre.unicode_iscased(c) == (c != lower_fn(c) or c != upper_fn(c))

    word_re, digit_re, space_re = (re.compile(p) for p in (r"\w", r"\d", r"\s"))
    chars = [chr(c) for c in range(MAX)]
    sets = {
        "WORD": [c for c in range(MAX) if word_re.match(chars[c])],
        "DIGIT": [c for c in range(MAX) if digit_re.match(chars[c])],
        "SPACE": [c for c in range(MAX) if space_re.match(chars[c])],
        "ALPHA": [c for c in range(MAX) if chars[c].isalpha()],
        "PRINTABLE": [c for c in range(MAX) if chars[c].isprintable()],
        "XID_START": [c for c in range(MAX) if chars[c].isidentifier()],
        "XID_CONTINUE": [c for c in range(MAX)
                         if ("a" + chars[c]).isidentifier()],
    }
    # int() reads any Unicode decimal digit. They come in runs of ten in code
    # point order, 0 to 9, so the engine needs no value table: assert it.
    digits = sets["DIGIT"]
    assert len(digits) % 10 == 0
    for i in range(0, len(digits), 10):
        run = digits[i:i + 10]
        assert run == list(range(run[0], run[0] + 10)), hex(run[0])
        assert [unicodedata.decimal(chr(c)) for c in run] == list(range(10))
    # \s is str.isspace(), which is also what int() strips
    assert sets["SPACE"] == [c for c in range(MAX) if chars[c].isspace()]

    maps = {
        "LOWER": [(c, lower_fn(c)) for c in range(MAX) if lower_fn(c) != c],
        "UPPER": [(c, upper_fn(c)) for c in range(MAX) if upper_fn(c) != c],
    }
    extra = _casefix._EXTRA_CASES
    assert all(k < 0x10000 and all(v < 0x10000 for v in vs)
               for k, vs in extra.items())

    parts = [
        "// Generated by tests-ts/golden-gen/gen_pyre_tables.py. Do not edit: "
        "regenerate.\n"
        "// Character tables for scripts/_pyre.ts, read from the CPython named "
        "below (the port's oracle).\n"
        "// Sets are base-36 \"gap,len\" runs; maps are base-36 "
        "\"gap,count,step,delta\" runs (see the generator).\n",
        f'export const CPYTHON_VERSION = "{sys.version.split()[0]}";\n',
        f'export const UNICODE_VERSION = "{unicodedata.unidata_version}";\n',
    ]
    for name, members in sets.items():
        text = encode_set(members)
        assert decode_set(text) == members, name
        parts.append(wrap(f"{name}_SET", text))
    for name, pairs in maps.items():
        text = encode_map(list(pairs))
        assert decode_map(text) == dict(pairs), name
        parts.append(wrap(f"{name}_MAP", text))
    rows = ", ".join(
        "[" + ", ".join(str(v) for v in (k, *extra[k])) + "]"
        for k in sorted(extra))
    parts.append(
        "// re._casefix._EXTRA_CASES: a lowercased code point, then the other "
        "lowercase code points sharing its uppercase.\n"
        f"export const EXTRA_CASES: readonly (readonly number[])[] = [{rows}];\n")
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(parts))
    print(f"wrote {out_path}: " + ", ".join(
        f"{k} {len(v)}" for k, v in {**sets, **maps}.items()))


if __name__ == "__main__":
    main()

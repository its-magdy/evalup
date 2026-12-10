"""Goldens for scripts/_pystr.ts from CPython 3.11.

Records (see _genlib.py for the file format):

  {"t": "ucd", "flags": B64}   one byte per code point 0..0x10FFFF: 1
      isprintable, 2 isspace, 4 isalpha, 8 isdecimal, 16 isdigit, 32 isalnum,
      64 unassigned (category Cn).
  {"t": "casehash", "block": N, "sha": {"lower": H, "upper": H, "casefold": H}}
      sha256 over "\\0".join(f(chr(c))) for the 4096 code points of block N.
  {"t": "case", "cp": C, "lower": S, "upper": S, "casefold": S}
      every code point whose mappings are not all the identity.
  {"t": "str", "s": S, "out": {...}}   repr, split variants, case of the whole
      string (final sigma), slices, len, the is* predicates.
  {"t": "sort", "xs": [...], "out": [...]}
  {"t": "value", "json": J, "out": repr(json.loads(J))}
  {"t": "strftime" | "strptime" | "fromiso" | "dateiso" | "isoformat" |
   "totalsec" | "opcodes" | "udiff" | "close", ...}
"""

import base64
import datetime as dt
import difflib
import hashlib
import html
import io
import json
import shlex
import sys
import unicodedata

from _genlib import canon, cli, rand_char, rand_str, rand_value, rng, write

UTC = dt.timezone.utc
EPOCH = dt.datetime(1970, 1, 1, tzinfo=UTC)


def err(exc):
    return f"{type(exc).__name__}: {exc}"


def attempt(f, *args):
    try:
        return f(*args)
    except (ValueError, TypeError, OverflowError, UnicodeError) as exc:
        return err(exc)


def ucd():
    flags = bytearray(sys.maxunicode + 1)
    for c in range(sys.maxunicode + 1):
        ch = chr(c)
        flags[c] = (
            (1 if ch.isprintable() else 0)
            | (2 if ch.isspace() else 0)
            | (4 if ch.isalpha() else 0)
            | (8 if ch.isdecimal() else 0)
            | (16 if ch.isdigit() else 0)
            | (32 if ch.isalnum() else 0)
            | (64 if unicodedata.category(ch) == "Cn" else 0))
    return {"t": "ucd", "flags": base64.b64encode(bytes(flags)).decode("ascii")}


def case_records():
    for block in range((sys.maxunicode + 1) // 4096):
        chars = [chr(c) for c in range(block * 4096, (block + 1) * 4096)]
        sha = {}
        for name in ("lower", "upper", "casefold"):
            text = "\0".join(getattr(ch, name)() for ch in chars)
            sha[name] = hashlib.sha256(
                text.encode("utf-8", "surrogatepass")).hexdigest()
        yield {"t": "casehash", "block": block, "sha": sha}
    for c in range(sys.maxunicode + 1):
        ch = chr(c)
        if ch.lower() != ch or ch.upper() != ch or ch.casefold() != ch:
            yield {"t": "case", "cp": c, "lower": ch.lower(),
                   "upper": ch.upper(), "casefold": ch.casefold()}


WS = " \t\n\r\x0b\x0c\x1c\x1d\x1e\x1f\x85\xa0\u1680\u2000\u2028\u2029\u202f" \
     "\u205f\u3000\ufeff\u200b"
GREEK = "\u03a3\u03c3\u03c2AaB\u0130I\u0131\u00df\ufb01\u1e9e'.\u0345 \u0301"


def rand_text(r, n=16):
    k = r.random()
    if k < 0.3:
        alphabet = WS + "ab,./-:;'\"\\x\u00e9"
        return "".join(r.choice(alphabet) for _ in range(r.randint(0, n)))
    if k < 0.45:
        return "".join(r.choice(GREEK) for _ in range(r.randint(0, n)))
    return canon(rand_str(r, n))


def str_case(r):
    s = rand_text(r)
    sep = r.choice([",", "-", ".", ":", "/", "\n", "\n\n", "ab", "\u00e9",
                    "\U0001F600", " "])
    chars = r.choice([None, "/", "\n", " a", "\U0001F600x", "\u00e9\t"])
    n = r.randint(0, 25)
    a, b = r.choice([None, -n, n, 0, -1]), r.choice([None, -n, n, 1, -2])
    step = r.choice([1, 1, 2, -1, -2, 3])
    out = {
        "repr": repr(s), "len": len(s),
        "split": s.split(), "split1": s.split(None, 1),
        "rsplit1": s.rsplit(None, 1), "splitsep": s.split(sep),
        "splitsep1": s.split(sep, 1), "rsplitsep1": s.rsplit(sep, 1),
        "strip": s.strip(), "lstrip": s.lstrip(), "rstrip": s.rstrip(),
        "stripc": s.strip(chars), "rstripc": s.rstrip(chars),
        "lines": s.splitlines(), "linesk": s.splitlines(True),
        "lower": s.lower(), "upper": s.upper(), "casefold": s.casefold(),
        "slice": s[a:b:step], "is": [s.isdigit(), s.isalnum(), s.isalpha(),
                                     s.isspace(), s.isprintable(),
                                     s.isdecimal()],
        "shlex": shlex.quote(s), "html": html.escape(s),
        "nfc": unicodedata.normalize("NFC", s),
    }
    return {"t": "str", "s": s, "sep": sep, "chars": chars, "a": a, "b": b,
            "step": step, "out": out}


def rand_dt(r, aware=True):
    us = r.randint(-62135596800 * 10 ** 6 + 86400 * 10 ** 6,
                   253402300799 * 10 ** 6 - 86400 * 10 ** 6)
    if r.random() < 0.6:
        us = r.randint(0, 4102444800 * 10 ** 6)
    if r.random() < 0.5:
        us -= us % 10 ** 6
    off = None
    if aware:
        off = r.choice([0, 0, 3600, -18000, 19800, 86399, -86399]) * 10 ** 6
        if r.random() < 0.1:
            off += r.randint(-999999, 999999)
    return us, off


def make_dt(us, off):
    tz = UTC if off == 0 else (None if off is None else dt.timezone(
        dt.timedelta(microseconds=off)))
    t = EPOCH + dt.timedelta(microseconds=us)
    return t.astimezone(tz) if tz is not None else t.replace(tzinfo=None)


DATE_FORMS = ["{Y}-{m}-{d}", "{Y}{m}{d}", "{Y}-W{w}", "{Y}-W{w}-{u}", "{Y}W{w}",
              "{Y}W{w}{u}"]
TIME_FORMS = ["{H}", "{H}:{M}", "{H}{M}", "{H}:{M}:{S}", "{H}{M}{S}",
              "{H}:{M}:{S}.{f}", "{H}:{M}:{S},{f}", "{H}{M}{S}.{f}"]
TZ_FORMS = ["", "", "Z", "+{h}", "-{h}:{n}", "+{h}{n}", "+{h}:{n}:{s}",
            "-{h}:{n}:{s}.{f}", "+00:00", "-00:00:00.5", "z"]


def iso_text(r, with_time=True):
    def two(hi):
        return f"{r.randint(0, hi):02d}"
    parts = {"Y": f"{r.choice([r.randint(1, 9999), 2026, 0, 2020]):04d}",
             "m": two(13), "d": two(32), "w": two(54), "u": str(r.randint(0, 8)),
             "H": two(25), "M": two(60), "S": two(61),
             "f": "".join(r.choice("0123456789")
                          for _ in range(r.randint(0, 9))),
             "h": two(24), "n": two(59), "s": two(59)}
    text = r.choice(DATE_FORMS).format(**parts)
    if with_time and r.random() < 0.85:
        text += r.choice("TTTT x\u00e9\u20ac\U0001F600\ud800")
        text += r.choice(TIME_FORMS).format(**parts)
        text += r.choice(TZ_FORMS).format(**parts)
    k = r.random()
    if k < 0.25:
        s = list(text)
        for _ in range(r.randint(1, 3)):
            pos = r.randint(0, len(s))
            op = r.random()
            if op < 0.4 and s:
                del s[min(pos, len(s) - 1)]
            elif op < 0.8:
                s.insert(pos, r.choice("0123456789-:+.,TZW \u0661" if r.random()
                                       < 0.85 else rand_char(r)))
            else:
                s = s[:pos]
        text = "".join(s)
    return canon(text)


def strptime_text(r):
    k = r.random()
    if k < 0.5:
        us, _ = rand_dt(r, False)
        return make_dt(us, None).strftime("%Y-%m-%dT%H:%M:%SZ")
    pieces = [r.choice(["2026", "0000", "0001", "9999", "２０２６", "12345"]), "-",
              r.choice(["1", "01", "12", "13", "1", "00"]), "-",
              r.choice(["1", " 1", "09", "29", "30", "31", "32"]),
              r.choice(["T", "t", " "]),
              r.choice(["0", "9", "23", "24"]), ":",
              r.choice(["0", "59", "60", "5"]), ":",
              r.choice(["0", "59", "60", "61", "62", "١"]),
              r.choice(["Z", "z", "", "ZZ", "Z ", "+00:00"])]
    return canon("".join(pieces))


WORDS = ["the", "a", "cat", "dog", "sat", "on", "mat", "x", "y", "\u00e9t\u00e9",
         "\U0001F600", ""]


BYTE_PIECES = [b"a", b"\r\n", b"\r", b"\n", b"\xef\xbb\xbf", "é".encode(),
               "€".encode(), "\U0001F600".encode(), b"\x80", b"\xc0\xaf",
               b"\xc2", b"\xe2\x82", b"\xed\xa0\x80", b"\xe0\x80\x80", b"\xf0\x9f",
               b"\xf0\x9f\x98", b"\xf4\x90\x80\x80", b"\xf5", b"\xff", b"\xe2\x28",
               b"\xf0\x28\x8c\xbc", b"\xf0\x90\x28\xbc", b"\x00"]


def byte_case(r):
    b = b"".join(r.choice(BYTE_PIECES) for _ in range(r.randint(0, 8)))
    rec = {"t": "decode", "hex": b.hex(),
           "replace": b.decode("utf-8", "replace"),
           "strict": attempt(lambda x: x.decode("utf-8"), b),
           "file": attempt(lambda x: io.TextIOWrapper(
               io.BytesIO(x), encoding="utf-8").read(), b)}
    s = canon(rand_text(r, 8))
    enc = {"t": "encode", "s": s,
           "out": attempt(lambda x: x.encode("utf-8").hex(), s)}
    return [rec, enc]


def records(seed, count):
    yield ucd()
    yield from case_records()
    r = rng(seed, "str")
    for _ in range(count):
        yield str_case(r)
    r = rng(seed, "sort")
    for _ in range(count // 10):
        xs = [rand_text(r, 4) for _ in range(r.randint(0, 12))]
        yield {"t": "sort", "xs": xs, "out": sorted(xs)}
    r = rng(seed, "value")
    for _ in range(count // 5):
        text = json.dumps(rand_value(r))
        yield {"t": "value", "json": text, "out": repr(json.loads(text))}
    r = rng(seed, "time")
    for _ in range(count // 5):
        us, _ = rand_dt(r, False)
        if us < -59011459200 * 10 ** 6:     # before 0100: %Y is platform-bound
            us = -us
        fmt = r.choice(["%Y-%m-%dT%H:%M:%SZ", "%Y%m%dT%H%M%SZ", "%Y-%m-%d",
                        "100%% %H"])
        t = make_dt(us, 0)
        yield {"t": "strftime", "us": str(us), "fmt": fmt,
               "out": t.strftime(fmt) if t.year >= 1000 else None}
        text = strptime_text(r)
        yield {"t": "strptime", "s": text,
               "out": attempt(lambda x: dt.datetime.strptime(
                   x, "%Y-%m-%dT%H:%M:%SZ").isoformat(), text)}
        text = iso_text(r)
        yield {"t": "fromiso", "s": text,
               "out": attempt(lambda x: dt.datetime.fromisoformat(x).isoformat(),
                              text)}
        text = iso_text(r, with_time=False)
        yield {"t": "dateiso", "s": text,
               "out": attempt(lambda x: dt.date.fromisoformat(x).isoformat(),
                              text)}
        us, off = rand_dt(r, r.random() < 0.7)
        yield {"t": "isoformat", "us": str(us), "off": off,
               "out": make_dt(us, off).isoformat()}
        (ua, oa), (ub, ob) = rand_dt(r), rand_dt(r)
        yield {"t": "totalsec", "a": [str(ua), oa], "b": [str(ub), ob],
               "out": repr((make_dt(ua, oa) - make_dt(ub, ob)).total_seconds())}
    r = rng(seed, "utf8")
    for _ in range(count // 3):
        yield from byte_case(r)
    r = rng(seed, "diff")
    for _ in range(count // 5):
        a = [r.choice(WORDS) for _ in range(r.randint(0, 30))]
        b = [r.choice(WORDS) for _ in range(r.randint(0, 30))]
        sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
        yield {"t": "opcodes", "a": a, "b": b,
               "out": [list(op) for op in sm.get_opcodes()]}
        size = r.choice([5, 20, 250])
        vocab = [f"line {i}\n" for i in range(r.randint(1, 12))] + ["tail"]
        a = [r.choice(vocab) for _ in range(r.randint(0, size))]
        b = list(a)
        for _ in range(r.randint(0, 6)):
            pos = r.randint(0, len(b))
            if r.random() < 0.5 and b:
                del b[min(pos, len(b) - 1)]
            else:
                b.insert(pos, r.choice(vocab))
        yield {"t": "udiff", "a": a, "b": b,
               "out": list(difflib.unified_diff(a, b, "a/x", "b/x"))}
        word = rand_text(r, 8) if r.random() < 0.3 else r.choice(
            ["run_id", "git_sha", "model", "harnes", "app.nme", "scorng"])
        poss = [r.choice(["run_id", "git_sha", "model", "harness_version",
                          "app", "name", "scoring_version", rand_text(r, 8)])
                for _ in range(r.randint(0, 10))]
        n = r.choice([1, 3])
        yield {"t": "close", "word": word, "poss": poss, "n": n,
               "out": difflib.get_close_matches(word, poss, n=n)}


def main():
    a = cli("pystr", 3000)
    n = write(a.out, "gen_pystr.py", a.seed, records(a.seed, a.count))
    print(f"{a.out}: {n} records")


if __name__ == "__main__":
    main()

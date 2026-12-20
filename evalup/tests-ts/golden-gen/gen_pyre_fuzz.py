#!/usr/bin/env python3
"""The oracle for scripts/_pyre.ts: what CPython's `re` does, written down.

Run with CPython 3.11 (docs/ts-port-handoff.md: the port's oracle), from evalup/:

    uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py \
        random --seed 1 --count 50000 --out /tmp/pyre-fuzz-1.jsonl.gz
    uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py \
        corpus --seed 1 --out tests-ts/golden/pyre-corpus.jsonl.gz
    uv run --python 3.11 --no-project python tests-ts/golden-gen/gen_pyre_fuzz.py \
        tables --out tests-ts/golden/pyre-tables.jsonl.gz

and compare with `bun tests-ts/pyre_fuzz.ts <file>...` (exit 1 on any difference).

Three modes, one record per line, the first line a `meta` record:

  random  seeded (pattern, flags, text) triples from a grammar biased to the
          hard parts: Unicode classes, case folding, anchors and newlines,
          empty matches, groups in repeats, lookbehind, backreferences,
          conditionals, astral text, verbose mode, and broken patterns for the
          error messages.
  corpus  every pattern evalup itself uses: each literal passed to `re.` in
          scripts/*.py (read with `ast`), the patterns built at run time from
          `re.escape`, and every regex found in tests/, docs/, examples/,
          skills/ and agents/. Each runs on texts sampled from the pattern and
          on lines from the repository.
  tables  `\\w \\d \\s` over every code point, and for every cased code point
          the set of code points it matches under IGNORECASE as a literal, in
          a set and in a range.

A fourth mode, `targeted`, writes a fixed list of cases aimed at the port's
seams (see targeted_cases).

A record holds everything `re` returns for the triple: the compile error
(type, str(exc), pos) or search / match / fullmatch spans for every group with
lastindex and lastgroup, the first finditer matches, findall, split, subn with
a template, expand. A triple CPython itself does not finish in TRIPLE_SECONDS
is dropped and counted in the summary line: it is no oracle for anything.

The corpus mode reads Python sources that are gone: scripts/*.py went at the
TypeScript cutover (stage 5-B) and tests/ when stage 6 closed. Run it from a
checkout that still has them, the commit that recorded today's corpus
(`git worktree add /tmp/pyre-src db39775`, then the corpus command at the top from
/tmp/pyre-src/evalup), so the corpus is the one that was recorded; from
today's tree it would silently shrink.
"""
import argparse
import ast
import gzip
import json
import random
import re
import signal
import sys
import unicodedata
import warnings
from pathlib import Path
from re import _constants as sre_c
from re import _parser as sre_parser

ROOT = Path(__file__).resolve().parents[2]
TRIPLE_SECONDS = 0.5
MAX_ITER = 40

FLAG_BITS = {"i": re.I, "m": re.M, "s": re.S, "x": re.X, "a": re.A, "u": re.U,
             "L": re.L, "t": re.T}


class Timeout(Exception):
    pass


def on_alarm(signum, frame):
    raise Timeout


def span_list(m):
    out = []
    for g in range(m.re.groups + 1):
        out.extend(m.span(g))
    return [out, -1 if m.lastindex is None else m.lastindex, m.lastgroup]


def err(exc):
    return {"e": [type(exc).__name__ if not isinstance(exc, re.error)
                  else "error", str(exc), getattr(exc, "pos", None)]}


def observe(pattern, flags, text, repl):
    """Everything `re` says about one triple, or None when CPython is too slow
    or raises something a str pattern has no business raising."""
    signal.setitimer(signal.ITIMER_REAL, TRIPLE_SECONDS)
    try:
        try:
            rx = re.compile(pattern, flags)
        except RecursionError:
            return None
        except (re.error, ValueError, OverflowError) as exc:
            return err(exc)
        out = {"g": rx.groups, "gi": dict(rx.groupindex), "fl": rx.flags}
        m = rx.search(text)
        out["s"] = None if m is None else span_list(m)
        if m is not None:
            out["gs"] = [m.group(0), *m.groups()]
            out["gd"] = m.groupdict()
            try:
                out["ex"] = m.expand(repl)
            except (re.error, IndexError) as exc:
                out["ex"] = err(exc)
        m = rx.match(text)
        out["m"] = None if m is None else span_list(m)
        m = rx.fullmatch(text)
        out["fm"] = None if m is None else span_list(m)
        found = []
        for m in rx.finditer(text):
            found.append(span_list(m))
            if len(found) >= MAX_ITER:
                break
        out["it"] = found
        out["fa"] = rx.findall(text)
        out["sp"] = rx.split(text)
        out["sp2"] = rx.split(text, 2)
        try:
            out["sub"] = list(rx.subn(repl, text))
            out["sub1"] = list(rx.subn(repl, text, 1))
        except (re.error, IndexError) as exc:
            out["sub"] = err(exc)
        # a callable repl: the comparer passes the same function
        out["cb"] = rx.sub(
            lambda m: f"[{m.start()}:{m.end()}:{m.lastindex}:{m.group(0)}]", text)
        return out
    except SystemError as exc:
        # CPython 3.11's bad-span check (a possessive repeat or atomic group
        # over a branch holding a group): what was observed before it is
        # dropped, and the engine must raise the same at some call
        return {"g": out["g"], "gi": out["gi"], "fl": out["fl"],
                "se": str(exc)}
    except Timeout:
        return None
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        re.purge()


# --------------------------------------------------------------------------
# Alphabets

ASCII_CHARS = list("aabbbcAB01 _-.,\n")
UNI_CHARS = list(
    "aéÉßẞſsSkK\u212aiI\u0130\u0131σςΣµμǅǆǄ"
    "٣5²\u00a0\u2028\x1c\x85\u3000\t\n\r"
    "😀\U00010400\U00010428\U0001d7d8\u0301\u0345\udc00_")
LINE_CHARS = list("ab\n\n\r\n x")
THEMES = [ASCII_CHARS] * 5 + [UNI_CHARS] * 4 + [LINE_CHARS] * 2
CLEAN_THEMES = [list("ab")] * 4 + [list("abA\n")] * 2 + [list("aAßẞſsk\u212a")]
SPECIALS = ".\\[]{}()*+?^$|-"
TEMPLATES = [
    "", "-", "<\\g<0>>", "\\1", "[\\1|\\2]", "\\g<1>x", "\\n\\t\\\\", "a\\0b",
    "\\141\\07", "\\8", "\\g<", "\\g<9>", "\\q", "\\g<1", "\\g<-1>",
    "\\g<x y>", "\U00010400\\g<0>", "\\g<n>", "\\g<n1>!", "\\400", "\\g<+1>",
    "\\g<1_0>", "x\\", "\\g<>", "\\.", "\\g<0>\\g<0>", "\\11", "\\g< 1 >",
]


class PatternGen:
    """One random pattern. Tracks groups so that most references are valid."""

    def __init__(self, rng, chars, clean=False):
        self.rng = rng
        self.chars = chars
        # clean: valid syntax only, and far more groups, repeats, references
        # and lookarounds. That is where sre's capture rules live.
        self.clean = clean
        self.groups = 0
        self.closed = []    # groups a reference may name: already closed
        self.names = []     # names of closed groups

    def pick(self, weighted):
        total = sum(w for w, _ in weighted)
        at = self.rng.uniform(0, total)
        for w, item in weighted:
            at -= w
            if at <= 0:
                return item
        return weighted[-1][1]

    def char(self):
        c = self.rng.choice(self.chars)
        r = self.rng.random()
        if c in SPECIALS or c in "# \n\t":
            return "\\" + c if r < 0.85 else c
        if r < 0.04:
            return "\\" + c
        if r < 0.08:
            o = ord(c)
            if o < 0x100:
                return self.rng.choice([f"\\x{o:02x}", f"\\{o:o}", f"\\u{o:04x}"])
            if o < 0x10000:
                return f"\\u{o:04x}"
            return f"\\U{o:08x}"
        return c

    def set_item(self):
        r = self.rng.random()
        if r < 0.45:
            c = self.rng.choice(self.chars)
            return "\\" + c if c in "\\]^-[" and self.rng.random() < 0.8 else c
        if r < 0.65:
            a, b = sorted(self.rng.sample(self.chars, 2))
            if self.rng.random() < 0.1:
                a, b = b, a
            fix = {c: "\\" + c for c in "\\]^-["}
            return f"{fix.get(a, a)}-{fix.get(b, b)}"
        if r < 0.9:
            return self.rng.choice(["\\d", "\\D", "\\w", "\\W", "\\s", "\\S",
                                    "\\n", "\\t", "\\b", "\\x41", "\\101"])
        return self.rng.choice(["a-z", "A-Z", "0-9", "\\x00-\\x7f", "\\w-a",
                                "a-\\d", "-", "^", "]", "[", "\\0-\U0010ffff",
                                "\u00e0-\u00ff", "\U00010400-\U0001044f", "\\A",
                                "α-ω", "\\N{DASH}", "[:alpha:]", "--", "&&"])

    def char_set(self):
        neg = "^" if self.rng.random() < 0.3 else ""
        items = [self.set_item() for _ in range(self.rng.randint(1, 4))]
        if self.rng.random() < 0.05:
            items.insert(0, "]")
        if self.rng.random() < 0.05:
            items.append("-")
        return f"[{neg}{''.join(items)}]"

    def fixed_atom(self):
        return self.pick([
            (5, self.char),
            (2, lambda: "."),
            (2, lambda: self.rng.choice(["\\d", "\\w", "\\s", "\\W", "\\S"])),
            (2, self.char_set),
            (1, lambda: self.rng.choice(["^", "$", "\\b", "\\B", "\\A", "\\Z"])),
        ])()

    def fixed(self, depth):
        """Mostly fixed-width, for lookbehind."""
        r = self.rng.random()
        if r < 0.1 and depth < 2:
            a = self.fixed(depth + 1)
            return f"(?:{a}|{self.fixed(depth + 1)})"
        if r < 0.2 and depth < 2:
            self.groups += 1
            mine = self.groups
            body = self.fixed(depth + 1)
            self.closed.append(mine)
            return f"({body})" + (f"\\{mine}" if self.rng.random() < 0.1 else "")
        if r < 0.27 and self.closed:
            return f"\\{self.rng.choice(self.closed)}"
        if r < (0.29 if self.clean else 0.31):
            return self.atom(depth + 1)
        out = "".join(self.fixed_atom() for _ in range(self.rng.randint(0, 3)))
        if self.rng.random() < 0.15:
            out += self.fixed_atom() + "{" + str(self.rng.randint(0, 3)) + "}"
        return out

    def quantifier(self):
        if self.clean:
            q = self.rng.choice(["*", "+", "?", "*", "+", "?", "{2}", "{1,2}",
                                 "{,2}", "{1,}", "{0,1}", "{2,3}", "{0}"])
            r = self.rng.random()
            # lazy, or possessive (3.11's `*+ ++ ?+ {m,n}+`, stage 5-C)
            return q + "?" if r < 0.35 else q + "+" if r < 0.5 else q
        q = self.pick([
            (16, "*"), (16, "+"), (16, "?"), (6, "{2}"), (6, "{1,2}"), (6, "{,2}"),
            (6, "{1,}"), (3, "{0}"), (2, "{0,0}"), (2, "{,}"), (1, "{2,1}"),
            (1, "{"), (1, "{1"), (1, "{}"), (1, "{a}"), (1, "{1,2,3}"), (1, "{ 1}"),
            (4, "{3,5}"), (2, "{10}"), (0.3, "{65536}"), (0.3, "{4294967294}"),
            (0.3, "{4294967295}"), (0.3, "{1,4294967294}"), (0.3, "{0,4294967295}"),
            (0.2, "{" + "9" * 4301 + "}"), (0.3, "{99999999999999999999}"),
            (0.3, "{007}"), (0.3, "{2,}"),
        ])
        r = self.rng.random()
        if r < 0.3:
            return q + "?"
        if r < 0.38:
            return q + "+"
        if r < 0.39:
            return q + "*"
        return q

    def group(self, depth):
        kind = self.pick([
            (14, "cap"), (6, "non"), (3, "named"), (1, "cleanflags"), (4, "ahead"),
            (3, "nahead"), (3, "behind"), (2, "nbehind"), (6, "cond"),
            (4, "atomic"),
        ] if self.clean else [
            (8, "cap"), (5, "non"), (3, "named"), (3, "flags"), (2, "ahead"),
            (2, "nahead"), (3, "behind"), (3, "nbehind"), (3, "cond"),
            (1, "comment"), (0.7, "odd"), (2, "atomic"),
        ])
        if kind == "cleanflags":
            flags = self.rng.choice(["i", "s", "m", "-i", "i-s", "a"])
            return f"(?{flags}:{self.alt(depth + 1)})"
        if kind == "cap":
            self.groups += 1
            mine = self.groups
            body = self.alt(depth + 1)
            self.closed.append(mine)
            return f"({body})"
        if kind == "non":
            return f"(?:{self.alt(depth + 1)})"
        if kind == "atomic":
            return f"(?>{self.alt(depth + 1)})"
        if kind == "named":
            self.groups += 1
            mine = self.groups
            name = f"n{mine}" if self.clean or self.rng.random() < 0.9 \
                else self.rng.choice(
                ["n", "_x", "é", "n1", "1n", "a b", "", "n.1", "n'", 'n"', "'\"",
                 "n\\", "n\n", "n\x00", "n​", "n😀", "n\xad", "n͸",
                 "n\x7f", "n\x85", "²"])
            body = self.alt(depth + 1)
            self.closed.append(mine)
            if name not in self.names:
                self.names.append(name)
            return f"(?P<{name}>{body})"
        if kind == "flags":
            flags = self.rng.choice(
                ["i", "m", "s", "x", "a", "u", "-i", "i-m", "s-i", "ims", "-x",
                 "a-i", "-s", "-m", "u-i", "i"] if self.rng.random() < 0.9 else
                ["L", "t", "i-i", "au", "-a", "", "q", "i-", "iσ", "i²", "i_",
                 "i-σ", "i-²", "i1", "-1", "i\\w", "i-\\w", "😀"])
            return f"(?{flags}:{self.alt(depth + 1)})"
        if kind == "ahead":
            return f"(?={self.alt(depth + 1)})"
        if kind == "nahead":
            return f"(?!{self.alt(depth + 1)})"
        if kind == "behind":
            return f"(?<={self.fixed(depth + 1)})"
        if kind == "nbehind":
            return f"(?<!{self.fixed(depth + 1)})"
        if kind == "cond" and self.clean:
            ref = self.rng.choice(
                [str(n) for n in self.closed] * 3 + self.names
                + [str(self.rng.randint(1, self.groups + 2))])
            yes = self.seq(depth + 1)
            no = "|" + self.seq(depth + 1) if self.rng.random() < 0.7 else ""
            return f"(?({ref}){yes}{no})"
        if kind == "cond":
            ref = self.rng.choice(
                [str(self.rng.randint(1, max(1, self.groups)))] * 12
                + self.names * 3 + [str(self.groups + 1), "0", "x", "-1", "1_0",
                                    " 1", "٣", "+1", "1 ", "0x1", "1__0", "_1",
                                    "１", "²", "00", "-0", "9" * 20, "\t1",
                                    "1_", "0_1", "9" * 4301, "1073741823",
                                    "١٠", "1\x1c"])
            yes = self.seq(depth + 1)
            if self.rng.random() < 0.7:
                no = "|" + self.seq(depth + 1)
                if self.rng.random() < 0.05:
                    no += "|" + self.seq(depth + 1)
            else:
                no = ""
            return f"(?({ref}){yes}{no})"
        if kind == "comment":
            return self.rng.choice(["(?#c)", "(?# a ) b )", "(?#", "(?#)"])
        return self.rng.choice([
            "(?i)", "(?ms)", "(?x)", "(?P=n)", "(?P=zz)", "(?P<n>", "(?Pa)",
            "(?<a)", "(?>a)", "(?", "(?P", "(?a)", "(?u)", "(?L)", "(?-i)",
            "()", "(?:)", "(?=)", "(?!)", "(?<=)", "(?<!)", "(?i:)", "(?P>n)",
        ])

    def clean_atom(self, depth):
        choices = [
            (20, lambda: self.rng.choice(self.chars)),
            (3, lambda: "."),
            (3, lambda: self.rng.choice(["\\w", "\\W", "\\s", "\\d", "[ab]", "[^a]"])),
            (4, lambda: self.rng.choice(["^", "$", "\\b", "\\B", "\\A", "\\Z"])),
        ]
        if self.closed:
            choices.append((14, lambda: f"\\{self.rng.choice(self.closed)}"))
        if self.names:
            choices.append((3, lambda: f"(?P={self.rng.choice(self.names)})"))
        if depth < 4:
            choices.append((45, lambda: self.group(depth)))
        return self.pick(choices)()

    def atom(self, depth):
        if self.clean:
            return self.clean_atom(depth)
        choices = [
            (30, self.char),
            (5, lambda: "."),
            (8, lambda: self.rng.choice(["\\d", "\\D", "\\w", "\\W", "\\s", "\\S"])),
            (8, lambda: self.rng.choice(["^", "$", "\\A", "\\Z", "\\b", "\\B"])),
            (8, self.char_set),
            (1.2, lambda: self.rng.choice(
                ["\\n", "\\t", "\\r", "\\a", "\\f", "\\v", "\\0", "\\07", "\\101",
                 "\\x41", "\\u00e9", "\\U0001f600", "\\x4", "\\u12", "\\U0011ffff",
                 "\\8", "\\400", "\\N{DASH}", "\\q", "\\_", "\\%", "\\ ", "\\é",
                 "\\00", "\\0101", "\\18", "\\U0001F6"])),
        ]
        if self.closed:
            choices.append((8, lambda: f"\\{self.rng.choice(self.closed)}"))
        if self.groups:
            choices.append((0.5, lambda: f"\\{self.rng.randint(1, self.groups + 1)}"))
        if self.names:
            choices.append((3, lambda: f"(?P={self.rng.choice(self.names)})"))
        if depth < 3:
            choices.append((22, lambda: self.group(depth)))
        return self.pick(choices)()

    def piece(self, depth):
        a = self.atom(depth)
        bare = a in ("^", "$", "\\A", "\\Z", "\\b", "\\B", "") or a.startswith("(?#")
        if self.rng.random() < (0.02 if bare else 0.5 if self.clean else 0.4):
            a += self.quantifier()
        return a

    def seq(self, depth):
        n = self.pick([(1, 0), (6, 1), (8, 2), (6, 3), (3, 4)])
        return "".join(self.piece(depth) for _ in range(n))

    def alt(self, depth):
        n = self.pick([(10, 1), (4, 2), (2, 3)])
        return "|".join(self.seq(depth) for _ in range(n))


def random_pattern(rng, chars, clean):
    gen = PatternGen(rng, chars, clean)
    body = gen.alt(0)
    flags = 0
    r = rng.random()
    if r < 0.3:
        flags |= re.I
    if clean:
        for bit, p in ((re.M, 0.2), (re.S, 0.1)):
            if rng.random() < p:
                flags |= bit
        return body, flags, gen
    for bit, p in ((re.M, 0.2), (re.S, 0.12), (re.X, 0.08), (re.A, 0.08),
                   (re.U, 0.02), (re.L, 0.003), (re.T, 0.003)):
        if rng.random() < p:
            flags |= bit
    if rng.random() < 0.2:
        body = "(?" + "".join(rng.sample("imsxa", rng.randint(1, 2))) + ")" + body
    if flags & re.X or "(?x" in body:
        # verbose mode: whitespace and comments between (and sometimes inside) tokens
        out = []
        for ch in body:
            out.append(ch)
            r = rng.random()
            if r < 0.12:
                out.append(rng.choice([" ", "\n", "\t", "  "]))
            elif r < 0.15:
                out.append(rng.choice(["# c\n", "#", " #)(\n"]))
        body = "".join(out)
    if rng.random() < 0.06:
        # break it: the error messages and positions are part of the contract
        chars_ = list(body)
        for _ in range(rng.randint(1, 2)):
            at = rng.randint(0, len(chars_))
            r = rng.random()
            if r < 0.4 and chars_:
                del chars_[min(at, len(chars_) - 1)]
            elif r < 0.9:
                chars_.insert(at, rng.choice("()[]{}?*+\\|^$-P<>=!:#,\n"))
            else:
                del chars_[at:]
        body = "".join(chars_)
    return body, flags, gen


def random_text(rng, chars):
    n = rng.choice([0, 1, 2, 3, 4, 5, 6, 8, 10, 14, 20, 40])
    return "".join(rng.choice(chars) for _ in range(n))


# --------------------------------------------------------------------------
# Texts sampled from a pattern, so that a complicated one matches often

CATEGORY_SAMPLES = {
    sre_c.CATEGORY_DIGIT: "0123456789٣\U0001d7d8",
    sre_c.CATEGORY_NOT_DIGIT: "ab _-²é\n",
    sre_c.CATEGORY_SPACE: " \t\n\r\u00a0\u2028\x1c",
    sre_c.CATEGORY_NOT_SPACE: "ab1_-é",
    sre_c.CATEGORY_WORD: "abAZ09_é٣ß",
    sre_c.CATEGORY_NOT_WORD: " -.,\n😀",
}


def safe_chr(c):
    return "a" if 0xD800 <= c <= 0xDBFF else chr(c)


def sample(rng, tree, groups, chars):
    out = []
    for op, av in tree:
        if op is sre_c.LITERAL:
            out.append(safe_chr(av))
        elif op is sre_c.NOT_LITERAL:
            c = rng.choice(chars)
            out.append("z" if ord(c) == av else c)
        elif op is sre_c.ANY:
            out.append(rng.choice(chars + ["x", "😀"]))
        elif op is sre_c.IN:
            items = [i for i in av if i[0] is not sre_c.NEGATE]
            if len(items) != len(av) or not items:
                out.append(rng.choice(chars + ["x", "0", " "]))
                continue
            kind, arg = rng.choice(items)
            if kind is sre_c.LITERAL:
                out.append(safe_chr(arg))
            elif kind is sre_c.RANGE:
                out.append(safe_chr(rng.randint(arg[0], min(arg[1], arg[0] + 40))))
            else:
                out.append(rng.choice(CATEGORY_SAMPLES.get(arg, "a")))
        elif op is sre_c.BRANCH:
            out.append(sample(rng, rng.choice(av[1]), groups, chars))
        elif op is sre_c.SUBPATTERN:
            text = sample(rng, av[3], groups, chars)
            if av[0] is not None:
                groups[av[0]] = text
            out.append(text)
        elif op in (sre_c.MAX_REPEAT, sre_c.MIN_REPEAT, sre_c.POSSESSIVE_REPEAT):
            lo, hi = av[0], av[1]
            n = rng.randint(lo, min(hi, lo + 3)) if lo <= 50 else 0
            out.extend(sample(rng, av[2], groups, chars) for _ in range(n))
        elif op is sre_c.GROUPREF:
            out.append(groups.get(av, ""))
        elif op is sre_c.GROUPREF_EXISTS:
            branch = av[1] if av[0] in groups else av[2]
            if branch is not None:
                out.append(sample(rng, branch, groups, chars))
        elif op is sre_c.ASSERT and av[0] > 0 and rng.random() < 0.5:
            out.append(sample(rng, av[1], groups, chars))
        elif op is sre_c.ATOMIC_GROUP:
            out.append(sample(rng, av, groups, chars))
    return "".join(out)


def sampled_texts(rng, pattern, flags, chars, n):
    try:
        tree = sre_parser.parse(pattern, flags)
    except Exception:  # noqa: BLE001 - a broken pattern has no sample
        return []
    out = []
    for _ in range(n):
        try:
            text = sample(rng, tree, {}, chars)
        except (RecursionError, ValueError, OverflowError):
            return out
        if len(text) > 300:
            text = text[:300]
        r = rng.random()
        if r < 0.3:
            text = random_text(rng, chars)[:6] + text + random_text(rng, chars)[:6]
        elif r < 0.45 and text:
            at = rng.randrange(len(text))
            text = text[:at] + rng.choice(chars) + text[at + 1:]
        elif r < 0.6:
            text = text + "\n"
        elif r < 0.7:
            text = text.swapcase()
        elif r < 0.78:
            text = text + text
        out.append(text)
    return out


# --------------------------------------------------------------------------
# Modes

def write_records(path, meta, records):
    opener = gzip.open if str(path).endswith(".gz") else open
    kept = dropped = 0
    with opener(path, "wt", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps({"meta": meta}, ensure_ascii=True) + "\n")
        for record in records:
            if record is None:
                dropped += 1
                continue
            fh.write(json.dumps(record, ensure_ascii=True,
                                separators=(",", ":")) + "\n")
            kept += 1
    print(f"{path}: {kept} records, {dropped} dropped (CPython over "
          f"{TRIPLE_SECONDS}s or RecursionError)")


def record(pattern, flags, text, repl, extra=None):
    try:
        seen = observe(pattern, flags, text, repl)
    except Timeout:  # the alarm landed between the last call and its reset
        seen = None
    if seen is None:
        return None
    out = {"p": pattern, "f": flags, "t": text, "r": repl, "x": seen}
    if extra:
        out.update(extra)
    return out


def template_for(rng, gen):
    """Mostly a template that is valid for the pattern, so that sub is run."""
    if rng.random() < 0.2:
        return rng.choice(TEMPLATES)
    parts = []
    for _ in range(rng.randint(0, 3)):
        r = rng.random()
        if r < 0.3:
            parts.append(rng.choice(["-", "x", "\U00010400", "é", "\\n", "\\\\", ""]))
        elif r < 0.5 or not gen.groups:
            parts.append(rng.choice(["\\g<0>", "<\\g<0>>"]))
        elif r < 0.8:
            n = rng.randint(1, gen.groups)
            parts.append(rng.choice([f"\\{n}", f"\\g<{n}>", f"[\\{n}]"]))
        elif gen.names:
            parts.append(f"\\g<{rng.choice(gen.names)}>")
    return "".join(parts)


def random_records(seed, count):
    rng = random.Random(seed)
    made = 0
    while made < count:
        clean = rng.random() < 0.4
        chars = rng.choice(CLEAN_THEMES if clean else THEMES)
        pattern, flags, gen = random_pattern(rng, chars, clean)
        texts = [random_text(rng, chars), random_text(rng, chars)]
        texts += sampled_texts(rng, pattern, flags, chars, 3 if clean else 2)
        if rng.random() < 0.08:
            # a literal prefix on a long two-letter text: the search's prefix
            # and overlap-table paths, with many near misses
            two = list("ab") if rng.random() < 0.8 else list("aA\U00010400")
            lead = "".join(rng.choice(two) for _ in range(rng.randint(1, 5)))
            wrap = rng.choice(["{}", "({})", "(?:{})", "{}(?:)", "(?i:{})"])
            pattern = wrap.format(lead) + pattern
            texts = ["".join(rng.choice(two) for _ in range(rng.randint(50, 400)))
                     for _ in range(3)]
            texts += [lead * rng.randint(1, 30) + t for t in
                      sampled_texts(rng, pattern, flags, two, 2)]
        for text in texts:
            if made >= count:
                break
            made += 1
            yield record(pattern, flags, text, template_for(rng, gen))


RE_FUNCS = {"compile": 1, "search": 2, "match": 2, "fullmatch": 2, "findall": 2,
            "finditer": 2, "split": 2, "sub": 4, "subn": 4}


def const_str(node):
    """The str a node evaluates to with no names involved, else None."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = const_str(node.left), const_str(node.right)
        if left is not None and right is not None:
            return left + right
    return None


def flag_value(node):
    try:
        return int(eval(compile(ast.Expression(node), "<flags>", "eval"),  # noqa: S307
                        {"re": re, "__builtins__": {}}))
    except Exception:  # noqa: BLE001 - a flags expression with a name in it
        return 0


def python_patterns(path):
    """(pattern, flags, repl or None, where) for every `re.<fn>(literal, ...)`,
    and every str constant shaped like a /regex/ entry or following a regex
    option."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    rel = path.relative_to(ROOT).as_posix()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                and isinstance(node.func.value, ast.Name) \
                and node.func.value.id == "re" and node.func.attr in RE_FUNCS \
                and node.args:
            pattern = const_str(node.args[0])
            if pattern is None:
                continue
            flags = 0
            at = RE_FUNCS[node.func.attr]
            if len(node.args) > at:
                flags = flag_value(node.args[at])
            for kw in node.keywords:
                if kw.arg == "flags":
                    flags = flag_value(kw.value)
            repl = None
            if node.func.attr in ("sub", "subn") and len(node.args) > 1:
                repl = const_str(node.args[1])
            yield pattern, flags, repl, f"{rel}:{node.lineno}"
        elif isinstance(node, (ast.List, ast.Tuple)):
            items = [const_str(e) for e in node.elts]
            for i, item in enumerate(items[:-1]):
                if item in ("--id-pattern", "--result-pattern") \
                        and items[i + 1] is not None:
                    yield items[i + 1], 0, None, f"{rel}:{node.lineno}"
        elif isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values, strict=False):
                name = const_str(key) if key is not None else None
                text = const_str(value)
                if text is not None and name in (
                        "result_pattern", "record_id_pattern", "id_pattern"):
                    yield text, 0, None, f"{rel}:{node.lineno}"
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            text = node.value
            if len(text) > 2 and text.startswith("/") and text.endswith("/") \
                    and "\n" not in text:
                yield text[1:-1], 0, None, f"{rel}:{node.lineno}"
            if "\n" in text or len(text) > 60:
                # a fixture file written inline: scan it as text
                yield from text_patterns(text, f"{rel}:{node.lineno}")


QUOTED_SLASH = re.compile(
    r'"(/(?:[^"\\\n]|\\.)+/)"'      # "/…/": JSON, YAML double quotes
    r"|'(/(?:[^'\n]|'')+/)'"        # '/…/': YAML single quotes
    r"|`'?(/[^`\n]+?/)'?`"          # `/…/` in prose
    r"|^\s*-\s+(/\S.*/)\s*$",       # - /…/ as a bare YAML item
    re.M)
KEYED = re.compile(
    r"(?:result_pattern|record_id_pattern|--id-pattern)[\"']?\s*[:=]?\s*"
    r"(?:\"((?:[^\"\\\n]|\\.)+)\"|'((?:[^'\n]|'')+)'|`([^`\n]+)`)")


def json_string(body):
    try:
        return json.loads(f'"{body}"')
    except ValueError:
        return None


def text_patterns(text, where):
    for m in QUOTED_SLASH.finditer(text):
        double, single, tick, bare = m.groups()
        if double is not None:
            yield double[1:-1], 0, None, where     # as written
            unescaped = json_string(double)
            if unescaped is not None:
                yield unescaped[1:-1], 0, None, where
        elif single is not None:
            yield single.replace("''", "'")[1:-1], 0, None, where
        else:
            yield (tick or bare)[1:-1], 0, None, where
    for m in KEYED.finditer(text):
        double, single, tick = m.groups()
        if double is not None:
            yield double, 0, None, where
            unescaped = json_string(double)
            if unescaped is not None:
                yield unescaped, 0, None, where
        elif single is not None:
            yield single.replace("''", "'"), 0, None, where
        else:
            yield tick, 0, None, where


# Patterns the scripts build at run time; the literals above cannot show them.
def dynamic_patterns():
    needles = ["ORD-1042", "42", "3.5", "a.b", "é", "user_7", "$5", "C++",
               "x-1", "٣", "😀", "ß", "(a)", "a b", "[x]", "100%"]
    for needle in needles:
        # _common.found_in
        yield (r"(?<![\w.\-])" + re.escape(needle) + r"(?![\w.\-])", 0, None,
               "scripts/_common.py:found_in")
        # seal_record's versioned file name
        yield (re.escape(needle.casefold()) + r"-v(\d+)\.jsonl", 0, None,
               "scripts/seal_record.py:pattern")
    markers = ["{{user}}", "{{history}}", "${NAME}", "<<Q>>", "{{turn.1}}"]
    # _history._ENTRY_RE and run_cases' marker pattern
    yield ("|".join(re.escape(m) for m in markers), 0, None,
           "scripts/_history.py:_ENTRY_RE")
    yield ("|".join(re.escape(m) for m in sorted(markers, key=len, reverse=True)),
           0, None, "scripts/run_cases.py:pattern")


def text_bank():
    """Lines and paragraphs from the repository: the kind of text the patterns
    meet. Read in a fixed order so that a seed means the same bank."""
    bank = []
    roots = [ROOT / "examples", ROOT / "docs", ROOT / "skills", ROOT / "README.md"]
    files = []
    for root in roots:
        if root.is_file():
            files.append(root)
        else:
            files.extend(sorted(p for p in root.rglob("*") if p.is_file() and
                                p.suffix in (".md", ".yaml", ".json", ".jsonl",
                                             ".txt", ".py")))
    for path in files:
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        lines = text.split("\n")
        bank.extend(line for line in lines[::7] if line.strip())
        bank.extend("\n".join(lines[i:i + 6]) for i in range(0, len(lines), 60))
    bank += [
        "Your order ORD-1042 ships on 2026-12-07; total $1,234.50 (3 items).",
        "- one\n- two\n* three\n1. four\n## five\n**bold**",
        "run-id: regression-20261207T101500Z, model claude-fable-5-2",
        "dataset_version: 3   # bumped\nprelook_fixes: []\nexpect:\n  a: 1\n",
        "الضيف وللضيف كضيف ضيف", "Temperature is 21 °C, or 70°F.",
        "X-CSRF-Token: abc; Origin not allowed; cross-site request",
        "```json\n{\"a\": 1}\n```", "T12:30:45.123456Z", "+0530", "1,234,567.89e3 kg",
        "", "\n", "a", "USER_7 user-7 usr_12345678901234",
    ]
    return bank


def corpus_records(seed):
    rng = random.Random(seed)
    found = []
    for path in sorted((ROOT / "scripts").glob("*.py")):
        found.extend(python_patterns(path))
    found.extend(dynamic_patterns())
    for path in sorted((ROOT / "tests").rglob("*.py")):
        found.extend(python_patterns(path))
    for sub in ("docs", "examples", "skills", "agents", "tests"):
        for path in sorted((ROOT / sub).rglob("*")):
            if path.is_file() and path.suffix in (
                    ".md", ".yaml", ".yml", ".json", ".jsonl", ".txt", ".example"):
                try:
                    text = path.read_text(encoding="utf-8")
                except (UnicodeDecodeError, OSError):
                    continue
                found.extend(text_patterns(text, path.relative_to(ROOT).as_posix()))
    found.extend(text_patterns((ROOT / "README.md").read_text(encoding="utf-8"),
                               "README.md"))
    seen, unique = set(), []
    for pattern, flags, repl, where in found:
        if (pattern, flags, repl) not in seen:
            seen.add((pattern, flags, repl))
            unique.append((pattern, flags, repl, where))
    bank = text_bank()
    chars = ASCII_CHARS + list("éß٣😀")
    for pattern, flags, repl, where in unique:
        texts = sampled_texts(rng, pattern, flags, chars, 6)
        texts += rng.sample(bank, 8)
        texts += [random_text(rng, chars)]
        for i, text in enumerate(texts):
            # the two flag settings user patterns run under: as written
            # (score_answer, run_cases, sim_replay, score_authz) and with
            # IGNORECASE (validate_cases)
            for extra in ((0, re.I) if where.startswith(("tests", "docs", "examples",
                                                         "skills", "agents",
                                                         "README")) else (0,)):
                yield record(pattern, flags | extra, text,
                             repl if repl is not None else "<\\g<0>>",
                             {"w": where} if i == 0 and not extra else None)


def targeted_cases(seed):
    """(pattern, flags, text, repl): the cases a reviewer aimed at the port's
    seams (2026-12-07), which a random triple seldom reaches: long texts and
    deep stacks, case-insensitive backreferences past the BMP, word
    boundaries beside astral characters, repeat counts at the limit, a
    hundred groups against octal escapes, split with groups and empty
    matches, verbose mode around classes, lookbehind inside repeats, and the
    literal-prefix search on long two-letter texts."""
    rng = random.Random(seed)
    out = []

    def add(p, t, f=0, r="<\\g<0>>"):
        out.append((p, f, t, r))

    # long texts, deep stacks
    add(r"(a|b)*c", "ab" * 40000 + "c")
    add(r"(?:a|b)*?c", "ab" * 40000 + "c")
    add(r"((a)|(b))*c", "ab" * 30000 + "c", r="\\1\\2\\3")
    add(r"((a)|(b))*?c", "ab" * 30000 + "c", r="\\1\\2\\3")
    add(r"((?:a|b)(?<=b))*", "ab" * 20000)
    add(r"(?:(?<=(a))b|a)+", "ab" * 20000, r="\\1")
    add(r"(?:(?<!(b))a|b)+?$", "ab" * 20000)
    add(r"^(\w+\s?)*$", "word " * 5000)
    add(r"(x+x+)+y", "x" * 18)
    add(r"(\w+)\s+\1", ("abc " * 3000) + "zz zz")
    add(r"(.)\1*", "aaabbbccc" * 3000)
    add(r"(?s).*?(\d)", "x" * 100000 + "5")
    add(r"(?:a{2}|b){3,}c", ("aab" * 30000) + "c")
    add(r"(?:(a)|b)*", ("ab" * 50000), r="\\1")
    add(r"(a?){1000,}b", "a" * 1500 + "b")
    add(r"(?:a*?b*?)*c", "ab" * 3000 + "c")
    add(r"(?:a|b|ab){0,50000}?$", "ab" * 30000)
    # astral and case-insensitive backreferences
    for t in ["\U00010400\U00010428", "\U00010428\U00010400",
              "\U0001e900\U0001e922", "ſsSs", "ǅǆǄ", "Σσς", "ẞ\xdf"]:
        add(r"(?i)(.)\1", t)
        add(r"(?i)(?P<x>.)(?P=x)", t)
        add(r"(?i)(.+)\1", t + t.swapcase())
        add(r"(?ia)(.)\1", t)
    # \b beside astral characters
    for t in ["😀a😀", "a\U00010400", "\U0001d7d8x", "\U0001d7d8 ", "x\U0001f600",
              "\U00020000\U00020001 a", "áb", "\U000e0001a"]:
        for p in [r"\b", r"\B", r"\b\w+\b", r"(?a)\b", r"(?a)\B\w"]:
            add(p, t)
    # repeat counts at the limit
    for p in [r"a{4294967294}", r"a{0,4294967294}", r"(?:ab){1,4294967294}",
              r"a{4294967295}", r"a{4294967296}", r"a{1,4294967295}",
              r"a{2,4294967294}?b", r"(?:a{0,4294967294}){0,4294967294}b",
              r"a{,4294967294}", r"a{4294967294,}"]:
        add(p, "aaab")
    # many groups: octal escape or backreference
    g120 = "(a)" * 120
    for tail in [r"\10", r"\99", r"\100", r"\119", r"\120", r"\12a", r"\0", r"\00",
                 r"\000", r"\8", r"\08", r"\9", r"\118", r"\1000"]:
        add(g120 + tail, "a" * 125 + "@\x00\x08" + "8", r="\\g<110>\\100\\99\\0")
    add(r"(a)" + r"\8", "a8")
    add(r"(a)(b)(c)(d)(e)(f)(g)(h)\8", "abcdefghh", r="\\8\\9")
    add(r"(a)", "a", r="\\8")
    add(r"[\8]", "8")
    add(r"[\0\08\9]", "\x008")
    add(r"\0\07\077\0777", "\x00\x07?\x3f7")
    # split with groups and empty matches
    for p in [r"(\b)|(x*)", r"(?=b)", r"(a)|", r"(x)*", r"(?:(a)|(b))??", r"\b",
              r"(\B)", r"$|(\s)", r"(?m)^"]:
        for t in ["ab cd", "", "abxba", "a\nb\n", "xx"]:
            add(p, t, r="[\\g<0>]")
    # verbose mode, with # and spaces in and around classes and repeats
    for p in ["(?x)[#] a", "(?x)[ #]b", "(?x)a#c[\nb", "(?x)a [#] # [ comment\n b",
              "(?x)[\\#]x", "(?x)a{2 }", "(?x)a{ 2}", "(?x)a {2}", "(?x)(?P< n >a)",
              "(?x)\\ a", "(?x)a\\\n", "(?x)[a-#]", "(?x)(?#x)a", "(?x)a(?x: b)",
              "(?x)a(?-x: b)", "(?x)a  # c\n  ?"]:
        for t in ["#", " #a", "ab", "a b", "#x", "aa"]:
            add(p, t)
    # empty matches in iteration
    for p in [r"x*", r"\b|a", r"a|\b", r"(?=a)|a", r"a??", r"(?<=a)", r"(?:)", r"$",
              r"\Z|a", r"(?m)$"]:
        for t in ["abxd", "aa", "", "a\n", "xax"]:
            add(p, t, r="-")
    # lookbehind inside repeats
    for p in [r"(?:(?<=a)a)+", r"((?<=(a))a|b)*", r"(?:a(?<=a)){2,}?",
              r"(?:(?<!a)b|a)*?c", r"((?<=ab)c|a|b)+", r"(?:(?<=(.))\1)+",
              r"(?:a(?=(b))\1)*"]:
        for t in ["aaab", "ababc", "aabbc", "abcabc", "aabb" * 10]:
            add(p, t, r="\\g<0>")
    # IGNORECASE over ranges and big classes
    for p in [r"(?i)[\x00-\U0010ffff]", r"(?i)[^\x00-\U0010ffff]", r"(?i)[k-k]",
              r"(?i)[K]", r"(?i)[^k]", r"(?i)[a-z]+", r"(?i)[\U00010400-\U0001044f]+",
              r"(?i)[^Ā-￿]", r"(?i)[\ud800-\udfff]", r"(?ia)[k]"]:
        for t in ["KKk", "\U00010428\U00010400", "İi", "\ud800"]:
            add(p, t)
    for f in [re.I, re.M | re.S, re.X | re.I, re.A | re.I]:
        add(r"(?-i:a)B", "Ab", f)
        add(r"(?i:a)b", "AB", f)
        add(r"(?u)a", "a", f)
    # the literal-prefix search with overlaps, on long texts
    for _ in range(400):
        lit = "".join(rng.choice("ab") for _ in range(rng.randint(2, 12)))
        tail = rng.choice(["", "(b)", "\\w", "(?=a)", "a*b", "(a|b)", "$", "(?!a)",
                           "\\b"])
        head = rng.choice(["", "(", "(?:", "(?P<g>"])
        if head:
            k = rng.randint(1, len(lit))
            pat = head + lit[:k] + ")" + lit[k:] + tail
        else:
            pat = lit + tail
        text = "".join(rng.choice("ab") for _ in range(rng.choice([50, 300, 2000])))
        if rng.random() < 0.5:
            text += lit
        add(pat, text, rng.choice([0, 0, 2, 8]))
    # long astral texts: positions and slices in code points
    astral = ["a", "b", "😀", "\U00010400", "\U00010428", " ", "\n", "é",
              "\U0001d7d8"]
    for _ in range(150):
        text = "".join(rng.choice(astral) for _ in range(rng.choice([500, 3000])))
        pat = rng.choice([
            r"\w+", r"(?i)\U00010400+", r"(.)\1", r"(?i)(\w)\1", r"\b\w", r"😀(\w*)",
            r"[^\w\s]+", r"(?s).{3}$", r"(?m)^\W*$", r"(?<=😀)\w", r"\B",
            r"(\U0001d7d8|a)+"])
        add(pat, text,
            r="[\\1]" if "(" in pat and "(?i)\\U" not in pat else "[\\g<0>]")
    # lookbehind holding repeats, groups and assertions
    for p in [r"(?<=(?:(a)|b){3})c", r"(?<=(?:a(b)){2})c", r"(?<!(?:ab){2})c",
              r"(?<=\b)a", r"(?<=^)a", r"(?m)(?<=^)a", r"(?<=a(?=b))b",
              r"(?<=(?<=a)b)c", r"(?<=(?<!a)b)c", r"(?<=a|bc)d", r"(?<=(a)|(b))c",
              r"(a)(?<=(?(1)a|b))", r"(?<=[^\n]{3})x", r"(?<=\d{2})x",
              r"(?<=(?i:A))b", r"(?<=.)(?<!\n)x", r"(?:(?<=a)|(?<=b))+c",
              r"(?:x(?<=(x))){2,5}"]:
        for t in ["abac", "abbc", "babababc", "a\nax", "12x", "Ab", "xxxxxxc",
                  "bcd", "aabbcc", "ababc"]:
            add(p, t, r="\\g<0>")
    # MIN_UNTIL and MAX_UNTIL nested, minimum above zero
    for p in [r"(?:(a)|b){2,}?c", r"(?:(?:a|b){2,3}){2,}c", r"((?:a|b)+?){3}c",
              r"(?:a(?:b|c)*?){2,4}?d", r"(?:(a+?)b){3,}", r"((a)|b)+?\2",
              r"(?:(a)|(b))*?(?(1)c|d)"]:
        for n in [5, 200, 3000]:
            t = "".join(rng.choice("abc") for _ in range(n)) + rng.choice(
                ["c", "d", ""])
            add(p, t, r="\\g<0>")
    # templates: group numbers near the limit, odd spellings
    add("(a)" * 100, "a" * 100, r="\\100\\g<100>\\99")
    add("(a)", "a", r="\\g<0x1>")
    add("(a)", "a", r="\\g<١>")
    add("(a)", "a", r="\\g<1_>")
    add("(?P<a>x)", "x", r="\\g<a>\\g<1>\\0\\00\\01\\011\\0111")
    # global flags and verbose mode at the start of the pattern
    for p in ["(?x) (?i)a", "(?x)#c\n(?i)a", "(?x)(?#c)(?i)a", "(?#c)(?i)a",
              "(?i)(?x) a", "a(?i)", "(?i)a|(?m)b", "(?x)\n\t(?s).", "(?x)(?i) #\n a",
              "((?i)a)", "(?i:(?x)a)", "(?au)a", "(?a)(?u)a", "(?ia)K", "(?x)[ ] ]",
              "(?x)[^ ]", "(?x)a{1, 2}", "(?x)a{1 ,2}", "(?x)(? i)a", "(?x)( ?i)a",
              "(?x)\\ ", "(?x)a #\\\nb"]:
        for t in ["a", "A", " a", "b\n", "K", "a  b", " ]"]:
            add(p, t, r="-")
    for f in [re.A | re.U, re.L, re.T, re.I | re.A, re.X | re.I]:
        add("a", "a", f, "-")
    # atomic groups and possessive quantifiers (3.11; stage 5-C): deep
    # stacks, captures in branches (CPython keeps a failed alternative's
    # start mark), zero-width bodies, the required count, inside repeats
    add(r"(?:a|b)*+c", "ab" * 40000 + "c")
    add(r"(?>(?:a|b)*)c", "ab" * 40000 + "c")
    add(r"((a)|(b))*+c", "ab" * 30000 + "c", r="\1\2\3")
    add(r"(?:(a)|b)++", "ab" * 50000, r="\1")
    add(r"(?>x+x+)+y", "x" * 18)
    add(r"(x++x+)+y", "x" * 18)
    add(r"(?:a|)*+", "a" * 5000 + "b")
    add(r"^(?>\w+\s?)*$", "word " * 5000)
    for p in [r"a*+", r"a++b", r"a?+a", r"a{1,2}+a", r"a{2}+", r"(?:ab)*+",
              r"(?:ab)*+ab", r"(?:a|ab)++b", r"(?:a|ab){1,3}+b",
              r"(?:ab){2,3}+ab", r"(?>a|ab)c", r"x(?>a|ab)c", r"(?>a+)b",
              r"(?>a*?)", r"(?>a*?)b", r"(?>(a)|b)*", r"(?>(a)|b)(?(1)x|y)",
              r"(?>(a+))\1", r"(?:(a)|b)*+", r"(?:(a)|(b))++",
              r"(?:x|(a)|b)++c", r"(?:(a)|b){3}+", r"(?:(a)|b){2,}+c",
              r"(?:(?>(a)|b)c)*", r"(?:x(?>(a)|(b))*+)+", r"(?:(?:ab|a)++b)*c",
              r"(?:(a|ab)++)*", r"(?:)++", r"(?:\b)*+a", r"(?:$)*+",
              r"(?:(?=a))++a", r"(?:a?){3,}+b", r"(?:a??)*+", r"(\b|a)*+",
              r"(?:a?)*+x", r"(?:a|)*+b", r"(?:|a)*+", r"(?<=(?>ab))c",
              r"(?<=a{2}+)b", r"(?<!(?>a|b))c", r"(?=(?>a+))a", r"(?!(?>a+)b)",
              r"(?i)[a-z]++\d", r"(?i)ſ*+s", r"(?i)(?>K|k)+", r"(?s)(?>.*)x",
              r"(?m)(?>^a$\n?)++", r"(?x) (?> a | b ) ++ c", r"\d++\.?+\d*+",
              r"(?>(?P<n>a))(?P=n)", r"(?>a)*+", r"(?>(?>a|b)+)c",
              r"(?:(?>a*)|b)*c", r"(a*+)*", r"(?:(a)*+b)*", r"((?:a|b)*+)\1",
              r"(?>(a)(b)?)+", r"(?>[^\n]*+\n)*+$"]:
        for t in ["", "a", "aa", "aab", "ab", "abab", "aaab", "abc", "abx",
                  "ababc", "abababababc", "xaabc", "xabc", "aaa", "b",
                  "bac", "kKk", "ſss", "12.5", "1.", "a\na\nb", "a\na\n",
                  "aabb abab", "ac", "abcd"]:
            add(p, t, r=r"\g<0>")
    # errors and positions around the new syntax
    for p in [r"a*+*", r"a**+", r"a*?+", r"a++?", r"a+++", r"(?>", r"(?>a",
              r"(?>)", r"(?>a)+?+", r"a{2,1}+", r"a{,}+", r"{1}+", r"^*+",
              r"(?<=a++)b", r"(?<=(?>a|bc))d", r"(?>a))", r"x{2}++",
              r"(?>(?P<n>a)(?P=n))", r"(?>(a)\2)", r"(?P<n>(?>(?P=n)))"]:
        add(p, "aab", r="-")
    for f in [re.T, re.T | re.I]:
        for p in [r"a*+", r"(?:ab)++", r"(?>a)", r"(?>a)b"]:
            add(p, "aab", f, "-")
    return out


def targeted_records(seed):
    for pattern, flags, text, repl in targeted_cases(seed):
        yield record(pattern, flags, text, repl)


def all_chars():
    """Every code point but the surrogates, in order: the text the `tables`
    records were measured on. The TS side builds the same string."""
    return "".join(chr(c) for c in range(0x110000) if not 0xD800 <= c <= 0xDFFF)


def tables_records():
    text = all_chars()
    for pattern, flags in (
            (r"\w", 0), (r"\d", 0), (r"\s", 0), (r"\w", re.A), (r"\d", re.A),
            (r"\s", re.A), (r"\W", 0), (r"[^\W\d_]", 0), (r"[a-z]", re.I),
            (r"[^\W\d_]", re.I), (r"\w", re.I), (r"[a-z]", re.I | re.A)):
        runs = [list(m.span())
                for m in re.finditer(f"(?:{pattern})+", text, flags)]
        yield {"k": "allchars", "p": pattern, "f": flags, "runs": runs}
    yield {"k": "boundaries", "p": r"\b",
           "starts": [m.start() for m in re.finditer(r"\b", text)]}
    for sample_text in ("".join(chr(c) for c in range(0x250)),
                        "a.b*c[d]-e f#g\n~&\t\r\v\f\\ é_\U0001f600/\"'<>@!%,:;=`",
                        "", "C++ (a|b) {1,2}? ^$"):
        yield {"k": "escape", "t": sample_text, "o": re.escape(sample_text)}
    cased = [c for c in range(0x110000)
             if chr(c).lower() != chr(c) or chr(c).upper() != chr(c)
             or chr(c).casefold() != chr(c) or chr(c).title() != chr(c)]
    fold_text = "".join(chr(c) for c in cased) + "0_ \n"
    yield {"k": "foldtext", "t": fold_text}
    for c in cased:
        ch = re.escape(chr(c))
        row = {"k": "fold", "c": c}
        for name, pattern, flags in (
                ("lit", ch, re.I), ("set", f"[{ch}\\x00]", re.I),
                ("rng", f"[{ch}-{ch}\\x00]", re.I), ("not", f"[^{ch}]", re.I),
                ("alit", ch, re.I | re.A), ("aset", f"[{ch}-{ch}\\x00]", re.I | re.A),
                ("ref", f"(?:({ch})|.)\\1", re.I)):
            hits = [m.start() for m in re.finditer(pattern, fold_text, flags)]
            if name == "not":
                # stored as the misses: far shorter
                hits = sorted(set(range(len(fold_text))) - set(hits))
            row[name] = hits
        yield row


def main():
    global TRIPLE_SECONDS  # noqa: PLW0603 - one process, one mode
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("mode", choices=["random", "corpus", "tables", "targeted"])
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--count", type=int, default=10000)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    signal.signal(signal.SIGALRM, on_alarm)
    # re's FutureWarning and DeprecationWarning have no counterpart in the port
    warnings.simplefilter("ignore")
    meta = {"mode": a.mode, "seed": a.seed, "python": sys.version.split()[0],
            "unicode": unicodedata.unidata_version,
            "triple_seconds": TRIPLE_SECONDS, "max_iter": MAX_ITER}
    if a.mode == "random":
        meta["count"] = a.count
        records = random_records(a.seed, a.count)
    elif a.mode == "corpus":
        records = corpus_records(a.seed)
    elif a.mode == "targeted":
        # long texts on purpose: CPython needs more than the fuzz budget
        TRIPLE_SECONDS = 8
        meta["triple_seconds"] = TRIPLE_SECONDS
        records = targeted_records(a.seed)
    else:
        records = tables_records()
    write_records(a.out, meta, records)


if __name__ == "__main__":
    main()

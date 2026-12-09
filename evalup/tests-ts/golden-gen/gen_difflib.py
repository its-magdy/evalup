"""Goldens for scripts/_difflib.ts: SequenceMatcher opcodes (autojunk on and
off), grouped opcodes and unified_diff, from CPython 3.11's difflib. Random
sequences over small alphabets, so long equal runs, repeats and the >= 200
element autojunk path all occur. Same format and flags as the other
generators (_genlib.py)."""

import difflib

from _genlib import cli, rng, write

ALPHABETS = [["a", "b"], ["a", "b", "c", "d"],
             ["x\n", "y\n", "z", "\U0001F600\n", "é\n"],
             [str(i) for i in range(30)]]


def seq(r, alphabet, n):
    return [r.choice(alphabet) for _ in range(n)]


def mutate(r, base, alphabet):
    out = list(base)
    for _ in range(r.randint(0, max(1, len(out) // 5))):
        op = r.random()
        pos = r.randint(0, len(out))
        if op < 0.4:
            out.insert(pos, r.choice(alphabet))
        elif op < 0.8 and out:
            del out[min(pos, len(out) - 1)]
        elif out:
            out[min(pos, len(out) - 1)] = r.choice(alphabet)
    return out


def records(seed, count):
    r = rng(seed, "difflib")
    for _ in range(count):
        alphabet = r.choice(ALPHABETS)
        big = r.random() < 0.15
        n = r.randint(190, 400) if big else r.randint(0, 40)
        a = seq(r, alphabet, n)
        if r.random() < 0.7:
            b = mutate(r, a, alphabet)
        else:
            b = seq(r, alphabet, r.randint(0, n + 5))
        ctx = r.choice([0, 1, 3, 5])
        sm = difflib.SequenceMatcher
        yield {
            "a": a, "b": b, "n": ctx,
            "opcodes": difflib.SequenceMatcher(None, a, b).get_opcodes(),
            "opcodes_nojunk": sm(a=a, b=b, autojunk=False).get_opcodes(),
            "grouped": list(sm(None, a, b).get_grouped_opcodes(ctx)),
            "unified": list(difflib.unified_diff(a, b, "a/f", "b/f", n=ctx)),
        }


def main():
    a = cli("difflib", 3000)
    n = write(a.out, "gen_difflib.py", a.seed, records(a.seed, a.count))
    print(f"{a.out}: {n} records")


if __name__ == "__main__":
    main()

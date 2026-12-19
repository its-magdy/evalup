// Unit tests for scripts/_pyre.ts: the clock, the refusals, code-point indices, and the API's shape. Agreement
// with CPython on what a pattern matches is pyre-golden.test.ts's job, not this file's.
import { describe, expect, test } from "bun:test";

import * as re from "../scripts/_pyre.ts";

/** Run `fn`, which must throw RegexTimeout; return how long it took in ms. */
function timedOut(fn: () => unknown): number {
  const started = performance.now();
  let result: unknown;
  let thrown: unknown;
  try {
    result = fn();
  } catch (exc) {
    thrown = exc;
  }
  const elapsed = performance.now() - started;
  // a runaway must throw: a returned value, null included, would be a wrong answer
  expect(result).toBeUndefined();
  expect(thrown).toBeInstanceOf(re.RegexTimeout);
  return elapsed;
}

const QUICK = { timeout: 0.25 } as const;
// generous: the bound is "about the timeout", and a loaded CI machine is slow to notice
const SLACK_MS = 1500;

describe("the step clock", () => {
  test("(a+)+$ on a long non-matching input throws RegexTimeout", () => {
    expect(timedOut(() => re.search("(a+)+$", `${"a".repeat(64)}b`, 0, QUICK))).toBeLessThan(SLACK_MS);
  });

  test("the handoff doc's case: the true answer is a match, the engine never says no match", () => {
    // Bun's own RegExp returns null here after ~0.6 s. The answer is a match (the second branch), reached only
    // after the first branch's exponential failure; within the bound the only honest result is a timeout.
    const text = `${"a".repeat(200)}b`;
    expect(timedOut(() => re.search("^(?:(a+)+$|a+b)", text, 0, QUICK))).toBeLessThan(SLACK_MS);
    // and on an input small enough to finish, it is the match
    expect(re.search("^(?:(a+)+$|a+b)", `${"a".repeat(12)}b`)?.span()).toEqual([0, 13]);
  });

  test("nested quantifiers", () => {
    const text = `${"a".repeat(80)}!`;
    for (const pattern of ["(a*)*b", "(a|aa)+$", "(?:a+)+b", "(a+)*?c", "((a+)|(a+)?)+$", "(.*a){20}x"]) {
      expect(timedOut(() => re.search(pattern, text, 0, QUICK))).toBeLessThan(SLACK_MS);
    }
  });

  test("backreference blowups", () => {
    const text = "a".repeat(300);
    for (const pattern of ["^(a+?)\\1*(a+?)\\2*(a+?)\\3*(a+?)\\4*b", "(a*)*\\1b", "^(?:(a+)\\1?)+$b"]) {
      expect(timedOut(() => re.search(pattern, text, 0, QUICK))).toBeLessThan(SLACK_MS);
    }
  });

  test("long inputs: the single-character loops are counted too", () => {
    const megabyte = "a".repeat(1 << 20);
    // one greedy run per start position, a megabyte each: no opcode dispatch between them to speak of
    expect(timedOut(() => re.search("a*b", megabyte, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.search("[^b]*?b", megabyte, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.search("(a+)+$", `${megabyte}b`, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.search("(?i)(?:a|b)*c", megabyte, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.findall("(a*)*$", `${megabyte}b`, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.sub("(a|b)*c", "", megabyte, 0, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.split("(a+)+c", megabyte, 0, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => Array.from(re.finditer("(a+)+c", megabyte, 0, QUICK)))).toBeLessThan(SLACK_MS);
  });

  test("a deep match (one context per repeat) is bounded like any other", () => {
    // 200,000 iterations deep before the tail fails, at every start position: CPython's heap stack, ported
    const text = "a".repeat(200000);
    expect(timedOut(() => re.search("(?:ab?)*c", text, 0, QUICK))).toBeLessThan(SLACK_MS);
    expect(re.fullmatch("(?:ab?)*", text)?.end()).toBe(200000);
  });

  test("runBounded's default is REGEX_TIMEOUT_S, and the message names it", () => {
    expect(re.REGEX_TIMEOUT_S).toBe(2.0);
    expect(re.CLOCK_CHECK_STEPS).toBe(4096);
    const started = performance.now();
    let message = "";
    try {
      re.runBounded(() => re.search("(a+)+$", `${"a".repeat(64)}b`));
    } catch (exc) {
      expect(exc).toBeInstanceOf(re.RegexTimeout);
      message = (exc as Error).message;
    }
    const elapsed = performance.now() - started;
    expect(message).toBe("regex did not finish within 2s");
    expect(elapsed).toBeGreaterThan(1900);
    expect(elapsed).toBeLessThan(2000 + SLACK_MS);
  });

  test("a bare call has no bound, as in Python; timeout: null says the same", () => {
    // ~2^20 steps, hundreds of clock checks: the same search throws under a 1 ms bound and finishes without one
    const text = `${"a".repeat(20)}b`;
    expect(() => re.search("(a+)+$", text, 0, { timeout: 0.001 })).toThrow(re.RegexTimeout);
    expect(re.search("(a+)+$", text)).toBeNull();
    expect(re.search("(a+)+$", text, 0, { timeout: null })).toBeNull();
    expect(re.search("(a+)+$", text, 0, {})).toBeNull();
  });

  test("a timeout that is not a finite number of 0 or more is refused, never a silent no-bound", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      expect(() => re.search("a", "a", 0, { timeout: bad })).toThrow(RangeError);
      expect(() => re.compile("a").finditer("a", { timeout: bad })).toThrow(RangeError);
      expect(() => re.runBounded(() => 1, bad)).toThrow(RangeError);
    }
    expect(() => re.search("a", "a", 0, { timeout: "2" as unknown as number })).toThrow(RangeError);
    expect(re.search("a", "a", 0, { timeout: 0.5 })).not.toBeNull();
  });

  test("a one-character literal over a long run of it meets the clock in every method", () => {
    // every position is a match found by the search's prefix scan alone: the matcher's dispatch loop never runs
    const text = "a".repeat(4_000_000);
    const tiny = { timeout: 0.002 } as const;
    expect(timedOut(() => re.findall("a", text, 0, tiny))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.sub("a", "b", text, 0, 0, tiny))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.split("a", text, 0, 0, tiny))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => Array.from(re.finditer("a", text, 0, tiny)))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.findall("(a)", text, 0, tiny))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.findall("ab", text, 0, tiny))).toBeLessThan(SLACK_MS);
    expect(timedOut(() => re.runBounded(() => re.findall("a", text), 0.002))).toBeLessThan(SLACK_MS);
  });

  test("a call's own timeout counts the engine's time, not the consumer's or the callable's", () => {
    const busy = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // stands for the caller's own work
      }
    };
    const text = `${"x".repeat(10000)}1`.repeat(3);
    // A 0.5 s bound, and 400 ms of the caller's work after each match: counted, the first two alone pass the bound
    // by 300 ms before the third scan, while the engine's own three scans have the whole 500 ms. At 0.1 s and 150 ms
    // a loaded machine's scans outran the bound (#267), as the other timing tests' did before #264.
    const bound = { timeout: 0.5 } as const;
    const seen: number[] = [];
    for (const m of re.finditer("\\d", text, 0, bound)) {
      seen.push(m.start());
      busy(400);
    }
    expect(seen).toEqual([10000, 20001, 30002]);
    let calls = 0;
    const replaced = re.sub(
      "\\d",
      () => {
        calls += 1;
        busy(400);
        return "-";
      },
      text,
      0,
      0,
      bound,
    );
    expect(calls).toBe(3);
    expect(replaced.length).toBe(text.length);
    // an iterator left idle before its first match is not timed either
    const idle = re.finditer("\\d", text, 0, bound);
    busy(700);
    expect(Array.from(idle).length).toBe(3);
  });

  test("runBounded is SIGALRM's wall clock: the consumer's and the callable's time count", () => {
    const busy = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // stands for the caller's own work
      }
    };
    const text = `${"x".repeat(100)}1`.repeat(5);
    // Spins of 600 ms under a 1 s deadline: two matches fit and a third does not. At 60 ms under 0.1 s a loaded
    // machine's 40 ms of delay made it one (stage 6, lane 5's verify); the margin is now 400 ms.
    let seen = 0;
    expect(() =>
      re.runBounded(() => {
        for (const _ of re.finditer("\\d", text)) {
          seen += 1;
          busy(600);
        }
      }, 1.0),
    ).toThrow("regex did not finish within 1s");
    expect(seen).toBe(2);
    let calls = 0;
    expect(() =>
      re.runBounded(
        () =>
          re.sub(
            "\\d",
            () => {
              calls += 1;
              busy(600);
              return "-";
            },
            text,
          ),
        1.0,
      ),
    ).toThrow(re.RegexTimeout);
    expect(calls).toBe(2);
    // an iterator made inside keeps that deadline when it is consumed outside
    const escaped = re.runBounded(() => re.finditer("\\d", text), 0.05);
    busy(80);
    expect(() => Array.from(escaped)).toThrow(re.RegexTimeout);
  });

  test("a pattern that finishes is not disturbed by the clock", () => {
    // A megabyte scan that finishes, under a bound it never nears: the clock's checks must not change the answer.
    // Not QUICK: the scan alone outran 0.25 s on a loaded machine (stage 6, three lanes' full runs), which tested
    // the machine, not the clock.
    const text = `${"word ".repeat(200000)}end`;
    expect(re.findall("\\bend\\b", text, 0, { timeout: 10 })).toEqual(["end"]);
  });

  test("runBounded shares one deadline across calls, as _common.run_bounded does", () => {
    const text = `${"a".repeat(14)}b`;
    const started = performance.now();
    let calls = 0;
    let thrown: unknown;
    try {
      re.runBounded(() => {
        // each call alone takes far less than the bound
        for (;;) {
          re.search("(a+)+$", text);
          calls += 1;
        }
      }, 0.3);
    } catch (exc) {
      thrown = exc;
    }
    expect(thrown).toBeInstanceOf(re.RegexTimeout);
    expect((thrown as Error).message).toBe("regex did not finish within 0.3s");
    expect(calls).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(300 + SLACK_MS);
    // and the deadline is gone afterwards
    expect(re.search("a", "a")).not.toBeNull();
  });

  test("runBounded: a short call that starts after the deadline throws too", () => {
    expect(() =>
      re.runBounded(() => {
        const until = performance.now() + 30;
        while (performance.now() < until) {
          // busy: stands for work between two regex calls
        }
        return re.search("a", "a");
      }, 0.01),
    ).toThrow(re.RegexTimeout);
  });

  test("runBounded returns the function's value, and a nested bound cannot extend the outer one", () => {
    expect(re.runBounded(() => re.findall("\\d+", "a1b22"))).toEqual(["1", "22"]);
    expect(() =>
      re.runBounded(() => re.runBounded(() => re.search("(a+)+$", `${"a".repeat(64)}b`), 30), 0.2),
    ).toThrow("regex did not finish within 0.2s");
  });
});

describe("refused constructs", () => {
  const refused: [string, string, number][] = [
    ["\\N{EM DASH}", "named character escape \\N{...}", 0],
    ["a[\\N{EM DASH}]", "named character escape \\N{...}", 2],
  ];
  for (const [pattern, construct, pos] of refused) {
    test(`${pattern} is refused by name and position`, () => {
      let thrown: unknown;
      try {
        re.compile(pattern);
      } catch (exc) {
        thrown = exc;
      }
      expect(thrown).toBeInstanceOf(re.PyReUnsupportedError);
      // a PyReError: a caller that reports an invalid regex reports this
      expect(thrown).toBeInstanceOf(re.PyReError);
      const error = thrown as re.PyReUnsupportedError;
      expect(error.message).toBe(`not supported by evalup's regex engine: ${construct} at position ${pos}`);
      expect(error.construct).toBe(construct);
      expect(error.pos).toBe(pos);
    });
  }

  test("refused through every entry point, never matched some other way", () => {
    expect(() => re.search("\\N{DIGIT ONE}", "1")).toThrow(re.PyReUnsupportedError);
    expect(() => re.sub("a\\N{DIGIT ONE}", "", "a1")).toThrow(re.PyReUnsupportedError);
    expect(() => re.findall("\\N{DIGIT ONE}", "1")).toThrow(re.PyReUnsupportedError);
  });

  test("what CPython itself refuses keeps CPython's message", () => {
    expect(() => re.compile("(?L)a")).toThrow("bad inline flags: cannot use 'L' flag with a str pattern at position 3");
    expect(() => re.compile("a(?i)b")).toThrow("global flags not at the start of the expression at position 1");
    expect(() => re.compile("(?<=a+)b")).toThrow("look-behind requires fixed-width pattern");
    let thrown: unknown;
    try {
      re.compile("a", re.LOCALE);
    } catch (exc) {
      thrown = exc;
    }
    expect(thrown).toBeInstanceOf(re.ReValueError);
    expect(thrown).not.toBeInstanceOf(re.PyReError);
    expect((thrown as Error).message).toBe("cannot use LOCALE flag with a str pattern");
    expect(() => re.compile("a", re.ASCII | re.UNICODE)).toThrow(re.ReValueError);
    expect(() => re.compile("a{4294967295}")).toThrow(re.ReOverflowError);
    expect(() => re.compile(`${"(".repeat(600)}a${")".repeat(600)}`)).toThrow(re.ReRecursionError);
  });

  test("nesting is bounded for every recursive construct, never a raw RangeError", () => {
    // CPython 3.11.14 at top level: RecursionError from 496 groups, from 992 conditionals
    const nest = (open: string, n: number): string => `(a)${open.repeat(n)}a${")".repeat(n)}`;
    for (const n of [1000, 2000, 20000, 100000]) {
      expect(() => re.compile(nest("(?(1)", n))).toThrow(re.ReRecursionError);
      expect(() => re.compile(nest("(?:", n))).toThrow(re.ReRecursionError);
      expect(() => re.compile(nest("(?=", n))).toThrow(re.ReRecursionError);
      expect(() => re.compile(nest("(?<=", n))).toThrow(re.ReRecursionError);
      expect(() => re.compile(nest("(?i:", n))).toThrow(re.ReRecursionError);
    }
    // and below the bound they compile and match
    expect(re.fullmatch(nest("(?(1)", 900), "aa")).not.toBeNull();
    expect(re.fullmatch(nest("(?:", 450), "aa")).not.toBeNull();  });

  test("a native RegExp is not a fallback: JavaScript-only syntax is an error", () => {
    expect(() => re.compile("(?<name>a)")).toThrow("unknown extension ?<n at position 1");
    expect(() => re.compile("\\p{L}")).toThrow("bad escape \\p at position 0");
    expect(() => re.compile("a\\k<n>")).toThrow("bad escape \\k at position 1");
  });
});

describe("positions are code points", () => {
  const text = "a😀b𐐀c"; // 5 code points, 7 UTF-16 units

  test("start, end and span", () => {
    const m = re.search("b", text);
    expect(m?.start()).toBe(2);
    expect(m?.end()).toBe(3);
    expect(re.search("c", text)?.span()).toEqual([4, 5]);
    expect(re.search("(😀)(.)(.)", text)?.span(3)).toEqual([3, 4]);
    expect(re.search("$", text)?.span()).toEqual([5, 5]);
  });

  test("an astral character is one character to . and to a class, a range and a repeat", () => {
    expect(re.fullmatch(".{5}", text)).not.toBeNull();
    expect(re.fullmatch(".{7}", text)).toBeNull();
    expect(re.findall(".", text)).toEqual(["a", "😀", "b", "𐐀", "c"]);
    expect(re.findall("[😀𐐀]", text)).toEqual(["😀", "𐐀"]);
    expect(re.findall("[\\U00010000-\\U0010ffff]+", "x😀𐐀y")).toEqual(["😀𐐀"]);
    expect(re.search("\\U0001F600{2}", "😀😀")?.span()).toEqual([0, 2]);
  });

  test("groups, split, sub and finditer slice by code point", () => {
    const m = re.search("(.)b(.)", text);
    expect(m?.groups()).toEqual(["😀", "𐐀"]);
    expect(m?.group(0)).toBe("😀b𐐀");
    expect(re.split("b", text)).toEqual(["a😀", "𐐀c"]);
    expect(re.sub("", "-", "😀𐐀")).toBe("-😀-𐐀-");
    expect(Array.from(re.finditer("", "😀𐐀"), (found) => found.span())).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
    expect(re.sub("(.)(.)", "\\2\\1", "😀a")).toBe("a😀");
  });

  test("a lone surrogate is one code point and never pairs with its neighbour's half", () => {
    const lone = "\udc00";
    expect(re.search(".", `${lone}a`)?.span()).toEqual([0, 1]);
    expect(re.findall(".", `😀${lone}`)).toEqual(["😀", lone]);
    expect(re.search("\\udc00", `a${lone}`)?.start()).toBe(1);
  });

  test("error positions count code points too", () => {
    let thrown: unknown;
    try {
      re.compile("😀𐐀(");
    } catch (exc) {
      thrown = exc;
    }
    expect((thrown as re.PyReError).pos).toBe(2);
    expect((thrown as Error).message).toBe("missing ), unterminated subpattern at position 2");
  });
});

describe("the re API", () => {
  test("Match: group, groups, groupdict, span, lastindex, lastgroup", () => {
    const m = re.search("(?P<key>\\w+)=(?P<value>\\d+)?(;)?", "x k=;");
    expect(m).not.toBeNull();
    if (m === null) return;
    expect(m.group()).toBe("k=;");
    expect(m.group(1)).toBe("k");
    expect(m.group("key")).toBe("k");
    expect(m.group(2)).toBeNull();
    expect(m.group(1, "value", 3)).toEqual(["k", null, ";"]);
    expect(m.groups()).toEqual(["k", null, ";"]);
    expect(m.groups("")).toEqual(["k", "", ";"]);
    expect(Array.from(m.groupdict())).toEqual([
      ["key", "k"],
      ["value", null],
    ]);
    expect(m.groupdict("-").get("value")).toBe("-");
    expect(m.start("value")).toBe(-1);
    expect(m.span(2)).toEqual([-1, -1]);
    expect(m.span()).toEqual([2, 5]);
    expect(m.lastindex).toBe(3);
    expect(m.lastgroup).toBeNull();
    expect(re.search("(?P<a>x)", "x")?.lastgroup).toBe("a");
    expect(re.search("x", "x")?.lastindex).toBeNull();
    expect(m.string).toBe("x k=;");
    expect(m.re.pattern).toBe("(?P<key>\\w+)=(?P<value>\\d+)?(;)?");
    expect(m.expand("\\g<key>:\\2:\\3")).toBe("k::;");
    expect(() => m.group(4)).toThrow(re.ReIndexError);
    expect(() => m.group("nope")).toThrow("no such group");
    expect(() => m.start(-1)).toThrow(re.ReIndexError);
  });

  test("Pattern: attributes and the three anchors", () => {
    const rx = re.compile("(?i)(a)(?P<b>b)?", re.M);
    expect(rx.pattern).toBe("(?i)(a)(?P<b>b)?");
    expect(rx.flags).toBe(re.I | re.M | re.U);
    expect(rx.groups).toBe(2);
    expect(Array.from(rx.groupindex)).toEqual([["b", 2]]);
    expect(rx.search("xAB")?.span()).toEqual([1, 3]);
    expect(rx.match("xAB")).toBeNull();
    expect(rx.match("ABx")?.span()).toEqual([0, 2]);
    expect(rx.fullmatch("ABx")).toBeNull();
    expect(rx.fullmatch("AB")?.span()).toEqual([0, 2]);
    expect(re.compile(rx)).toBe(rx);
    expect(() => re.compile(rx, re.I)).toThrow(re.ReValueError);
    expect(re.compile("a")).toBe(re.compile("a"));
    expect(re.compile("a")).not.toBe(re.compile("a", re.I));
  });

  test("findall follows the group count", () => {
    expect(re.findall("\\d", "a1b2")).toEqual(["1", "2"]);
    expect(re.findall("(\\d)|x", "1x")).toEqual(["1", ""]);
    expect(re.findall("(a)(b)?", "ab a")).toEqual([
      ["a", "b"],
      ["a", ""],
    ]);
  });

  test("sub and subn: templates, callables, counts", () => {
    expect(re.sub("(a)(b)?", "[\\1|\\2|\\g<0>]", "ab a")).toBe("[a|b|ab] [a||a]");
    expect(re.sub("a", "\\n\\\\", "a")).toBe("\n\\");
    expect(re.sub("a", "x", "aaa", 2)).toBe("xxa");
    expect(re.subn("a", "x", "aaa")).toEqual(["xxx", 3]);
    expect(re.sub("\\d+", (m) => String(Number(m.group()) * 2), "a 2 b 21")).toBe("a 4 b 42");
    expect(re.sub("x*", "-", "abxd")).toBe("-a-b--d-");
    expect(() => re.sub("a", "\\g<nope>", "b")).toThrow(re.ReIndexError);
  });

  test("a callable that returns something other than a string is Python's TypeError, raised after the last call", () => {
    const bad = (value: unknown) => (() => value) as unknown as () => string;
    expect(() => re.sub("a", bad(1), "xa")).toThrow("sequence item 1: expected str instance, int found");
    expect(() => re.sub("a", bad(1.5), "a")).toThrow("sequence item 0: expected str instance, float found");
    expect(() => re.sub("a", bad(true), "ba")).toThrow("sequence item 1: expected str instance, bool found");
    expect(() => re.sub("a", bad([1]), "a")).toThrow("sequence item 0: expected str instance, list found");
    expect(() => re.sub("a", bad({}), "a")).toThrow("sequence item 0: expected str instance, dict found");
    expect(() => re.sub("a", bad(1), "a")).toThrow(re.ReTypeError);
    // None is dropped by Python; null and undefined are dropped here
    expect(re.sub("a", bad(null), "xaya")).toBe("xy");
    expect(re.sub("a", bad(undefined), "xaya")).toBe("xy");
    let calls = 0;
    expect(() =>
      re.sub(
        "a",
        (() => {
          calls += 1;
          return calls;
        }) as unknown as () => string,
        "aaa",
      ),
    ).toThrow("sequence item 0: expected str instance, int found");
    expect(calls).toBe(3);
    expect(() => re.sub("a", "\\2", "b")).toThrow("invalid group reference 2 at position 1");
    expect(() => re.sub("a", "\\q", "b")).toThrow("bad escape \\q at position 0");
  });

  test("split: groups, maxsplit, empty matches", () => {
    expect(re.split(",", "a,b,c")).toEqual(["a", "b", "c"]);
    expect(re.split(",", "a,b,c", 1)).toEqual(["a", "b,c"]);
    expect(re.split("(,)|(;)", "a,b;c")).toEqual(["a", ",", null, "b", null, ";", "c"]);
    expect(re.split("x*", "axbc")).toEqual(["", "a", "", "b", "c", ""]);
  });

  test("finditer is lazy", () => {
    const iterator = re.finditer("a", "a".repeat(100000));
    const first = iterator.next();
    expect(first.done).toBe(false);
    expect((first.value as re.Match).span()).toEqual([0, 1]);
  });

  test("escape", () => {
    expect(re.escape("a.b*c[d]-e f#g\n~&")).toBe("a\\.b\\*c\\[d\\]\\-e\\ f\\#g\\\n\\~\\&");
    expect(re.escape("é_😀/\"'<>@!%,:;=`")).toBe("é_😀/\"'<>@!%,:;=`");
    expect(re.search(re.escape("C++ (a|b)"), "use C++ (a|b) here")?.span()).toEqual([4, 13]);
  });

  test("PyReError carries msg, pattern, pos, lineno and colno", () => {
    let thrown: unknown;
    try {
      re.compile("ab\ncd(");
    } catch (exc) {
      thrown = exc;
    }
    expect(thrown).toBeInstanceOf(re.PyReError);
    const error = thrown as re.PyReError;
    expect(error.msg).toBe("missing ), unterminated subpattern");
    expect(error.pattern).toBe("ab\ncd(");
    expect(error.pos).toBe(5);
    expect(error.lineno).toBe(2);
    expect(error.colno).toBe(3);
    expect(error.message).toBe("missing ), unterminated subpattern at position 5 (line 2, column 3)");
  });

  test("where Python differs from JavaScript (docs/ts-port-handoff.md §3)", () => {
    expect(re.search("a$", "a\n")).not.toBeNull();
    expect(re.search("a\\Z", "a\n")).toBeNull();
    expect(re.findall("\\w+", "naïve ٣٤")).toEqual(["naïve", "٣٤"]);
    expect(re.findall("\\d", "٣4")).toEqual(["٣", "4"]);
    expect(re.findall("\\s", "a\x1cb\x1fc﻿d\x85e")).toEqual(["\x1c", "\x1f", "\x85"]);
    expect(re.search("(a)|b\\1", "b")).toBeNull();
    expect(re.search("(?:(a)|b)*", "ab")?.groups()).toEqual(["a"]);
    expect(re.search("\\bé\\b", "x é y")?.span()).toEqual([2, 3]);
    expect(re.search("\\w", "é", re.ASCII)).toBeNull();
    expect(re.search("(?i)straße", "STRAẞE")).not.toBeNull();
    expect(re.search("(?i)k", "K")).not.toBeNull();
    expect(re.search("(?i)s", "ſ")).not.toBeNull();
    expect(re.search("(?i)i", "İ")).not.toBeNull();
    expect(re.search("(?i)ss", "ß")).toBeNull();
  });

  test("the tables are the oracle's", () => {
    expect(re.CPYTHON_VERSION.startsWith("3.11.")).toBe(true);
    expect(re.UNICODE_VERSION).toBe("14.0.0");
  });
});

describe("atomic groups and possessive quantifiers (3.11; stage 5-C)", () => {
  const span = (m: re.Match | null): [number, number] | null => (m === null ? null : m.span());

  test("an atomic group gives back nothing it matched", () => {
    expect(span(re.search("x(?>a|ab)c", "xabc"))).toBeNull();
    expect(span(re.search("x(?:a|ab)c", "xabc"))).toEqual([0, 4]);
    expect(span(re.match("(?>a+)b", "aaab"))).toEqual([0, 4]);
    expect(span(re.match("(?>a+)a", "aaa"))).toBeNull();
  });

  test("a possessive quantifier is greedy and never backtracks", () => {
    expect(span(re.match("a*+a", "aaa"))).toBeNull();
    expect(span(re.match("a*+b", "aab"))).toEqual([0, 3]);
    expect(span(re.match("(?:ab)*+ab", "abab"))).toBeNull();
    expect(span(re.match("a{1,2}+a", "aaa"))).toEqual([0, 3]);
    expect(span(re.fullmatch("a?+", ""))).toEqual([0, 0]);
  });

  test("CPython's captures: a failed alternative's start mark is kept outside a repeat", () => {
    // CPython 3.11.14: re.match('(?:(a)|b)*+', 'abab').groups() == ('',)
    expect(re.match("(?:(a)|b)*+", "abab")?.groups()).toEqual([""]);
    expect(re.match("(?:(a)|(b))++", "ab")?.groups()).toEqual(["", "b"]);
    expect(re.match("(?>(a)|b)*", "ab")?.groups()).toEqual(["a"]);
  });

  test("a body that matches empty ends the loop", () => {
    expect(span(re.match("(?:a|)*+", "aab"))).toEqual([0, 2]);
    expect(span(re.match("(?:)++", "a"))).toEqual([0, 0]);
  });

  test("the syntax errors are CPython's", () => {
    expect(() => re.compile("a*+*")).toThrow("multiple repeat at position 3");
    expect(() => re.compile("a**+")).toThrow("multiple repeat at position 2");
    expect(() => re.compile("(?>a")).toThrow("missing ), unterminated subpattern at position 0");
    expect(() => re.compile("(?<=a++)b")).toThrow("look-behind requires fixed-width pattern");
    expect(() => re.compile("a*+", re.TEMPLATE)).toThrow("internal: unsupported template operator POSSESSIVE_REPEAT");
  });

  test("a runaway pattern still times out, never a wrong answer", () => {
    expect(() => re.search("(?>(a+)+$)", `${"a".repeat(40)}b`, 0, { timeout: 0.05 })).toThrow(re.RegexTimeout);
  });
});

describe("refusedConstruct: what CPython 3.11 compiles and the engine refuses (stage 5-C)", () => {
  test("names \\N{...} and nesting past MAX_NESTING, and nothing else", () => {
    expect(re.refusedConstruct("a\\N{EM DASH}")).toBe("named character escape \\N{...}");
    expect(re.refusedConstruct(`${"(".repeat(485)}a${")".repeat(485)}`)).toBe(
      `groups nested ${re.MAX_NESTING} or more deep`,
    );
    for (const ok of ["(?>a|ab)c", "a*+", "a{1,2}+", "plain", "(a)\\1"]) expect(re.refusedConstruct(ok)).toBeNull();
    // invalid for CPython too: not this function's business
    expect(re.refusedConstruct("a**")).toBeNull();
    expect(re.refusedConstruct("(")).toBeNull();
  });
});

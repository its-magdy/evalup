// Compares scripts/_pyre.ts with what CPython's `re` did, record by record. The records are written by
// tests-ts/golden-gen/gen_pyre_fuzz.py (its docstring has the format). Used by pyre-golden.test.ts on the
// committed files and by pyre_fuzz.ts on any file.
import { readFileSync } from "node:fs";

import * as re from "../scripts/_pyre.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** [spans of group 0..n flattened, lastindex or -1, lastgroup]. The engine keeps no lastindex (nothing reads it), so
 * only the spans are compared. */
type SeenMatch = [number[], number, string | null];

interface SeenError {
  e: [string, string, number | null];
}

interface Seen {
  e?: [string, string, number | null];
  g?: number;
  gi?: Record<string, number>;
  fl?: number;
  s?: SeenMatch | null;
  gs?: (string | null)[];
  gd?: Record<string, string | null>;
  /** Match.expand(r), which the engine does not have: not compared. `sub` holds the same template's result. */
  ex?: string | SeenError;
  m?: SeenMatch | null;
  fm?: SeenMatch | null;
  it?: SeenMatch[];
  fa?: Json[];
  sp?: (string | null)[];
  sp2?: (string | null)[];
  sub?: [string, number] | SeenError;
  sub1?: [string, number];
  /** sub with the callable `[start:end:lastindex:group(0)]` */
  cb?: string;
  /** CPython raised SystemError (a group's start past its end) at one of the calls; nothing else was kept */
  se?: string;
}

export interface TripleRecord {
  p: string;
  f: number;
  t: string;
  r: string;
  x: Seen;
  w?: string;
}

export interface Tally {
  records: number;
  /** Triples whose pattern the engine refuses by name (`\N{...}`). Not compared further. */
  refused: number;
  differences: string[];
}

/** One fuzz call under a bound far above anything CPython finished in its own 0.5 s budget. */
const bounded = <R>(fn: () => R): R => re.runBounded(fn, 20);

function seenSpans(m: re.Match | null): number[] | null {
  if (m === null) return null;
  const spans: number[] = [];
  for (let g = 0; g <= m.re.groups; g++) spans.push(...m.span(g));
  return spans;
}

const wantSpans = (seen: SeenMatch | null | undefined): number[] | null | undefined => seen && seen[0];

function errorOf(exc: unknown): SeenError {
  if (exc instanceof re.PyReError) return { e: ["error", exc.message, exc.pos] };
  if (exc instanceof re.ReValueError) return { e: ["ValueError", exc.message, null] };
  if (exc instanceof re.ReOverflowError) return { e: ["OverflowError", exc.message, null] };
  if (exc instanceof re.ReIndexError) return { e: ["IndexError", exc.message, null] };
  throw exc;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function looksRefused(pattern: string): boolean {
  // the one construct the engine refuses by name: atomic groups and possessive quantifiers are built (stage 5-C)
  return pattern.includes("\\N");
}

/** The differences between the engine and CPython on one triple; empty when they agree. */
export function checkTriple(rec: TripleRecord, tally: Tally): string[] {
  const out: string[] = [];
  const want = rec.x;
  const where = `pattern ${JSON.stringify(rec.p)} flags ${rec.f} text ${JSON.stringify(rec.t)}`;
  const differ = (what: string, got: unknown, expected: unknown): void => {
    if (!same(got, expected)) {
      out.push(`${what}: ${where}\n    got      ${JSON.stringify(got)}\n    expected ${JSON.stringify(expected)}`);
    }
  };
  let rx: re.Pattern;
  try {
    rx = re.compile(rec.p, rec.f);
  } catch (exc) {
    if (exc instanceof re.PyReUnsupportedError) {
      if (looksRefused(rec.p)) tally.refused += 1;
      else out.push(`refused without a refused construct: ${where}: ${exc.message}`);
      return out;
    }
    if (exc instanceof re.ReRecursionError) throw exc;
    differ("compile error", errorOf(exc).e, want.e ?? null);
    return out;
  }
  if (want.e !== undefined) {
    differ("compile error", null, want.e);
    return out;
  }
  differ("groups", rx.groups, want.g);
  differ("groupindex", Object.fromEntries(rx.groupindex), want.gi);
  differ("flags", rx.flags, want.fl);
  if (want.se !== undefined) {
    let raised: string | null = null;
    try {
      compareCalls(rx, rec, want, () => undefined);
    } catch (exc) {
      if (!(exc instanceof re.ReSystemError)) throw exc;
      raised = exc.message;
    }
    differ("SystemError", raised, want.se);
    return out;
  }
  compareCalls(rx, rec, want, differ);
  return out;
}

/** Every call observe() makes, in its order, each result handed to `differ`. */
function compareCalls(
  rx: re.Pattern,
  rec: TripleRecord,
  want: Seen,
  differ: (what: string, got: unknown, expected: unknown) => void,
): void {
  const found = bounded(() => rx.search(rec.t));
  differ("search", seenSpans(found), wantSpans(want.s));
  if (found !== null && want.s !== null) {
    differ("group strings", [found.group(), ...found.groups()], want.gs);
    differ("groupdict", Object.fromEntries(found.groupdict()), want.gd);
  }
  differ("match", seenSpans(bounded(() => rx.match(rec.t))), wantSpans(want.m));
  differ("fullmatch", seenSpans(bounded(() => rx.fullmatch(rec.t))), wantSpans(want.fm));
  const iterated: (number[] | null)[] = [];
  bounded(() => {
    for (const m of rx.finditer(rec.t)) {
      iterated.push(seenSpans(m));
      if (iterated.length >= 40) break;
    }
  });
  differ("finditer", iterated, want.it?.map(wantSpans));
  differ("findall", bounded(() => rx.findall(rec.t)), want.fa);
  differ("split", bounded(() => rx.split(rec.t, 0)), want.sp);
  differ("split maxsplit=2", bounded(() => rx.split(rec.t, 2)), want.sp2);
  let subbed: [string, number] | SeenError;
  let subbedOnce: [string, number] | undefined;
  try {
    subbed = bounded(() => rx.subn(rec.r, rec.t, 0));
    subbedOnce = bounded(() => rx.subn(rec.r, rec.t, 1));
  } catch (exc) {
    subbed = errorOf(exc);
  }
  differ("subn", subbed, want.sub);
  differ("subn count=1", subbedOnce, want.sub1);
  if (want.cb !== undefined || want.se !== undefined) {
    // the lastindex field is taken from CPython's own text, at this match's place in it
    const cb = want.cb ?? "";
    let at = 0;
    const viaCallable = bounded(() =>
      rx.sub((m) => {
        const head = `[${m.start()}:${m.end()}:`;
        at = cb.indexOf(head, at) + head.length;
        return `${head}${cb.slice(at, cb.indexOf(":", at))}:${m.group()}]`;
      }, rec.t),
    );
    differ("sub with a callable", viaCallable, want.cb);
  }
}

let allChars: string | null = null;

/** Every code point but the surrogates, in order (gen_pyre_fuzz.py all_chars). */
function allCharsText(): string {
  if (allChars === null) {
    const parts: string[] = [];
    for (let c = 0; c < 0x110000; c += 0x400) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const block: number[] = [];
      for (let k = c; k < c + 0x400; k++) block.push(k);
      parts.push(String.fromCodePoint(...block));
    }
    allChars = parts.join("");
  }
  return allChars;
}

interface TableRecord {
  k: string;
  p?: string;
  f?: number;
  runs?: number[][];
  starts?: number[];
  t?: string;
  c?: number;
  [name: string]: Json | undefined;
}

/** Every match of `pattern` in `text`, under a bound far above what a table takes. */
function matchesOf(pattern: string, text: string, flags: number): re.Match[] {
  return re.runBounded(() => Array.from(re.compile(pattern, flags).finditer(text)), 120);
}

const FOLD_FORMS: [string, (ch: string) => string, number][] = [
  ["lit", (ch) => ch, re.I],
  ["set", (ch) => `[${ch}\\x00]`, re.I],
  ["rng", (ch) => `[${ch}-${ch}\\x00]`, re.I],
  ["not", (ch) => `[^${ch}]`, re.I],
  ["alit", (ch) => ch, re.I | re.A],
  ["aset", (ch) => `[${ch}-${ch}\\x00]`, re.I | re.A],
  ["ref", (ch) => `(?:(${ch})|.)\\1`, re.I],
];

/** One `tables` record. `foldText` is the text of the preceding `foldtext` record. */
export function checkTable(rec: TableRecord, foldText: string): string[] {
  const out: string[] = [];
  if (rec.k === "allchars") {
    const runs: number[][] = [];
    for (const m of matchesOf(`(?:${rec.p})+`, allCharsText(), rec.f ?? 0)) runs.push(m.span());
    if (!same(runs, rec.runs)) out.push(`allchars ${rec.p} flags ${rec.f}: the matching code points differ`);
  } else if (rec.k === "boundaries") {
    const starts: number[] = [];
    for (const m of matchesOf(rec.p ?? "", allCharsText(), 0)) starts.push(m.start());
    if (!same(starts, rec.starts)) out.push(`boundaries ${rec.p}: the positions differ`);
  } else if (rec.k === "escape") {
    const got = re.escape(rec.t ?? "");
    if (got !== rec.o) out.push(`escape ${JSON.stringify(rec.t)}: got ${JSON.stringify(got)}`);
  } else if (rec.k === "fold") {
    const ch = re.escape(String.fromCodePoint(rec.c ?? 0));
    const length = Array.from(foldText).length;
    for (const [name, build, flags] of FOLD_FORMS) {
      let hits: number[] = [];
      for (const m of matchesOf(build(ch), foldText, flags)) hits.push(m.start());
      if (name === "not") {
        const hit = new Set(hits);
        hits = [];
        for (let i = 0; i < length; i++) if (!hit.has(i)) hits.push(i);
      }
      if (!same(hits, rec[name])) {
        out.push(
          `fold U+${(rec.c ?? 0).toString(16)} ${name}: got ${JSON.stringify(hits)} expected ${JSON.stringify(rec[name])}`,
        );
      }
    }
  }
  return out;
}

/** Read a .jsonl or .jsonl.gz golden file and compare every record. */
export function checkFile(path: string, tally: Tally, maxDifferences = 50): void {
  const raw = readFileSync(path);
  const text = path.endsWith(".gz") ? new TextDecoder().decode(Bun.gunzipSync(raw)) : raw.toString("utf8");
  let foldText = "";
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const rec = JSON.parse(line) as { meta?: Json; k?: string; t?: string };
    if (rec.meta !== undefined) continue;
    tally.records += 1;
    let found: string[];
    if (rec.k === "foldtext") {
      foldText = rec.t ?? "";
      continue;
    }
    try {
      found = rec.k === undefined ? checkTriple(rec as TripleRecord, tally) : checkTable(rec as TableRecord, foldText);
    } catch (exc) {
      found = [`threw ${(exc as Error).name}: ${(exc as Error).message}: ${line.slice(0, 300)}`];
    }
    for (const difference of found) {
      if (tally.differences.length < maxDifferences) tally.differences.push(difference);
      else tally.differences.push("");
    }
  }
}

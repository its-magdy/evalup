// unittest's assertions with Python's semantics (stage 6, docs/stage-6-plan.md §2, 0.3), so a ported test makes
// the same assertions as the Python it replaces, and a reviewer can check them one for one (§3.1 rule 1, §5 R2).
//
// Equality is Python's `==`: 1 == 1.0 == True, a dict ignores order, a list compares item by item. Both sides are
// normalised first, so a test may write its expected value as a plain object literal and compare it with a PyDict
// that _pyjson.loads returned: plain objects become PyDicts (in their own order; an integer-like key is refused,
// because JavaScript would have reordered it: write that literal with `new PyDict([...])`), and a JS Set is
// compared as a Python set. `undefined` is not a Python value: an assertion that meets one throws, because it
// almost always means a missing key read with `.get(k)`, which Python's `d[k]` would have raised on. Read a key
// with twins.ts's `at()` (which throws) or _pyjson's `get()` (which returns null, as dict.get does).
//
// Patterns are Python `re` through scripts/_pyre.ts, never a native RegExp (§3.1 rule 5).
//
// `subTests` is unittest's subTest loop: every case runs, the failures are collected with their parameters, and
// the test fails once at the end. One bun:test test per Python test, as stage 6's ledger counted them.
import { PyDict, PyTuple, dumps, isDict, pyEq, pyLess, pyTypeName, truthy } from "../../scripts/_pyjson.ts";
import { PyFloat } from "../../scripts/_pynum.ts";
import { search } from "../../scripts/_pyre.ts";
import { pyRepr } from "../../scripts/_pystr.ts";
import { unifiedDiff } from "../../scripts/_difflib.ts";

/** unittest's failureException. */
export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  if (typeof x !== "object" || x === null) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

const INTEGER_LIKE = (k: string): boolean => k === "0" || /^[1-9][0-9]{0,9}$/.test(k);

/** A value as Python would hold it: plain objects become PyDicts (deeply), arrays are copied with their items
 * normalised. `undefined` anywhere throws. */
export function toPy(x: unknown): unknown {
  if (x === undefined) {
    throw new AssertionError("undefined is not a Python value (a missing key? read it with at() or get())");
  }
  if (Array.isArray(x)) return x.map(toPy);
  if (x instanceof PyTuple) return new PyTuple(x.items.map(toPy));
  if (x instanceof Set) {
    // A Python set collapses members that are == ({1, True, 1.0} is {1}); a JS Set keeps 1 and true apart.
    const members: unknown[] = [];
    for (const m of [...x].map(toPy)) if (!members.some((y) => eq(m, y))) members.push(m);
    return new Set(members);
  }
  if (x instanceof PyDict || x instanceof Map) {
    const d = new PyDict<unknown, never>();
    for (const [k, v] of x as Map<never, unknown>) d.set(k, toPy(v));
    return d;
  }
  if (isPlainObject(x)) {
    const d = new PyDict<unknown>();
    for (const [k, v] of Object.entries(x)) {
      if (INTEGER_LIKE(k)) {
        throw new AssertionError(`object literal key ${JSON.stringify(k)} is integer-like and JavaScript reorders it: ` +
          "write this dict with new PyDict([...])");
      }
      d.set(k, toPy(v));
    }
    return d;
  }
  return x;
}

/** Python's `a == b` over normalised values, sets included. */
function eq(a: unknown, b: unknown): boolean {
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    for (const x of a) if (![...b].some((y) => eq(x, y))) return false;
    return true;
  }
  const seqA = Array.isArray(a) ? a : a instanceof PyTuple ? a.items : null;
  const seqB = Array.isArray(b) ? b : b instanceof PyTuple ? b.items : null;
  if (seqA !== null && seqB !== null) {
    if (Array.isArray(a) !== Array.isArray(b) || seqA.length !== seqB.length) return false;
    return seqA.every((x, i) => eq(x, seqB[i]));
  }
  if (isDict(a) && isDict(b)) {
    const da = a as Map<unknown, unknown>;
    const db = b as PyDict<unknown, never>;
    if (da.size !== db.size) return false;
    for (const [k, x] of da) {
      if (!db.has(k as never)) return false;
      if (!eq(x, db.get(k as never))) return false;
    }
    return true;
  }
  return pyEq(a, b);
}

/** Python's `a == b`, with the normalisation above. */
export function pyEqual(a: unknown, b: unknown): boolean {
  return eq(toPy(a), toPy(b));
}

/** repr() for a failure message; a JS Set shows as a Python set. */
export function show(x: unknown): string {
  if (x instanceof Set) return x.size === 0 ? "set()" : "{" + [...x].map(show).join(", ") + "}";
  try {
    return pyRepr(x);
  } catch {
    return String(x);
  }
}

/** Lines a diff can compare: a str as its lines, a container as indented JSON with sorted keys. */
function diffLines(x: unknown): string[] | null {
  if (typeof x === "string") return x.split(/(?<=\n)/);
  if (Array.isArray(x) || isDict(x)) {
    try {
      return dumps(x, { indent: 1, sortKeys: true }).split("\n").map((l) => l + "\n");
    } catch {
      return null;
    }
  }
  return null;
}

function diffOf(a: unknown, b: unknown): string {
  const la = diffLines(a);
  const lb = diffLines(b);
  if (la === null || lb === null || (typeof a === "string" && !a.includes("\n") && typeof b === "string" && !b.includes("\n"))) return "";
  const d = unifiedDiff(la, lb, "first", "second");
  return d.length === 0 ? "" : "\n" + d.join("");
}

function fail(standard: string, msg?: string): never {
  throw new AssertionError(msg === undefined ? standard : `${standard} : ${msg}`);
}

/** Python truthiness; a JS Set and a plain object count by size, as a set and a dict do. */
export function pyTruthy(x: unknown): boolean {
  if (x instanceof Set) return x.size > 0;
  if (isPlainObject(x)) return Object.keys(x).length > 0;
  return truthy(x);
}

export function assertEqual(first: unknown, second: unknown, msg?: string): void {
  const a = toPy(first);
  const b = toPy(second);
  if (!eq(a, b)) fail(`${show(a)} != ${show(b)}${diffOf(a, b)}`, msg);
}

export function assertNotEqual(first: unknown, second: unknown, msg?: string): void {
  const a = toPy(first);
  const b = toPy(second);
  if (eq(a, b)) fail(`${show(a)} == ${show(b)}`, msg);
}

export function assertTrue(x: unknown, msg?: string): void {
  if (!pyTruthy(toPy(x))) fail(`${show(x)} is not true`, msg);
}

export function assertFalse(x: unknown, msg?: string): void {
  if (pyTruthy(toPy(x))) fail(`${show(x)} is not false`, msg);
}

export function assertIsNone(x: unknown, msg?: string): void {
  if (toPy(x) !== null) fail(`${show(x)} is not None`, msg);
}

export function assertIsNotNone(x: unknown, msg?: string): void {
  if (toPy(x) === null) fail("unexpectedly None", msg);
}

/** `assertIs`: identity. For the values a test compares this way (True, False, None, one object) that is `===`. */
export function assertIs(first: unknown, second: unknown, msg?: string): void {
  toPy(first);
  toPy(second);
  // JS has one number type, so `===` cannot fail Python's `assertIs(1, 1.0)`: compare numbers with assertEqual.
  if (typeof first === "number" && typeof second === "number") {
    throw new TypeError("assertIs on a number cannot tell 1 from 1.0: use assertEqual (or assertIs on a bool/None)");
  }
  if (first !== second) fail(`${show(first)} is not ${show(second)}`, msg);
}

export function assertIsNot(first: unknown, second: unknown, msg?: string): void {
  if (first === second) fail(`unexpectedly identical: ${show(first)}`, msg);
}

function contains(member: unknown, container: unknown): boolean {
  if (typeof container === "string") {
    if (typeof member !== "string") {
      throw new TypeError(`'in <string>' requires string as left operand, not ${pyTypeName(member)}`);
    }
    // By code point, as Python's str: a lone surrogate is not inside an astral character.
    if (!member.isWellFormed() || !container.isWellFormed()) {
      const m = Array.from(member);
      const c = Array.from(container);
      if (m.length === 0) return true;
      for (let i = 0; i + m.length <= c.length; i++) if (m.every((ch, j) => ch === c[i + j])) return true;
      return false;
    }
    return container.includes(member);
  }
  if (Array.isArray(container)) return container.some((x) => eq(member, x));
  if (container instanceof PyTuple) return container.items.some((x) => eq(member, x));
  if (container instanceof Set) return [...container].some((x) => eq(member, x));
  if (isDict(container)) return (container as PyDict<unknown, never>).has(member as never);
  throw new TypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `member in container`: a substring of a str, a member (by ==) of a list or set, a key of a dict. */
export function assertIn(member: unknown, container: unknown, msg?: string): void {
  const m = toPy(member);
  const c = toPy(container);
  if (!contains(m, c)) fail(`${show(m)} not found in ${show(c)}`, msg);
}

export function assertNotIn(member: unknown, container: unknown, msg?: string): void {
  const m = toPy(member);
  const c = toPy(container);
  if (contains(m, c)) fail(`${show(m)} unexpectedly found in ${show(c)}`, msg);
}

function num(x: unknown): number {
  if (typeof x === "number") return x;
  if (typeof x === "bigint") return Number(x);
  if (typeof x === "boolean") return x ? 1 : 0;
  if (x instanceof PyFloat) return x.value;
  throw new TypeError(`unsupported operand type(s) for -: '${pyTypeName(x)}'`);
}

/** Whether Python's `round(x, places) == 0` for a float `x`: CPython rounds the exact binary value correctly
 * (half to even), so this is |x| < 0.5 * 10**-places exactly, or |x| == 0.5 when places is 0. Exact, through
 * BigInt: the float is m * 2**e. */
export function roundIsZero(x: number, places: number): boolean {
  const ax = Math.abs(x);
  if (ax === 0) return true;
  if (!Number.isFinite(ax)) return false;
  if (places < 0) return ax < 0.5 * 10 ** -places || (ax === 0.5 * 10 ** -places);
  // ax = mant / 2**k exactly.
  let mant = ax;
  let k = 0;
  while (!Number.isInteger(mant)) {
    mant *= 2;
    k++;
  }
  const m = BigInt(mant);
  // ax < 1 / (2 * 10**places)  <=>  2 * 10**places * m < 2**k
  const lhs = 2n * 10n ** BigInt(places) * m;
  const rhs = 2n ** BigInt(k);
  return lhs < rhs || (places === 0 && lhs === rhs);
}

/** assertAlmostEqual(first, second, places=7) or (delta=...): Python's rule, `round(abs(a - b), places) == 0`, not
 * toBeCloseTo's. */
export function assertAlmostEqual(first: unknown, second: unknown,
  opts: { places?: number; delta?: number; msg?: string } = {}): void {
  if (opts.delta !== undefined && opts.places !== undefined) throw new TypeError("specify delta or places not both");
  if (eq(toPy(first), toPy(second))) return;
  const diff = Math.abs(num(first) - num(second));
  if (opts.delta !== undefined) {
    if (diff <= opts.delta) return;
    fail(`${show(first)} != ${show(second)} within ${show(opts.delta)} delta (${show(diff)} difference)`, opts.msg);
  }
  const places = opts.places ?? 7;
  if (roundIsZero(diff, places)) return;
  fail(`${show(first)} != ${show(second)} within ${places} places (${show(diff)} difference)`, opts.msg);
}

export function assertNotAlmostEqual(first: unknown, second: unknown,
  opts: { places?: number; delta?: number; msg?: string } = {}): void {
  if (opts.delta !== undefined && opts.places !== undefined) throw new TypeError("specify delta or places not both");
  const diff = Math.abs(num(first) - num(second));
  if (opts.delta !== undefined) {
    if (!eq(toPy(first), toPy(second)) && diff > opts.delta) return;
    fail(`${show(first)} == ${show(second)} within ${show(opts.delta)} delta (${show(diff)} difference)`, opts.msg);
  }
  const places = opts.places ?? 7;
  if (!eq(toPy(first), toPy(second)) && !roundIsZero(diff, places)) return;
  fail(`${show(first)} == ${show(second)} within ${places} places`, opts.msg);
}

/** `re.search(pattern, text)` through _pyre: the pattern is Python's. */
export function assertRegex(text: string, pattern: string, msg?: string): void {
  if (pattern === "") fail("expected_regex must not be empty.", msg);
  if (search(pattern, text) === null) fail(`Regex didn't match: ${show(pattern)} not found in ${show(text)}`, msg);
}

export function assertNotRegex(text: string, pattern: string, msg?: string): void {
  const m = search(pattern, text);
  if (m !== null) fail(`Regex matched: ${show(m.group(0))} matches ${show(pattern)} in ${show(text)}`, msg);
}

/** Same items, any order, counted (a multiset by ==). */
export function assertCountEqual(first: Iterable<unknown>, second: Iterable<unknown>, msg?: string): void {
  const a = [...first].map(toPy);
  const rest = [...second].map(toPy);
  const missing: unknown[] = [];
  for (const x of a) {
    const i = rest.findIndex((y) => eq(x, y));
    if (i < 0) missing.push(x);
    else rest.splice(i, 1);
  }
  if (missing.length > 0 || rest.length > 0) {
    fail(`Element counts were not equal:\nFirst has, second has not: ${show(missing)}\n` +
      `Second has, first has not: ${show(rest)}`, msg);
  }
}

function less(a: unknown, b: unknown): boolean {
  return pyLess(toPy(a), toPy(b));
}

export function assertGreater(a: unknown, b: unknown, msg?: string): void {
  if (!less(b, a)) fail(`${show(a)} not greater than ${show(b)}`, msg);
}

// `>=` is `less(b, a) or a == b`, not `not less(a, b)`: a NaN is neither, and Python fails it.
export function assertGreaterEqual(a: unknown, b: unknown, msg?: string): void {
  if (!(less(b, a) || pyEqual(a, b))) fail(`${show(a)} not greater than or equal to ${show(b)}`, msg);
}

export function assertLess(a: unknown, b: unknown, msg?: string): void {
  if (!less(a, b)) fail(`${show(a)} not less than ${show(b)}`, msg);
}

export function assertLessEqual(a: unknown, b: unknown, msg?: string): void {
  if (!(less(a, b) || pyEqual(a, b))) fail(`${show(a)} not less than or equal to ${show(b)}`, msg);
}

export type PyType = "str" | "int" | "float" | "bool" | "dict" | "list" | "NoneType";

/** isinstance(x, T) for the JSON types. As in Python, a bool is an int. */
export function assertIsInstance(x: unknown, type: PyType, msg?: string): void {
  const t = pyTypeName(toPy(x));
  if (t === type || (type === "int" && t === "bool")) return;
  fail(`${show(x)} is not an instance of <class '${type}'>`, msg);
}

/** `with self.assertRaises(E): fn()`: the error `fn` threw (sync or async), which must be an E. */
export async function assertRaises<E extends Error>(type: abstract new (...args: never[]) => E,
  fn: () => unknown, msg?: string): Promise<E> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof type) return err;
    throw err;
  }
  return fail(`${type.name} not raised`, msg);
}

/** `self.fail(msg)`. */
export function failTest(msg = "failed"): never {
  throw new AssertionError(msg);
}

/** One subTest's failure. */
interface SubFailure {
  params: string;
  error: unknown;
}

function report(failures: SubFailure[], total: number): never {
  const parts = failures.map(({ params, error }) =>
    `[${params}] ${error instanceof Error ? error.message : String(error)}`);
  throw new AssertionError(`${failures.length} of ${total} subtests failed:\n` + parts.join("\n\n"));
}

/** `for case in cases: with self.subTest(...): fn(case)`. Every case runs; the failures are thrown together at the
 * end, each with its parameters (`label` names a case: a string prefix, or a function of the case). */
export async function subTests<T>(label: string | ((c: T) => string), cases: Iterable<T>,
  fn: (c: T) => unknown): Promise<void> {
  const failures: SubFailure[] = [];
  let total = 0;
  for (const c of cases) {
    total++;
    try {
      await fn(c);
    } catch (error) {
      failures.push({ params: typeof label === "string" ? `${label}=${show(c)}` : label(c), error });
    }
  }
  if (failures.length > 0) report(failures, total);
}

/** subTest blocks that are not one loop: `await withSubTests(async (subTest) => { await subTest("x", () => ...);
 * ... })`. Each block's failure is kept and the rest of the body still runs, as after a Python `with
 * self.subTest(...)`; they are thrown together at the end. */
export async function withSubTests(body: (subTest: (params: string, fn: () => unknown) => Promise<void>) => unknown):
  Promise<void> {
  const failures: SubFailure[] = [];
  let total = 0;
  await body(async (params, fn) => {
    total++;
    try {
      await fn();
    } catch (error) {
      failures.push({ params, error });
    }
  });
  if (failures.length > 0) report(failures, total);
}

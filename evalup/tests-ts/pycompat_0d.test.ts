// What stage 0d added to stage 0b's modules for the YAML loader: bytes, date and datetime as PyDict keys, a NaN
// key equal only to itself, and their Python type names and reprs (all as CPython 3.11 prints them).
import { describe, expect, test } from "bun:test";
import { PyDict, pyTypeName, type PyKey } from "../scripts/_pyjson.ts";
import { PyFloat } from "../scripts/_pynum.ts";
import { PyDate, PyDateTime, pyRepr } from "../scripts/_pystr.ts";

describe("PyDict keys", () => {
  test("dates: equal dates are one key; a date never equals a datetime", () => {
    const d = new PyDict<string, PyKey>();
    d.set(new PyDate(2026, 9, 1), "a");
    d.set(new PyDate(2026, 9, 1), "b");
    d.set(new PyDateTime(2026, 9, 1), "c");
    expect(d.size).toBe(2);
    expect(d.get(new PyDate(2026, 9, 1))).toBe("b");
  });

  test("aware datetimes are one key when their UTC instants are; naive and aware never", () => {
    const d = new PyDict<string, PyKey>();
    d.set(new PyDateTime(2001, 1, 1, 10, 0, 0, 0, 3600 * 1e6), "a");
    d.set(new PyDateTime(2001, 1, 1, 9, 0, 0, 0, 0), "b");
    d.set(new PyDateTime(2001, 1, 1, 9, 0, 0, 0, null), "c");
    expect(d.size).toBe(2);
  });

  test("bytes by value", () => {
    const d = new PyDict<string, PyKey>();
    d.set(Uint8Array.from([104, 105]), "a");
    d.set(Uint8Array.from([104, 105]), "b");
    expect(d.size).toBe(1);
  });

  test("a NaN PyFloat is equal only to itself", () => {
    const nan = new PyFloat(NaN);
    const d = new PyDict<string, PyKey>();
    d.set(nan, "a");
    d.set(nan, "b");
    d.set(new PyFloat(NaN), "c");
    expect(d.size).toBe(2);
    expect(d.get(nan)).toBe("b");
  });
});

describe("type names and reprs", () => {
  test("pyTypeName", () => {
    expect(pyTypeName(new PyDate(2026, 1, 2))).toBe("date");
    expect(pyTypeName(new PyDateTime(2026, 1, 2))).toBe("datetime");
    expect(pyTypeName(Uint8Array.from([1]))).toBe("bytes");
  });

  test("pyRepr", () => {
    expect(pyRepr(new PyDate(2026, 1, 2))).toBe("datetime.date(2026, 1, 2)");
    expect(pyRepr(new PyDateTime(2001, 12, 14, 21, 59, 43, 100000, -5 * 3600 * 1e6))).toBe(
      "datetime.datetime(2001, 12, 14, 21, 59, 43, 100000, tzinfo=datetime.timezone(datetime.timedelta(days=-1, seconds=68400)))",
    );
    expect(pyRepr(new PyDateTime(2001, 1, 1, 0, 0, 5, 0, 0))).toBe(
      "datetime.datetime(2001, 1, 1, 0, 0, 5, tzinfo=datetime.timezone.utc)",
    );
    expect(pyRepr(Uint8Array.from([104, 39, 0, 255]))).toBe(`b"h'\\x00\\xff"`);
  });
});

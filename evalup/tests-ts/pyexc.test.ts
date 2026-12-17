// Stage 3-D, the shared clean-up. scripts/_pyexc.ts: one home for Python's built-in exception classes; and the jar's
// urllib is _pyhttp's (TestOneUrllib). No Python twin. Pins what the
// move must not change: each old home still exports the very same class and name; the bases are CPython 3.11's
// (stage 5-A), held pair by pair to issubclass below.
import { describe, expect, test } from "bun:test";

import * as pyexc from "../scripts/_pyexc.ts";
import * as pynum from "../scripts/_pynum.ts";
import * as pystr from "../scripts/_pystr.ts";
import * as pyjson from "../scripts/_pyjson.ts";
import * as cookiejar from "../scripts/_cookiejar.ts";
import * as pyhttp from "../scripts/_pyhttp.ts";
import * as runHistory from "../scripts/run_history.ts";
import { PYTHON } from "./twins.ts";

type Cls = new (message: string) => Error;

// [class, Python's __name__, the classes it is an instance of besides itself and Error]
const TABLE: [Cls, string, Cls[]][] = [
  [pyexc.PyValueError, "ValueError", []],
  [pyexc.PyTypeError, "TypeError", []],
  [pyexc.PyArithmeticError, "ArithmeticError", []],
  [pyexc.PyOverflowError, "OverflowError", [pyexc.PyArithmeticError]],
  [pyexc.PyZeroDivisionError, "ZeroDivisionError", [pyexc.PyArithmeticError]],
  [pyexc.PyIndexError, "IndexError", []],
  [pyexc.PyKeyError, "KeyError", []],
  [pyexc.PyAttributeError, "AttributeError", []],
  [pyexc.PyRecursionError, "RecursionError", []],
  [pyexc.PyUnicodeError, "UnicodeError", [pyexc.PyValueError]],
  [pyexc.PyUnicodeDecodeError, "UnicodeDecodeError", [pyexc.PyUnicodeError, pyexc.PyValueError]],
  [pyexc.PyUnicodeEncodeError, "UnicodeEncodeError", [pyexc.PyUnicodeError, pyexc.PyValueError]],
  [pyexc.PyOSError, "OSError", []],
  [pyexc.ConnectionError, "ConnectionError", [pyexc.PyOSError]],
  [pyexc.BrokenPipeError, "BrokenPipeError", [pyexc.ConnectionError, pyexc.PyOSError]],
  [pyexc.ConnectionAbortedError, "ConnectionAbortedError", [pyexc.ConnectionError, pyexc.PyOSError]],
  [pyexc.ConnectionRefusedError, "ConnectionRefusedError", [pyexc.ConnectionError, pyexc.PyOSError]],
  [pyexc.ConnectionResetError, "ConnectionResetError", [pyexc.ConnectionError, pyexc.PyOSError]],
  [pyexc.TimeoutError, "TimeoutError", [pyexc.PyOSError]],
];

describe("TestPyExc", () => {
  test("test_names_and_hierarchy", () => {
    const all = TABLE.map(([c]) => c);
    for (const [cls, name, parents] of TABLE) {
      const e = new cls("why");
      expect(e.name).toBe(name);
      expect(e.message).toBe("why");
      expect(`${e.name}: ${e.message}`).toBe(`${name}: why`);
      expect(e instanceof Error).toBe(true);
      for (const other of all) expect([name, other.name, e instanceof other]).toEqual([name, other.name, other === cls || parents.includes(other)]);
    }
  });

  test("test_the_old_homes_export_the_same_classes", () => {
    expect(pynum.PyValueError).toBe(pyexc.PyValueError);
    expect(pynum.PyTypeError).toBe(pyexc.PyTypeError);
    expect(pynum.PyOverflowError).toBe(pyexc.PyOverflowError);
    expect(pynum.PyZeroDivisionError).toBe(pyexc.PyZeroDivisionError);
    expect(pyjson.PyValueError).toBe(pyexc.PyValueError);
    expect(pyjson.PyTypeError).toBe(pyexc.PyTypeError);
    expect(pyjson.PyRecursionError).toBe(pyexc.PyRecursionError);
    expect(pystr.PyIndexError).toBe(pyexc.PyIndexError);
    expect(pystr.PyUnicodeDecodeError).toBe(pyexc.PyUnicodeDecodeError);
    expect(pystr.PyUnicodeEncodeError).toBe(pyexc.PyUnicodeEncodeError);
    expect(cookiejar.PyAttributeError).toBe(pyexc.PyAttributeError);
    expect(cookiejar.PyKeyError).toBe(pyexc.PyKeyError);
    expect(cookiejar.PyOSError).toBe(pyexc.PyOSError);
    expect(pyhttp.PyOSError).toBe(pyexc.PyOSError);
    expect(pyhttp.ConnectionError).toBe(pyexc.ConnectionError);
    expect(pyhttp.BrokenPipeError).toBe(pyexc.BrokenPipeError);
    expect(pyhttp.ConnectionAbortedError).toBe(pyexc.ConnectionAbortedError);
    expect(pyhttp.ConnectionRefusedError).toBe(pyexc.ConnectionRefusedError);
    expect(pyhttp.ConnectionResetError).toBe(pyexc.ConnectionResetError);
    expect(pyhttp.TimeoutError).toBe(pyexc.TimeoutError);
    expect(pyhttp.PyUnicodeError).toBe(pyexc.PyUnicodeError);
  });

  test("test_os_error_keeps_its_errno", () => {
    expect(new pyexc.PyOSError("x").errno).toBe(null);
    expect(new pyexc.ConnectionResetError("[Errno 54] Connection reset by peer", 54).errno).toBe(54);
  });

  test("test_the_hierarchy_is_cpythons", () => {
    // issubclass for every pair, from the Python the twins run (3.11 in CI), against `instanceof` here.
    const names = TABLE.map(([, name]) => name);
    const script = "import builtins, json, sys\nn = json.loads(sys.argv[1])\n" +
      "print(json.dumps([[issubclass(getattr(builtins, a), getattr(builtins, b)) for b in n] for a in n]))";
    const p = Bun.spawnSync([PYTHON, "-c", script, JSON.stringify(names)]);
    expect(p.exitCode).toBe(0);
    const want = JSON.parse(p.stdout.toString()) as boolean[][];
    const have = TABLE.map(([a]) => TABLE.map(([b]) => new a("x") instanceof b));
    expect(have).toEqual(want);
  });

  test("test_the_module_specific_ones_stay_where_they_are", () => {
    expect(new cookiejar.LoadError("x") instanceof pyexc.PyOSError).toBe(true);
    expect(runHistory.ArithmeticError).toBe(pyexc.PyArithmeticError);
    expect(new pynum.StatisticsError("x") instanceof pyexc.PyValueError).toBe(true);
    expect(new pyhttp.GaiError("x") instanceof pyexc.PyOSError).toBe(true);
    expect(new pyhttp.RemoteDisconnected("x") instanceof pyexc.ConnectionResetError).toBe(true);
  });
});

// Not an exception, but the same clean-up: the jar's urllib is _pyhttp's (one Request, one urllib.parse).
describe("TestOneUrllib", () => {
  test("test_the_jar_uses_pyhttps_request_and_parse", () => {
    expect(cookiejar.Request).toBe(pyhttp.Request);
    expect(cookiejar.urlsplit).toBe(pyhttp.urlsplit);
    expect(cookiejar.quote).toBe(pyhttp.quote);
    expect(cookiejar.unquote).toBe(pyhttp.unquote);
    expect(cookiejar.unwrap).toBe(pyhttp.unwrap);
  });

  test("test_a_secure_cookie_needs_an_https_request", () => {
    const jar = new cookiejar.CookieJar();
    const msg = new cookiejar.Message();
    msg.setItem("Set-Cookie", "sid=1; Secure; Path=/");
    jar.extractCookies({ info: () => msg }, new pyhttp.Request("https://h.example/"));
    const probe = (url: string): string | null => {
      const r = new pyhttp.Request(url);
      jar.addCookieHeader(r);
      return r.getHeader("Cookie");
    };
    expect(probe("https://h.example/x")).toBe("sid=1");
    expect(probe("http://h.example/x")).toBe(null);
  });
});

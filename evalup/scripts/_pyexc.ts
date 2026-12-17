// _pyexc.ts -- Python's built-in exception classes, as far as a caller needs to tell them apart.
//
// A shared module of the TypeScript port (stage 3-D), with no .py twin: one home for the classes the other shared
// modules used to define where each first needed one. Those modules still re-export them, so an import from the
// old home keeps working: `_pynum` (ValueError, TypeError, OverflowError, ZeroDivisionError), `_pystr`
// (IndexError, UnicodeDecodeError, UnicodeEncodeError), `_pyjson` (RecursionError), `_cookiejar` (AttributeError,
// KeyError, OSError) and `_pyhttp` (OSError and its connection subclasses, TimeoutError, UnicodeError).
//
// `name` is Python's type(exc).__name__ and `message` is str(exc), so f"{type(exc).__name__}: {exc}" reads the
// same. Each class extends its CPython 3.11 base (stage 5-A moved the Unicode errors under UnicodeError and
// OverflowError/ZeroDivisionError under ArithmeticError; tests-ts/pyexc.test.ts holds every pair to issubclass).
// Where a class still is not Python's own hierarchy it is named on the class. A module's own exceptions (StatisticsError,
// JSONDecodeError, LoadError, the urllib, http.client, socket and ssl ones, re's Re*Error) stay in their modules.
// Imports nothing, so any module can import it without a cycle.

export class PyValueError extends Error {
  override name = "ValueError";
}
export class PyTypeError extends Error {
  override name = "TypeError";
}
/** ArithmeticError, raised as it is by run_history (which re-exports it) and the base of the two below. */
export class PyArithmeticError extends Error {
  override name = "ArithmeticError";
}
export class PyOverflowError extends PyArithmeticError {
  override name = "OverflowError";
}
export class PyZeroDivisionError extends PyArithmeticError {
  override name = "ZeroDivisionError";
}
/** Not a LookupError here (nothing catches LookupError). */
export class PyIndexError extends Error {
  override name = "IndexError";
}
/** Not a LookupError here, as PyIndexError. */
export class PyKeyError extends Error {
  override name = "KeyError";
}
export class PyAttributeError extends Error {
  override name = "AttributeError";
}
/** Not a RuntimeError here (nothing catches RuntimeError). */
export class PyRecursionError extends Error {
  override name = "RecursionError";
}

/** UnicodeError: what the idna codec raises in getaddrinfo (a ValueError; urllib's callers do not catch it). */
export class PyUnicodeError extends PyValueError {
  override name = "UnicodeError";
}
export class PyUnicodeDecodeError extends PyUnicodeError {
  override name = "UnicodeDecodeError";
}
export class PyUnicodeEncodeError extends PyUnicodeError {
  override name = "UnicodeEncodeError";
}

/** OSError(errno, strerror): str() is `[Errno N] strerror`, or the one argument it was given. */
export class PyOSError extends Error {
  override name = "OSError";
  errno: number | null;
  constructor(message: string, errno: number | null = null) {
    super(message);
    this.errno = errno;
  }
}
export class ConnectionError extends PyOSError {
  override name = "ConnectionError";
}
export class BrokenPipeError extends ConnectionError {
  override name = "BrokenPipeError";
}
export class ConnectionAbortedError extends ConnectionError {
  override name = "ConnectionAbortedError";
}
export class ConnectionRefusedError extends ConnectionError {
  override name = "ConnectionRefusedError";
}
export class ConnectionResetError extends ConnectionError {
  override name = "ConnectionResetError";
}
/** socket.timeout, which is TimeoutError from 3.10 on. */
export class TimeoutError extends PyOSError {
  override name = "TimeoutError";
}

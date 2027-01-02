// `invocation.mode: exec` -- one process per app call: a 1:1 port of _exec.py; each function here names its Python
// twin. The rules (an argv list and no shell, the allowlisted environment, the process group, which failure is a
// timeout, a crash or `transport`) are docs/runner-contract.md §4 item 2d; how to write the command is
// skills/discover/references/adapters/exec.md. A crash, a non-zero exit or a signal, is thrown here as kind
// `connection`, which run_cases records as `crashed`.
//
// Where the port differs in form, not in result:
//   - run() is async (Bun has no blocking pipe I/O): it returns a Promise of the same result, or rejects with the
//     same ExecFailure.
//   - The pipes are real pipes, made with pipe(2) through bun:ffi, as Popen makes them. Bun's own "pipe" stdio is a
//     Unix socketpair, and a child can tell: bash, started with a socket on stdin, sources ~/.bashrc (its rshd
//     heuristic), and `[ -p /dev/stdin ]` is false. Where the C library cannot be loaded (not macOS or Linux), Bun's
//     own pipes are used.
//   - Python's three threads (_Drain x2, _Feed) are async loops on the event loop over non-blocking fds, read and
//     written with read(2)/write(2) through bun:ffi. An fd with nothing to give (or no room) is tried again after
//     1 ms, doubling to 10 ms, where Python's thread blocks in the call. A drain nobody waits for any more keeps
//     reading to EOF, as the daemon thread does, and does not keep the runner alive past its process.exit.
//   - Bun reaps the child as soon as it exits, so _wait_unreaped's WNOWAIT cannot be had: the group is killed after
//     the reap. The group's id cannot be reused while any process is still in the group (POSIX), and killpg of an
//     empty group is ESRCH, so only a new process that took the same id AND made itself a group leader in the
//     microseconds between could be hit. Python's latency_s overstates the exit by up to its 10 ms poll; this one
//     does not.
//   - The SIGTERM handler (_sigterm_cleans_up) kills the group of every call in flight, then re-delivers SIGTERM
//     under its default action, so the runner still dies by SIGTERM. Python also waits up to DRAIN_GRACE_S for the
//     SIGKILLed command to be reaped first; a process that dies leaves no zombie to wait for.
//   - Constants Python's tests patch (STDOUT_CAP_BYTES, STDERR_KEEP_BYTES) are constants here; the twins reach the
//     same paths with the real sizes.
import { accessSync, closeSync, constants as fsConstants } from "node:fs";
import { constants as osConstants } from "node:os";
import { FFIType, type Pointer, dlopen, ptr, read as readMem } from "bun:ffi";

import { ENV_REF_RE, monotonic, osErrorStr, osPath, secretForms, spawnEnv } from "./_common.ts";
import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  PyTypeError,
  PyValueError,
  dumps,
  isDict,
  isList,
  isStr,
  pyDict,
  pySorted,
  pyTypeName,
} from "./_pyjson.ts";
import { type PyFloat, type PyFloatValue, float, numStr, roundF, toNumber } from "./_pynum.ts";
import { compile } from "./_pyre.ts";
import { UNDECODED, charsetRow, decodeReply, loadReply } from "./_reply.ts";
import { cpLen, cpSlice, pyRepr, strip, utf8Decode, utf8Encode } from "./_pystr.ts";

type Dict = PyDict<JsonValue, PyKey>;

export const EXEC_KEYS = ["argv", "cwd", "env"] as const;
// What a process needs to start at all, passed through when set. Nothing here is a credential; a variable the
// command needs beyond these goes in exec.env by name.
export const BASE_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP",
  // Windows: what a process there expects to find set.
  "SYSTEMROOT", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMDRIVE", "WINDIR",
  "PROGRAMDATA",
] as const;
export const ENV_NAME_RE = compile(String.raw`[A-Za-z_][A-Za-z0-9_]*`);
export const STDOUT_CAP_BYTES = 16 * 1024 * 1024;
export const STDERR_KEEP_BYTES = 64 * 1024;
// How much of stderr (its end) and of a bad stdout (its start) an error message quotes. Messages land in
// response.json and run output.
export const QUOTE_CHARS = 2000;
// After the process exits, how long to wait for its pipes to close. A grandchild that left the process group can
// hold them open forever.
export const DRAIN_GRACE_S: PyFloatValue = float(2);

/** ExecFailure: a call that produced no response body. `kind` is a transport kind. */
export class ExecFailure extends Error {
  override name = "ExecFailure";
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** check_config: problems with an UNRESOLVED `invocation.exec` block; [] when sound. */
export function checkConfig(block: unknown): string[] {
  const where = "adapter.invocation.exec";
  if (!isDict(block)) return [`${where} must be an object with an \`argv\` list (invocation.mode: exec)`];
  const b = block as Dict;
  const get = (key: string, dflt: JsonValue = null): JsonValue => (b.has(key) ? (b.get(key) as JsonValue) : dflt);
  const problems: string[] = [];
  const known = new PyDict<null, PyKey>(EXEC_KEYS.map((k) => [k, null] as const));
  const unknown = pySorted([...b.keys()].filter((k) => !known.has(k)));
  if (unknown.length > 0) problems.push(`unknown key(s) in ${where}: ` + strJoin(", ", unknown));
  const argv = get("argv");
  if (isStr(argv)) {
    problems.push(
      `${where}.argv must be a list of strings, never a shell string: no shell runs it (write ` +
        '["node", "shim.js"], not "node shim.js")',
    );
  } else if (!(isList(argv) && argv.length > 0 && argv.every((a) => isStr(a)) && argv[0])) {
    problems.push(`${where}.argv must be a non-empty list of strings whose first is the command (got: ${pyRepr(argv)})`);
  } else {
    const args = argv;
    if (args.some((a) => a.includes("\x00"))) problems.push(`${where}.argv holds a NUL character`);
    if (args.some((a) => ENV_REF_RE.search(a) !== null)) {
      problems.push(
        `${where}.argv holds a \${REF}: a value in argv is visible to every process on the machine and recorded ` +
          `in the manifest. Pass it by name in ${where}.env, or in request_body`,
      );
    }
  }
  const cwd = get("cwd");
  if (cwd === null) {
    problems.push(
      `${where}.cwd is required: the directory the command runs in, relative to the state location ` +
        "(adapter.yaml's directory) -- `..` for the app root when state is <app>/.evalup/",
    );
  } else if (!(isStr(cwd) && strip(cwd))) {
    problems.push(`${where}.cwd must be a non-empty path`);
  } else if (ENV_REF_RE.search(cwd) !== null) {
    problems.push(`${where}.cwd holds a \${REF}; write the path`);
  }
  const names = get("env", []);
  if (!(isList(names) && names.every((n) => isStr(n)))) {
    problems.push(`${where}.env must be a list of env var NAMES (got: ${pyRepr(names)})`);
  } else {
    const bad = names.filter((n) => ENV_NAME_RE.fullmatch(n) === null);
    if (bad.length > 0) {
      problems.push(
        `${where}.env holds ${bad.map((n) => pyRepr(n)).join(", ")}: each entry is a variable NAME, passed ` +
          "through from the runner's environment, never a value",
      );
    }
  }
  return problems;
}

/** `sep.join(xs)`: a TypeError on an item that is not a str. */
function strJoin(sep: string, xs: readonly unknown[]): string {
  xs.forEach((x, i) => {
    if (typeof x !== "string") throw new PyTypeError(`sequence item ${i}: expected str instance, ${pyTypeName(x)} found`);
  });
  return xs.join(sep);
}

/** env_names: the names `exec.env` passes through, or [] on any malformed block. */
export function envNames(block: unknown): string[] {
  const names = isDict(block) && (block as Dict).has("env") ? (block as Dict).get("env") : null;
  if (!isList(names)) return [];
  return names.filter((n): n is string => isStr(n) && ENV_NAME_RE.fullmatch(n) !== null);
}

/** A process environment, as child_env returns it and run() takes it: name -> value, in order. */
export type Env = PyDict<string>;

/** child_env: the child's whole environment: BASE_ENV (those set) + `names`. `environ` defaults to the runner's
 * (process.env, os.environ's twin: PEP 538's LC_CTYPE is set there at startup, by _common's load). */
export function childEnv(names: readonly string[], environ: Readonly<Record<string, string | undefined>> | null = null): Env {
  const source = environ ?? process.env;
  const out = new PyDict<string>();
  for (const name of [...BASE_ENV, ...names]) {
    const value = Object.hasOwn(source, name) ? source[name] : undefined;
    if (value) out.set(name, value);
  }
  return out;
}

/** resolve_cwd: exec.cwd against `base` (the state location), always ABSOLUTE. */
export function resolveCwd(cwd: string | null, base: string): string {
  if (cwd === null) return osPath.abspath(base);
  if (osPath.isabs(cwd)) return osPath.abspath(cwd);
  return osPath.abspath(osPath.join(base, cwd));
}

/** os.access(path, os.X_OK); a NUL in the path is a ValueError in Python, never reached (isfile is checked first). */
function canExecute(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** shutil.which(cmd, path=path) (3.11, POSIX) for a cmd with no directory part. */
function which(cmd: string, path: string): string | null {
  // PATH='' doesn't match, whereas PATH=':' looks in the current directory
  if (!path) return null;
  const seen = new Set<string>();
  for (const dir of path.split(":")) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const name = osPath.join(dir, cmd);
    if (osPath.exists(name) && canExecute(name) && !osPath.isdir(name)) return name;
  }
  return null;
}

/** resolve_command: argv[0] as the absolute executable to start, or None. */
export function resolveCommand(command: string, cwd: string, env: Env | Readonly<Record<string, string>>): string | null {
  if (command.includes("/")) {
    let path = osPath.isabs(command) ? command : osPath.join(cwd, command);
    path = osPath.normpath(path);
    return osPath.isfile(path) && canExecute(path) ? path : null;
  }
  const pathVar = env instanceof PyDict ? env.get("PATH") : Object.hasOwn(env, "PATH") ? env["PATH"] : undefined;
  const found = which(command, pathVar ?? "/bin:/usr/bin");
  return found ? osPath.abspath(found) : null;
}

/** A (value, NAME) pair to scrub. */
export type Secret = readonly [value: string | null, name: string];

/** scrub: put ${NAME} back for every (value, NAME) in `secrets`, in each form the value takes in quoted text
 * (_common.secret_forms: plain, JSON-escaped, repr), longest first. */
export function scrub(text: string, secrets: readonly Secret[]): string {
  const pairs = new Map<string, string>();
  for (const [value, name] of secrets) {
    if (value) {
      for (const form of secretForms(value)) if (!pairs.has(form)) pairs.set(form, name);
    }
  }
  // sorted(..., key=len, reverse=True) is stable: equal lengths keep their first-seen order.
  const ordered = [...pairs.entries()].sort((a, b) => cpLen(b[0]) - cpLen(a[0]));
  for (const [form, name] of ordered) text = text.split(form).join("${" + name + "}");
  return text;
}

// ---------------------------------------------------------------------------------------------------------------
// TypeScript only: real pipes and non-blocking I/O on them, from the C library through bun:ffi (pipe, fcntl, read,
// write, errno); null where it cannot be loaded. Bun's own fd readers and writers are not used: fs.writeSync on a
// full non-blocking pipe waits inside the call (the whole runner with it), and Bun.file(fd)'s reader and writer
// deadlocked a `cat` that filled both pipes (measured, Bun 1.4.3).

export interface Libc {
  pipe(fds: Int32Array): number;
  fcntl(fd: number, cmd: number, arg?: number): number;
  /** read(2) into `buf`: bytes read, 0 at EOF, -1 with errno(). */
  read(fd: number, buf: Uint8Array): number;
  /** write(2) of `data` from `off`: bytes written, or -1 with errno(). */
  write(fd: number, data: Uint8Array, off: number): number;
  errno(): number;
  /** The handler address of SIGTERM's current disposition (sigaction with no new action): 0 SIG_DFL, 1 SIG_IGN. */
  sigtermHandler(): bigint;
}

const F_GETFD = 1;
const F_SETFD = 2;
const F_GETFL = 3;
const F_SETFL = 4;
const FD_CLOEXEC = 1;
const DARWIN = process.platform === "darwin";
const O_NONBLOCK = DARWIN ? 0x4 : 0x800;
const EAGAIN = DARWIN ? 35 : 11;
const EINTR = 4;

function loadLibc(): Libc | null {
  const path = DARWIN ? "/usr/lib/libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : null;
  if (path === null) return null;
  const T = FFIType;
  // fcntl is variadic. On Apple arm64 a variadic argument is passed in the first stack slot, not a register, so it
  // is declared with six dummy register arguments and the real one ninth (8 bytes, as a variadic slot is). Every
  // other supported ABI passes it like a fixed third argument.
  const appleArm64 = DARWIN && process.arch === "arm64";
  const fcntlArgs = appleArm64 ? [T.i32, T.i32, T.i64, T.i64, T.i64, T.i64, T.i64, T.i64, T.i64] : [T.i32, T.i32, T.i64];
  try {
    const lib = dlopen(path, {
      pipe: { args: [T.ptr], returns: T.i32 },
      fcntl: { args: fcntlArgs, returns: T.i32 },
      read: { args: [T.i32, T.ptr, T.u64], returns: T.i64 },
      write: { args: [T.i32, T.ptr, T.u64], returns: T.i64 },
      [DARWIN ? "__error" : "__errno_location"]: { args: [], returns: T.ptr },
      sigaction: { args: [T.i32, T.ptr, T.ptr], returns: T.i32 },
    });
    const sym = lib.symbols as unknown as Record<string, (...a: unknown[]) => unknown>;
    const errnoPtr = sym[DARWIN ? "__error" : "__errno_location"] as () => Pointer;
    const fcntl = sym["fcntl"] as (...a: unknown[]) => number;
    return {
      pipe: (fds) => sym["pipe"]?.(ptr(fds)) as number,
      fcntl: (fd, cmd, arg = 0) =>
        appleArm64 ? fcntl(fd, cmd, 0n, 0n, 0n, 0n, 0n, 0n, BigInt(arg)) : fcntl(fd, cmd, BigInt(arg)),
      read: (fd, buf) => Number(sym["read"]?.(fd, ptr(buf), buf.length)),
      write: (fd, data, off) => Number(sym["write"]?.(fd, ptr(data, off), data.length - off)),
      errno: () => readMem.i32(errnoPtr(), 0),
      sigtermHandler: () => {
        // struct sigaction starts with the handler on both macOS (16 bytes in all) and glibc (152): read only that,
        // from a buffer larger than either.
        const old = new BigUint64Array(32);
        if (sym["sigaction"]?.(SIGTERM, null, ptr(old)) !== 0) return 0n;
        return old[0] as bigint;
      },
    };
  } catch {
    return null;
  }
}

const SIGTERM = 15;
const SIG_IGN = 1n;
export const libc = loadLibc();
// _sigterm_cleans_up asks signal.getsignal(SIGTERM) on every call; an ignored SIGTERM can only have been inherited
// (nothing here ignores it), so it is read once, at load, before any listener is added.
const SIGTERM_IGNORED = libc !== null && libc.sigtermHandler() === SIG_IGN;

/** An OSError from a C call, as Python raises it from os.pipe or fcntl: no filename. */
class CallError extends Error {
  readonly code: string;
  readonly errno: number;
  constructor(errno: number) {
    const code = errnoName(errno);
    super(`[Errno ${errno}] ${STRERROR[code] ?? code}`);
    this.code = code;
    this.errno = errno;
  }
}

// strerror() for what pipe(2) and fcntl(2) can fail with.
const STRERROR: Record<string, string> = {
  EMFILE: "Too many open files",
  ENFILE: "Too many open files in system",
  EBADF: "Bad file descriptor",
  EINVAL: "Invalid argument",
  EFAULT: "Bad address",
};

/** fcntl(2), raising on -1. */
function fcntlChecked(c: Libc, fd: number, cmd: number, arg = 0): number {
  const r = c.fcntl(fd, cmd, arg);
  if (r === -1) throw new CallError(c.errno());
  return r;
}

/** os.pipe(): [read, write], both close-on-exec (non-inheritable), as Python makes them. Spawning dup2s the
 * child's end onto its 0, 1 or 2, which clears the flag there. Nothing is left open when it raises. */
function makePipe(c: Libc): [number, number] {
  const fds = new Int32Array(2);
  if (c.pipe(fds) !== 0) throw new CallError(c.errno());
  const [r, w] = [fds[0] as number, fds[1] as number];
  try {
    for (const fd of [r, w]) fcntlChecked(c, fd, F_SETFD, fcntlChecked(c, fd, F_GETFD) | FD_CLOEXEC);
  } catch (e) {
    closeQuietly(r);
    closeQuietly(w);
    throw e;
  }
  return [r, w];
}

function setNonBlocking(c: Libc, fd: number): void {
  fcntlChecked(c, fd, F_SETFL, fcntlChecked(c, fd, F_GETFL) | O_NONBLOCK);
}

/** The three pipes of a call: stdin's, stdout's and stderr's, the runner's ends non-blocking. All or none: a
 * failure closes every fd already made. */
function makePipes(c: Libc): { inR: number; inW: number; outR: number; outW: number; errR: number; errW: number } {
  const made: number[] = [];
  try {
    const [inR, inW] = makePipe(c);
    made.push(inR, inW);
    const [outR, outW] = makePipe(c);
    made.push(outR, outW);
    const [errR, errW] = makePipe(c);
    made.push(errR, errW);
    // The runner's ends only: each end of a pipe is its own open file description, so the child's stay blocking.
    for (const fd of [inW, outR, errR]) setNonBlocking(c, fd);
    return { inR, inW, outR, outW, errR, errW };
  } catch (e) {
    for (const fd of made) closeQuietly(fd);
    throw e;
  }
}

function errnoName(n: number): string {
  for (const [name, value] of Object.entries(osConstants.errno)) if (value === n) return name;
  return "EIO";
}

/** Why a read(2) of the command's pipe failed, by its errno: `[Errno 5] Input/output error`. */
function readErrorStr(errno: number): string {
  const known = Object.values(osConstants.errno).includes(errno);
  return known ? osErrorStr(new CallError(errno)) : `[Errno ${errno}]`;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // contextlib.suppress(OSError)
  }
}

// setTimeout fires at once past 2^31 - 1 ms (with a TimeoutOverflowWarning): a longer wait is chained in pieces.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A wait of `seconds`, and a cancel that clears its timer, so a wait that lost a race does not keep the event loop
 * alive. A cancelled wait never resolves. */
function timer(seconds: number): { done: Promise<void>; cancel(): void } {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve) => {
    let left = Math.max(0, seconds) * 1000;
    const step = (): void => {
      if (left <= 0) {
        resolve();
        return;
      }
      const ms = Math.min(left, MAX_TIMER_MS);
      left -= ms;
      handle = setTimeout(step, ms);
    };
    step();
  });
  return { done, cancel: () => clearTimeout(handle) };
}

function sleep(seconds: number): Promise<void> {
  return timer(seconds).done;
}

/** `promise`, or `onTimeout` once `seconds` pass; the timer is cleared either way. */
async function within<T>(promise: Promise<T>, seconds: number, onTimeout: T): Promise<T> {
  const t = timer(seconds);
  try {
    return await Promise.race([promise, t.done.then(() => onTimeout)]);
  } finally {
    t.cancel();
  }
}

// A non-blocking fd that has nothing to give (or no room) is polled again after 1 ms, doubling to 10 ms: the
// granularity of _wait_unreaped's own poll.
const POLL_FIRST_S = 0.001;
const POLL_CAP_S = 0.01;
const CHUNK = 65536;

// ---------------------------------------------------------------------------------------------------------------

/** _Drain: read one pipe to EOF, from a file descriptor this drain OWNS. `keep` bytes from the start, or (tail) the
 * last `keep`; `total` counts everything, so the child never blocks on a full pipe. The fd is closed at EOF and
 * nothing else ever closes it, so run() can give up on a pipe without touching it. */
class Drain {
  private chunks: Uint8Array[] = [];
  private kept = 0;
  total = 0;
  private alive = true;
  /** Why the read ended before EOF, or null: the runner's own failure, never the command's. */
  error: string | null = null;
  private finished: Promise<void> | null = null;
  private readonly keep: number;
  private readonly tail: boolean;
  constructor(keep: number, tail: boolean) {
    this.keep = keep;
    this.tail = tail;
  }

  /** Start reading `fd` (non-blocking) through the C library. */
  startFd(c: Libc, fd: number): void {
    this.finished = (async () => {
      const buf = new Uint8Array(CHUNK);
      let pause = POLL_FIRST_S;
      try {
        for (;;) {
          const n = c.read(fd, buf);
          if (n > 0) {
            this.add(buf.slice(0, n));
            pause = POLL_FIRST_S;
          } else if (n === 0) {
            break;
          } else {
            const e = c.errno();
            if (e !== EAGAIN && e !== EINTR) {
              // except OSError: pass -- but kept (round 3, F-314): closing the fd gives the command EPIPE or SIGPIPE.
              this.error = readErrorStr(e);
              break;
            }
            await sleep(pause);
            pause = Math.min(pause * 2, POLL_CAP_S);
          }
        }
      } finally {
        closeQuietly(fd);
        this.alive = false;
      }
    })();
  }

  /** Start reading one of Bun's own pipes, where the C library is not to be had. */
  startStream(source: ReadableStream<Uint8Array>): void {
    this.finished = (async () => {
      try {
        for await (const chunk of source) this.add(chunk);
      } catch (e) {
        this.error = osErrorStr(e); // except OSError: pass
      } finally {
        this.alive = false;
      }
    })();
  }

  private add(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    if (this.tail) {
      this.chunks.push(chunk);
      this.kept += chunk.length;
      while (this.kept - (this.chunks[0]?.length ?? 0) >= this.keep) {
        this.kept -= (this.chunks.shift() as Uint8Array).length;
      }
    } else if (this.kept < this.keep) {
      const piece = chunk.subarray(0, this.keep - this.kept);
      this.chunks.push(piece);
      this.kept += piece.length;
    }
  }

  isAlive(): boolean {
    return this.alive;
  }

  /** thread.join(timeout). */
  async join(timeout: number): Promise<void> {
    await within(this.finished ?? Promise.resolve(), timeout, undefined);
  }

  snapshot(): [Uint8Array, number] {
    let data = Buffer.concat(this.chunks);
    if (this.tail && data.length > this.keep) data = data.subarray(data.length - this.keep);
    return [new Uint8Array(data), this.total];
  }
}

/** _Feed: write stdin and close it, from an fd this feed owns. A command that never reads its stdin is not an
 * error here; its exit and its stdout decide the call. Never awaited: a write a detached grandchild blocks stays
 * in this loop, not in run(). */
function feed(c: Libc, fd: number, data: Uint8Array): void {
  void (async () => {
    let off = 0;
    let pause = POLL_FIRST_S;
    try {
      while (off < data.length) {
        const n = c.write(fd, data, off);
        if (n >= 0) {
          off += n;
          pause = POLL_FIRST_S;
          continue;
        }
        const e = c.errno();
        if (e !== EAGAIN && e !== EINTR) break; // except OSError: pass (EPIPE: the reader is gone)
        await sleep(pause);
        pause = Math.min(pause * 2, POLL_CAP_S);
      }
    } finally {
      closeQuietly(fd);
    }
  })();
}

/** _Feed over Bun's own pipe, where the C library is not to be had. */
function feedSink(sink: { write(d: Uint8Array): unknown; end(): unknown }, data: Uint8Array): void {
  void (async () => {
    try {
      await sink.write(data);
      await sink.end();
    } catch {
      // except OSError: pass
    }
  })();
}

type Proc = Bun.Subprocess<number | "pipe", number | "pipe", number | "pipe">;

// os.waitid: CPython 3.11 has it on Linux, not on macOS (nor Windows), where _wait_unreaped falls back to
// Popen.wait. The two differ only for a NaN deadline, which only a caller of run() can pass: pre-flight refuses a
// timeout_s that is not a finite number.
const HAS_WAITID = process.platform === "linux";

/** _wait_unreaped: wait for the child to exit until `deadline`; true when it exited. Bun reaps it (see the
 * header). */
async function waitExit(proc: Proc, deadline: number): Promise<boolean> {
  const left = deadline - monotonic();
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  if (!HAS_WAITID) {
    // proc.wait(timeout=max(0.0, left)): max keeps 0.0 against a NaN, so a NaN deadline is one look, then False.
    if (!(left > 0)) return false;
    return within(proc.exited.then(() => true), left, false);
  }
  if (left <= 0) return false;
  // The waitid loop: `left <= 0` is False for a NaN and time.sleep(min(pause, left)) sleeps `pause`, so a NaN
  // deadline waits for the command, however long it takes. No timer: setTimeout(NaN) would warn (TimeoutNaNWarning).
  if (Number.isNaN(left)) return proc.exited.then(() => true);
  return within(proc.exited.then(() => true), left, false);
}

/** _kill_group: SIGKILL the call's whole process group. Windows has no groups here: only the process itself is
 * killed, and what it started may live on. */
function killGroup(proc: Proc): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // OSError: fall through to the process alone
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // contextlib.suppress(OSError)
  }
}

function longestForm(secrets: readonly Secret[]): number {
  let longest = 0;
  for (const [value] of secrets) {
    if (value) for (const form of secretForms(value)) longest = Math.max(longest, cpLen(form));
  }
  return longest;
}

/** What an error says when evalup's own read of the command's stdout or stderr failed, so a command that then died
 * of the closed pipe is not read as the app's crash; "" when both were read to EOF. gate.ts's RUNNER_ERROR_HEAD
 * matches it. The kind of the failure, and so its retries and its verdict, do not depend on it. */
function readFailures(out: Drain, err: Drain): string {
  return ([["stdout", out.error], ["stderr", err.error]] as const)
    .filter(([, why]) => why !== null)
    .map(([name, why]) => `; evalup failed to read its ${name} (${why}), so this may not be its own failure`)
    .join("");
}

function stderrTail(drain: Drain, secrets: readonly Secret[]): string {
  const [data, total] = drain.snapshot();
  let text = utf8Decode(data, "replace");
  if (total > data.length) {
    // The kept window starts wherever the last STDERR_KEEP_BYTES began, possibly inside a secret, whose tail no
    // scrub can recognise. Drop as many characters as the longest secret form, so whatever the window cut through
    // is gone before anything is quoted.
    text = cpSlice(text, longestForm(secrets));
  }
  text = strip(text);
  if (!text) return "";
  // Scrubbed before the quote is cut, so the cut never splits a value.
  text = scrub(text, secrets);
  if (cpLen(text) > QUOTE_CHARS) text = "..." + cpSlice(text, -QUOTE_CHARS);
  return "; stderr: " + text;
}

// _sigterm_cleans_up: while a call runs, a SIGTERM to the runner kills the call's process group, and is then
// re-delivered under its default action, so the runner still dies by SIGTERM, as it would have. Without this the
// command, in its own session, was orphaned. Only when SIGTERM is at its default (no listener but this one): a
// handled SIGTERM is someone else's decision. SIGKILL cannot be caught: it orphans the command.

/** A call in flight: its process once started. */
interface Call {
  proc: Proc | null;
}

const inFlight = new Set<Call>();
/** Every call in flight, managed or not. */
const live = new Set<Call>();

/** A KeyboardInterrupt in the caller while calls run: each call's process group goes, as _run's `finally` killed it
 * in Python before the exception went on. */
export function killCalls(): void {
  for (const call of live) if (call.proc !== null) killGroup(call.proc);
}

function onSigterm(): void {
  for (const call of inFlight) if (call.proc !== null) killGroup(call.proc);
  process.removeListener("SIGTERM", onSigterm);
  process.kill(process.pid, "SIGTERM");
}

/** The run() result: run_cases' shape. */
export type ExecResult = PyDict<JsonValue>;

/** run: one call; see runInner. A SIGTERM during it kills the call's group first (_sigterm_cleans_up). */
export async function run(
  argv: readonly string[],
  executable: string | null,
  cwd: string | null,
  env: Env | Readonly<Record<string, string>> | null,
  body: unknown,
  timeout: number | bigint | PyFloat,
  secrets: readonly Secret[] = [],
  /** The C library the pipes are made and read with; a test passes a fake. */
  c: Libc | null = libc,
): Promise<ExecResult> {
  const call: Call = { proc: null };
  live.add(call);
  try {
    // signal.getsignal(SIGTERM) is SIG_DFL: not ignored (inherited), and no listener but this one.
    const managed = !SIGTERM_IGNORED && process.listeners("SIGTERM").every((l) => l === onSigterm);
    if (!managed) return await runInner(argv, executable, cwd, env, body, timeout, secrets, call, c);
    if (process.listenerCount("SIGTERM") === 0) process.on("SIGTERM", onSigterm);
    inFlight.add(call);
    try {
      return await runInner(argv, executable, cwd, env, body, timeout, secrets, call, c);
    } finally {
      inFlight.delete(call);
      if (inFlight.size === 0) process.removeListener("SIGTERM", onSigterm);
    }
  } finally {
    live.delete(call);
  }
}

/** Python's subprocess start checks, before anything is started: ValueError for what cannot be passed to exec. */
function startChecks(argv: readonly string[], executable: string, cwd: string | null, envEntries: [string, string][]): void {
  for (const [k, v] of envEntries) {
    utf8Encode(k);
    if (k.includes("=")) throw new PyValueError("illegal environment variable name");
    utf8Encode(v);
  }
  utf8Encode(executable);
  for (const a of [...argv, executable, ...(cwd === null ? [] : [cwd])]) {
    utf8Encode(a);
    if (a.includes("\x00")) throw new PyValueError("embedded null byte");
  }
  for (const [k, v] of envEntries) if (k.includes("\x00") || v.includes("\x00")) throw new PyValueError("embedded null byte");
}

// errno -> the OSError subclass Python raises for it.
const OS_ERROR_CLASS: Record<string, string> = {
  ENOENT: "FileNotFoundError",
  EACCES: "PermissionError",
  EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError",
  EISDIR: "IsADirectoryError",
  EEXIST: "FileExistsError",
  EINTR: "InterruptedError",
  EAGAIN: "BlockingIOError",
};
// What exec(2) adds to the errors osErrorStr words.
const EXEC_STRERROR: Record<string, string> = {
  ENOEXEC: "Exec format error",
  E2BIG: "Argument list too long",
};

/** `f"{type(exc).__name__}: {exc}"` for a failed Popen. Python names the cwd when chdir failed, else the
 * executable. */
function startError(e: unknown, executable: string, cwd: string | null): string {
  if (e instanceof CallError) return `${OS_ERROR_CLASS[e.code] ?? "OSError"}: ${e.message}`;
  if (e instanceof PyValueError) return `${e.name === "UnicodeEncodeError" ? "UnicodeEncodeError" : "ValueError"}: ${e.message}`;
  const code = (e as { code?: unknown } | null)?.code;
  const cwdFailed = cwd !== null && !(osPath.isdir(cwd) && canExecute(cwd));
  const filename = cwdFailed ? cwd : executable;
  const cls = typeof code === "string" ? (OS_ERROR_CLASS[code] ?? "OSError") : "OSError";
  const errnos = osConstants.errno as Record<string, number | undefined>;
  if (typeof code === "string" && code in EXEC_STRERROR && errnos[code] !== undefined) {
    return `${cls}: [Errno ${errnos[code]}] ${EXEC_STRERROR[code] as string}: ${pyRepr(filename)}`;
  }
  return `${cls}: ${osErrorStr(e, filename)}`;
}

/** _run: one call. Returns run_cases' result shape -- {status, body, latency_s, headers, set_cookies} -- with
 * status 200, or rejects with ExecFailure. Bounded in every case by `timeout` + DRAIN_GRACE_S (plus the kill). */
async function runInner(
  argv: readonly string[],
  executable: string | null,
  cwd: string | null,
  env: Env | Readonly<Record<string, string>> | null,
  body: unknown,
  timeout: number | bigint | PyFloat,
  secrets: readonly Secret[],
  call: Call,
  c: Libc | null,
): Promise<ExecResult> {
  const payload = utf8Encode(dumps(body, { ensureAscii: false }) + "\n");
  const grace = toNumber(DRAIN_GRACE_S);
  const started = monotonic();
  const envEntries: [string, string][] =
    env === null ? [] : env instanceof PyDict ? [...env.entries()] : Object.entries(env);
  const exe = executable ?? (argv[0] as string);
  let proc: Proc;
  let pipes: { inW: number; outR: number; errR: number } | null = null;
  try {
    startChecks(argv, exe, cwd, envEntries);
    let stdio: [number | "pipe", number | "pipe", number | "pipe"] = ["pipe", "pipe", "pipe"];
    let childEnds: number[] = [];
    if (c !== null) {
      const { inR, inW, outR, outW, errR, errW } = makePipes(c);
      pipes = { inW, outR, errR };
      stdio = [inR, outW, errW];
      childEnds = [inR, outW, errW];
    }
    try {
      const options: Bun.SpawnOptions.OptionsObject<number | "pipe", number | "pipe", number | "pipe"> = {
        argv0: argv[0] as string,
        stdio,
        detached: true,
      };
      if (cwd !== null) options.cwd = cwd;
      // env=None inherits os.environ in Python, so a coerced LC_CTYPE (PEP 538) reaches the child: Bun's
      // default is its startup snapshot, so pass process.env when it was coerced (_common.spawnEnv).
      if (env !== null) options.env = Object.fromEntries(envEntries);
      else Object.assign(options, spawnEnv());
      proc = Bun.spawn([exe, ...argv.slice(1)], options);
    } catch (e) {
      if (pipes !== null) for (const fd of [pipes.inW, pipes.outR, pipes.errR]) closeQuietly(fd);
      throw e;
    } finally {
      for (const fd of childEnds) closeQuietly(fd);
    }
  } catch (e) {
    const why = scrub(startError(e, exe, cwd), secrets);
    throw new ExecFailure("transport", `could not start ${argv[0] as string}: ${why}`);
  }
  call.proc = proc;
  const out = new Drain(STDOUT_CAP_BYTES + 1, false);
  const err = new Drain(STDERR_KEEP_BYTES, true);
  if (pipes !== null && c !== null) {
    out.startFd(c, pipes.outR);
    err.startFd(c, pipes.errR);
    feed(c, pipes.inW, payload);
  } else {
    out.startStream(proc.stdout as ReadableStream<Uint8Array>);
    err.startStream(proc.stderr as ReadableStream<Uint8Array>);
    feedSink(proc.stdin as unknown as { write(d: Uint8Array): unknown; end(): unknown }, payload);
  }
  let exited = false;
  let latency: PyFloatValue;
  let reaped: boolean;
  let graceEnd: number;
  try {
    // `started + timeout` here, as Python adds them: an int past the float range is OverflowError only now, after
    // the start, and the group is killed on the way out.
    exited = await waitExit(proc, started + toNumber(timeout));
  } finally {
    // Measured when the command exited (or timed out), not after the kill and the drain grace.
    latency = roundF(monotonic() - started, 3);
    // The group goes whether the command finished or not: one process per call, and nothing it started IN ITS
    // GROUP outlives it. A process that left the group (setsid) is out of reach; it cannot hang the call (below),
    // but it can outlive it.
    killGroup(proc);
    // ONE grace for the reap and the pipes together, so the worst case is timeout + DRAIN_GRACE_S, not twice the
    // grace.
    graceEnd = monotonic() + grace;
    // SIGKILLed and still not gone (an uninterruptible sleep, a stuck filesystem): abandoned, never waited on
    // forever.
    reaped = await waitExit(proc, monotonic() + grace);
  }
  if (!reaped) {
    throw new ExecFailure(
      !exited ? "timeout" : "transport",
      `the command did not exit within ${numStr(DRAIN_GRACE_S)}s of SIGKILL; abandoned (pid ${proc.pid})`,
    );
  }
  for (const drain of [out, err]) await drain.join(graceEnd - monotonic());
  const readFailed = readFailures(out, err);
  if (!exited) {
    const tail = readFailed + stderrTail(err, secrets);
    throw new ExecFailure("timeout", `timed out after ${numStr(timeout)}s; killed its process group${tail}`);
  }
  const code = proc.exitCode ?? -signalNumber(proc.signalCode);
  if (code !== 0) {
    const how = code < 0 ? `killed by signal ${-code}` : `exited ${code}`;
    const tail = readFailed + stderrTail(err, secrets);
    throw new ExecFailure("connection", `the command ${how}${tail}`);
  }
  if (out.isAlive()) {
    // A process that left the group still holds stdout open: what was read so far may be half an object, and is
    // never taken for one.
    throw new ExecFailure(
      "transport",
      `stdout was still open ${numStr(DRAIN_GRACE_S)}s after the command exited (a process it started outside its ` +
        "group holds it)",
    );
  }
  const [data, total] = out.snapshot();
  if (total > STDOUT_CAP_BYTES) {
    throw new ExecFailure("transport", `stdout exceeded ${STDOUT_CAP_BYTES} bytes (${total} written)`);
  }
  const { text, why: undecoded, note } = decodeReply(data);
  if (undecoded !== null) throw new ExecFailure("transport", `${UNDECODED}: ${undecoded}; print UTF-8 on stdout${readFailed}`);
  if (!strip(text)) {
    throw new ExecFailure(
      "transport",
      "the command printed nothing on stdout; it must print one JSON object" + readFailed + stderrTail(err, secrets),
    );
  }
  let parsed: JsonValue;
  try {
    parsed = loadReply(text);
  } catch (e) {
    if (!(e instanceof PyValueError || e instanceof PyRecursionError)) throw e;
    // ValueError covers JSONDecodeError and, on 3.11+, an integer past the int-digit limit: either way no object.
    // Scrubbed whole, THEN cut: a cut first would leave half a secret that straddles character 200 unrecognisable
    // to the scrub.
    const cls = e instanceof JSONDecodeError ? "JSONDecodeError" : e instanceof PyRecursionError ? "RecursionError" : "ValueError";
    const start = cpSlice(scrub(strip(text), secrets), 0, 200);
    throw new ExecFailure(
      "transport",
      `stdout is not one JSON document (${cls}: ${e.message}); it starts: ${pyRepr(start)}. Logs go to stderr${readFailed}`,
    );
  }
  if (!isDict(parsed)) {
    throw new ExecFailure(
      "transport",
      `stdout is JSON but not an object (got ${pyTypeName(parsed)}); print {"text": ...}${readFailed}`,
    );
  }
  return new PyDict<JsonValue>([["status", 200], ["body", parsed], ["latency_s", latency], ["headers", pyDict<JsonValue>({})],
    ["set_cookies", []], ...charsetRow(note)]);
}

/** A signal's number from Bun's name for it (Popen's returncode is -signum). */
function signalNumber(name: unknown): number {
  if (typeof name !== "string") return 0;
  const signals = osConstants.signals as Record<string, number | undefined>;
  return signals[name] ?? 0;
}

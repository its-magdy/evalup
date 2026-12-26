// fcntl.flock, through libc: flock(2) by bun:ffi, shared by converse (its ledger, turn and append locks),
// prelook_fix (one --apply at a time per dataset, #253), seal_record and run_cases (one runner per run directory, #311). Moved here from converse.ts unchanged in behaviour.
//
// The C library is libSystem on macOS; on Linux glibc's libc.so.6, else musl's (Alpine). On Windows there is no lock,
// as Python's `fcntl = None` there; on any other platform where no C library loads, a lock is an internal error
// (a RuntimeError), never a silent run without one.
import { dlopen, FFIType, read } from "bun:ffi";
import { constants as osConstants } from "node:os";

export const LOCK_EX = 2;
export const LOCK_NB = 4;
export const LOCK_UN = 8;
export const EINTR = osConstants.errno.EINTR;
export const EWOULDBLOCK = osConstants.errno.EWOULDBLOCK ?? osConstants.errno.EAGAIN;

// errno -> the OSError subclass Python raises for it.
export const OS_ERROR_CLASS: Record<string, string> = {
  ENOENT: "FileNotFoundError",
  EACCES: "PermissionError",
  EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError",
  EISDIR: "IsADirectoryError",
  EEXIST: "FileExistsError",
  EINTR: "InterruptedError",
  EAGAIN: "BlockingIOError",
  EWOULDBLOCK: "BlockingIOError",
  EALREADY: "BlockingIOError",
  EINPROGRESS: "BlockingIOError",
  ECHILD: "ChildProcessError",
  EPIPE: "BrokenPipeError",
  ESHUTDOWN: "BrokenPipeError",
  ECONNABORTED: "ConnectionAbortedError",
  ECONNREFUSED: "ConnectionRefusedError",
  ECONNRESET: "ConnectionResetError",
  ESRCH: "ProcessLookupError",
  ETIMEDOUT: "TimeoutError",
};

export interface Libc {
  flock(fd: number, op: number): number;
  errno(): number;
  strerror(errno: number): string;
}

/** The C libraries flock(2) is looked for in, in order: libSystem on macOS; on Linux glibc's, then musl's (Alpine
 * names it libc.musl-<arch>.so.1, a link to its loader, which is the C library itself). */
export function libcCandidates(platform: string = process.platform, arch: string = process.arch): string[] {
  if (platform === "darwin") return ["/usr/lib/libSystem.B.dylib"];
  const machine = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  return ["libc.so.6", `libc.musl-${machine}.so.1`, `/lib/ld-musl-${machine}.so.1`, "libc.so"];
}

/** flock, errno and strerror from the first of `paths` that loads with all three; null when none does. */
export function loadLibc(paths: readonly string[], darwin: boolean = process.platform === "darwin"): Libc | null {
  const sig = {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    strerror: { args: [FFIType.i32], returns: FFIType.cstring },
  } as const;
  for (const path of paths) {
    try {
      if (darwin) {
        const lib = dlopen(path, { ...sig, __error: { args: [], returns: FFIType.ptr } });
        return {
          flock: (fd, op) => lib.symbols.flock(fd, op),
          errno: () => {
            const p = lib.symbols.__error();
            return p === null ? 0 : read.i32(p, 0);
          },
          strerror: (n) => String(lib.symbols.strerror(n)),
        };
      }
      // glibc and musl both name errno's accessor __errno_location.
      const lib = dlopen(path, { ...sig, __errno_location: { args: [], returns: FFIType.ptr } });
      return {
        flock: (fd, op) => lib.symbols.flock(fd, op),
        errno: () => {
          const p = lib.symbols.__errno_location();
          return p === null ? 0 : read.i32(p, 0);
        },
        strerror: (n) => String(lib.symbols.strerror(n)),
      };
    } catch {
      // the next one
    }
  }
  return null;
}

/** This platform's C library, loaded once: null on Windows, or where none loads. */
export const LIBC: Libc | null = process.platform === "win32" ? null : loadLibc(libcCandidates());

/** The C library a lock goes through: null on Windows (Python's `fcntl = None`: no lock); elsewhere, when none
 * loaded, a RuntimeError (an internal error) naming `who` rather than a run without the lock Python's fcntl takes. */
export function lockLibc(who: string, platform: string = process.platform, libc: Libc | null = LIBC): Libc | null {
  if (libc !== null || platform === "win32") return libc;
  throw new LockUnavailableError(`${who} cannot lock: no C library with flock(2) could be loaded (tried ` +
    `${libcCandidates(platform).join(", ")}); it will not run without the lock Python's fcntl takes`);
}

/** No C library for flock(2) on a platform where Python's fcntl locks. */
export class LockUnavailableError extends Error {
  override name = "RuntimeError";
}

/** The OSError fcntl.flock raises: BlockingIOError for EWOULDBLOCK, else by its errno's class. */
export class FlockError extends Error {
  code: string;
  errno: number;
  strerror: string;
  constructor(errno: number, strerror: string) {
    super(`[Errno ${errno}] ${strerror}`);
    this.errno = errno;
    this.strerror = strerror;
    const names = osConstants.errno as Record<string, number>;
    this.code = Object.keys(names).find((k) => names[k] === errno) ?? "EUNKNOWN";
    this.name = errno === EWOULDBLOCK ? "BlockingIOError" : (OS_ERROR_CLASS[this.code] ?? "OSError");
  }
}

/** fcntl.flock(fd, op) through `libc`: retried on EINTR (PEP 475), else a FlockError. */
export function flock(libc: Libc, fd: number, op: number): void {
  for (;;) {
    if (libc.flock(fd, op) === 0) return;
    const errno = libc.errno();
    if (errno === EINTR) continue;
    throw new FlockError(errno, libc.strerror(errno));
  }
}

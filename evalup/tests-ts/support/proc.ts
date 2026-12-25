// What tests/_cli.py and `subprocess` gave the Python tests (stage 6, docs/stage-6-plan.md §2, 0.3).
//
// `run` is ASYNC on purpose. An in-process fake app (support/http.ts) cannot answer while this process sits in
// Bun.spawnSync (measured: the request times out), so every test with a fake app starts its CLI through `run` or
// `start`. `runSync` exists only for tests with no in-process server, and support/no-spawnsync.test.ts refuses a
// spawnSync in any test file that reaches support/http.ts.
//
// Output is decoded as `subprocess.run(..., text=True)` decoded it: strict UTF-8 (a byte that is not UTF-8 throws,
// as UnicodeDecodeError did) and universal newlines (`\r\n` and a lone `\r` both read as `\n`). The raw bytes are
// there too, for a test that needs them.
//
// Return codes follow Popen.returncode: a child killed by a signal has `-signum` (SIGTERM is -15), not Bun's null.
import { afterEach } from "bun:test";
import { constants as osConstants } from "node:os";
import { isAbsolute, join } from "node:path";
import { scriptArgv } from "../../scripts/_common.ts";
import { PYTHON, ROOT, SCRIPTS } from "../twins.ts";

export { PYTHON, ROOT, SCRIPTS };

/** The Bun running the tests: every CLI is started with it (scriptArgv), as bin/evalup starts it. */
export const BUN = process.execPath;

/** The argv that starts the TypeScript file at `path` with the plugin's pinned flags (`_cli.bun_argv`). */
export function bunArgv(path: string): string[] {
  return scriptArgv(path);
}

/** The argv that starts the CLI `name` (`_cli.cli`): `run_cases`, `run_cases.py` and `run_cases.ts` are the same
 * CLI, and an absolute path (Python's `SCRIPTS / "x.py"`) names the file itself. The caller appends the arguments. */
export function cli(name: string): string[] {
  let stem = name;
  for (const suffix of [".py", ".ts"]) {
    if (stem.endsWith(suffix)) stem = stem.slice(0, -suffix.length);
  }
  return bunArgv(isAbsolute(stem) ? `${stem}.ts` : join(SCRIPTS, `${stem}.ts`));
}

/** `env` entries are laid over the environment; `null` deletes a key, as the Python fixtures' `invoke(env=)` did.
 * `cleanEnv: true` starts from an empty environment instead (Python's `env={...}` without `os.environ`). */
export interface RunOptions {
  env?: Record<string, string | null>;
  cleanEnv?: boolean;
  cwd?: string;
  /** Written to stdin, which is then closed. Without it stdin is /dev/null. */
  input?: string | Uint8Array;
  /** `subprocess.run(timeout=)`: the child is killed (SIGKILL) and the promise rejects with TimeoutExpired. */
  timeoutS?: number;
}

export interface RunResult {
  /** Popen.returncode: the exit status, or -signum for a child a signal ended. */
  code: number;
  stdout: string;
  stderr: string;
  stdoutBytes: Uint8Array;
  stderrBytes: Uint8Array;
}

/** subprocess.TimeoutExpired. */
export class TimeoutExpired extends Error {
  readonly argv: string[];
  readonly timeoutS: number;
  constructor(argv: string[], timeoutS: number) {
    super(`Command '${argv.join(" ")}' timed out after ${timeoutS} seconds`);
    this.name = "TimeoutExpired";
    this.argv = argv;
    this.timeoutS = timeoutS;
  }
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Bytes as `text=True` read them: strict UTF-8, then universal newlines. */
export function decodeText(bytes: Uint8Array): string {
  return STRICT_UTF8.decode(bytes).replace(/\r\n?/g, "\n");
}

/** The environment a child gets. */
export function childEnv(opts: Pick<RunOptions, "env" | "cleanEnv"> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (!opts.cleanEnv) {
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}

function returnCode(exitCode: number | null, signalCode: string | number | null | undefined): number {
  if (exitCode !== null) return exitCode;
  if (typeof signalCode === "number") return -signalCode;
  const signals = osConstants.signals as Record<string, number>;
  const n = signalCode === null || signalCode === undefined ? undefined : signals[signalCode];
  return n === undefined ? -1 : -n;
}

function toBytes(input: string | Uint8Array): Uint8Array {
  return typeof input === "string" ? new TextEncoder().encode(input) : input;
}

/** Writes `bytes` to a child's stdin and closes it. A child that exits before it has read them all breaks the pipe,
 * which subprocess.communicate ignored: a command that refuses its arguments never reads its stdin (#363). `write`
 * and `end` each reject with that EPIPE. Any other error rejects. */
export async function feedStdin(sink: Pick<Bun.FileSink, "write" | "end">, bytes: Uint8Array): Promise<void> {
  const ignoringEpipe = async (op: () => unknown): Promise<void> => {
    try {
      await op();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "EPIPE") throw err;
    }
  };
  await Promise.all([ignoringEpipe(() => sink.write(bytes)), ignoringEpipe(() => sink.end())]);
}

/** Every child `start` (and so `run`) made that may still be alive; `reapAll` kills them. */
const live = new Set<Child>();

/** A child process: the Popen form. Its stdout and stderr are drained from the start into buffers, so a full pipe
 * never stalls it; `readline` and `communicate` read from those buffers, each from where the last read stopped. */
export class Child {
  readonly argv: string[];
  readonly pid: number;
  private readonly proc: Bun.Subprocess<"pipe" | "ignore", "pipe", "pipe">;
  private readonly bufs: { stdout: Uint8Array[]; stderr: Uint8Array[] } = { stdout: [], stderr: [] };
  private readonly offsets = { stdout: 0, stderr: 0 };
  private readonly eof = { stdout: false, stderr: false };
  private readonly drained: Promise<void>;
  private readonly readers: { cancel(): Promise<void> }[] = [];
  private waiters: (() => void)[] = [];

  constructor(argv: string[], opts: RunOptions = {}) {
    this.argv = argv;
    this.proc = Bun.spawn(argv, {
      env: childEnv(opts),
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      stdin: opts.input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.pid = this.proc.pid;
    if (opts.input !== undefined) {
      // Not awaited: an error it does not ignore is an unhandled rejection, which fails the running test.
      void feedStdin(this.proc.stdin as Bun.FileSink, toBytes(opts.input));
    }
    this.drained = Promise.all([this.drain("stdout"), this.drain("stderr")]).then(() => undefined);
    live.add(this);
    void this.proc.exited.then(() => this.drained).then(() => live.delete(this));
  }

  private async drain(which: "stdout" | "stderr"): Promise<void> {
    const reader = this.proc[which].getReader();
    this.readers.push(reader);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      this.bufs[which].push(value);
      this.wake();
    }
    this.eof[which] = true;
    this.wake();
  }

  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  private bytes(which: "stdout" | "stderr"): Uint8Array {
    return Buffer.concat(this.bufs[which]);
  }

  /** Popen.poll(): the return code, or null while the child runs. */
  poll(): number | null {
    if (this.proc.exitCode === null && this.proc.signalCode === null) return null;
    return returnCode(this.proc.exitCode, this.proc.signalCode);
  }

  /** Popen.wait(timeout): the return code. On a timeout it rejects with TimeoutExpired and the child lives on. */
  async wait(timeoutS?: number): Promise<number> {
    const exited = this.proc.exited.then(() => returnCode(this.proc.exitCode, this.proc.signalCode));
    if (timeoutS === undefined) return exited;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutExpired(this.argv, timeoutS)), timeoutS * 1000);
    });
    try {
      return await Promise.race([exited, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Popen.communicate(timeout): waits for the child and its pipes to close, and returns what was not read yet.
   * One deadline covers both, as Python's does: a child that exits while a grandchild holds its pipes open still
   * times out. On a timeout the child is killed (as subprocess.run does), the pending reads are cancelled, and the
   * promise rejects with TimeoutExpired. */
  async communicate(timeoutS?: number): Promise<RunResult> {
    const deadline = timeoutS === undefined ? undefined : performance.now() + timeoutS * 1000;
    try {
      await this.wait(timeoutS);
      if (deadline !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TimeoutExpired(this.argv, timeoutS ?? 0)),
            Math.max(0, deadline - performance.now()));
        });
        try {
          await Promise.race([this.drained, timeout]);
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (err) {
      this.kill("SIGKILL");
      await this.proc.exited;
      if (err instanceof TimeoutExpired) for (const r of this.readers) void r.cancel().catch(() => undefined);
      throw err;
    }
    await this.drained;
    const out = this.bytes("stdout").subarray(this.offsets.stdout);
    const err = this.bytes("stderr").subarray(this.offsets.stderr);
    this.offsets.stdout += out.length;
    this.offsets.stderr += err.length;
    return {
      code: returnCode(this.proc.exitCode, this.proc.signalCode),
      stdout: decodeText(out),
      stderr: decodeText(err),
      stdoutBytes: out,
      stderrBytes: err,
    };
  }

  /** `proc.stdout.readline()` in text mode: the next line with its `\n`, or "" at the end of the stream. A
   * `timeoutS` rejects with TimeoutExpired instead of waiting for ever (Python's readline had none). */
  async readline(which: "stdout" | "stderr" = "stdout", timeoutS?: number): Promise<string> {
    const deadline = timeoutS === undefined ? undefined : Date.now() + timeoutS * 1000;
    for (;;) {
      const rest = this.bytes(which).subarray(this.offsets[which]);
      // A \r ending the buffer may be the first half of a \r\n: wait for the next byte, or the end.
      let nl = -1;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === 0x0a || (rest[i] === 0x0d && (i + 1 < rest.length || this.eof[which]))) {
          nl = rest[i] === 0x0d && rest[i + 1] === 0x0a ? i + 1 : i;
          break;
        }
      }
      if (nl >= 0 || (this.eof[which] && rest.length > 0)) {
        const line = rest.subarray(0, nl >= 0 ? nl + 1 : rest.length);
        this.offsets[which] += line.length;
        return decodeText(line);
      }
      if (this.eof[which]) return "";
      const wait = new Promise<void>((resolve) => this.waiters.push(resolve));
      if (deadline === undefined) await wait;
      else {
        const left = deadline - Date.now();
        if (left <= 0) throw new TimeoutExpired(this.argv, timeoutS ?? 0);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([wait, new Promise<void>((resolve) => (timer = setTimeout(resolve, left)))]);
        clearTimeout(timer);
      }
    }
  }

  /** Popen.send_signal. Signalling a child that has exited does nothing, as in Python. */
  kill(signal: NodeJS.Signals | number = "SIGKILL"): void {
    if (this.poll() !== null) return;
    try {
      this.proc.kill(signal);
    } catch {
      // gone between poll and kill
    }
  }

  /** Popen.terminate(). */
  terminate(): void {
    this.kill("SIGTERM");
  }

  /** Popen.send_signal(sig). */
  sendSignal(signal: NodeJS.Signals | number): void {
    this.kill(signal);
  }
}

/** subprocess.Popen(argv, stdout=PIPE, stderr=PIPE). The child is killed by `reapAll` if a test leaves it running. */
export function start(argv: string[], opts: RunOptions = {}): Child {
  return new Child(argv, opts);
}

/** subprocess.run(argv, capture_output=True, text=True, timeout=...), asynchronously. */
export async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const child = start(argv, opts);
  return child.communicate(opts.timeoutS);
}

/** subprocess.run, blocking. ONLY for a test with no in-process server: a fake app cannot answer while this
 * process is blocked here (support/no-spawnsync.test.ts). */
export function runSync(argv: string[], opts: Omit<RunOptions, "timeoutS"> & { timeoutS?: number } = {}): RunResult {
  const p = Bun.spawnSync(argv, {
    env: childEnv(opts),
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    stdin: opts.input === undefined ? "ignore" : toBytes(opts.input),
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.timeoutS === undefined ? {} : { timeout: opts.timeoutS * 1000, killSignal: "SIGKILL" }),
  });
  if (opts.timeoutS !== undefined && p.exitedDueToTimeout) throw new TimeoutExpired(argv, opts.timeoutS);
  const out = new Uint8Array(p.stdout);
  const err = new Uint8Array(p.stderr);
  return {
    code: returnCode(p.exitCode, p.signalCode ?? null),
    stdout: decodeText(out),
    stderr: decodeText(err),
    stdoutBytes: out,
    stderrBytes: err,
  };
}

/** Kill every child `start` made that is still running, and wait for each to go. */
export async function reapAll(): Promise<void> {
  const children = [...live];
  for (const c of children) c.kill("SIGKILL");
  await Promise.all(children.map((c) => c.wait().catch(() => 0)));
}

/** Clean-up actions run after each test, last added first: what `self.addCleanup` gave a Python test. Call once
 * inside a `describe` (or at a file's top level); it registers the `afterEach`. Every clean-up runs even when one
 * throws; the first error is rethrown at the end. Children `start` made are reaped afterwards (plan §5, R8). */
export function useCleanups(): { add: (fn: () => unknown) => void } {
  let fns: (() => unknown)[] = [];
  afterEach(async () => {
    const todo = fns.reverse();
    fns = [];
    let first: unknown;
    for (const fn of todo) {
      try {
        await fn();
      } catch (err) {
        first ??= err;
      }
    }
    await reapAll();
    if (first !== undefined) throw first instanceof Error ? first : new Error(String(first));
  });
  return { add: (fn) => void fns.push(fn) };
}

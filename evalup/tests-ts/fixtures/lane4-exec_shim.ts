// A stand-in app for invocation.mode: exec (#39), driven by exec.test.ts. Ported from tests/exec_shim.py in stage 6
// (lane 4): exec mode is language-agnostic, so the stand-in is a Bun script started with the plugin's flags
// (support/proc.ts's bunArgv). It reads ONE JSON request on stdin and writes ONE JSON object on stdout -- the
// contract an app's own shim keeps -- unless --misbehave asks for one of the failures the runner must map:
//
//   exit        stderr "boom", exit 3
//   badjson     prints text that is not JSON
//   notobject   prints a JSON list
//   empty       prints nothing
//   sleep       starts a grandchild (pid to --pidfile), then sleeps 60 s
//   stderr      writes 1 MiB to stderr, then answers normally
//   stderr-exit writes 1 MiB to stderr, then exits 1
//   echo-secret writes $SHIM_PLANTED to stderr, then exits 2
//   leak        answers normally, with $SHIM_PLANTED in the text
//   raw         writes --raw-stdout and --raw-stderr as given ({planted} is $SHIM_PLANTED, {pad:N} N x's), then
//               exits --code. With --raw-on TEXT only for a request holding TEXT, and with --raw-times N (it needs
//               --log) only on the first N calls: every other call answers normally
//
// $SHIM_PLANTED is a fake value the tests plant to check scrubbing; printing it is the point. It is not named
// *SECRET* so code scanning does not read the deliberate leak as a real credential being logged.
//
// --detach both|stderr first starts a grandchild in its OWN session (node:child_process's `detached`, which is
// setsid: out of the call's process group) that holds stdout and stderr, or stderr only, open for 30 s; its pid goes
// to --pidfile. --hang then sleeps 60 s instead of answering.
//
// --tools adds a tool_calls list to the answer; --log appends each request it read (with the time it read it, as
// `_t`) to a JSONL file. The answer echoes the message, the session fields it was sent, its cwd and the names of the
// env vars it can see.
//
// JSON goes through _pyjson, so the request is read and the answer written as the Python shim's json module did.
// Started directly only (it runs on import, like the Python's `if __name__ == "__main__"` body); exec.test.ts's
// ExecRunnerCase puts a one-line `exec_shim.ts` in the app root that imports this file.
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { PyDict, dumps, get, loads, truthy } from "../../scripts/_pyjson.ts";
import { float } from "../../scripts/_pynum.ts";
import { pyStr } from "../../scripts/_pystr.ts";

/** Atomically: a reader polling for the file never sees it empty. */
function writePid(path: string, pid: number): void {
  writeFileSync(path + ".tmp", String(pid));
  renameSync(path + ".tmp", path);
}

function expand(text: string): string {
  let out = text.split("{planted}").join(process.env["SHIM_PLANTED"] ?? "");
  while (out.includes("{pad:")) {
    const start = out.indexOf("{pad:");
    const end = out.indexOf("}", start);
    if (end < 0) throw new Error("ValueError: substring not found");
    out = out.slice(0, start) + "x".repeat(parseIntStrict(out.slice(start + 5, end))) + out.slice(end + 1);
  }
  return out;
}

function parseIntStrict(s: string): number {
  if (!/^\s*[+-]?\d+\s*$/.test(s)) throw new Error(`ValueError: invalid literal for int() with base 10: '${s}'`);
  return Number.parseInt(s, 10);
}

interface Args {
  misbehave: string;
  tools: boolean;
  log: string | null;
  pidfile: string | null;
  detach: "both" | "stderr" | null;
  hang: boolean;
  rawStdout: string;
  rawStderr: string;
  code: number;
  rawOn: string | null;
  rawTimes: number | null;
}

/** The Python shim's argparse, for the spellings the tests use: `--flag value` and `--flag=value`. */
function parseArgs(argv: string[]): Args {
  const a: Args = {
    misbehave: "none", tools: false, log: null, pidfile: null, detach: null, hang: false,
    rawStdout: "", rawStderr: "", code: 0, rawOn: null, rawTimes: null,
  };
  const usage = (msg: string): never => {
    process.stderr.write(`exec_shim: error: ${msg}\n`);
    process.exit(2);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const value = (): string => {
      if (arg.startsWith("--") && eq > 0) return arg.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined) return usage(`argument ${name}: expected one argument`);
      return v;
    };
    switch (name) {
      case "--misbehave": a.misbehave = value(); break;
      case "--tools": a.tools = true; break;
      case "--log": a.log = value(); break;
      case "--pidfile": a.pidfile = value(); break;
      case "--detach": {
        const v = value();
        if (v !== "both" && v !== "stderr") usage(`argument --detach: invalid choice: '${v}'`);
        a.detach = v as "both" | "stderr";
        break;
      }
      case "--hang": a.hang = true; break;
      case "--raw-stdout": a.rawStdout = value(); break;
      case "--raw-stderr": a.rawStderr = value(); break;
      case "--raw-on": a.rawOn = value(); break;
      case "--raw-times": a.rawTimes = parseIntStrict(value()); break;
      case "--code": a.code = parseIntStrict(value()); break;
      default: usage(`unrecognized arguments: ${arg}`);
    }
  }
  return a;
}

/** A `bun -e` child that only sleeps: what `python -c "import time; time.sleep(n)"` was. */
function sleeper(seconds: number, opts: { detached: boolean; stdout: "inherit" | "ignore"; stdin: "inherit" | "ignore" }):
  ChildProcess {
  const child = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${seconds * 1000})`], {
    detached: opts.detached,
    stdio: [opts.stdin, opts.stdout, "inherit"],
  });
  child.unref();
  return child;
}

/** Write `text` to fd 1 or 2 in full, however big, then resolve. */
async function write(which: "stdout" | "stderr", text: string): Promise<void> {
  if (text === "") return;
  await Bun.write(which === "stdout" ? Bun.stdout : Bun.stderr, text);
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2));

  const request = loads(await Bun.stdin.text());
  if (a.log !== null) {
    if (!(request instanceof PyDict)) throw new Error("TypeError: the request is not a dict");
    const logged = new PyDict<unknown>([...request]);
    logged.set("_t", float((performance.timeOrigin + performance.now()) / 1000));
    appendFileSync(a.log, dumps(logged) + "\n");
  }

  if (a.detach !== null) {
    const child = sleeper(30, { detached: true, stdout: a.detach === "both" ? "inherit" : "ignore", stdin: "ignore" });
    if (a.pidfile !== null && child.pid !== undefined) writePid(a.pidfile, child.pid);
    if (a.hang) {
      await Bun.sleep(60_000);
      return 0;
    }
  }

  const raw = a.misbehave === "raw" &&
    (a.rawOn === null || dumps(request).includes(a.rawOn)) &&
    (a.rawTimes === null || readFileSync(a.log as string, "utf8").trimEnd().split("\n").length <= a.rawTimes);
  if (raw) {
    await write("stdout", expand(a.rawStdout));
    await write("stderr", expand(a.rawStderr));
    return a.code;
  }
  if (a.misbehave === "exit") {
    await write("stderr", "Traceback: boom\n");
    return 3;
  }
  if (a.misbehave === "badjson") {
    await write("stdout", "Loading model... done\n");
    return 0;
  }
  if (a.misbehave === "notobject") {
    await write("stdout", dumps([1, 2]) + "\n");
    return 0;
  }
  if (a.misbehave === "empty") return 0;
  if (a.misbehave === "sleep") {
    const child = sleeper(60, { detached: false, stdout: "inherit", stdin: "inherit" });
    if (a.pidfile !== null && child.pid !== undefined) writePid(a.pidfile, child.pid);
    await Bun.sleep(60_000);
    return 0;
  }
  if (a.misbehave === "stderr" || a.misbehave === "stderr-exit") {
    await write("stderr", "x".repeat(1024 * 1024) + "\nthe end of stderr\n");
    if (a.misbehave === "stderr-exit") return 1;
  }
  if (a.misbehave === "echo-secret") {
    await write("stderr", "auth failed for " + (process.env["SHIM_PLANTED"] ?? "") + "\n");
    return 2;
  }

  if (!(request instanceof PyDict)) throw new Error("AttributeError: the request has no .get");
  const message = get(request, "message", "");
  let text = "ok: " + pyStr(message);
  if (a.misbehave === "leak") text += " (token " + (process.env["SHIM_PLANTED"] ?? "") + ")";
  const conversation = get(request, "conversation");
  const answer = new PyDict<unknown>([
    ["text", text],
    ["session_id", get(request, "session_id")],
    ["conversationId", truthy(conversation) ? conversation : "conv-1"],
    ["cwd", process.cwd()],
    // sorted(os.environ): the names, by code point (ASCII here, so a plain sort is Python's).
    ["env", Object.keys(process.env).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))],
  ]);
  if (a.tools) {
    answer.set("tool_calls", [new PyDict<unknown>([
      ["id", "c1"], ["name", "list_invoices"],
      ["arguments", new PyDict([["unit_id", "U-1"]])], ["result", new PyDict([["n", 7]])],
    ])]);
  }
  await write("stdout", dumps(answer));
  return 0;
}

process.exit(await main());

// Stage 3-D: _exec.run with a NaN timeout_s (converse --timeout-s nan, or an adapter's quoted timeout_s: "nan";
// make-plan refuses one). No Python twin: the
// expectations are CPython 3.11's, measured side by side (3.11.14 on macOS, 3.11.18 in python:3.11-slim). Python's
// _wait_unreaped polls os.waitid where it exists (Linux), and there a NaN deadline never passes, so the call waits
// for the command; macOS has no os.waitid, and Popen.wait(timeout=max(0.0, nan)) is a zero timeout. Neither side
// prints a warning (Bun's setTimeout(NaN) would print TimeoutNaNWarning).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ExecFailure, childEnv, run } from "../scripts/_exec.ts";
import { float } from "../scripts/_pynum.ts";
import { PyDict, dumps } from "../scripts/_pyjson.ts";

const REPLY = 'printf "{\\"answer\\": \\"hi\\"}"';
let warned: string[] = [];
const onWarning = (w: Error): void => {
  warned.push(`${w.name}: ${w.message}`);
};
beforeEach(() => {
  warned = [];
  process.on("warning", onWarning);
});
afterEach(() => {
  process.off("warning", onWarning);
});

async function call(script: string): Promise<string> {
  const body = new PyDict();
  body.set("q", 1);
  try {
    const r = await run(["/bin/sh", "-c", script], "/bin/sh", null, childEnv([]), body, float(Number.NaN), []);
    return `ok ${dumps(r.get("body"))}`;
  } catch (e) {
    if (!(e instanceof ExecFailure)) throw e;
    return `${e.kind}: ${e.message}`;
  }
}

describe("a NaN timeout_s", () => {
  test("waits for the command on Linux and times out at once elsewhere, with no warning", async () => {
    const t0 = performance.now();
    const got = await call(`sleep 0.6; ${REPLY}`);
    const elapsed = (performance.now() - t0) / 1000;
    if (process.platform === "linux") {
      expect(got).toBe('ok {"answer": "hi"}');
      expect(elapsed).toBeGreaterThan(0.5);
    } else {
      expect(got).toBe("timeout: timed out after nans; killed its process group");
      expect(elapsed).toBeLessThan(0.5);
    }
    expect(warned).toEqual([]);
  });

  test("a command that exits non-zero is a connection failure on Linux, still a timeout elsewhere", async () => {
    const got = await call("sleep 0.3; exit 3");
    expect(got).toBe(
      process.platform === "linux" ? "connection: the command exited 3" : "timeout: timed out after nans; killed its process group",
    );
    expect(warned).toEqual([]);
  });
});

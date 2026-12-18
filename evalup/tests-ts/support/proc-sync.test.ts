// support/proc.ts's runSync, in a file of its own: it blocks, so it may never sit beside an in-process app
// (support/no-spawnsync.test.ts), and proc.test.ts starts one.
import { describe, expect, test } from "bun:test";
import { BUN, TimeoutExpired, runSync } from "./proc.ts";

const js = (code: string): string[] => [BUN, "-e", code];

describe("runSync", () => {
  test("the same result as run, blocking", () => {
    const p = runSync(js(String.raw`process.stdout.write("a\r\nb"); process.stderr.write("x"); process.exit(2)`),
      { env: { Z: "1" }, input: "" });
    expect(p).toMatchObject({ code: 2, stdout: "a\nb", stderr: "x" });
  });

  test("timeoutS", () => {
    expect(() => runSync(js("setTimeout(() => {}, 30000)"), { timeoutS: 0.3 })).toThrow(TimeoutExpired);
  });
});

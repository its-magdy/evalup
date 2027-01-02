import { expect, test } from "bun:test";
import { dumps, get } from "../../scripts/_pyjson.ts";
import { makeAdapter } from "./runner.ts";

test("makeAdapter merges an override into a block it has, one level deep, and appends a new key", () => {
  const plain = makeAdapter("http://h");
  const made = makeAdapter("http://h", { invocation: { timeout_s: 9 }, added: 1 });
  const invocation = get(plain, "invocation") as ReturnType<typeof makeAdapter>;
  invocation.set("timeout_s", 9);
  plain.set("added", 1);
  expect(dumps(made)).toBe(dumps(plain));
});

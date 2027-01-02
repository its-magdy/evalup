// A setting that decides what else is checked, masked and read, filled in from a variable: the run is the one the same
// value written out gives, in its exit code, its requests, what it prints and every file it leaves.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { dumps } from "../scripts/_pyjson.ts";
import { cli, run } from "./support/proc.ts";
import { RUN_ID, makeAdapter, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";

const TRACE = "0123456789abcdef0123456789abcdef";
// The app says back what it was sent, and words that short logins and evalup's own settings stand in.
const fx = runnerFixture((_path, _body, headers) => [200, pd({
  message: "Look at the latest status: none bearer headers response jaeger", tid: TRACE, sent: [headers.get("authorization") ?? headers.get("Authorization") ?? "", headers.get("cookie") ?? headers.get("Cookie") ?? ""].join("|"),
  tool_calls: [{ name: "search", arguments: {} }],
}), { traceparent: `00-${TRACE}-0123456789abcdef-01` }]);

type Block = Record<string, unknown>;
/** [the setting, the values it takes, the adapter with `value` there]. */
const ROWS: [string, string[], (value: string) => [Block, Block]][] = [
  ["auth.type", ["none", "None", "bearer", "cookie", "headers", "api-key"],
    (type) => [{ auth: { type, token_env: "AT", cookie_env: "LINE", headers: { "X-User": "${LONG}" } } }, {}]],
  ["auth.type, the other variable unfit", ["none", "bearer", "cookie"], (type) => [{ auth: { type, token_env: "LONG", cookie_env: "LINE" } }, {}]],
  ["auth.type, a variable sent elsewhere too", ["none", "bearer"], (type) => [{ auth: { type, token_env: "AT" }, headers: { "X-Key": "${AT}" } }, {}]],
  ["auth.type, a line break sent elsewhere", ["none", "bearer"], (type) => [{ auth: { type, token_env: "LONG" }, headers: { "X-Key": "${LINE}" } }, {}]],
  ["auth.type beside a static header", ["headers", "none", "api-key"], (type) => [{ auth: { type, headers: { "X-User": "a" } }, headers: { "x-user": "b" } }, {}]],
  ["auth.type with no login in it", ["api-key", "headers", "none", "basic"], (type) => [{ auth: { type }, headers: { "X-Key": "${LONG}" } }, {}]],
  ["identity_map", ["X-Id", "X-Team", "x-team", "X-User"], (user) => [{ auth: { type: "headers", headers: { "X-User": "a" } }, identity_map: { user }, headers: { "X-Team": "b" } }, {}]],
  ["traces.source", ["none", "view-only", "response", "otlp-file", "jaeger", "tempo", "jaegr"],
    (source) => [{}, { traces: { source, correlation: "traceparent-echo", convention: "gen_ai", location: "${STORE}", completeness: { quiescence_ms: 20, max_wait_s: 0.3 } } }]],
  ["traces.source, a wait in quotes", ["none", "response", "otlp-file", "jaeger"],
    (source) => [{}, { traces: { source, correlation: "traceparent-echo", convention: "gen_ai", location: "${STORE}", completeness: { quiescence_ms: "20" } } }]],
  ["traces.correlation", ["none", "traceparent-echo", "response-field:tid", "typo"],
    (correlation) => [{}, { traces: { source: "otlp-file", correlation, convention: "gen_ai", location: "${STORE}", completeness: { quiescence_ms: 20, max_wait_s: 0.3 } } }]],
  ["traces.convention", ["gen_ai", "other"],
    (convention) => [{}, { traces: { source: "otlp-file", correlation: "traceparent-echo", convention, location: "${STORE}", completeness: { quiescence_ms: 20, max_wait_s: 0.3 } } }]],
];

/** What differs from one run to the next of one adapter, and how the setting itself is shown. */
function plain(text: string, value: string, dir: string): string {
  return text.replaceAll(/"\$\{SETTING\}"|'\$\{SETTING\}'/g, (ref) => `${ref[0]}${value}${ref[0]}`).replaceAll("${SETTING}", value).replaceAll(dir, "<dir>")
    .replaceAll(" after its environment variables are filled in (their values are not shown)", "")
    .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>").replaceAll(/\b[0-9a-f]{64}\b/g, "<sha>")
    .replaceAll(/00-[0-9a-f]{32}-[0-9a-f]{16}-01/g, "<traceparent>").replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|\+00:00)/g, "<time>").replaceAll(/("\w*(?:latency|elapsed|duration|waited)\w*": )[\d.e-]+/g, "$1<s>")
    .replaceAll(/("env_vars": )\[([^\]]*)\]/g, (_, key: string, names: string) => key + (names.match(/\w+/g) ?? []).filter((n) => n !== "SETTING").join(" "));
}

describe("a value from a variable gives the run that the value written out gives", () => {
  for (const [name, values, over] of ROWS) {
    for (const value of values) {
      test(`${name}: ${value}`, async () => {
        const dir = join(fx.tmp, "one");
        const observe = async (written: string): Promise<unknown> => {
          rmSync(dir, { recursive: true, force: true });
          mkdirSync(join(dir, "state"), { recursive: true });
          writeFileSync(join(dir, "store.jsonl"), "");
          const [invocation, top] = over(written);
          const adapter = makeAdapter(fx.app.baseUrl, { schema_version: 1, environment: { kind: "mocked" }, invocation: { auth: { type: "none" }, response_body: '{"message": "<answer>"}', ...invocation }, ...top });
          const plan = makePlan(join(dir, "state"), fx.app.baseUrl);
          plan.set("adapter", adapter);
          plan.set("cases", [makeCase("c-0001", { identity: { user: "7" } })]);
          writeFileSync(join(dir, "plan.json"), dumps(plan));
          writeFileSync(join(dir, "adapter.json"), dumps(adapter));
          const env = { SETTING: value, AT: "at", LONG: "tok-s3cret", LINE: "a\nb", STORE: join(dir, "store.jsonl") };
          const seen: unknown[] = [];
          for (const argv of [["--plan", join(dir, "plan.json"), "--dry-run", "--out", join(dir, "dry", RUN_ID)], ["--probe", "--adapter", join(dir, "adapter.json"), "--message", "hi"],
            ["--plan", join(dir, "plan.json"), "--out", join(dir, "run", RUN_ID)]]) {
            const from = fx.app.calls.length;
            const r = await run([...cli("run_cases"), ...argv], { env });
            const calls = fx.app.calls.slice(from).map((call) => plain(dumps(pd(call)), value, dir));
            seen.push([r.code, calls, plain(r.stdout, value, dir), plain(r.stderr, value, dir)]);
          }
          for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }).sort((a, b) => (join(a.parentPath, a.name) < join(b.parentPath, b.name) ? -1 : 1))) {
            const path = join(entry.parentPath, entry.name);
            if (!entry.isFile() || ["plan.json", "adapter.json"].includes(relative(dir, path))) continue;
            seen.push([relative(dir, path), plain(readFileSync(path, "utf8"), value, dir)]);
          }
          return seen;
        };
        expect(await observe("${SETTING}")).toEqual(await observe(value));
      });
    }
  }
});

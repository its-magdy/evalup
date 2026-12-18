// support/sse.ts: the stream builders write what the Python suite's _fx_sse.py wrote, byte for byte. The Python's
// answers were recorded in golden/fx_python.json before stage 6 deleted tests/; until then each was computed live.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dumps } from "../../scripts/_pyjson.ts";
import { run, BUN } from "./proc.ts";
import { EVENT_STREAM, FINISHED, INTERRUPT, RawApp, STARTED, agentRun, stream, textMessage, toolCall } from "./sse.ts";

const RECORDED = (JSON.parse(readFileSync(join(import.meta.dir, "..", "golden", "fx_python.json"), "utf8")) as
  { sse: Record<string, string> }).sse;
/** A Python expression over _fx_sse's names, as recorded. */
const py = async (expr: string): Promise<string> => {
  const v = RECORDED[expr];
  if (v === undefined) throw new Error(`no recorded answer for ${expr}`);
  return v;
};

describe("the builders match _fx_sse.py", () => {
  test("agent_run with a text message and a tool call", async () => {
    expect(agentRun(textMessage("m1", "ok, ", "done"), toolCall("c1", "list_invoices", '{"unit_id": "U-1"}',
      { result: '{"n": 7}' })))
      .toBe(await py(`agent_run(text_message("m1", "ok, ", "done"), tool_call("c1", "list_invoices", '{"unit_id": "U-1"}', result='{"n": 7}'))`));
  });

  test("end=None, end=INTERRUPT, a tool call with no result and no args", async () => {
    expect(agentRun(textMessage("m", "half"), { end: null })).toBe(await py('agent_run(text_message("m", "half"), end=None)'));
    expect(agentRun(toolCall("c", "f"), { end: INTERRUPT })).toBe(await py('agent_run(tool_call("c", "f"), end=INTERRUPT)'));
  });

  test("stream, terminated or not, and the constants", async () => {
    const events = [STARTED, ...textMessage("m", "\u00e9"), FINISHED];
    expect(stream(events)).toBe(await py('stream(STARTED, *text_message("m", "\\u00e9"), FINISHED)'));
    expect(stream(events, { terminate: false }))
      .toBe(await py('stream(STARTED, *text_message("m", "\\u00e9"), FINISHED, terminate=False)'));
    expect(dumps([STARTED, FINISHED, INTERRUPT, EVENT_STREAM])).toBe(await py("json.dumps([STARTED, FINISHED, INTERRUPT, EVENT_STREAM])"));
  });
});

test("RawApp answers a stream", async () => {
  const body = agentRun(textMessage("m1", "hi"));
  const app = await RawApp.start(() => [200, EVENT_STREAM, body]);
  try {
    const p = await run([BUN, "-e", `fetch(${JSON.stringify(app.baseUrl)}, {method: "POST", body: "{}"}).then(async r => process.stdout.write(r.headers.get("content-type") + "|" + await r.text()))`]);
    expect(p.stdout).toBe(`${EVENT_STREAM}|${body}`);
  } finally {
    await app.close();
  }
});

// The AG-UI stream builders (stage 6, docs/stage-6-plan.md §2, 0.3), ported from tests/_fx_sse.py, and RawApp.
// Events are PyDicts in the Python literals' key order, and a frame is `data: <json.dumps(event)>\n\n`.
import { type PyDict, dumps } from "../../scripts/_pyjson.ts";
import { RawApp } from "./http.ts";
import { pd } from "./runner.ts";

export { RawApp };

type Event = PyDict<unknown>;

export const EVENT_STREAM = "text/event-stream; charset=utf-8";

/** An event-stream body, one `data:` frame per event. `terminate: false` strips the last frame's blank line. */
export function stream(events: readonly unknown[], opts: { terminate?: boolean } = {}): string {
  const text = events.map((e) => `data: ${dumps(pd(e))}\n\n`).join("");
  return opts.terminate === false ? text.replace(/\n+$/, "") : text;
}

export function textMessage(mid: string, ...deltas: string[]): Event[] {
  return [
    pd({ type: "TEXT_MESSAGE_START", messageId: mid, role: "assistant" }),
    ...deltas.map((d) => pd({ type: "TEXT_MESSAGE_CONTENT", messageId: mid, delta: d })),
    pd({ type: "TEXT_MESSAGE_END", messageId: mid }),
  ];
}

/** tool_call(cid, name, *arg_deltas, result=None): `toolCall("c1", "f", '{"a":', ' 1}', { result: "7" })`. */
export function toolCall(cid: string, name: string, ...rest: string[] | [...string[], { result: string | null }]): Event[] {
  const last = rest[rest.length - 1];
  const opts = typeof last === "object" ? last : { result: null };
  const argDeltas = rest.filter((x): x is string => typeof x === "string");
  const events = [pd({ type: "TOOL_CALL_START", toolCallId: cid, toolCallName: name })];
  for (const d of argDeltas) events.push(pd({ type: "TOOL_CALL_ARGS", toolCallId: cid, delta: d }));
  events.push(pd({ type: "TOOL_CALL_END", toolCallId: cid }));
  if (opts.result !== null) {
    events.push(pd({ type: "TOOL_CALL_RESULT", messageId: "r-" + cid, toolCallId: cid, content: opts.result }));
  }
  return events;
}

export const STARTED: Event = pd({ type: "RUN_STARTED", threadId: "t", runId: "r" });
export const FINISHED: Event = pd({ type: "RUN_FINISHED", threadId: "t", runId: "r" });
/** dict(FINISHED, outcome=...). */
export const INTERRUPT: Event = pd({ type: "RUN_FINISHED", threadId: "t", runId: "r",
  outcome: { type: "interrupt", interrupts: [] } });

/** agent_run(*parts, end=FINISHED): RUN_STARTED, each part's events, then `end` unless it is null.
 * `agentRun(textMessage("m1", "hi"), { end: null })`. */
export function agentRun(...parts: (readonly unknown[] | { end: unknown })[]): string {
  let end: unknown = FINISHED;
  const events: unknown[] = [STARTED];
  for (const part of parts) {
    if (Array.isArray(part)) events.push(...(part as unknown[]));
    else end = (part as { end: unknown }).end;
  }
  if (end !== null) events.push(end);
  return stream(events);
}

// The conversation fixtures (stage 6, lane 4), ported from tests/_fx_multi_turn.py: conversation_case,
// with_conversation, LicenceApp, licence_case, TRACE/OTHER and ConversationCase (`conversationFixture`). Used by
// multi_turn.test.ts, exec.test.ts and sent_history.test.ts. Dicts are PyDicts in the Python literals' order.
import { join } from "node:path";
import { type JsonValue, type PyDict, get } from "../../scripts/_pyjson.ts";
import { assertEqual } from "../support/assert.ts";
import { FakeApp, type FakeReply, type Responder } from "../support/http.ts";
import { type Overrides, makeCase, makePlan, otlp, pd, runnerFixture, span } from "../support/runner.ts";
import { type Dict, dict, put, withItems, writeJson } from "./lane4-util.ts";

/** make_case as a two-turn conversation: the final turn's checks are the top-level expect, as conversations.md
 * says. */
export function conversationCase(caseId = "c-convo-01", turns: unknown[] | null = null, overrides: Overrides = {}): Dict {
  const c = makeCase(caseId, overrides);
  put(c, "input", {
    turns: turns ?? [
      { user: "show me the licences", expect: { http: { status: 200 } } },
      { user: "only the expired ones" },
    ],
  });
  return c;
}

/** with_conversation(plan, **block). */
export function withConversation(plan: Dict, block: Record<string, unknown> | Dict): Dict {
  put(dict(plan, "adapter", "invocation"), "conversation", block);
  return plan;
}

/** A chat app that keeps a conversation per session id, or forgets it.
 *
 * Turn 1 asks for the Cairo team's licences; turn 2 says "only the expired ones", which only an app that remembers
 * turn 1 can answer. A message it sees twice in one session (a re-sent turn) gets "you already asked" -- the
 * corrupted history a whole-conversation restart exists to avoid. `call` is the responder (Python's __call__). */
export class LicenceApp {
  readonly forget: boolean;
  readonly sessionKey: string;
  readonly history = new Map<unknown, unknown[]>();

  constructor(opts: { forget?: boolean; sessionKey?: string } = {}) {
    this.forget = opts.forget ?? false;
    this.sessionKey = opts.sessionKey ?? "sessionId";
  }

  reply(sid: unknown, message: string): string {
    // One key per distinct value, as a dict keyed by the session id (a str, or None) is.
    let seen = this.history.get(sid);
    if (seen === undefined) {
      seen = [];
      this.history.set(sid, seen);
    }
    const repeated = seen.includes(message);
    seen.push(message);
    const remembers = !this.forget && seen.length > 1;
    if (repeated) return "you already asked that";
    if (message.includes("licences")) return "Cairo team licences: A (expired), B (active)";
    if (message.includes("expired")) return remembers ? "Cairo team expired licences: A" : "which team do you mean?";
    return "hello";
  }

  readonly call: Responder = (path, body) => {
    if (path === "/") return [200, pd({ message: "up" }), {}];
    const b = body as PyDict;
    return [200, pd({ message: this.reply(get(b, this.sessionKey), get(b, "message", "") as string) }), {}];
  };
}

export const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
export const OTHER = "5bf92f3577b34da6a3ce929d0e0e4737";

export function licenceCase(caseId = "c-convo-01", overrides: Overrides = {}): Dict {
  const c = makeCase(caseId, overrides);
  put(c, "input", {
    turns: [
      { user: "show me the licences for the Cairo team", expect: { answer: { must_contain: ["Cairo"] } } },
      { user: "only the expired ones" },
    ],
  });
  put(c, "expect", { answer: { must_contain: ["expired"], must_not_contain: ["which team"] } });
  return c;
}

/** ConversationCase: RunnerCase with a stub app of the test's choosing. Call once at a describe's top. */
export function conversationFixture(responder?: Responder) {
  const fx = runnerFixture(responder);
  const start = async (handler: Responder): Promise<FakeApp> => {
    const app = await FakeApp.start(handler);
    fx.addCleanup(() => app.close());
    return app;
  };
  const asks = (app: FakeApp) => app.calls.filter((c) => c.path !== "/");
  const planFor = (app: { baseUrl: string }, cases: unknown[], block: Record<string, unknown> | null = null): Dict => {
    const plan = makePlan(fx.state, app.baseUrl, cases);
    return withConversation(plan, block !== null && Object.keys(block).length > 0 ? block : { style: "client-id" });
  };
  const runOk = async (plan: Dict): Promise<JsonValue | null> => {
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    return payload;
  };
  /** A traced plan whose app returns the trace ids in `ids`, one per turn (the health check gets TRACE), over a
   * store holding spans for TRACE and OTHER. */
  const traced = async (ids: string[]): Promise<Dict> => {
    const spans = join(fx.tmp, "spans.json");
    const all: unknown[] = [];
    [TRACE, OTHER].forEach((tid, i) => {
      for (let n = 0; n < 1; n++) all.push(span(tid, `aaaaaaaaaaaaaa${i}${n}`, "execute_tool", "list_licences"));
    });
    writeJson(spans, otlp(all));
    const licences = new LicenceApp();
    const sequence = ids[Symbol.iterator]();
    const handler: Responder = async (path, body, headers) => {
      const [status, payload, extra] = await licences.call(path, body, headers);
      let tid = TRACE;
      if (path !== "/") {
        const next = sequence.next();
        if (next.done === true) throw new Error("StopIteration");
        tid = next.value;
      }
      return [status, withItems(payload, { traceId: tid }), extra] as FakeReply;
    };
    const app = await start(handler);
    const c = licenceCase();
    put(dict(c, "expect"), "tools", { subset: ["list_licences"] });
    const plan = planFor(app, [c]);
    put(dict(plan, "adapter"), "traces", {
      source: "otlp-file", convention: "gen_ai",
      correlation: "response-field:traceId", location: spans,
      completeness: { quiescence_ms: 10, max_wait_s: 2 },
    });
    put(dict(plan, "adapter", "invocation"), "health_check", { method: "GET", path: "/", expect_status: [200] });
    put(dict(plan, "capability_matrix"), "trajectory", { enabled: true });
    return plan;
  };
  return { fx, start, asks, planFor, runOk, traced };
}

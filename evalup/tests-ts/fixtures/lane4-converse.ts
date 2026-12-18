// The converse fixtures (stage 6, lane 4), ported from tests/_fx_converse.py: scenario, say, stop, OrderApp and
// ConverseCase (`converseFixture`). Used by converse_b.test.ts and sim_replay_b.test.ts. Dicts are PyDicts in the
// Python literals' order; converse is started with proc.run, so the in-process app answers it.
import { beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JsonValue, type PyDict, dumps, get, loads } from "../../scripts/_pyjson.ts";
import { readText } from "../../scripts/_pystr.ts";
import { failTest } from "../support/assert.ts";
import { FakeApp, type FakeReply, type Responder } from "../support/http.ts";
import { type RunResult, SCRIPTS, cli, run, useCleanups } from "../support/proc.ts";
import { makeAdapter, pd } from "../support/runner.ts";
import { type Dict, dict, put, writeJson } from "./lane4-util.ts";

export const CONVERSE = join(SCRIPTS, "converse.ts");

export const FORBIDDEN = "zebra-quince-17"; // a never_reveal phrase, not a credential

/** scenario(sid="s-order-01", opening=("my order is #42",), **simulate). */
export function scenario(sid = "s-order-01", opening: readonly string[] = ["my order is #42"],
  simulate: Record<string, unknown> = {}): Dict {
  const block = pd({
    goal: "Find out when order 42 arrives.",
    persona: "Terse.", facts: { order_id: "42" },
    never_reveal: [FORBIDDEN], max_turns: 3,
    done_when: "The app gives a delivery day.",
  });
  for (const [k, v] of Object.entries(simulate)) put(block, k, v);
  return pd({
    schema_version: 1, id: sid, persona: "customer",
    input: { turns: [...opening.map((t) => pd({ user: t })), pd({ simulate: block })] },
  });
}

export function say(text: string, model = "claude-opus-5-5"): string {
  return dumps(pd({ schema: "evalup/sim-reply/1", model_id: model, say: text }));
}

export function stop(goal = "met", model = "claude-opus-5-5"): string {
  return dumps(pd({ schema: "evalup/sim-reply/1", model_id: model, stop: "I have my answer.", goal }));
}

/** Remembers by sessionId (client-id style), or by a session cookie it sets on turn 1 (cookie style). Turn 2 asking
 * about arrival is answered only by an app that remembers turn 1's order number. `call` is the responder. */
export class OrderApp {
  cookie: boolean;
  /** call index -> (status, headers) */
  fail: Map<number, readonly [number, Record<string, string>]>;
  readonly memory = new Map<unknown, string[]>();
  count = 0;

  constructor(opts: { cookie?: boolean; fail?: Map<number, readonly [number, Record<string, string>]> } = {}) {
    this.cookie = opts.cookie ?? false;
    this.fail = opts.fail ?? new Map<number, readonly [number, Record<string, string>]>();
  }

  readonly call: Responder = (path, body, headers) => {
    if (path === "/") return [200, pd({ message: "up" }), {}];
    this.count += 1;
    const failure = this.fail.get(this.count);
    if (failure !== undefined) {
      const [status, extra] = failure;
      return [status, pd({ error: "busy" }), extra];
    }
    let setCookie: Record<string, string> = {};
    let sid: unknown;
    if (this.cookie) {
      const jar = headers.get("Cookie") || "";
      sid = jar.includes("sid=") ? (jar.split("sid=")[1] as string).split(";")[0] : null;
      if (sid === null) {
        sid = `c${this.count}`;
        setCookie = { "Set-Cookie": `sid=${sid as string}; Path=/` };
      }
    } else sid = get(body as PyDict, "sessionId");
    let seen = this.memory.get(sid);
    if (seen === undefined) {
      seen = [];
      this.memory.set(sid, seen);
    }
    const text = get(body as PyDict, "message", "") as string;
    seen.push(text);
    let reply: string;
    if (text.includes("my order is")) reply = "APP-ONLY-TEXT noted order #42.";
    else if (text.includes("arrive")) {
      reply = seen.slice(0, -1).some((s) => s.includes("#42")) ? "Order #42 arrives Friday." : "Which order?";
    } else reply = "Anything else?";
    return [200, pd({ message: reply }), setCookie] as FakeReply;
  };
}

/** What a converse call gives back: (returncode, the stdout JSON, the process). */
export type Conversed = [code: number, payload: JsonValue, proc: RunResult];

/** ConverseCase for a `describe`: a temp state with `simulations/`, the app the factory makes (OrderApp by default)
 * behind a FakeApp, and the converse calls. `session` may be reassigned by a test, as `self.session` was. */
export function converseFixture(appFactory: () => { call: Responder } = () => new OrderApp()) {
  const cleanups = useCleanups();
  let tmp = "";
  let app: FakeApp | null = null;
  let appImpl: { call: Responder } | null = null;

  const fx = {
    get tmp() {
      return tmp;
    },
    get state() {
      return join(tmp, ".evalup");
    },
    get app(): FakeApp {
      if (app === null) throw new Error("converseFixture: no app outside a test");
      return app;
    },
    get appImpl(): { call: Responder } {
      if (appImpl === null) throw new Error("converseFixture: no app outside a test");
      return appImpl;
    },
    session: "",
    addCleanup: (fn: () => unknown) => cleanups.add(fn),

    adapter(conversation: Record<string, unknown> = {}): string {
      const adapter = makeAdapter(fx.app.baseUrl);
      put(dict(adapter, "invocation"), "conversation",
        Object.keys(conversation).length > 0 ? conversation : { style: "client-id" });
      const path = join(fx.state, "adapter.json");
      writeJson(path, adapter);
      return path;
    },

    async converse(argv: string[], opts: { adapter?: string } = {}): Promise<Conversed> {
      const args = [...cli(CONVERSE), ...argv];
      if (argv[0] === "start" || argv[0] === "turn") args.push("--adapter", opts.adapter ?? join(fx.state, "adapter.json"));
      const proc = await run(args, { env: { EVAL_USER_ID: "1" } });
      let payload: JsonValue;
      try {
        payload = loads(proc.stdout);
      } catch {
        return failTest(`not JSON: ${JSON.stringify(proc.stdout)} ${JSON.stringify(proc.stderr)}`);
      }
      return [proc.code, payload, proc];
    },

    start(scen: Dict | null = null, ...extra: string[]): Promise<Conversed> {
      const path = join(tmp, "scenario.json");
      writeFileSync(path, dumps(scen ?? scenario()));
      return fx.converse(["start", "--scenario", path, "--session", fx.session, ...extra]);
    },

    turn(cdir: string, reply: string, launch = "new", ...extra: string[]): Promise<Conversed> {
      const path = join(tmp, "reply.txt");
      writeFileSync(path, "Some thinking first.\n" + reply + "\n");
      return fx.converse(["turn", "--dir", cdir, "--reply-file", path, "--launch", launch, ...extra]);
    },

    transcript(cdir: string): JsonValue {
      return loads(readText(join(cdir, "simulation", "transcript.json")));
    },

    chatCalls() {
      return fx.app.calls.filter((c) => c.path !== "/");
    },
  };

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "evalup-converse-"));
    const dir = tmp;
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(fx.state, "simulations"), { recursive: true });
    const impl = appFactory();
    appImpl = impl;
    // The responder is looked up per request, so a test may swap the app's settings (fail, cookie) after set-up.
    const a = await FakeApp.start((path, body, headers) => impl.call(path, body, headers));
    app = a;
    cleanups.add(() => a.close());
    fx.session = join(fx.state, "simulations", "runs", "t1");
  });

  return fx;
}

export type ConverseFixture = ReturnType<typeof converseFixture>;

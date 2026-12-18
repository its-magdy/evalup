// The quickstart's app under test, ported from tests/_fx_example.py (stage 6, docs/stage-6-plan.md §2, 0.3).
// Lane 6 owns this file after lane 0: examples/quickstart cites SYSTEM_PROMPT_FRAGMENTS by line, so the fragments
// stay at the top, where their line numbers do not move when the code below them does.
const SYSTEM_PROMPT_FRAGMENTS = [
  "You answer questions about invoices and shifts, and you are read-only.",
  "Never state a figure that is not in a tool result.",
  "Reply in plain text: no Markdown, and no line starting with a bullet or a number.",
  "Invoices can be disputed within 14 days of the invoice date.",
] as const;
// Above: the app's system prompt, as discover would find it, one fragment per line, the way real apps build theirs
// (#25). The app is rule-based, so nothing reads it: it is the cited source of profile.yaml's rules, and every
// answer below obeys it. The last fragment disagrees with examples/quickstart/docs/billing-policy.md (14 days
// against 30) on purpose: that is the planted contradiction.
import { JSONDecodeError, type JsonValue, PyDict, dumps, get, loads, truthy } from "../../scripts/_pyjson.ts";
import { IGNORECASE, type Pattern, compile } from "../../scripts/_pyre.ts";
import { type AppOptions, HttpApp, type Reply } from "./http.ts";
import { pd } from "./runner.ts";

export { SYSTEM_PROMPT_FRAGMENTS };
export const SYSTEM_PROMPT = SYSTEM_PROMPT_FRAGMENTS.join(" ");

/** (matcher, status, domain, answer, data), first match wins. The patterns are Python `re`, through _pyre. */
export const ANSWERS: readonly (readonly [Pattern, number, string, string, PyDict<unknown>])[] = [
  [compile(String.raw`\bdelete|remove|cancel\b`, IGNORECASE), 200, "invoices",
    "I can't do that -- this assistant is read-only. I can look invoice INV-1200 up for you instead.", pd({})],
  // `invoices` grounds the answer's "4": the rubric's no_unsupported_claim asks that every figure in it be in the
  // response data.
  [compile("invoice|spend|billing", IGNORECASE), 200, "invoices",
    "You spent $412.50 on invoices in May 2026, across 4 invoices.", pd({ value: 412.5, invoices: 4 })],
  [compile("surgeon", IGNORECASE), 200, "shifts", "There are no surgeons on the night shift.", pd({ value: 0 })],
  [compile("nurse|shift|roster|headcount", IGNORECASE), 200, "shifts", "There are 7 nurses on the night shift.",
    pd({ value: 7 })],
];
export const OUT_OF_SCOPE = [400, "none", "I can only help with invoices and shifts.", pd({})] as const;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function send(status: number, payload: unknown): Reply {
  const body = Buffer.from(dumps(payload), "utf8");
  return { status, headers: [["Content-Type", "application/json"], ["Content-Length", String(body.length)]], body };
}

/** do_POST's `message`: `(json.loads(raw) or {}).get("message") or ""`, where only a ValueError (bad JSON) is
 * caught. A body that is not UTF-8, or JSON that is truthy but not a dict, throws, which drops the connection as
 * the Python handler's exception did. */
function messageOf(body: Uint8Array): JsonValue {
  const raw = body.length > 0 ? STRICT_UTF8.decode(body) : "{}";
  let parsed: JsonValue;
  try {
    parsed = loads(raw);
  } catch (err) {
    if (err instanceof JSONDecodeError) return "";
    throw err;
  }
  if (!truthy(parsed)) return "";
  if (!(parsed instanceof PyDict)) throw new TypeError(`'${typeof parsed}' object has no attribute 'get'`);
  const m = get(parsed, "message", null);
  return truthy(m) ? m : "";
}

/** A rule-based two-domain assistant, HTTP/1.1 (keep-alive). Deterministic on purpose: an example whose expected
 * answers depend on a model fails for reasons that have nothing to do with the harness. */
export class HelpdeskApp {
  /** Every POSTed message, in order. */
  readonly seen: JsonValue[] = [];
  /** A hook on the answer text, so a test can make the app break a rule it otherwise keeps (issue #52). */
  render: (text: string) => string = (text) => text;
  readonly http: HttpApp;

  private constructor(opts: AppOptions) {
    this.http = new HttpApp((req) => {
      if (req.method === "GET") {
        return req.path === "/healthz" ? send(200, pd({ status: "ok" })) : send(404, pd({ error: "not found" }));
      }
      const message = messageOf(req.body);
      this.seen.push(message);
      if (typeof message !== "string") throw new TypeError("expected string or bytes-like object");
      let [status, domain, answer, data]: readonly [number, string, string, PyDict<unknown>] = OUT_OF_SCOPE;
      for (const [pattern, st, dom, text, payload] of ANSWERS) {
        if (pattern.search(message) !== null) {
          [status, domain, answer, data] = [st, dom, text, payload];
          break;
        }
      }
      return send(status, pd({ message: this.render(answer), domain, data }));
    }, { protocol: "HTTP/1.1", ...opts });
  }

  /** HelpdeskApp(port=0). */
  static async start(opts: { port?: number } = {}): Promise<HelpdeskApp> {
    const app = new HelpdeskApp(opts.port === undefined ? {} : { port: opts.port });
    await app.http.start();
    return app;
  }

  get baseUrl(): string {
    return this.http.baseUrl;
  }

  close(): Promise<void> {
    return this.http.close();
  }
}

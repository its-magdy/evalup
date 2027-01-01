// What no run of an adapter can use as it is written: a placeholder where evalup fills none in, and a setting whose
// shape would be ignored, or end the run in an exception. The runner's pre-flight refuses the adapter for each, before
// any request, and validate-cases runs that same pre-flight (validate_cases.adapterRefusal). No Python twin.
//
// It reads the RESOLVED adapter, so a problem names the field and never quotes what the field holds.
import { holdsRef, piiUnreadable, readsTraceStore } from "./_common.ts";
import { ENTRY_MARKERS, TEMPLATE_KEYS } from "./_history.ts";
import { JSONDecodeError, type JsonValue, type PyDict, type PyKey, get, isDict, isInt, isNumber, isStr, items, loads, toNumber, truthy } from "./_pyjson.ts";
import { type Pattern, compile } from "./_pyre.ts";
import { lower, pyStr, split, strip } from "./_pystr.ts";

type Dict = PyDict<unknown, PyKey>;

export const REQUEST_PLACEHOLDERS = [
  "<user turn>", "<uuid>", "<persona>", "<case id>", "<session>", "<request id>", "<history>",
] as const;
const METHOD_RE = compile("[!#$%&'*+.^_`|~0-9A-Za-z-]+");
// What http.client sends, wider than the standard: an app that reads such a name got its login.
const SENT_NAME_RE = compile(String.raw`[\x21-\x39\x3b-\xff][\x00-\x09\x0b\x0c\x0e-\x39\x3b-\xff]*`);
const NUMBER_RE = compile(String.raw`[+-]?[0-9]+(?:\.[0-9]*)?`);
export const AUTH_TYPES = ["bearer", "headers", "cookie", "none"];

const SAYS_WHICH_CASE = ["<user turn>", "<history>", "<case id>"];

const IN_THE_BODY = "Put it in request_body; an app that reads it from the URL needs a command that builds the URL " +
  "(invocation.mode: exec)";
const HEADER_ADVICE = "Write the value itself or a ${NAME}, or put the placeholder in request_body; an app that reads " +
  "it from a header needs a command that sends it (invocation.mode: exec)";

/** Why `text`, held by `field`, is refused for a placeholder nothing fills in there, as a list of one or none. */
export function placeholderProblem(field: string, text: unknown, instead: string,
  markers: readonly string[] = REQUEST_PLACEHOLDERS): string[] {
  const held = isStr(text) ? markers.filter((marker) => text.includes(marker)) : [];
  if (held.length === 0) return [];
  return [`adapter.${field} contains ${held.join(", ")}, and nothing is filled in there: the app would get it as ` +
    `written. ${instead}`];
}

/** The keys and the text values of the JSON template `text`, each as the runner reads it: an escape in the text
 * (`<user\u0020turn>`) is the character it stands for. null for no JSON, which is refused elsewhere. */
function templateTexts(text: unknown): { keys: string[]; values: string[] } | null {
  const out = { keys: [] as string[], values: [] as string[] };
  const walk = (node: unknown): void => {
    if (isStr(node)) out.values.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (isDict(node)) {
      out.keys.push(...[...(node as Dict).keys()].map((key) => pyStr(key)));
      [...(node as Dict).values()].forEach(walk);
    }
  };
  if (!isStr(text)) return null;
  try {
    walk(loads(text));
  } catch (e) {
    if (e instanceof JSONDecodeError) return null;
    throw e;
  }
  return out;
}

/** The placeholders in a JSON template's keys: only its values are filled in. */
export function keyProblem(field: string, text: unknown, markers?: readonly string[]): string[] {
  return placeholderProblem(`${field} has a key that`, templateTexts(text)?.keys.join("\n"),
    "Write the key itself: only a value is filled in", markers);
}

/** Each message template of conversation.history takes placeholders of its own (docs/client-history.md SS2). */
const HISTORY_TAKES: Record<(typeof TEMPLATE_KEYS)[number], readonly string[]> = {
  user: ["<text>", "<message id>"], assistant: ["<text>", "<message id>"],
  tool_call: ["<call id>", "<tool name>", "<arguments>"], tool_result: ["<message id>", "<call id>", "<result>"],
};

function historyProblems(history: unknown): string[] {
  if (!isDict(history)) return [];
  const known = [...REQUEST_PLACEHOLDERS, ...ENTRY_MARKERS];
  return TEMPLATE_KEYS.flatMap((key) => {
    const [field, text] = [`invocation.conversation.history.${key}`, get(history as Dict, key)];
    const takes = HISTORY_TAKES[key];
    const foreign = placeholderProblem(field, templateTexts(text)?.values.join("\n"), `This template takes ${takes.join(", ")}`, known.filter((m) => !takes.includes(m)));
    return foreign.length > 0 ? foreign : keyProblem(field, text, known);
  });
}

/** Does max_concurrency ask for one call at a time, which is all a run does? As a number, as the same number in quotes, or
 * not set. */
export function isSerial(value: unknown): boolean {
  if (!truthy(value)) return true;
  if (isStr(value)) return NUMBER_RE.fullmatch(strip(value)) !== null && Number(strip(value)) <= 1;
  return isNumber(value) && toNumber(value) <= 1;
}

/** `elsewhere`: another part of the request can carry the login, so an auth block that adds none loses none. */
function authProblems(auth: unknown, elsewhere: boolean): string[] {
  const where = "adapter.invocation.auth";
  if (!truthy(auth)) return [];
  if (!isDict(auth)) return [`${where} must be a mapping with a type: ${AUTH_TYPES.join(", ")}`];
  const block = auth as Dict;
  const type = get(block, "type");
  const states = ["token_env", "cookie_env", "headers"].some((key) => truthy(get(block, key)));
  if (!(isStr(type) && AUTH_TYPES.includes(type))) {
    const saysNone = isStr(type) && type ? lower(type) === "none" : !truthy(type) && !states;
    return saysNone || (truthy(type) && elsewhere && !states) ? []
      : [`${where}.type must be one of ${AUTH_TYPES.join(", ")}: with any other, every request would go out with no login`];
  }
  const variable = type === "bearer" ? "token_env" : type === "cookie" ? "cookie_env" : null;
  if (variable !== null && !(isStr(get(block, variable)) && get(block, variable))) {
    return [`${where}.${variable} is required for auth.type: ${type}`];
  }
  if (type !== "headers") return [];
  const headers = get(block, "headers");
  if (!truthy(headers) && elsewhere) return [];
  if (!isDict(headers) || !truthy(headers)) {
    return [`${where}.headers must be a mapping of name: value, since type is headers: without one, every request would go ` +
      "out with no login"];
  }
  return items(headers as Dict).flatMap(([name, value]) => {
    const field = `invocation.auth.headers.${pyStr(name)}`;
    const named = placeholderProblem(field, name, "Write the header's own name");
    if (named.length > 0) return named;
    if (!(isStr(name) && SENT_NAME_RE.fullmatch(name) !== null)) return [`adapter.${field} is not a valid header name`];
    // A number is sent as its text, as a user id often is.
    if (!isStr(value) && !isInt(value) && typeof value !== "boolean") return [`adapter.${field} must be text`];
    return placeholderProblem(field, value, HEADER_ADVICE);
  });
}

/** Each interpreter's flag for a script given as the next argument, alone or after other letters (`-lc`, `-pe`). */
const INLINE: [Pattern, Pattern][] = [
  [compile(String.raw`(?:ba|z|da|k|a)?sh|fish|python[0-9.]*|pypy[0-9.]*`), compile("-[A-Za-z]*c|--command")],
  [compile(String.raw`(?:node|nodejs|bun|deno|perl|ruby)[0-9.]*`), compile("-[A-Za-z]*[eE]|-p|--eval|--print|eval")],
  [compile(String.raw`php[0-9.]*`), compile("-r|--run")],
];
/** Their options that take the next argument, so that it is no script file. */
const TAKES_NEXT = ["-o", "+o", "-O", "+O", "-W", "-X", "-I", "-r", "--require", "--import", "--preload", "-d"];

/** Where `argv` holds an interpreter's inline script, or -1. In a script the marker can be its own text, as in
 * `s.replace("<user turn>", x)`. Past a script file, a flag is that program's own. */
function inlineScript(argv: readonly unknown[]): number {
  const nameAt = (i: number): string => pyStr(argv[i] ?? "").split("/").at(-1) as string;
  let at = 0;
  if (nameAt(0) === "env") {
    at = 1;
    while (at < argv.length && (pyStr(argv[at]).startsWith("-") || pyStr(argv[at]).includes("="))) at += argv[at] === "-u" ? 2 : 1;
  }
  const flag = INLINE.find(([name]) => name.fullmatch(nameAt(at)) !== null)?.[1];
  if (flag === undefined) return -1;
  for (let i = at + 1; i < argv.length; i++) {
    const option = pyStr(argv[i]);
    if (flag.fullmatch(option) !== null) return i + 1;
    if (TAKES_NEXT.includes(option)) i++;
    else if (!option.startsWith("-") && !option.startsWith("+")) return -1;
  }
  return -1;
}

/** Would a path put after `base` land inside the value of its query? One that ends in `?route=` or `?route=/api` takes it. */
function queryCutsPath(base: string): boolean {
  const query = base.slice(base.indexOf("?") + 1);
  const last = query.slice(query.lastIndexOf("&") + 1);
  return base.includes("?") && last !== "" && !last.endsWith("=") && !last.includes("/");
}

function httpProblems(invocation: Dict, written: Dict): string[] {
  const out: string[] = [];
  const base = get(invocation, "base_url");
  out.push(...placeholderProblem("invocation.base_url", base, IN_THE_BODY));
  if (isStr(base) && (queryCutsPath(base) || base.includes("#"))) {
    out.push("adapter.invocation.base_url holds a query or a fragment (? or #), and the endpoint's path is added after it: " +
      "put the query in endpoint");
  }
  const method = (field: string, text: string): string[] => {
    const held = placeholderProblem(field, text, "Write the HTTP method itself");
    return held.length > 0 || METHOD_RE.fullmatch(text) !== null ? held
      : [`adapter.${field} must be one HTTP method, such as GET or POST`];
  };
  const endpoint = get(invocation, "endpoint");
  const parts = isStr(endpoint) ? split(endpoint, null, 1) : [];
  if (parts.length === 2 && (parts[1] as string).startsWith("/")) { // parseEndpoint refuses any other
    const held = placeholderProblem("invocation.endpoint", parts[1], IN_THE_BODY);
    out.push(...(held.length > 0 ? held : method("invocation.endpoint's method", parts[0] as string)));
  }

  const headers = get(invocation, "headers"); // its shape is checkStaticHeaders'
  out.push(...authProblems(get(invocation, "auth"), truthy(headers) || truthy(get(invocation, "identity_map")) ||
    holdsRef(["base_url", "endpoint", "request_body"].map((key) => get(written, key)))));
  for (const [name, value] of isDict(headers) ? items(headers as Dict) : []) {
    out.push(...placeholderProblem(`invocation.headers.${pyStr(name)}`, value, HEADER_ADVICE));
  }
  const names = get(invocation, "identity_map");
  if (truthy(names) && !isDict(names)) out.push("adapter.invocation.identity_map must be a mapping of identity key: header name");
  for (const [key, name] of isDict(names) ? items(names as Dict) : []) {
    const field = `invocation.identity_map.${pyStr(key)}`;
    if (truthy(name) && !isStr(name)) out.push(`adapter.${field} must be a header's name, as text`);
    out.push(...placeholderProblem(field, name, "Write the header's own name: its value is the case's identity"));
  }

  const health = get(invocation, "health_check");
  if (truthy(health) && health !== true && !isDict(health)) out.push("adapter.invocation.health_check must be a mapping with method, path and expect_status");
  if (isDict(health)) {
    const at = "invocation.health_check";
    const check = health as Dict;
    for (const key of ["method", "path"]) {
      if (check.has(key) && !isStr(check.get(key))) out.push(`adapter.${at}.${key} must be text; remove the line for the default`);
    }
    const verb = get(check, "method");
    if (isStr(verb)) out.push(...method(`${at}.method`, verb));
    out.push(...placeholderProblem(`${at}.path`, get(check, "path"),
      "The health check is one request outside any case: write its path in full"));
    const expected = get(check, "expect_status");
    if (truthy(expected) && !(Array.isArray(expected) && expected.some((status) => isNumber(status)))) {
      out.push(`adapter.${at}.expect_status must be a list of numbers, such as [200], written without quotes`);
    }
  }
  return out;
}

/** Settings that say where to read something off a reply: in another shape they read nothing, and the layer is silently
 * without it. */
function readProblems(invocation: Dict): string[] {
  const out: string[] = [];
  for (const key of ["route_from_response", "clarify_from_response", "result_from_response"]) {
    const path = get(invocation, key);
    if (truthy(path) && !isStr(path) && !isNumber(path)) out.push(`adapter.invocation.${key} must be a dotted path, as text`);
  }
  const pattern = get(invocation, "result_pattern");
  if (truthy(pattern) && !isStr(pattern)) out.push("adapter.invocation.result_pattern must be a regex, as text");
  const tool = get(invocation, "result_from_tool");
  if (truthy(tool) && !(isDict(tool) && isStr(get(tool as Dict, "tool")))) {
    out.push("adapter.invocation.result_from_tool must be a mapping that holds tool, the tool's name as text");
  }
  const routes = get(invocation, "route_from_status");
  if (truthy(routes) && !(isDict(routes) && [...(routes as Dict).values()].every((route) => route === null || isStr(route)))) {
    out.push("adapter.invocation.route_from_status must be a mapping of status: route, each route as text");
  }
  return out;
}

/** Why no run can use this adapter, its ${REF}s filled in, as one message per problem; [] when nothing here is wrong.
 * `written`: it before that. */
export function adapterProblems(adapter: unknown, written: unknown = adapter): string[] {
  const invocation = isDict(adapter) ? get(adapter as Dict, "invocation") : null;
  if (!isDict(invocation)) return [];
  const block = invocation as Dict;
  const out: string[] = [];
  const mode = get(block, "mode");
  if (mode === "http") out.push(...httpProblems(block, get(written as Dict, "invocation") as Dict));
  else if (truthy(get(block, "auth")) && !isDict(get(block, "auth"))) out.push(...authProblems(get(block, "auth"), false));
  if (piiUnreadable(get(adapter as Dict, "data"))) {
    out.push("adapter.data.may_contain_pii must be true or false, written without quotes: this text would be read as true");
  }
  const exec = get(block, "exec");
  const argv = mode === "exec" && isDict(exec) ? get(exec as Dict, "argv") : null;
  // validate-cases checks with another argv[0] in place; an argv holds no ${REF}, so it reads the same as written.
  const writtenExec = get(get(written as Dict, "invocation") as Dict, "exec");
  const command = isDict(writtenExec) ? get(writtenExec as Dict, "argv") : null;
  const script = Array.isArray(command) ? inlineScript(command) : -1;
  (Array.isArray(argv) ? argv : []).forEach((arg: unknown, i) => {
    if (i === script) return;
    out.push(...placeholderProblem(`invocation.exec.argv[${i}]`, arg, "The command reads the filled-in request_body on its stdin"));
  });
  out.push(...keyProblem("invocation.request_body", get(block, "request_body")));
  const body = templateTexts(get(block, "request_body"));
  const conversation = get(block, "conversation");
  const history = isDict(conversation) ? get(conversation as Dict, "history") : null; // it has its own rule on <history>
  if (body !== null && history === null && !SAYS_WHICH_CASE.some((marker) => body.values.some((text) => text.includes(marker)))) {
    out.push(`adapter.invocation.request_body holds none of ${SAYS_WHICH_CASE.join(", ")}, so every case would send the app ` +
      "the same request: mark where the user's message goes, spelled exactly");
  }
  out.push(...historyProblems(history));
  out.push(...readProblems(block));

  const traces = get(adapter as Dict, "traces");
  if (isDict(traces) && readsTraceStore(adapter as PyDict<JsonValue>)) {
    const correlation = get(traces as Dict, "correlation");
    const field = isStr(correlation) && correlation.startsWith("response-field:") ? correlation.slice("response-field:".length) : "";
    // Any other text reads the id at response_body's <trace id>.
    const response = templateTexts(get(block, "response_body"))?.values ?? [];
    if (correlation !== "traceparent-echo" && !strip(field) && !response.includes("<trace id>")) {
      out.push(response.some((text) => text.includes("<trace id>")) ? "adapter.invocation.response_body marks <trace id> inside a longer text, " +
        "where it is never read: make it the field's whole value" : "adapter.traces.correlation must be traceparent-echo, response-field:<name> or none: with any other, no trace " +
        "id is read from a reply");
    }
    if (get(traces as Dict, "source") === "jaeger") {
      out.push(...placeholderProblem("traces.location", get(traces as Dict, "location"), "Write Jaeger's own URL"));
    }
  }
  return out;
}

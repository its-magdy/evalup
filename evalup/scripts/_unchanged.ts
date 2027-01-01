// Which cases of two runs of different `dataset_version`s are still the same question (#372). `gate --baseline` and
// `run-cases --baseline-verdicts` compare those and name the rest; two runs of one dataset_version, or
// two holdout runs of the same sealed cases, never come here.
//
// Two things decide it. The case's `content_sha256`, equal in both manifests. And what decides a verdict from outside
// the case: the bump also covers profile edits, so an equal hash under a loosened setting is not the same question. The
// manifest records those settings: `scoring`, `capability_matrix`, `traces`, and `reply_reading_sha256`, how the adapter
// says a reply is read. What the adapter sends (request_body, identity_map) is not among them: that is how the app is
// called, not how it is scored. A business rule's or a rubric's text is not among
// them: the runner scores neither (its `rules` and `judged` rows never pass or fail), so no verdict rests on one.
import { createHash } from "node:crypto";

import { ENV_REF_RE, MATRIX_KEY_OF_LAYER } from "./_common.ts";
import { type JsonValue, PyDict, dumps, get, isDict, items, loads, pyEq } from "./_pyjson.ts";
import { PyValueError } from "./_pyexc.ts";
import { sortedStrs, utf8Encode } from "./_pystr.ts";

export interface CaseHashes {
  /** `content_sha256`: the case without `notes` and `review`. Null in a run made before the field (#303). */
  content: string | null;
  /** `sha256`: the whole case. */
  whole: string | null;
}

/** `node[key]` of a parsed document, or null when `node` is no object. */
function field(node: unknown, key: string): JsonValue {
  return isDict(node) ? get(node as PyDict<JsonValue>, key) : null;
}

/** The hashes a manifest records per case. */
export function manifestHashes(manifest: unknown): Map<string, CaseHashes> {
  const out = new Map<string, CaseHashes>();
  const listed = field(manifest, "cases");
  const text = (value: JsonValue): string | null => (typeof value === "string" && value ? value : null);
  for (const entry of Array.isArray(listed) ? listed : []) {
    const id = field(entry, "id");
    if (typeof id === "string") out.set(id, { content: text(field(entry, "content_sha256")), whole: text(field(entry, "sha256")) });
  }
  return out;
}

/** Does any case carry the hash an unchanged one is told by? */
export function anyContentHash(hashes: Map<string, CaseHashes>): boolean {
  return [...hashes.values()].some(({ content }) => content !== null);
}

/** The layers each `scoring` key can change the verdict of. `oos_route` only labels the run's routing report, and a
 * scorer that times out gives no verdict. A key not listed is taken to change every layer. */
const LAYERS_OF_SCORING = new Map<string, readonly string[]>([
  ["oos_route", []], ["scorer_timeout_s", []], ["id_pattern", ["authz"]], ["float_tolerance", ["execution"]],
  ["repeat_threshold", ["loops"]], ["call_budget", ["loops"]], ["fail_on_errored_calls", ["trajectory"]],
]);

/** The keys of the adapter's `invocation` that decide what a scorer reads off a reply, with the layers each decides;
 * null is every layer. A new one goes here in the change that reads it. `mode` is one: exec reads a crash off the reply. */
const LAYERS_OF_READING = new Map<string, readonly string[] | null>([
  ["mode", null], ["response_body", null], ["response_format", null], ["sse", null],
  ["route_from_response", ["routing"]], ["route_from_status", ["routing"]], ["clarify_from_response", ["routing"]],
  ["result_from_tool", ["execution"]], ["result_from_response", ["execution"]], ["result_pattern", ["execution"]],
]);
const READING = "reply_reading_sha256";

/** The manifest's `reply_reading_sha256`: a hash of each of those keys the adapter declares, as adapter.yaml writes it.
 * No URL, header, credential or timing is among them, and a ${REF} is hashed as its name, so no value of one is, but for
 * the mode and response_format, which are a word of evalup's own. */
export function replyReading(adapter: unknown): PyDict<JsonValue> {
  const out = new PyDict<JsonValue>();
  for (const name of LAYERS_OF_READING.keys()) {
    let value = field(field(adapter, "invocation"), name) ?? (name === "response_format" ? "json" : null);
    if (value === null) continue;
    // A word of evalup's own, so the one the run goes by: two runs in different modes read a reply in different ways.
    if ((name === "mode" || name === "response_format") && typeof value === "string") {
      value = ENV_REF_RE.sub((m) => process.env[(m.group(0) as string).slice(2, -1)] ?? (m.group(0) as string), value);
    }
    if (name === "response_body" && typeof value === "string") {
      try {
        value = loads(value); // spaces say nothing
      } catch (e) {
        if (!(e instanceof PyValueError)) throw e; // pre-flight refuses it
      }
    }
    // The first `<answer>` in the template is the one read, so there the key order counts.
    const sortKeys = name !== "response_body";
    out.set(name, createHash("sha256").update(utf8Encode(dumps(value, { sortKeys, ensureAscii: false }))).digest("hex"));
  }
  return out;
}

/** Does the manifest say how the reply was read? One without it can hide a loosened reading. */
export function recordsReading(manifest: unknown): boolean {
  return isDict(field(manifest, READING));
}

/** A setting that differs between two runs, and the layers whose verdict it changes; null is every layer. */
export interface Setting {
  name: string;
  layers: readonly string[] | null;
}

/** What scores a case differently in the run of `now` than in the run of `then`. One that is only stricter now is left
 * out: a layer switched on, a loop limit set where none was. It can add a failure, which closes the gate as any other
 * does, and never hides one. */
export function settingsChanged(then: unknown, now: unknown): Setting[] {
  const block = (manifest: unknown, key: string): PyDict<JsonValue> => {
    const value = field(manifest, key);
    return isDict(value) ? value : new PyDict<JsonValue>();
  };
  const out: Setting[] = [];
  const [before, after] = [block(then, "scoring"), block(now, "scoring")];
  for (const key of sortedStrs(new Set([...items(before), ...items(after)].map(([name]) => String(name))))) {
    const layers = LAYERS_OF_SCORING.get(key) ?? null;
    if (layers?.length === 0 || pyEq(get(before, key), get(after, key))) continue;
    if (layers?.[0] === "loops" && get(before, key) === null) continue;
    out.push({ name: `scoring.${key}`, layers });
  }
  const [read, reads] = [block(then, READING), block(now, READING)];
  for (const [key, layers] of LAYERS_OF_READING) {
    if (!pyEq(get(read, key), get(reads, key))) out.push({ name: `invocation.${key}`, layers });
  }
  // Traces off in both runs decided nothing. On only now is the stricter side, but for the layers with another source.
  const [traced, traces] = [block(then, "traces"), block(now, "traces")];
  const [on, stillOn] = [get(traced, "collected") === true, get(traces, "collected") === true];
  if (on || stillOn) {
    const names = ["source", "correlation", "tool_calls_path"].filter((key) => !pyEq(get(traced, key), get(traces, key)));
    if (names.length === 0 && on !== stillOn) names.push("convention"); // what else turns them off
    const limited = ["repeat_threshold", "call_budget"].some((key) => get(before, key) !== null);
    const layers = [...(on ? ["trajectory", "tool_selection", "authz"] : []), ...(on && limited ? ["loops"] : []),
      ...(reads.has("route_from_response") ? [] : ["routing"]),
      ...(read.has("result_from_tool") || reads.has("result_from_tool") ? ["execution"] : [])];
    for (const name of names) out.push({ name: `traces.${name}`, layers });
  }
  // Off is `enabled: false` and nothing else, as the runner reads it (capabilityBlockedBy).
  const off = (matrix: PyDict<JsonValue>, key: string): boolean => field(get(matrix, key), "enabled") === false;
  const [had, has] = [block(then, "capability_matrix"), block(now, "capability_matrix")];
  for (const key of sortedStrs(new Set(items(has).map(([name]) => String(name))))) {
    const layers = items(MATRIX_KEY_OF_LAYER).filter(([, matrixKey]) => matrixKey === key).map(([layer]) => layer);
    if (layers.length > 0 && off(has, key) && !off(had, key)) out.push({ name: `${key} switched off`, layers });
  }
  return out;
}

/** The names of the settings that change the verdict of a case with these layers; a conversation's `t1.answer` is
 * `answer`. */
export function settingsOn(settings: readonly Setting[], layers: Iterable<string>): string[] {
  const mine = new Set([...layers].map((name) => name.slice(name.lastIndexOf(".") + 1)));
  return settings.filter((s) => s.layers === null || s.layers.some((layer) => mine.has(layer))).map((s) => s.name);
}

/** Why a case both runs hold is not the same question in both, or null when it is. */
export function whyNotCompared(then: CaseHashes | undefined, now: CaseHashes | undefined, settings: string[]): string | null {
  if (!then?.content || !now?.content) return "no case hash to compare";
  if (then.content !== now.content) return "edited";
  return settings.length > 0 ? `scored another way now: ${settings.join(", ")}` : null;
}

/** How the manifest names a sealed case: a run's messages and files never hold its id. */
export function sealedIdHash(caseId: string): string {
  return createHash("sha256").update(utf8Encode(caseId)).digest("hex");
}

/** The ids of `caseIds`, none of them this run's own, that this run's manifest says are now sealed in the holdout: a case
 * moved there since the older run is counted, never named. */
export function nowSealed(manifest: unknown, caseIds: Iterable<string>): Set<string> {
  const listed = field(manifest, "sealed_case_id_sha256");
  const sealed = new Set<unknown>(Array.isArray(listed) ? listed : []);
  return new Set(sealed.size === 0 ? [] : [...caseIds].filter((id) => sealed.has(sealedIdHash(id))));
}

/** The hashes a manifest lists its suite's sealed case ids as. */
export function sealedHashes(manifest: unknown): Set<string> {
  const listed = field(manifest, "sealed_case_id_sha256");
  return new Set((Array.isArray(listed) ? listed : []).filter((h): h is string => typeof h === "string"));
}

const ID_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-");
const ID_EDGE = new Set("._-");
const ID_MAX = 128;

/** Could `text`, a message about another run, name a case `sealed` lists? Decided from the text alone, so an id that no
 * row, manifest or folder of that run still holds is caught too. A case id is 1-128 of [A-Za-z0-9._-] and starts with a
 * letter or digit, so each unbroken run of those characters is read as one id from its first letter or digit:
 * `zsecret2` and `c-0002` are not the sealed `zsecret` or `c`. Where the text leaves open where an id ends, the answer is
 * yes: at punctuation that ends the run (`zsecret.`), at and after a dot (`zsecret.json` may be `zsecret`), and at any
 * of the punctuation before either, since an id may end in it (`x-.json` may be `x-` or `x`); and after a repr's escape
 * (a backslash, a letter, then the id). */
export function namesSealed(text: string, sealed: ReadonlySet<string>): boolean {
  if (sealed.size === 0) return false;
  const edge = (i: number): boolean => ID_EDGE.has(text[i] as string);
  let at = 0;
  while (at < text.length) {
    if (!ID_CHARS.has(text[at] as string)) {
      at += 1;
      continue;
    }
    let end = at;
    while (end < text.length && ID_CHARS.has(text[end] as string)) end += 1;
    for (const from of at > 0 && text[at - 1] === "\\" ? [at, at + 1] : [at]) {
      let start = from;
      while (start < end && edge(start)) start += 1;
      if (start === end) continue;
      const last = Math.min(end, start + ID_MAX); // no id is longer, so a long run costs no more than a short one
      // open: from `to`, the text reads through punctuation alone to a dot or to the end of the run.
      let reach = last;
      while (reach < end && edge(reach) && text[reach] !== ".") reach += 1;
      let open = reach === end || text[reach] === ".";
      for (let to = last; to > start; to -= 1) {
        if (to < last) open = text[to] === "." || (edge(to) && open);
        if ((open || text[to - 1] === ".") && sealed.has(sealedIdHash(text.slice(start, to)))) return true;
      }
    }
    at = end;
  }
  return false;
}

/** A run that is about to be made, beside a baseline run of another `dataset_version`: what the diff may pair. */
export interface Pairing {
  /** The cases that are the same question in both and that the baseline has a pass or fail for. */
  unchanged: Set<string>;
  /** The cases that are the same question in both, and that the baseline has no pass or fail for. */
  unscoredThere: string[];
  /** This run's cases that the baseline holds and that are not the same question there, with why. */
  changed: Map<string, string>;
  added: string[];
  /** The baseline's cases this run lacks, those that failed there first; one sealed since is only counted. */
  gone: string[];
  nowSealed: number;
}

/** `now`: this run's `scoring`, `capability_matrix`, `traces` and `reply_reading_sha256`, its cases' content hash and layers, and the
 * `sealed_case_id_sha256` its manifest will record. `verdicts`: the baseline's pass/fail by case. */
export function pairAcross(then: unknown, now: {
  settings: unknown; extra: unknown; cases: Map<string, { hash: string; layers: string[] }>;
}, verdicts: Map<string, string>): Pairing {
  const theirs = manifestHashes(then);
  const settings = settingsChanged(then, now.settings);
  const out: Pairing = { unchanged: new Set(), unscoredThere: [], changed: new Map(), added: [], gone: [], nowSealed: 0 };
  for (const [id, { hash, layers }] of now.cases) {
    if (!theirs.has(id) && !verdicts.has(id)) {
      out.added.push(id);
      continue;
    }
    const why = whyNotCompared(theirs.get(id), { content: hash, whole: null }, settingsOn(settings, layers));
    if (why !== null) out.changed.set(id, why);
    else if (verdicts.has(id)) out.unchanged.add(id);
    else out.unscoredThere.push(id);
  }
  const gone = [...new Set([...theirs.keys(), ...verdicts.keys()])].filter((id) => !now.cases.has(id));
  const sealed = nowSealed(now.extra, gone);
  const named = gone.filter((id) => !sealed.has(id));
  out.gone = [...named.filter((id) => verdicts.get(id) === "fail"), ...named.filter((id) => verdicts.get(id) !== "fail")];
  out.nowSealed = sealed.size;
  return out;
}

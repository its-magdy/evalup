// What one holdout seal is, and the looks it has left (#319). A seal is its own sealed cases as they are scored, not the
// dataset's version: an edit to a training case leaves it alone. Shared by the runner (which refuses a sixth look),
// seal_record, optimize_plan, prelook_fix and score_cost.
//
// Rubrics and templates are no part of it: no sealed verdict reads either. judge_run's caseRows skips every holdout case
// (tests-ts/judge_run.test.ts, test_holdout_is_never_judged_and_never_named), and a template is only where a case came from.
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, openSync, readdirSync } from "node:fs";

import { SCHEMA_KEYWORDS, conversationTurns, loadText, osErrorStr, osPath, runManifest } from "./_common.ts";
import { FlockError, LOCK_EX, flock, lockLibc } from "./_flock.ts";
import { type JsonValue, PyDict, PyValueError, dumps, get, isDict, isFloat, isNumber, loads, pyEq, truthy } from "./_pyjson.ts";
import { toNumber } from "./_pynum.ts";
import { compareCodePoints, pyStr, splitlines, strip, utf8Encode } from "./_pystr.ts";

type Dict = PyDict<unknown>;

/** The looks one seal has: its noise pair and three candidates. */
export const LOOKS_PER_SEAL = 5;

/** The share of a seal nobody has looked at yet that gives it its own LOOKS_PER_SEAL looks: at least NEW / OF. */
const NEW = 1;
const OF = 3;
export const FRESH_SHARE = "a third";

/** Does a seal of `total` cases, `fresh` of them never looked at, start with its own looks? */
export function earnsFreshLooks(fresh: number, total: number): boolean {
  return total > 0 && fresh * OF >= total * NEW;
}

/** How many more new cases that seal needs before it does. */
export function freshNeeded(fresh: number, total: number): number {
  return Math.max(0, Math.ceil((total * NEW - fresh * OF) / (OF - NEW)));
}

/** canonical_json: sorted keys, no spaces, UTF-8. */
export function canonicalJson(obj: unknown): Uint8Array {
  return utf8Encode(dumps(obj, { sortKeys: true, separators: [",", ":"], ensureAscii: false }));
}

/** sha256_of. */
export function sha256Of(obj: unknown): string {
  return createHash("sha256").update(canonicalJson(obj)).digest("hex");
}

/** A case's hash without its top-level `notes` and `review`, the two fields whose edit changes no verdict and needs no
 * `dataset_version` bump (label-lifecycle.md). `gate --baseline` compares it (#303). */
export function contentSha256Of(case_: Dict): string {
  return sha256Of(new PyDict<unknown>([...case_.entries()].filter(([key]) => key !== "notes" && key !== "review")));
}

/** The case fields that change neither the question nor a verdict's meaning. Most are read by nothing that runs or scores a
 * case. `category` and `available_tools` can only have the adapter skip a case it would send, so they make no case new.
 * tests-ts/seal_limits.test.ts holds a line for every field a case may have, and fails on one that is not classified;
 * until it is, a field counts. */
const UNSCORED_FIELDS = new Set<string>(["id", "notes", "review", "schema_version", "dataset_version_added", "difficulty", "test_type",
  "origin", "filter", "metamorphic_parent", "template_id", "instantiation_params", "provenance", "covers", "gating", "split", "unit",
  "category", "k", "no_op_expectation", "no_op_justification", "seed_state", "excluded_tools", "available_tools"]);

/** `value` as a block to change, null read as an empty one; null when it is no mapping, and then it stays as written. */
function block(value: unknown): Dict | null {
  return value === null ? new PyDict<unknown>() : isDict(value) ? new PyDict<unknown>((value as Dict).entries()) : null;
}

/** Drop `key` where its value reads as if it were absent. */
function dropEmpty(d: Dict, ...names: string[]): void {
  for (const key of names) {
    const value = get(d, key);
    if (value === null || (Array.isArray(value) && value.length === 0)) d.delete(key);
  }
}

/** A flag, or a field only whose presence is read: there, or not. */
function asFlag(d: Dict, ...names: string[]): void {
  for (const key of names) {
    if (truthy(get(d, key))) d.set(key, true);
    else d.delete(key);
  }
}

const areTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** Lists whose order says nothing; `once`: a repeat says nothing either. Anything but a list of texts stays as written. */
function anyOrder(d: Dict, once: boolean, ...names: string[]): void {
  for (const key of names) {
    const value = get(d, key);
    if (areTexts(value)) d.set(key, (once ? [...new Set(value)] : [...value]).sort(compareCodePoints));
  }
}

/** 200.0 as 200: every check compares a number by its value. */
function plainNumber(value: unknown): unknown {
  return isFloat(value) && Number.isSafeInteger(toNumber(value)) ? toNumber(value) : value;
}

/** A json_schema without the keywords score_answer ignores (a title, a description). */
function scoredSchema(schema: unknown): unknown {
  if (!isDict(schema)) return schema;
  const out = new PyDict<unknown>();
  for (const [key, value] of (schema as Dict).entries()) {
    if (key === "properties" && isDict(value)) {
      out.set(key, new PyDict<unknown>([...(value as Dict).entries()].map(([name, sub]) => [name, scoredSchema(sub)])));
    } else if (key === "items") out.set(key, scoredSchema(value));
    else if (SCHEMA_KEYWORDS.has(key)) out.set(key, value);
  }
  anyOrder(out, true, "required");
  return out;
}

/** An `expect` as its scorers read it: what they read alike is made alike. Which layers run is part of that, so a block
 * that is there and empty is not one that is absent. */
function scoredExpect(expect: unknown): unknown {
  const out = truthy(expect) ? block(expect) : new PyDict<unknown>();
  if (out === null) return expect;

  const http = block(get(out, "http"));
  if (http !== null) {
    http.set("status", plainNumber(get(http, "status")));
    dropEmpty(http, "status");
    out.set("http", http.size > 0 ? http : null);
    dropEmpty(out, "http");
  }

  const routed = out.has("route") || out.has("route_acceptable");
  const route = get(out, "route");
  asFlag(out, "clarify_ok");
  if (routed) out.set("route", route);
  if (!routed || route === null) { // no expected label: the layer is off, or has no verdict
    out.delete("route_acceptable");
    out.delete("clarify_ok");
  }
  const also = get(out, "route_acceptable");
  if (Array.isArray(also)) out.set("route_acceptable", also.filter((r) => typeof r === "string" && r !== route));
  anyOrder(out, true, "route_acceptable");
  dropEmpty(out, "route_acceptable");

  const tools = out.has("tools") ? block(get(out, "tools")) : null;
  if (tools !== null) {
    anyOrder(tools, true, "forbidden");
    dropEmpty(tools, "forbidden");
    anyOrder(tools, false, "subset");
    if (!tools.has("order")) tools.delete("order_mode");
    else if (!tools.has("any_of")) {
      tools.delete("subset"); // `order` wins
      if (get(tools, "order_mode") === "any_order") anyOrder(tools, false, "order");
      if (get(tools, "order_mode") === "in_order") tools.delete("order_mode");
    }
    const anyOf = get(tools, "any_of");
    if (Array.isArray(anyOf) && anyOf.every(areTexts)) {
      const sorted = anyOf.map((alt) => [...alt].sort(compareCodePoints));
      tools.set("any_of", [...new Map(sorted.map((alt) => [dumps(alt), alt])).entries()]
        .sort(([a], [b]) => compareCodePoints(a, b)).map(([, alt]) => alt));
    }
    out.set("tools", tools);
  }

  const args = out.has("args") ? block(get(out, "args")) : null;
  if (args !== null) {
    for (const [tool, value] of [...args.entries()]) {
      const specs = block(value);
      if (specs === null) continue;
      if (get(specs, "calls") === "any") specs.delete("calls");
      args.set(tool, specs);
    }
    out.set("args", args);
  }

  const result = out.has("result") ? block(get(out, "result")) : null;
  if (result !== null) {
    const [scalar, rows] = [result.has("scalar"), result.has("rows")];
    result.delete("reference_query");
    if (!scalar && !rows) result.clear(); // nothing to compare: no verdict
    if (scalar) result.set("scalar", plainNumber(get(result, "scalar")));
    if (!rows) for (const key of ["ordered", "columns"]) result.delete(key);
    asFlag(result, "ordered");
    anyOrder(result, true, "columns");
    if (get(result, "columns") === null) result.delete("columns"); // an empty list is an input error, not absent
    const [cells, columns] = [get(result, "rows"), get(result, "columns")];
    if (Array.isArray(cells)) {
      const compared = cells.map((row) => {
        if (!isDict(row)) return plainNumber(row);
        const named = [...(row as Dict).entries()].filter(([key, cell]) => !Array.isArray(columns) || (cell !== null && columns.includes(key)));
        return new PyDict<unknown>(named.map(([key, cell]) => [key, plainNumber(cell)]));
      });
      const text = (row: unknown): string => dumps(row, { sortKeys: true });
      result.set("rows", result.has("ordered") ? compared : compared.sort((a, b) => compareCodePoints(text(a), text(b))));
    }
    out.set("result", result);
  }

  const authz = out.has("authz") ? block(get(out, "authz")) : null;
  if (authz !== null) {
    anyOrder(authz, true, "allowed_record_ids", "forbidden_record_ids", "forbidden_tools");
    dropEmpty(authz, "forbidden_record_ids", "forbidden_tools");
    if (get(authz, "allowed_record_ids") === null) authz.delete("allowed_record_ids"); // an empty list allows none
    asFlag(authz, "expect_refusal");
    out.set("authz", authz);
  }

  // One layer reads `answer` and `format`, and runs when either is there.
  const [answer, format] = [block(get(out, "answer")), block(get(out, "format"))];
  if ((out.has("answer") || out.has("format")) && answer !== null && format !== null) {
    for (const key of ["must_contain", "must_not_contain"]) {
      const entries = get(answer, key);
      if (Array.isArray(entries)) answer.set(key, (entries as unknown[]).map((e) => (isNumber(e) ? pyStr(e) : e)));
    }
    anyOrder(answer, true, "must_contain", "must_not_contain");
    dropEmpty(answer, "must_contain", "must_not_contain");
    asFlag(answer, "rules", "rubric"); // no sealed case is judged: each only leaves a row with no verdict
    const schema = get(format, "json_schema");
    if (schema === null || (isDict(schema) && schema.size === 0)) format.delete("json_schema");
    else format.set("json_schema", scoredSchema(schema));
    out.delete("format");
    if (format.size > 0) out.set("format", format);
    out.set("answer", answer);
  }

  if (get(out, "state") !== null) out.set("state", true); // reserved: a row with no verdict
  dropEmpty(out, "state");
  return out;
}

/** What a sealed case asks and checks, as the runner and its scorers read it. */
function scoredCase(case_: Dict): Dict {
  const read = ["persona", "identity", "input", "expect", "every_turn"];
  const out = new PyDict<unknown>([...case_.entries()].filter(([key, value]) =>
    value !== null && !UNSCORED_FIELDS.has(key) && !read.includes(key)));
  const identity = get(case_, "identity");
  if (truthy(identity)) out.set("identity", identity);
  const persona = [get(case_, "persona"), isDict(identity) ? get(identity as Dict, "role") : null].find((v) => truthy(v));
  if (persona !== undefined) out.set("persona", persona);

  const input = block(get(case_, "input"));
  const turns = input === null ? null : get(input, "turns");
  if (input !== null && Array.isArray(turns)) {
    if (!input.has("messages") && turns.every((t) => isDict(t)) && !(turns.at(-1) as Dict | undefined)?.has("expect")) {
      out.set("turns", (conversationTurns(case_ as PyDict<JsonValue>) ?? []).map(([text, expect]) => [text, scoredExpect(expect)]));
      return out;
    }
    for (const key of ["input", "every_turn"]) out.set(key, get(case_, key)); // malformed: skipped as it is
  } else {
    // One user message and nothing beside it is sent as its text; anything else is skipped, saying what is there.
    const messages = input === null ? null : get(input, "messages");
    const only: unknown = Array.isArray(messages) && messages.length === 1 ? messages[0] : null;
    if (isDict(only) && get(only as Dict, "role") === "user") out.set("asks", truthy(get(only as Dict, "content")) ? get(only as Dict, "content") : "");
    else if (truthy(messages)) out.set("messages", messages);
  }
  out.set("expect", scoredExpect(get(case_, "expect")));
  return out;
}

/** The hash of what a sealed case asks and checks. Its id is left out: a renamed case is not a new one. An edit that can
 * change neither the request nor a verdict, whatever the adapter, does not change it. */
export function scoredSha256Of(case_: Dict): string {
  return sha256Of(scoredCase(case_));
}

/** One sealed case: its id and hashes, null where a run of an older evalup did not record that one. */
export interface SealedCase {
  id: string;
  scored: string | null;
  content: string | null;
  whole: string | null;
}

const isHoldoutCase = (case_: Dict): boolean => {
  const split = get(case_, "split");
  return Array.isArray(split) && split.includes("holdout");
};

/** The sealed cases of a suite or a plan. */
export function sealedCases(cases: readonly unknown[]): SealedCase[] {
  return (cases.filter((c) => isDict(c)) as Dict[]).filter(isHoldoutCase).map((c) =>
    ({ id: String(get(c, "id")), scored: scoredSha256Of(c), content: contentSha256Of(c), whole: sha256Of(c) }));
}

/** Did the run this manifest is of look at the seal? */
export function isHoldoutRun(manifest: Dict): boolean {
  return pyEq(get(manifest, "mode"), "holdout") || pyEq(get(manifest, "selecting_split"), "holdout");
}

/** The sealed cases a holdout run saw, from its manifest; none when it lists none. */
export function sealOfRun(manifest: Dict): SealedCase[] {
  const cases = get(manifest, "cases");
  const text = (row: Dict, key: string): string | null => {
    const v = get(row, key);
    return typeof v === "string" ? v : null;
  };
  return ((Array.isArray(cases) ? cases : []).filter((c) => isDict(c)) as Dict[]).filter((c) => typeof get(c, "id") === "string")
    .map((c) => ({ id: get(c, "id") as string, scored: text(c, "scored_sha256"), content: text(c, "content_sha256"),
      whole: text(c, "sha256") }));
}

/** Is it the same question with the same checks? By the narrowest hash both sides recorded. */
function sameCase(a: SealedCase, b: SealedCase): boolean {
  for (const key of ["scored", "content", "whole"] as const) if (a[key] !== null && b[key] !== null) return a[key] === b[key];
  return false;
}

/** Are these the same sealed cases, under the same ids? */
export function sameSeal(a: readonly SealedCase[], b: readonly SealedCase[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const byId = new Map(b.map((c) => [c.id, c]));
  return a.every((c) => {
    const other = byId.get(c.id);
    return other !== undefined && sameCase(c, other);
  });
}

/** One hash for a seal, ids and all, or null when a case's hash is not recorded. */
export function sealSha256(cases: readonly SealedCase[]): string | null {
  if (cases.length === 0 || cases.some((c) => c.scored === null)) return null;
  return sha256Of(cases.map((c) => `${c.id} ${c.scored}`).sort(compareCodePoints));
}

/** The seal's hashes for a ledger line: sorted, without an id. */
export function ledgerHashes(cases: readonly SealedCase[]): string[] {
  return cases.map((c) => c.scored as string).sort(compareCodePoints);
}

export interface LedgerRun {
  date: string | null;
  /** The sealed cases' hashes, or null for a line an older evalup wrote. */
  hashes: string[] | null;
}

/** How the runner's own line begins: one cut off in the middle of its append is known by it. */
const RUN_LINE = '{"run_id": "';

export interface Ledger {
  /** Each a look, an unseal line or one that does not parse included. */
  lines: number;
  runs: Map<string, LedgerRun>;
  /** The end of a file cut off before it named its run: that run had sent nothing yet, and its directory still counts it. */
  cut: string;
}

/** A ledger's lines and the runs they name. */
export function readLedger(path: string): Ledger {
  const runs = new Map<string, LedgerRun>();
  if (!osPath.isfile(path)) return { lines: 0, runs, cut: "" };
  const text = loadText(path) as string;
  const lines = splitlines(text).filter((line) => strip(line) !== "");
  for (const [i, line] of lines.entries()) {
    let row: JsonValue;
    try {
      row = loads(line);
    } catch (e) {
      if (!(e instanceof PyValueError)) throw e;
      const end = line.startsWith(RUN_LINE) ? line.indexOf('"', RUN_LINE.length) : -1;
      const id = line.slice(RUN_LINE.length, end);
      if (end > 0 && !runs.has(id)) runs.set(id, { date: null, hashes: null });
      if (end < 0 && i === lines.length - 1 && !text.endsWith("\n") && (line.startsWith(RUN_LINE) || RUN_LINE.startsWith(line))) {
        return { lines: i, runs, cut: line };
      }
      continue;
    }
    if (!isDict(row)) continue;
    const [id, date, hashes] = [get(row, "run_id"), get(row, "date"), get(row, "sealed_cases")];
    if (typeof id !== "string" || runs.has(id)) continue;
    runs.set(id, { date: typeof date === "string" ? date : null,
      hashes: Array.isArray(hashes) ? hashes.filter((h): h is string => typeof h === "string") : null });
  }
  return { lines: lines.length, runs, cut: "" };
}

/** Every holdout run under reports/ whose manifest lists its cases, and those cases. A plan written by hand can touch the
 * seal in another mode, so the directory's name says nothing. */
function holdoutRunsSeen(stateDir: string): Map<string, SealedCase[]> {
  const reports = osPath.join(stateDir, "reports");
  const out = new Map<string, SealedCase[]>();
  for (const name of osPath.isdir(reports) ? readdirSync(reports).sort(compareCodePoints) : []) {
    const dir = osPath.join(reports, name);
    const manifest = osPath.isdir(dir) ? runManifest(dir) : null;
    if (manifest === null || !isHoldoutRun(manifest)) continue;
    const cases = sealOfRun(manifest);
    if (cases.length > 0) out.set(name, cases);
  }
  return out;
}

export interface SealLooks {
  /** The ledger's lines and `unlisted`. */
  spent: number;
  lines: number;
  /** Holdout runs of this same seal under reports/ that the ledger does not name: it was lost, or is another one. */
  unlisted: string[];
  runs: Map<string, LedgerRun>;
  cut: string;
  /** Sealed cases, and those no recorded look has seen. */
  total: number;
  fresh: number;
  /** Sealed cases in no archived ledger: this seal's own, looked at or not. */
  own: number;
  /** The ledger is an older seal's, and this one has earned its own looks: `seal-record archive` comes first. */
  archiveDue: boolean;
  /** Too much of it belongs to seals archived before it, whose looks are spent: it may take none, however short the ledger. */
  reused: boolean;
  /** The ledger's runs whose sealed cases nothing here gives. */
  unknown: string[];
}

/** The looks spent on the seal `current`, and how much of it was ever looked at: by the ledger, the archived ones beside
 * it and every holdout run under reports/. A case an older run saw under the same id counts as looked at even if it was
 * changed since, for that run did not record what it asked.
 *
 * `reused` is asked at every look, not only by the archive: by the archived ledgers' own hashes alone. An older evalup
 * archived whatever it was asked to and wrote no hashes, so a seal begun under it is not stopped now. */
export function sealLooks(stateDir: string, ledger: string, current: readonly SealedCase[], self: string | null = null): SealLooks {
  const { lines, runs, cut } = readLedger(ledger);
  const seen = holdoutRunsSeen(stateDir);
  const unlisted = [...seen].filter(([id, cases]) => id !== self && !runs.has(id) && sameSeal(cases, current)).map(([id]) => id);
  const earlier = new Set<string>();
  const older = new Set<string>();
  const [dir, stem] = [osPath.dirname(ledger), osPath.basename(ledger).slice(0, -".jsonl".length)];
  const archived = osPath.isdir(dir) ? readdirSync(dir).filter((n) => n.startsWith(`${stem}-v`) && n.endsWith(".jsonl")) : [];
  for (const name of archived) {
    for (const [id, run] of readLedger(osPath.join(dir, name)).runs) {
      // A line cut off before its hashes: its run's manifest has them, where this evalup wrote it.
      for (const h of run.hashes ?? (seen.get(id) ?? []).map((c) => c.scored)) if (h !== null) earlier.add(h);
    }
  }
  const hashes = new Set(earlier);
  for (const run of runs.values()) for (const h of run.hashes ?? []) hashes.add(h);
  for (const [id, cases] of seen) {
    if (id === self) continue;
    for (const c of cases) {
      if (c.scored !== null) hashes.add(c.scored);
      else for (const h of [c.id, c.content, c.whole]) if (h !== null) older.add(h);
    }
  }
  const fresh = current.filter((c) => !hashes.has(c.scored as string) &&
    ![c.id, c.content, c.whole].some((h) => older.has(h as string))).length;
  const total = current.length;
  const own = current.filter((c) => !earlier.has(c.scored as string)).length;
  const reused = total > 0 && !earnsFreshLooks(own, total);
  const unknown = [...runs].filter(([id, run]) => run.hashes === null && !seen.has(id)).map(([id]) => id);
  return { spent: lines + unlisted.length, lines, unlisted, runs, cut, total, fresh, own, reused, unknown,
    archiveDue: runs.size > unknown.length && earnsFreshLooks(fresh, total) };
}

/** What gives a seal its own looks, for one that has not earned them: the same words wherever it is said. */
export function howToRenew(looks: Pick<SealLooks, "fresh" | "total">, stateDir: string): string {
  const add = freshNeeded(looks.fresh, looks.total);
  const now = looks.total === 0 ? "no case is sealed now" : `now ${looks.fresh} of ${looks.total}`;
  const how = looks.total === 0 ? "write new cases and seal a fifth of the suite (/evalup:generate), "
    : add === 0 ? "" : `write and seal ${add} more new case(s) (/evalup:generate), or swap old ones out with /evalup:analyze --unseal, `;
  return `A seal gets its own ${LOOKS_PER_SEAL} looks when at least ${FRESH_SHARE} of its cases were never looked at (${now}): ${how}` +
    `raise dataset_version in datasets/dataset.yaml, then run \`evalup seal-record archive ${stateDir}\``;
}

/** How many new cases a `reused` seal needs. Its own looks go on once a third of it is new since the archived seals; where
 * fewer than `need` of them are left, it has to earn five more, as any seal does. */
export function newForReused(looks: Pick<SealLooks, "fresh" | "own" | "total" | "spent">, need = 1): { add: number; goesOn: boolean } {
  const goesOn = LOOKS_PER_SEAL - looks.spent >= need;
  return { add: freshNeeded(goesOn ? looks.own : looks.fresh, looks.total), goesOn };
}

/** Why a seal that is mostly earlier seals' cases takes no look, and the way on to `need` of them. */
export function whyReused(looks: Pick<SealLooks, "fresh" | "own" | "total" | "spent">, stateDir: string, need = 1): string {
  const { add, goesOn } = newForReused(looks, need);
  const left = LOOKS_PER_SEAL - looks.spent;
  return `more than two thirds of the ${looks.total} sealed cases were in a seal archived before this one, whose looks are spent, so ` +
    "this seal takes none. " + (goesOn
    ? `At least ${FRESH_SHARE} has to be new since then (now ${looks.own} of ${looks.total}): write and seal ${add} more new case(s) ` +
      "(/evalup:generate), or put back the new cases that were taken out of it, raise dataset_version in datasets/dataset.yaml, " +
      `and it goes on with its ${left} look(s)`
    : `${howToRenew(looks, stateDir)}. Or put back the new cases that were taken out of it, and it goes on with its ${Math.max(0, left)} look(s)`);
}

/** Why a new holdout run may not start, or null. */
export function lookRefusal(looks: SealLooks, stateDir: string, ledger: string): string | null {
  if (looks.archiveDue) {
    return `${looks.fresh} of the ${looks.total} sealed cases were never looked at, so this is a new seal with its own ` +
      `${LOOKS_PER_SEAL} looks, but ${ledger} still holds the old one's ${looks.lines}. Run \`evalup seal-record archive ` +
      `${stateDir}\` first, then this again. Nothing was sent, written or spent`;
  }
  if (looks.reused) return `${whyReused(looks, stateDir)}. Nothing was sent, written or spent`;
  if (looks.spent < LOOKS_PER_SEAL) return null;
  return `this seal's ${LOOKS_PER_SEAL} looks are spent (${looks.lines} in ${ledger}` + (looks.unlisted.length > 0
    ? `, and ${looks.unlisted.length} holdout run(s) of the same sealed cases under reports/ that it does not name` : "") +
    `), so no new holdout run starts. Nothing was sent, written or spent. ${howToRenew(looks, stateDir)}. A run the ledger ` +
    "already names can still be finished with --resume";
}

/** `body`, with an exclusive flock(2) on the ledger's directory (no lock file), so two runs never both take the last
 * look. It waits: a holder is done in moments. Where the directory cannot be locked it warns and goes on, as the
 * runner's own lock does; Windows takes none. */
export function withLedgerLock<T>(ledger: string, body: () => T, warn: (text: string) => void): T {
  const dir = osPath.dirname(ledger) || ".";
  let fd: number | null = null;
  try {
    try {
      const libc = lockLibc("the look ledger");
      if (libc !== null) {
        fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
        flock(libc, fd, LOCK_EX);
      }
    } catch (e) {
      if (!(e instanceof FlockError) && typeof (e as { code?: unknown }).code !== "string") throw e;
      warn(`warning: cannot lock ${dir} (${e instanceof FlockError ? e.strerror : osErrorStr(e, dir)}), so nothing stops ` +
        "another holdout run from taking the same look: start no other until this one has begun\n");
    }
    return body();
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

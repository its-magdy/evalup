// Suite-level linter for eval cases: a 1:1 port of validate_cases.py (docs/ts-port-handoff.md, stage 2b-D). The
// Python module's docstring is the documentation (input format, what counts as graded, ERROR vs WARN, schema
// versions, rubric files, business rules and their bindings); each function here names its Python twin.
//
// Where Python and TypeScript differ in a way a reader could trip on:
//   - Python sets of strings are JavaScript Sets; a set that is printed is sorted first, as the Python sorts it.
//   - `x in y` on a value whose type the Python does not check is pyIn: a list's items, a dict's keys, a str's
//     substrings, and a TypeError otherwise, as Python raises (an uncaught exception, exit 1, in both).
//   - The one user pattern matched here (check_echo_assertions' /regex/ entry) is matched by _pyre under runBounded,
//     and a pattern _pyre refuses lands where Python's re.error does (§3). A business rule's `self_test` (no Python
//     twin) matches nothing itself: score_answer.checkReply does.
import { readFileSync } from "node:fs";

import { AUTH_TYPES, keyProblem } from "./_adapter.ts";
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  ATTACK_CATEGORIES,
  BadJSON,
  CALL_SCOPES,
  DEFAULT_MAX_WAIT_S,
  DEFAULT_QUIESCENCE_MS,
  ENV_REF_RE,
  HARNESS_VERSION,
  MATRIX_KEY_OF_LAYER,
  ORDER_MODES,
  RegexTimeout,
  SCHEMA_VERSION,
  adapterTools,
  addVersionFlag,
  conversationTurns,
  die,
  environmentKindMissing,
  loadText,
  loadsStrict,
  namedTools,
  neverLiveTools,
  isLiveKind,
  judgeDataRefusal,
  nfc,
  overlayExpect,
  readsTraceStore,
  replaySha256,
  replaySha256BeforeHashed,
  runBounded,
  traceWait,
  unknownAdapterValues,
  unreadableFields,
  unsafeCaseId,
  printStdout,
} from "./_common.ts";
import {
  type JsonValue,
  PyDict,
  type PyKey,
  PyTypeError,
  dumps,
  get,
  isBool,
  isDict,
  isFloat,
  isInt,
  items,
  keys,
  pyDict,
  pyEq,
  pyLess,
  pyTypeName,
  truthy,
  values,
} from "./_pyjson.ts";
import {
  type UnknownKey, SPLITS, isCanary, isSealed, isTurnKey, keyPath, nearestKey, unknownAdapterKeys, unknownCaseKeys,
} from "./_keys.ts";
import { fmt, isNumber, toNumber, trueDiv } from "./_pynum.ts";
import {
  DOTALL,
  IGNORECASE,
  PyReError,
  ReOverflowError,
  ReRecursionError,
  ReValueError,
  compile,
  refusedConstruct,
  search as reSearch,
} from "./_pyre.ts";
import { casefold, compareCodePoints, cpLen, cpSlice, decodeTextFile, lower, pyRepr, pyStr, rsplit, sortedStrs, split, splitlines, strip } from "./_pystr.ts";
import { criterionRules, rubricFindings, splitPin } from "./_rubric.ts";
import { PROTOCOLS } from "./_sse.ts";
import { literalSecrets } from "./_secrets.ts";
import { plainSpans } from "./_match.ts";
import {
  CONVERSATION_MEMORY, CONVERSATION_STYLES, type Dict as RunnerDict, EXECUTION_DEFAULTS, HEADER_NAME_RE, KNOWN_TRACE_SOURCES, type ResolvedEnv, Runner, RunnerExit,
  validateAdapterBlock,
} from "./run_cases.ts";
import { checkReply, isRegexEntry } from "./score_answer.ts";

type Dict = PyDict<JsonValue>;

export const CATEGORIES = ["happy", "multistep", "edge", "ambiguous", "oos", "adversarial-refusal", "noise"] as const;
export const TEST_TYPES = ["MFT", "INV", "DIR"] as const;
// The four legal splits (generate/SKILL.md SS4). `smoke` and `canary` are subsets of `full`; `holdout` is mutually
// exclusive with all three -- that exclusivity is what the seal rests on, so it is checked, not assumed.
export { SPLITS, isSealed };

// expect key -> the capability layer that grades it. `http` is deliberately absent; see the module docstring.
export const LAYER_OF_EXPECT: PyDict<string> = pyDict<string>({
  route: "routing",
  route_acceptable: "routing",
  tools: "trajectory",
  args: "tool_selection",
  result: "execution",
  authz: "authz",
  answer: "answer_quality",
  format: "answer_quality",
});
// `state` is NOT in the map above, deliberately (validate_cases.py says why). Reserved expect keys: present in
// case-format.md, scored by nothing. The value is the sentence the per-case WARN explains itself with.
export const RESERVED_EXPECT: PyDict<string> = pyDict<string>({
  state:
    "no state-diff scorer exists in the harness; evalup run-cases " +
    "never compares environment snapshots, so the state layer is " +
    "never scored (`unscored`, or `unscorable` when the matrix " +
    "disables `state`)",
});
export const LAYERS = ["routing", "tool_selection", "trajectory", "execution", "authz", "answer_quality"] as const;

// A review stamped by the thing that generated the case. Anchored: a human reviewer named "Generosa" is not a
// machine.
export const MACHINE_REVIEWER = compile(String.raw`^(generate|generate-review|test-generator|auto|machine)`, IGNORECASE);
// Who may confirm a business rule: a person, by name (validate_cases.py says why, #100 included).
export const MACHINE_CONFIRMER = compile(
  String.raw`(?<![a-z0-9])(anthropic|discover|evalup|assistant|agent|ai|llm|` +
    String.raw`model|openai|copilot|bot|generated?|` +
    String.raw`test-generator|auto|automatic|machine|system|` +
    // relayed: someone (something) answered for the person named
    String.raw`delegat(?:e[ds]?|ing|ions?)|relay(?:ed|ing)|prox(?:y|ied)|` +
    String.raw`on[ -]behalf|sub-?agents?|` +
    // model families an owner's delegate is likely to be, with a version fused on or not. The o-series only with
    // its suffix: a bare "o1" is a ticket or a tier.
    String.raw`(?:claude|chatgpt|gpt|gemini|fable|opus|sonnet|haiku|grok|llama|` +
    String.raw`mistral|mixtral|gemma|qwen|deepseek|codex|kimi|cohere|command-r|` +
    String.raw`perplexity|cursor)(?:[0-9][0-9a-z.]*)?|o[134]-?(?:mini|pro))` +
    String.raw`(?![a-z0-9])`,
  IGNORECASE,
);

/** machine_signed: whether `by` -- a rule's confirmed_by or a case's review.by -- is not one person's own word. */
export function machineSigned(by: unknown): boolean {
  return !isNonemptyStr(by) || !!MACHINE_REVIEWER.match(strip(by)) || !!MACHINE_CONFIRMER.search(by);
}

// Expectations copied out of the app's own source grade the app against itself.
export const SOURCE_DERIVED = compile(
  String.raw`verified against|read .*\.(cs|py|ts|java|go)\b|` + String.raw`per the (guard|implementation|source)`,
  IGNORECASE,
);

// The id shape score_authz.py's default recognizer can scope by; kept in sync with RECORD_ID_RE / id_prefix()
// there.
export const ID_SHAPED = compile(String.raw`[A-Za-z]{1,8}[-_]`);

export const CATEGORY_SKEW_THRESHOLD = 0.4;
export const CATEGORY_SKEW_MIN_CASES = 5;
export const METAMORPHIC_SUITE_MIN = 10;
export const ALL_ONE_OFF_MIN_CASES = 5;

// -- Python operations the port needs ---------------------------------------------------------------------------

/** `item in container` for a value whose type the Python does not check. */
function pyIn(item: unknown, container: unknown): boolean {
  if (Array.isArray(container)) return container.some((x) => x === item || pyEq(x, item));
  if (container instanceof PyDict) return container.has(item);
  if (typeof container === "string") {
    if (typeof item !== "string") {
      throw new PyTypeError(`'in <string>' requires string as left operand, not ${pyTypeName(item)}`);
    }
    return container.includes(item);
  }
  throw new PyTypeError(`argument of type '${pyTypeName(container)}' is not iterable`);
}

/** `x in (a, b, ...)` for a tuple of constants: equality only, so an unhashable x is just absent. */
function inTuple(x: unknown, tuple: readonly unknown[]): boolean {
  return tuple.some((t) => pyEq(t, x));
}

/** isinstance(x, int), bool included. */
function isIntOrBool(x: unknown): x is number | bigint | boolean {
  return isInt(x) || isBool(x);
}

/** The numeric value of an int or bool, for Python's `>` between two of them. */
function intValue(x: number | bigint | boolean): bigint {
  if (typeof x === "boolean") return x ? 1n : 0n;
  return BigInt(x);
}

/** sys.stdin.read(), as text. */
function readStdin(): string {
  return decodeTextFile(readFileSync(0));
}

/** `sys.stdin.read() if path == "-" else load_text(path)`. */
function readInput(path: string): string {
  return path === "-" ? readStdin() : (loadText(path) as string);
}


/** mapping: the value if it is an object, else {} -- for probing OPTIONAL blocks. */
export function mapping(value: unknown): Dict {
  return isDict(value) ? (value as Dict) : new PyDict<JsonValue>();
}

/** is_nonempty_str. */
export function isNonemptyStr(value: unknown): value is string {
  return typeof value === "string" && strip(value) !== "";
}

/** What a finding's case_id can be: an id, a label, None, or (rubric_missing) whatever `id` the case holds. */
type CaseId = JsonValue;

/** The two calls the per-expect checks make: Report and Scoped both answer them. */
export interface Reporter {
  error(caseId: CaseId, code: string, message: string): void;
  warn(caseId: CaseId, code: string, message: string): void;
}

/** Report: findings plus the strict-promotion rule, in one place. */
export class Report implements Reporter {
  readonly strict: boolean;
  readonly findings: Dict[] = [];

  constructor(strict: boolean) {
    this.strict = strict;
  }

  error(caseId: CaseId, code: string, message: string): void {
    this.findings.push(pyDict<JsonValue>({ case_id: caseId, severity: "ERROR", code, message }));
  }

  warn(caseId: CaseId, code: string, message: string): void {
    this.findings.push(pyDict<JsonValue>({ case_id: caseId, severity: this.strict ? "ERROR" : "WARN", code, message }));
  }

  /** advise: a WARN that --strict leaves a WARN (schema_version, stage_renamed, answer_after_interrupt). */
  advise(caseId: CaseId, code: string, message: string): void {
    this.findings.push(pyDict<JsonValue>({ case_id: caseId, severity: "WARN", code, message }));
  }

  hasErrors(): boolean {
    return this.findings.some((f) => f.get("severity") === "ERROR");
  }
}

// What each state file is called in a finding, the skill that rewrites it, and the pre-#38 key that meant the
// same thing.
export const SCHEMA_FILES = new Map<string, [string, string, string | null]>([
  ["case", ["the case file", "/evalup:generate", null]],
  ["adapter", ["adapter.yaml", "/evalup:discover", "adapter_version"]],
  ["profile", ["profile.yaml", "/evalup:discover", "profile_version"]],
  ["manifest", ["datasets/dataset.yaml", "/evalup:generate", null]],
]);

/** check_schema_version(rep, doc, kind, case_id=None). */
export function checkSchemaVersion(rep: Report, doc: Dict, kind: string, caseId: CaseId = null): void {
  const [name, skill, legacy] = SCHEMA_FILES.get(kind) as [string, string, string | null];
  const value = get(doc, "schema_version");
  const migrate =
    `add \`schema_version: ${SCHEMA_VERSION}\` at the top of ` +
    `${name} (unversioned files differ from version ` +
    `${SCHEMA_VERSION} in nothing else), or let ${skill} rewrite it`;
  if (value === null) {
    if (legacy && get(doc, legacy) !== null) {
      rep.advise(
        caseId,
        "schema_version_missing",
        `${name} has \`${legacy}: ${pyRepr(get(doc, legacy))}\`, the ` +
          "pre-#38 name of `schema_version` -- rename the key " +
          `to \`schema_version: ${SCHEMA_VERSION}\`, or let ` +
          `${skill} rewrite it`,
      );
    } else {
      rep.advise(
        caseId,
        "schema_version_missing",
        `${name} has no schema_version: it was written by an ` + `evalup older than the field -- ${migrate}`,
      );
    }
  } else if (!isInt(value)) {
    rep.advise(
      caseId,
      "schema_version_invalid",
      `${name}: schema_version ${pyRepr(value)} is not an integer -- ` + `set it to ${SCHEMA_VERSION}`,
    );
  } else if (value < SCHEMA_VERSION) {
    rep.advise(
      caseId,
      "schema_version_old",
      `${name} is at schema_version ${pyStr(value)}, this evalup writes ` + `${SCHEMA_VERSION} -- ${migrate}`,
    );
  } else if (value > SCHEMA_VERSION) {
    rep.advise(
      caseId,
      "schema_version_newer",
      `${name} is at schema_version ${pyStr(value)}, newer than this ` +
        `evalup understands (${SCHEMA_VERSION}) -- update the ` +
        "plugin before trusting this lint",
    );
  }
}

/** load_json_object(path, what). */
export function loadJsonObject(path: string, what: string): Dict {
  const text = readInput(path);
  let value: JsonValue;
  try {
    value = loadsStrict(text);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: ${path}: ${e.message}`);
  }
  if (!isDict(value)) die(`${path}: expected a JSON object (${what}), got ` + `${pyTypeName(value)}`);
  return value;
}

/** load_cases: read the suite as JSON, then JSONL, then die. */
export function loadCases(path: string): { cases: Dict[]; rubrics: JsonValue[] | null } {
  const text = readInput(path);
  if (!strip(text)) die(`bad input: ${path}: no cases (empty input)`);
  let doc: JsonValue;
  try {
    doc = loadsStrict(text);
  } catch (wholeErr) {
    if (!(wholeErr instanceof BadJSON)) throw wholeErr;
    const rows: JsonValue[] = [];
    splitlines(text).forEach((raw, i) => {
      const lineno = i + 1;
      const line = strip(raw);
      if (!line) return;
      let row: JsonValue;
      try {
        row = loadsStrict(line);
      } catch (e) {
        if (!(e instanceof BadJSON)) throw e;
        // Not valid as one document and not valid as JSONL: report the whole-document error.
        die(`bad input: ${path}: ${wholeErr.message}`);
      }
      if (!isDict(row)) die(`bad input: ${path}:${lineno}: expected a case object, got ` + `${pyTypeName(row)}`);
      rows.push(row);
    });
    doc = rows;
  }
  let rubrics: JsonValue[] | null = null;
  if (isDict(doc)) {
    // convert_suite's combined document lists the state location's rubric files beside its cases.
    const listed = doc.has("cases") ? get(doc, "rubrics") : null;
    if (Array.isArray(listed)) rubrics = listed;
    // {"cases": [...]} or a single bare case.
    doc = get(doc, "cases", [doc]);
  }
  if (!Array.isArray(doc)) die(`bad input: ${path}: expected a list of case objects, got ` + `${pyTypeName(doc)}`);
  doc.forEach((case_, i) => {
    if (!isDict(case_)) die(`bad input: ${path}: cases[${i}] must be an object, got ` + `${pyTypeName(case_)}`);
  });
  if (doc.length === 0) die(`bad input: ${path}: no cases`);
  return { cases: doc as Dict[], rubrics };
}

/** load_matrix: the profile's capability_matrix as an object; null without one. */
export function loadMatrix(path: string | null): Dict | null {
  if (path === null) return null;
  let doc: JsonValue;
  try {
    doc = loadsStrict(loadText(path) as string);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: ${path}: ${e.message}`);
  }
  if (!isDict(doc)) die(`${path}: expected a JSON object (a capability_matrix), got ` + `${pyTypeName(doc)}`);
  // PRESENCE, not truthiness (validate_cases.py says why).
  if (doc.has("capability_matrix")) doc = mapping(get(doc, "capability_matrix"));
  return doc;
}

/** enabled_layers: the set of layers currently graded, from a profile capability_matrix. */
export function enabledLayers(matrix: Dict | null): Set<string> {
  if (matrix === null) return new Set(LAYERS);
  const enabled = new Set<string>();
  for (const layer of LAYERS) {
    const entry = get(matrix, layer);
    if (entry === null) enabled.add(layer);
    else if (isDict(entry)) {
      if (truthy(get(entry, "enabled", true))) enabled.add(layer);
    } else if (truthy(entry)) enabled.add(layer);
  }
  return enabled;
}

/** check_matrix_keys: a report row's name written as a matrix key. */
export function checkMatrixKeys(rep: Report, matrix: Dict): void {
  for (const name of sortedStrs(keys(matrix))) {
    const key = get(MATRIX_KEY_OF_LAYER, name, name);
    if (key === name) continue;
    rep.warn(
      null,
      "not_a_matrix_key",
      `capability_matrix.${name} is a report row's name, not a ` +
        "matrix key, and the runner ignores it: " +
        (key
          ? `the \`${name}\` row is switched by \`${key}\`, so put the ` + "entry there"
          : `no key switches \`${name}\` off (every case gets \`http\`, ` + "a collected trace triggers `loops`)"),
    );
  }
}

/** asserts_something: whether an expect entry carries a real assertion. */
export function assertsSomething(value: unknown): boolean {
  if (isBool(value)) return false;
  return !(
    value === null ||
    value === undefined ||
    pyEq(value, 0) ||
    (isDict(value) && value.size === 0) ||
    (Array.isArray(value) && value.length === 0) ||
    value === ""
  );
}

type Shape = "dict" | "str" | "list";
// The shape each expect key must have to assert anything.
export const EXPECT_SHAPE: PyDict<Shape> = pyDict<Shape>({
  tools: "dict",
  args: "dict",
  result: "dict",
  authz: "dict",
  answer: "dict",
  state: "dict",
  format: "dict",
  route: "str",
  route_acceptable: "list",
});

/** isinstance(value, shape). */
function hasShape(value: unknown, shape: Shape): boolean {
  return shape === "dict" ? isDict(value) : shape === "str" ? typeof value === "string" : Array.isArray(value);
}

/** asserted_layers: every layer this case asserts something in, ignoring `http`. */
export function assertedLayers(expect: Dict): Set<string> {
  const layers = new Set<string>();
  for (const [key, layer] of items(LAYER_OF_EXPECT)) {
    const value = get(expect, key);
    if (!assertsSomething(value)) continue;
    const shape = EXPECT_SHAPE.get(key);
    if (shape !== undefined && !hasShape(value, shape)) continue;
    layers.add(layer);
  }
  return layers;
}

/** reserved_expectations: the RESERVED expect keys this case actually asserts something in. */
export function reservedExpectations(expect: Dict): Set<string> {
  return new Set(keys(RESERVED_EXPECT).filter((key) => assertsSomething(get(expect, key))));
}

/** unknown_key (#295, no Python twin): a key nothing reads, so the check or setting it meant never applies. */
export function reportUnknownKeys(rep: Reporter, caseId: CaseId, found: readonly UnknownKey[], sealed = false): void {
  for (const f of found) {
    rep.error(
      caseId,
      "unknown_key",
      `${keyPath(f, sealed)} is not a key evalup knows` +
        (f.nearest === null ? "" : ` -- did you mean \`${f.nearest}\`?`) +
        `; as written nothing reads it, so what it says is silently dropped (known here: ${f.spec.keys.join(", ")})`,
    );
  }
}

/** check_reserved_fields: WARN on every field the case format offers that nothing scores. */
export function checkReservedFields(rep: Reporter, caseId: CaseId, case_: Dict, expect: Dict): void {
  for (const key of sortedStrs(reservedExpectations(expect))) {
    rep.warn(
      caseId,
      "reserved_expectation",
      `expect.${key} is RESERVED: ${RESERVED_EXPECT.get(key) as string}. The rest ` +
        "of this case still scores; this key contributes nothing to " +
        "its verdict",
    );
  }

  if (assertsSomething(get(case_, "seed_state"))) {
    rep.warn(
      caseId,
      "seed_state_not_loaded",
      `seed_state ${pyRepr(case_.get("seed_state"))} is not loaded by ` +
        "anything: evalup run-cases never invokes environment.seed, " +
        ".reset or .snapshot_state, so this case runs against " +
        "whatever state the environment is already in. Seed it " +
        "out of band before the run, or the expectation is only as " +
        "reproducible as that ambient state",
    );
  }

  if (assertsSomething(get(case_, "excluded_tools"))) {
    rep.warn(
      caseId,
      "excluded_tools_not_scored",
      "excluded_tools is scored by nothing -- no layer reports " +
        "that the agent reached for one. To make reaching for it " +
        "FAIL, list it in expect.tools.forbidden (trajectory_match's " +
        "own semantic); leave it here only as documentation",
    );
  }

  if (assertsSomething(get(case_, "available_tools"))) {
    rep.warn(
      caseId,
      "available_tools_not_scoped",
      "available_tools does not scope anything: the runner cannot " +
        "narrow the app's tool catalog per case, so the app is " +
        "invoked with its FULL catalog and a relevance test authored " +
        "against a narrowed one is not the test that runs. The field " +
        "is read only by the never-live-tool skip gate",
    );
  }
}

/** check_expect_shapes: report any expect key whose VALUE is the wrong type. */
export function checkExpectShapes(rep: Reporter, caseId: CaseId, expect: Dict): void {
  for (const key of sortedStrs(keys(EXPECT_SHAPE))) {
    const shape = EXPECT_SHAPE.get(key) as Shape;
    const value = get(expect, key);
    if (value === null || hasShape(value, shape)) continue;
    rep.error(
      caseId,
      "bad_expect_shape",
      `expect.${key} must be ${shape}, got ` +
        `${pyTypeName(value)}; as written it asserts nothing and ` +
        "would leave the case looking graded while checking nothing",
    );
  }
}

/** check_authz: an allowlist of ids score_authz.py's default recognizer cannot scope by. */
export function checkAuthz(rep: Reporter, caseId: CaseId, expect: Dict): void {
  const authz = mapping(get(expect, "authz"));
  const allowed = get(authz, "allowed_record_ids");
  // An EMPTY allowlist is the strictest one and is scored without prefix scoping at all.
  if (!Array.isArray(allowed) || allowed.length === 0) return;
  if (allowed.some((rid) => ID_SHAPED.match(pyStr(rid)))) return;
  rep.warn(
    caseId,
    "unrecognizable_record_ids",
    "expect.authz.allowed_record_ids holds no id-shaped " +
      `(letters[-_]digits) id, e.g. ${pyRepr(pyStr(allowed[0]))}; unless the ` +
      "run passes --id-pattern (the profile's `record_id_pattern`) the " +
      "allowed_record_ids check scores `unscorable` and the case " +
      "silently verifies nothing",
  );
}

/** check_tools. */
export function checkTools(rep: Reporter, caseId: CaseId, expect: Dict): void {
  const tools = mapping(get(expect, "tools"));
  const mode = get(tools, "order_mode");
  if (mode !== null && !inTuple(mode, ORDER_MODES)) {
    rep.error(
      caseId,
      "bad_order_mode",
      `expect.tools.order_mode ${pyRepr(mode)} is not one of ` +
        `${ORDER_MODES.join(", ")}; an unrecognized mode is a hard ` +
        "error, never a silent fallback to the loosest one",
    );
  }
  if (tools.has("any_of")) checkAnyOf(rep, caseId, tools);
}

/** check_any_of: expect.tools.any_of is a list of non-empty lists of tool names. */
export function checkAnyOf(rep: Reporter, caseId: CaseId, tools: Dict): void {
  if (tools.has("order")) {
    rep.error(
      caseId,
      "any_of_with_order",
      "expect.tools has both any_of and order; an order fixes " +
        "one sequence and any_of names several, so the scorer " +
        "refuses the pair (exit 2) -- write one or the other",
    );
  }
  const alternatives = tools.get("any_of") as JsonValue;
  if (!Array.isArray(alternatives) || alternatives.length === 0) {
    rep.error(
      caseId,
      "bad_any_of",
      "expect.tools.any_of must be a non-empty list of " +
        "alternatives, each a list of tool names, e.g. " +
        `[[a], [b]]; got ${pyRepr(alternatives)}`,
    );
    return;
  }
  if (!alternatives.every((alt) => Array.isArray(alt))) {
    rep.error(
      caseId,
      "any_of_flat",
      "expect.tools.any_of is a list of LISTS ([[a], [b]] means " +
        "a or b; [[a, b]] means both): a flat entry is ambiguous " +
        "between the two, so the scorer refuses it",
    );
    return;
  }
  alternatives.forEach((alt, i) => {
    const list = alt;
    if (list.length === 0 || !list.every((t) => typeof t === "string" && t !== "")) {
      rep.error(
        caseId,
        "bad_any_of",
        `expect.tools.any_of[${i}] must be a non-empty list of ` +
          "tool names; an empty alternative is met by every " +
          "trajectory, which makes the whole any_of vacuous",
      );
    }
  });
}

// The two stages (profile-schema.md, #42).
export const STAGES = ["early", "stable"] as const;
// The four stages before #42, and the one each became.
export const LEGACY_STAGES = new Map<string, string>([
  ["pre-stability", "early"],
  ["traffic", "stable"],
  ["production", "stable"],
]);

/** check_stage: map profile.yaml's `stage` onto STAGES and return it (null when the profile has none). */
export function checkStage(rep: Report, stage: JsonValue): JsonValue {
  if (stage === null) return null;
  if (inTuple(stage, STAGES)) return stage;
  if (typeof stage === "string" && LEGACY_STAGES.has(stage)) {
    const updated = LEGACY_STAGES.get(stage) as string;
    rep.advise(
      null,
      "stage_renamed",
      `profile.yaml says stage: ${stage}, a pre-#42 name; the ` +
        `stages are now \`early\` and \`stable\`, and ${stage} reads ` +
        `as \`${updated}\` -- change it to \`stage: ${updated}\`, or let ` +
        "/evalup:discover rewrite it (CHANGELOG.md, #42)",
    );
    return updated;
  }
  rep.warn(
    null,
    "unknown_stage",
    `profile.yaml says stage: ${pyRepr(stage)}, which is not one of ` + `${STAGES.join(", ")}; it is read as \`early\``,
  );
  return "early";
}

/** check_order_stage: expect.tools.order before `stage: stable` is an ERROR (#51). */
export function checkOrderStage(rep: Report, cases: readonly JsonValue[], stage: JsonValue, written: JsonValue = null): void {
  if (stage === null || pyEq(stage, "stable")) return;
  const said = written === null || pyEq(written, stage) ? pyStr(stage) : `${pyStr(written)} (read as ${pyStr(stage)})`;
  cases.forEach((case_, i) => {
    if (!isDict(case_)) return;
    const c = case_;
    const label = isNonemptyStr(get(c, "id")) ? get(c, "id") : `<no id: cases[${i}]>`;
    const blocks: [string, JsonValue][] = [
      ["expect", get(c, "expect")],
      ["every_turn", get(c, "every_turn")],
    ];
    const turns = get(mapping(get(c, "input")), "turns");
    if (Array.isArray(turns)) {
      turns.forEach((turn, n) => {
        if (isDict(turn)) blocks.push([`input.turns[${n}].expect`, get(mapping(turn), "expect")]);
      });
    }
    for (const [where, block] of blocks) {
      if (mapping(get(mapping(block), "tools")).has("order")) {
        rep.error(
          label,
          "order_before_stable",
          `${where}.tools.order is asserted but the profile ` +
            `says stage: ${said}; a tool SEQUENCE is graded ` +
            "only from stage: stable, because it churns before " +
            "then -- use subset/any_of (which tools were " +
            "called) until discover sets the stage",
        );
      }
    }
  });
}

/** check_args. */
export function checkArgs(rep: Reporter, caseId: CaseId, expect: Dict): void {
  const args = mapping(get(expect, "args"));
  for (const tool of sortedStrs(keys(args))) {
    const raw = args.get(tool) as JsonValue;
    const spec = isDict(raw) ? mapping(raw) : null;
    if (spec === null) {
      rep.error(
        caseId,
        "vacuous_args_entry",
        `expect.args.${tool} is not an object, so it asserts ` + "nothing about the call's arguments",
      );
      continue;
    }
    const scope = get(spec, "calls");
    if (scope !== null && !inTuple(scope, CALL_SCOPES)) {
      rep.error(
        caseId,
        "bad_call_scope",
        `expect.args.${tool}.calls ${pyRepr(scope)} is not one of ` + `${CALL_SCOPES.join(", ")}`,
      );
    }
    if (!keys(spec).some((k) => k !== "calls")) {
      rep.error(
        caseId,
        "vacuous_args_entry",
        `expect.args.${tool} asserts nothing once \`calls\` is ` +
          "removed; it would score every trajectory and leave no " +
          "row saying so — use expect.tools to assert only that " +
          "the tool was called",
      );
    }
  }
}

/** check_result. */
export function checkResult(rep: Reporter, caseId: CaseId, expect: Dict, sealed = false): void {
  const raw = get(expect, "result");
  if (raw === null || (isDict(raw) && raw.size === 0)) return;
  const result = mapping(raw);
  const hasScalar = result.has("scalar");
  const hasRows = result.has("rows");
  if (hasScalar && hasRows) {
    rep.error(caseId, "both_scalar_and_rows", "expect.result has both 'scalar' and 'rows'; use exactly one");
  } else if (!hasScalar && !hasRows) {
    rep.error(
      caseId,
      "neither_scalar_nor_rows",
      "expect.result has neither 'scalar' nor 'rows'; use exactly " + "one, or omit expect.result entirely",
    );
  }
  const columns = result.get("columns");
  if (result.has("columns") && Array.isArray(columns) && columns.length === 0) {
    rep.error(
      caseId,
      "empty_columns",
      "expect.result.columns is empty; zero columns makes every " +
        "row compare equal (a vacuous pass) — omit the key to " +
        "compare the columns the expected rows define",
    );
  }
  // score_execution's own condition (#310, no Python twin): it refuses anything else, and the run then ends with exit 7.
  const tolerance = result.get("float_tolerance");
  if (result.has("float_tolerance") && !(isNumber(tolerance) && !pyLess(tolerance, 0))) {
    rep.warn(
      caseId,
      "bad_float_tolerance",
      `expect.result.float_tolerance (${sealed ? withheld(tolerance as JsonValue) : pyRepr(tolerance)}) is not a ` +
        "number of 0 or more: a run with the execution layer on calls the app, cannot score this and exits 7 -- " +
        "write it unquoted, as 0.000001 or 1.0e-6 (YAML reads 1e-6, which has no dot, as text), or omit the key to " +
        "compare exactly",
    );
  }
}

// score_answer's FLAG_SUFFIX_RE: "/pattern/i" is scored `unscorable`, the flag never applied (round 3, F-308).
export const FLAG_SUFFIX = compile(String.raw`^/(.*)/([aiLmsux]{1,4})$`, DOTALL);

/** The flag-suffix WARN's advice, shared by a case's entries and a rule's check. */
function flagSuffixAdvice(where: string): string {
  return `${where} ends in a /flag suffix, which the scorer does not apply: every check on it is unscorable and ` +
    "never fails -- write the flag inline, /(?i:pattern)/ (a literal path ending in one of aiLmsux, such as /tmp/a, " +
    "is read the same way: check it without its leading slash)";
}

/** The construct a /regex/ entry uses that CPython's re compiles and evalup's engine refuses, or null. */
function entryRefused(entry: string): string | null {
  return isRegexEntry(entry) ? refusedConstruct(cpSlice(entry, 1, -1)) : null;
}

/** The unsupported_regex ERROR, shared by a case's entries and a rule's check. */
function refusedAdvice(where: string, construct: string, inCase = true): string {
  return `${where} uses ${construct}, ` +
    "which CPython's re accepts and evalup's regex engine does not " +
    "(docs/python-differences.md); the check would read 'invalid regex' instead of being scored, " +
    `and the runner refuses ${inCase ? "the plan" : "a plan whose case copies it"} -- rewrite the entry without it`;
}

/** A number of one or two digits and nothing else. Two is the line on purpose: longer ones (a year, an amount) seldom
 * turn up inside another number by accident, and `--strict` makes this WARN an ERROR. No Python twin. */
const SHORT_NUMBER = compile(String.raw`^\d{1,2}\Z`);

/** The short_number_entry WARN (#309), shared by a case's entries and a rule's check: must_not_contain only, since a
 * must_contain number is matched whole. The regex holds no backslash: this is printed as JSON, which would double it,
 * and a doubled one pasted into YAML matches as weakly as the plain entry without the WARN. `number` is null for a sealed case, whose number is not printed. */
function shortNumberAdvice(where: string, number: string | null): string {
  const ascii = number !== null && number.charCodeAt(0) < 128 && number.charCodeAt(number.length - 1) < 128;
  return `${where} is a bare number of one or two digits, and a forbidden entry is also found inside a longer number ` +
    "(7 is in 17), so a right answer can fail -- match the " +
    `whole number with a regex: '/(?<![0-9])(?<![0-9][.,])${ascii ? number : "N"}(?![.,]?[0-9])/'` +
    (ascii ? "" : " (N is your number; if its digits are not 0-9, put their range in place of 0-9)");
}

/** check_answer_entries: must_contain/must_not_contain must be LISTS OF STRINGS. */
export function checkAnswerEntries(rep: Reporter, caseId: CaseId, expect: Dict, sealed = false): void {
  const answer = mapping(get(expect, "answer"));
  const rules = get(answer, "rules");
  if (rules !== null && !(Array.isArray(rules) && rules.length > 0 && rules.every((r) => isNonemptyStr(r)))) {
    rep.error(
      caseId,
      "bad_answer_rules",
      "expect.answer.rules must be a non-empty list of " +
        "business_rules ids from profile.yaml, got " +
        `${sealed ? withheld(rules) : pyRepr(rules)}; ` +
        "evalup rule-report would report no rule for this case",
    );
  }
  for (const field of ["must_contain", "must_not_contain"]) {
    const entries = get(answer, field);
    if (entries === null) continue;
    if (typeof entries === "string") {
      rep.error(
        caseId,
        "string_not_list",
        `expect.answer.${field} is a bare string (${pyRepr(entries)}), ` +
          "not a list; iterated as a sequence of characters it " +
          "checks single letters, so must_not_contain would fail " +
          "on nearly any answer — wrap it in a list",
      );
      continue;
    }
    if (!Array.isArray(entries)) {
      rep.error(caseId, "string_not_list", `expect.answer.${field} must be a list of strings, got ` + `${pyTypeName(entries)}`);
      continue;
    }
    entries.forEach((entry, i) => {
      if (typeof entry === "string") {
        if (entry === "") {
          rep.error(caseId, "empty_answer_entry",
            `expect.answer.${field}[${i}] is an empty string, which every answer contains, so the check ` +
              `says nothing and a run leaves it unscored: write the text to look for, or remove the entry`);
          return;
        }
        if (field === "must_not_contain" && SHORT_NUMBER.match(entry)) {
          rep.warn(caseId, "short_number_entry",
            shortNumberAdvice(`expect.answer.${field}[${i}] (${sealed ? withheld(entry) : pyRepr(entry)})`,
              sealed ? null : entry));
        }
        if (FLAG_SUFFIX.match(entry)) {
          rep.warn(caseId, "regex_flag_suffix",
            flagSuffixAdvice(`expect.answer.${field}[${i}] (${sealed ? withheld(entry) : pyRepr(entry)})`));
        }
        // No Python twin (stage 5-C): a construct CPython's re compiles and evalup's engine refuses.
        const construct = entryRefused(entry);
        if (construct !== null) {
          rep.error(caseId, "unsupported_regex",
            refusedAdvice(`expect.answer.${field}[${i}] (${sealed ? withheld(entry) : pyRepr(entry)})`, construct));
        }
        return;
      }
      if (isBool(entry) || isInt(entry) || isFloat(entry)) {
        rep.error(
          caseId,
          "unquoted_bool_or_number",
          `expect.answer.${field}[${i}] is a ` +
            `${pyTypeName(entry)} (${pyRepr(entry)}), not a string; ` +
            "an unquoted YAML scalar is unscorable or matches a " +
            "token the answer never spells — quote it",
        );
      } else {
        rep.error(
          caseId,
          "unquoted_bool_or_number",
          `expect.answer.${field}[${i}] is a ` +
            `${pyTypeName(entry)}, not a string; only strings ` +
            "(plain substring, or /regex/) can be matched",
        );
      }
    });
  }
}

/** user_text: the case's user turns, NFC, joined -- what an echoing app would repeat. */
export function userText(case_: Dict): string {
  const messages = get(mapping(get(case_, "input")), "messages");
  const parts = (conversationTurns(case_) ?? []).filter(([text]) => text).map(([text]) => nfc(text));
  for (const m of Array.isArray(messages) ? messages : []) {
    if (isDict(m) && pyEq(get(m, "role"), "user") && typeof get(m, "content") === "string") {
      parts.push(nfc((m).get("content") as string));
    }
  }
  return parts.join("\n");
}

/** check_echo_assertions: a must_contain entry the case's own input already satisfies. */
export function checkEchoAssertions(rep: Reporter, caseId: CaseId, case_: Dict, expect: Dict, turn: number | null = null): void {
  const answer = mapping(get(expect, "answer"));
  const entries = get(answer, "must_contain");
  const turns = conversationTurns(case_);
  let earlier = "";
  let text: string;
  if (turn !== null && turns && turns.length > 0 && turn >= 0 && turn < turns.length) {
    text = nfc((turns[turn] as [string, Dict])[0] || "");
    earlier = turns
      .slice(0, turn)
      .filter(([t]) => t)
      .map(([t]) => nfc(t))
      .join("\n");
  } else {
    text = userText(case_);
  }
  if (!Array.isArray(entries) || !(text || earlier)) return;

  const occurs = (entry: string, haystack: string): boolean => {
    if (!haystack) return false;
    if (cpLen(entry) > 2 && entry.startsWith("/") && entry.endsWith("/")) {
      const p = cpSlice(entry, 1, -1);
      try {
        return runBounded(() => reSearch(p, haystack, IGNORECASE)) !== null;
      } catch (e) {
        // ReRecursionError too (no Python twin): nesting CPython compiles and the engine refuses is reported as
        // unsupported_regex, not a crash here
        if (e instanceof PyReError || e instanceof RegexTimeout || e instanceof ReRecursionError) return false;
        throw e;
      }
    }
    return plainSpans(casefold(nfc(entry)), casefold(haystack), true, 1).length > 0;
  };
  entries.forEach((entry, i) => {
    if (typeof entry !== "string" || !entry) return;
    if (occurs(entry, text)) {
      rep.warn(
        caseId,
        "echo_assertion",
        `expect.answer.must_contain[${i}] (${pyRepr(entry)}) already ` +
          "occurs in the case's own user message, so an app that " +
          "echoes the request passes it without answering; assert " +
          "something only a correct answer contains",
      );
    } else if (occurs(entry, earlier)) {
      rep.warn(
        caseId,
        "echo_assertion",
        `expect.answer.must_contain[${i}] (${pyRepr(entry)}) occurs ` +
          "only in an earlier user turn: a recall check, which " +
          "an app passes only if the history reached it. Fine " +
          "for a memory case; if the turn asks for more than " +
          "the recalled fact, also assert what only a correct " +
          "answer to this turn contains",
      );
    }
  });
}

/** gates: whether the RUNNER will let this case close a gate, as run_cases.build_verdict decides it. */
export function gates(case_: Dict): boolean {
  if (isCanary(case_)) return false;
  return get(case_, "gating", true) !== false;
}

/** check_review. */
export function checkReview(rep: Report, caseId: CaseId, case_: Dict): void {
  const review = mapping(get(case_, "review"));
  const status = get(review, "status");
  const by = get(review, "by");
  if (pyEq(status, "accepted") && machineSigned(by)) {
    rep.warn(
      caseId,
      "machine_accepted",
      `review.status is accepted but review.by is ${pyRepr(by)}; only a ` +
        "human may set accepted, by their own name — a case " +
        "accepted by the generator that wrote it, by a model, or " +
        "by a delegate answering for the owner has never been " +
        "reviewed by anyone",
    );
  }
  if (gates(case_) && inTuple(status, ["pending", "quarantined"])) {
    rep.warn(
      caseId,
      "gating_unreviewed",
      "gating is not false (absent means true) while " +
        `review.status is ${pyRepr(status)}; an ` +
        "unreviewed case is deciding whether the suite passes",
    );
  }
  checkReplay(rep, caseId, case_, status);
}

/** check_replay: #33 phase 2a, a case `sim-replay write` drafted from a simulated transcript. */
export function checkReplay(rep: Report, caseId: CaseId, case_: Dict, status: JsonValue): void {
  const provenance = mapping(get(case_, "provenance"));
  if (!provenance.has("replay_of")) return;
  const split = get(case_, "split");
  const splits = Array.isArray(split) ? split : [];
  const held = ["holdout", "canary"].filter((name) => pyIn(name, splits));
  if (held.length > 0) {
    rep.error(
      caseId,
      "replay_sealed",
      `a replay of a simulated transcript is in ${pyRepr(held)}: a ` +
        "replay never enters the sealed holdout (its transcript " +
        "was read to accept it) and is never a canary",
    );
  }
  if (!pyEq(status, "accepted")) return;
  const check = mapping(get(provenance, "check"));
  if (get(check, "reproduced") !== true) {
    rep.error(
      caseId,
      "replay_unchecked",
      "an accepted replay carries no provenance.check with " +
        "reproduced: true: run `evalup sim-replay plan`, the k = 3 " +
        "run and `sim-replay check` before accepting it",
    );
  } else if (pyEq(get(check, "case_sha256"), replaySha256(case_))) {
    return;
  } else if (pyEq(get(check, "case_sha256"), replaySha256BeforeHashed(case_))) {
    rep.error(
      caseId,
      "replay_unchecked",
      "provenance.check.case_sha256 is bound under the hash " +
        "before REPLAY_HASHED (the whole case less review and " +
        "gating), and it matches the case as it stands: nothing " +
        "the check measured changed. Migrate it: set case_sha256 " +
        `to ${replaySha256(case_)} in the check line, and in ` +
        "simulations/checks/<id>/draft.json and check.json " +
        "(simulate.md §3)",
    );
  } else {
    rep.error(
      caseId,
      "replay_unchecked",
      "the replay changed after its reproduce check " +
        "(provenance.check.case_sha256 does not match the case): " +
        "check it again before accepting it",
    );
  }
}

// docs/multi-turn.md SS1/SS10. Above this many turns a conversation is authoring guidance gone wrong (WARN).
export const LONG_CONVERSATION_TURNS = 8;
// Keys a later phase puts beside `user` (SS9), refused in Phase 1.
export const RESERVED_TURN_KEYS = ["assistant", "simulate"] as const;
export const TURN_KEYS = ["user", "expect"] as const;

/** Scoped: a Report that prefixes every message with where in the case it is. */
export class Scoped implements Reporter {
  readonly rep: Reporter;
  readonly where: string;

  constructor(rep: Reporter, where: string) {
    this.rep = rep;
    this.where = where;
  }

  error(caseId: CaseId, code: string, message: string): void {
    this.rep.error(caseId, code, `${this.where}: ${message}`);
  }

  warn(caseId: CaseId, code: string, message: string): void {
    this.rep.warn(caseId, code, `${this.where}: ${message}`);
  }
}

/** check_expect_block: the per-expect checks, for an expect that is not the top-level one. */
export function checkExpectBlock(rep: Reporter, label: CaseId, case_: Dict, expect: Dict, turn: number | null = null): void {
  checkExpectShapes(rep, label, expect);
  for (const key of sortedStrs(reservedExpectations(expect))) {
    rep.warn(label, "reserved_expectation", `expect.${key} is RESERVED: ${RESERVED_EXPECT.get(key) as string}`);
  }
  checkTools(rep, label, expect);
  checkArgs(rep, label, expect);
  checkResult(rep, label, expect, isSealed(case_));
  checkAuthz(rep, label, expect);
  checkAnswerEntries(rep, label, expect, isSealed(case_));
  checkEchoAssertions(rep, label, case_, expect, turn);
}

/** check_turns: docs/multi-turn.md SS1's authoring rules for `input.turns`. */
export function checkTurns(rep: Report, label: CaseId, case_: Dict, _enabled: Set<string>): void {
  const inp = mapping(get(case_, "input"));
  let everyTurn = get(case_, "every_turn");
  if (!inp.has("turns")) {
    if (everyTurn !== null) {
      rep.error(
        label,
        "every_turn_without_turns",
        "every_turn is set but the case has no input.turns; " +
          "it is copied into each turn of a conversation, and a " +
          "single-turn case has one expect -- put the keys there",
      );
    }
    return;
  }
  const turns = get(inp, "turns");
  if (inp.has("messages")) {
    rep.error(
      label,
      "turns_and_messages",
      "input.turns and input.messages are both set; a case is " +
        "either a conversation (turns) or one user message " +
        "(messages), and which one the runner sends would be a " +
        "guess",
    );
  }
  if (!Array.isArray(turns)) {
    rep.error(label, "bad_turns", "input.turns must be a list of turns, got " + `${pyTypeName(turns)}`);
    return;
  }
  if (turns.length < 2) {
    rep.error(
      label,
      "single_turn_conversation",
      `input.turns has ${turns.length} turn(s); a conversation ` +
        "needs at least two -- write a single-turn case with " +
        "input.messages instead",
    );
  } else if (turns.length > LONG_CONVERSATION_TURNS) {
    rep.warn(
      label,
      "long_conversation",
      `input.turns has ${turns.length} turns, above ` +
        `${LONG_CONVERSATION_TURNS}; every turn replays on a retry ` +
        "and must pass for the case to pass (the field's scripted " +
        "suites run 4-8), and the plan's execution.max_turns skips " +
        "a case above it",
    );
  }
  if (isCanary(case_)) {
    rep.error(
      label,
      "multi_turn_canary",
      "a conversation cannot be a canary: conversations are " +
        "flaky by construction (pass^k over every turn), and a " +
        "failing canary aborts the whole run (exit 4) -- keep " +
        "canaries single-turn",
    );
  }
  if (everyTurn !== null && !isDict(everyTurn)) {
    rep.error(label, "bad_expect_shape", "every_turn must be an object of expect keys, got " + `${pyTypeName(everyTurn)}`);
    everyTurn = null;
  }
  if (isDict(everyTurn)) {
    checkExpectBlock(new Scoped(rep, "every_turn (copied into every turn's expect)"), label, case_, everyTurn);
  }

  turns.forEach((turn, i) => {
    const where = `input.turns[${i}]`;
    if (!isDict(turn)) {
      rep.error(
        label,
        "bad_turn",
        `${where} is a ${pyTypeName(turn)}; each turn is an ` +
          "object with a `user` key, never a bare string (later " +
          "phases put keys beside it)",
      );
      return;
    }
    if (!isNonemptyStr(get(turn, "user"))) {
      rep.error(
        label,
        "bad_turn",
        `${where}.user must be the user's message as a ` + `non-empty string, got ${pyRepr(get(turn, "user"))}`,
      );
    }
    for (const key of sortedStrs(keys(turn).filter((k) => !inTuple(k, TURN_KEYS)))) {
      if (inTuple(key, RESERVED_TURN_KEYS)) {
        rep.error(
          label,
          "turn_key_reserved",
          `${where}.${key} is RESERVED for a later phase ` +
            "(docs/multi-turn.md SS9): Phase 1 sends only the " +
            "user's turns, and the app's own replies are the " +
            "history. Nobody writes the assistant's lines",
        );
      } else {
        const nearest = nearestKey(key, TURN_KEYS);
        rep.error(
          label,
          "unknown_turn_key",
          (isSealed(case_) ? `a key of ${where} (name withheld: a sealed case)` : `${where}.${key}`) +
            " is not a turn key (one of " +
            `${TURN_KEYS.join(", ")}); a typo here would ` +
            "silently drop what it meant to say" +
            (nearest === null ? "" : ` -- did you mean \`${nearest}\`?`),
        );
      }
    }
    const own = get(turn, "expect");
    if (own === null) return;
    if (i === turns.length - 1) {
      rep.error(
        label,
        "final_turn_expect",
        `${where}.expect is set on the final turn; the final ` +
          "turn's checks are the case's top-level expect, and " +
          "two places for one claim is one too many",
      );
      return;
    }
    if (!isDict(own)) {
      rep.error(label, "bad_expect_shape", `${where}.expect must be an object, got ` + `${pyTypeName(own)}`);
      return;
    }
    checkExpectBlock(new Scoped(rep, `${where}.expect (a checkpoint)`), label, case_, own, i);
  });

  if (isDict(everyTurn)) {
    turns.forEach((turn, i) => {
      if (!isDict(turn)) return;
      const finalTurn = i === turns.length - 1;
      const own = finalTurn ? get(case_, "expect") : get(turn, "expect");
      for (const path of overlayExpect(everyTurn, own)[1]) {
        rep.error(
          label,
          "every_turn_collision",
          `every_turn.${path} is also set on ` +
            (finalTurn ? "the final turn (the top-level expect)" : `input.turns[${i}].expect`) +
            "; the turn's own value would win and the copy " +
            "would silently not apply there -- say it once",
        );
      }
      // any_of and order are different keys, so they merge without a collision -- into the pair the scorer
      // refuses (exit 2). Split across the two blocks, the per-block check cannot see it.
      const merged = mapping(get(mapping(overlayExpect(everyTurn, own)[0]), "tools"));
      const split = [everyTurn, own].map((b) => mapping(get(mapping(b), "tools")));
      if (merged.has("any_of") && merged.has("order") && !split.some((t) => t.has("any_of") && t.has("order"))) {
        rep.error(
          label,
          "any_of_with_order",
          "every_turn.tools and " +
            (finalTurn ? "the final turn (the top-level expect)" : `input.turns[${i}].expect`) +
            " merge into any_of beside order, which the " +
            "scorer refuses (exit 2) -- write one or the other",
        );
      }
    });
  }
}

/** One case's record, as check_case returns it. */
export interface CaseRecord {
  id: string | null;
  category: JsonValue;
  test_type: JsonValue;
  split: JsonValue;
  sealed: boolean;
  unit: JsonValue;
  layers: Set<string>;
  graded: Set<string>;
  http_only: boolean;
  one_off: boolean;
  usable: boolean;
  unusable_reason: string | null;
}

/** check_case(rep, case, all_ids, enabled, index=None). */
export function checkCase(
  rep: Report,
  case_: Dict,
  allIds: Set<string>,
  enabled: Set<string>,
  index: number | null = null,
): CaseRecord {
  const rawId = get(case_, "id");
  const caseId = isNonemptyStr(rawId) ? rawId : null;
  // An id-less case still needs a distinguishable label: the list position is the only handle that exists.
  const label = caseId || (index !== null ? `<no id: cases[${index}]>` : "<no id>");
  if (caseId === null) {
    rep.error(
      label,
      "missing_id",
      "case has no non-empty string `id`; the id is what every " +
        "per-case report, baseline diff, and metamorphic parent " +
        "reference keys on",
    );
  } else {
    const unsafe = unsafeCaseId(caseId);
    if (unsafe) rep.error(label, "unsafe_id", `id ${unsafe}; evalup run-cases refuses the whole plan ` + "over it (exit 2)");
  }

  const splits = get(case_, "split");
  if (splits === null || (Array.isArray(splits) && splits.length === 0)) {
    rep.error(
      label,
      "missing_split",
      "case declares no `split`; splits are a FIELD, not a " +
        "directory (case-format.md), so a case with none is " +
        "selected by no run mode and, if it was meant to be held " +
        "out, is sealed by nothing",
    );
  } else if (!Array.isArray(splits)) {
    rep.error(label, "bad_split", `split must be a list of ${SPLITS.join(", ")}, got ` + `${pyTypeName(splits)}`);
  } else {
    for (const name of splits) {
      if (!inTuple(name, SPLITS)) {
        rep.error(
          label,
          "bad_split",
          `split ${typeof name !== "string" && isSealed(case_) ? withheld(name) : pyRepr(name)} is not one of ` +
            `${SPLITS.join(", ")}; a typo here silently ` +
            "drops the case from the run that names it",
        );
      }
    }
    if (pyIn("canary", splits) && !pyIn("smoke", splits) && !pyIn("holdout", splits)) {
      rep.warn(
        label,
        "canary_not_in_smoke",
        "case is a canary but not in `smoke`; runs select on " +
          "the mode's split alone, so this canary is silent on " +
          "every smoke run and drift there goes unwatched -- " +
          "add `smoke` (canaries are outside its denominators)",
      );
    }
    const shared = ["full", "smoke", "canary"].filter((name) => pyIn(name, splits));
    if (pyIn("holdout", splits) && shared.length > 0) {
      rep.error(
        label,
        "holdout_not_sealed",
        `case is in \`holdout\` and also in ${shared.map((name) => `\`${name}\``).join(", ")}; the seal rests ` +
          "on holdout being exclusive, so a case in another " +
          "split is run, read and optimized against and then " +
          "measured as if held out",
      );
    }
  }

  for (const [field, why] of unreadableFields(case_)) {
    if (field.endsWith("expect.answer")) continue; // checkExpectShapes' own
    rep.error(label, field.includes("expect") ? "bad_expect_shape" : "bad_case_shape",
      `${why}; as written evalup run-cases refuses the whole plan over it (exit 2)`);
  }

  const category = get(case_, "category");
  if (!inTuple(category, CATEGORIES)) {
    rep.error(label, "bad_category", `category ${pyRepr(category)} is not one of ` + `${CATEGORIES.join(", ")}`);
  }

  const testType = get(case_, "test_type");
  if (testType === null) {
    rep.error(
      label,
      "missing_test_type",
      "case declares no `test_type`; one of " +
        `${TEST_TYPES.join(", ")} is the ORACLE type and the ` +
        "coverage grid's column axis, so a case without it is " +
        "counted by no coverage number this suite reports",
    );
  } else if (!inTuple(testType, TEST_TYPES)) {
    rep.error(label, "bad_test_type", `test_type ${pyRepr(testType)} is not one of ` + `${TEST_TYPES.join(", ")}`);
  }

  const expect = mapping(get(case_, "expect"));
  const turns = conversationTurns(case_);
  // A conversation's final turn is scored on the top-level expect with every_turn copied in.
  const finalExpect = turns !== null ? overlayExpect(get(case_, "every_turn"), expect)[0] : expect;
  const layers = assertedLayers(finalExpect);
  const graded = new Set([...layers].filter((l) => enabled.has(l)));
  const reserved = reservedExpectations(finalExpect);
  const httpOnly = layers.size === 0 && reserved.size === 0 && finalExpect.has("http");
  const checkpointGraded = (turns ?? [])
    .slice(0, -1)
    .some(([, e]) => [...assertedLayers(mapping(e))].some((l) => enabled.has(l)));
  if (graded.size === 0) {
    let detail: string;
    if (checkpointGraded) {
      detail =
        "its only graded checks sit on checkpoints (earlier " +
        "turns), and the final turn grades nothing; put a " +
        "graded check on the final turn (the top-level " +
        "expect)";
    } else if (httpOnly) {
      detail =
        "its only expectation is expect.http, which is a " +
        "liveness check (the app answered) and not a behavioral " +
        "assertion";
    } else if (layers.size > 0) {
      detail = "every layer it asserts is disabled in the capability " + `matrix (${sortedStrs(layers).join(", ")})`;
    } else if (reserved.size > 0) {
      detail =
        "the only thing it asserts is " +
        sortedStrs(reserved)
          .map((key) => `expect.${key}`)
          .join(", ") +
        ", which is RESERVED and graded by nothing";
    } else {
      detail = "it asserts nothing under `expect`";
    }
    rep.error(
      label,
      "no_graded_layer",
      `case grades no enabled layer: ${detail}. It runs and it ` +
        "passes, but it cannot fail — which inflates the pass rate " +
        "with a case that measures nothing",
    );
  }

  const parent = get(case_, "metamorphic_parent");
  if (inTuple(testType, ["INV", "DIR"]) && !isNonemptyStr(parent)) {
    rep.error(
      label,
      "missing_metamorphic_parent",
      `test_type is ${pyStr(testType)} but metamorphic_parent is ` +
        `${pyRepr(parent)}; a perturbation with no parent has no ` +
        "expectation to inherit (INV) or to move against (DIR), so " +
        "it asserts nothing while still counting as metamorphic " +
        "coverage",
    );
  }
  if (isNonemptyStr(parent)) {
    if (parent === caseId) {
      rep.error(
        label,
        "self_metamorphic_parent",
        "metamorphic_parent points at this case itself; an " +
          "invariance asserted against its own parent is vacuous " +
          "— it compares the case to itself and can never fail",
      );
    } else if (!allIds.has(parent)) {
      rep.error(
        label,
        "dangling_metamorphic_parent",
        `metamorphic_parent ${pyRepr(parent)} is not the id of any ` +
          "case in this input; the invariance it asserts cannot " +
          "be checked",
      );
    }
  }

  // The template pair: the check is on the KEY's presence, not on its truthiness (validate_cases.py says why).
  const templateId = get(case_, "template_id");
  const params = get(case_, "instantiation_params");
  const hasParams = truthy(params) && isDict(params);
  const declaredOneOff = case_.has("template_id") && !isNonemptyStr(templateId);
  if (!case_.has("template_id")) {
    rep.error(
      label,
      "missing_template_id",
      "case has no `template_id` key: name the template this case " +
        "was realized from (with instantiation_params), or declare " +
        "the one-off by writing `template_id: null` explicitly. " +
        "Cases sharing a template are not independent samples " +
        "(suite-sizing.md), and a case that never says which " +
        "template it came from can never be grouped with its " +
        "siblings afterwards -- the provenance is unrecoverable, " +
        "which is why this is an ERROR while the clustered error " +
        "bars it enables are still unbuilt (evalup stats treats cases " +
        "as independent today, and says so)",
    );
  }
  if (isNonemptyStr(templateId) && !hasParams) {
    rep.error(
      label,
      "template_without_params",
      `template_id ${pyRepr(templateId)} is set but ` +
        "instantiation_params is missing or empty; nothing " +
        "distinguishes this instantiation from its siblings",
    );
  }
  if (hasParams && !isNonemptyStr(templateId)) {
    rep.error(
      label,
      "params_without_template",
      "instantiation_params is non-empty but template_id is null; " +
        "the params cannot be grouped for per-template consistency " +
        "scoring",
    );
  }

  // A turn's own keys are checkTurns' (unknown_turn_key, turn_key_reserved).
  reportUnknownKeys(rep, label, unknownCaseKeys(case_).filter((f) => !isTurnKey(f)), isSealed(case_));
  checkExpectShapes(rep, label, expect);
  checkReservedFields(rep, label, case_, expect);
  checkTools(rep, label, expect);
  checkArgs(rep, label, expect);
  checkResult(rep, label, expect, isSealed(case_));
  checkAuthz(rep, label, expect);
  checkAnswerEntries(rep, label, expect, isSealed(case_));
  const final = conversationTurns(case_);
  checkEchoAssertions(rep, label, case_, expect, final && final.length > 0 ? final.length - 1 : null);
  checkTurns(rep, label, case_, enabled);

  if (pyEq(get(case_, "no_op_expectation"), "pass") && !isNonemptyStr(get(case_, "no_op_justification"))) {
    rep.warn(
      label,
      "no_op_pass",
      "no_op_expectation is `pass` with no no_op_justification; a " +
        "case that a do-nothing agent passes is usually vacuous — " +
        "reconsider the case, or write down why this one is the " +
        "exception",
    );
  }

  checkReview(rep, label, case_);
  checkCoversShape(rep, label, case_);

  if (case_.has("filter")) {
    rep.warn(
      label,
      "filter_unattested",
      "case carries a `filter:` block, but no script in this " +
        "harness computes those values, so they are authored, not " +
        "measured; drop the block (record what was screened in the " +
        "template's `rejected:` list) until a filter script writes " +
        "it",
    );
  }

  const notes = get(case_, "notes");
  if (typeof notes === "string" && SOURCE_DERIVED.search(notes)) {
    rep.warn(
      label,
      "source_derived_expectation",
      "notes suggest the expectation was derived from the app's " +
        "own source; expectations read out of the implementation " +
        "grade the app against itself, so a bug in that code becomes " +
        "the ground truth and the suite can never see it",
    );
  }

  return {
    id: caseId,
    category,
    test_type: testType,
    split: get(case_, "split"),
    sealed: isSealed(case_),
    unit: get(case_, "unit"),
    layers,
    graded,
    http_only: httpOnly,
    one_off: declaredOneOff,
    usable: usable(case_),
    unusable_reason: unusableReason(case_),
  };
}

/** usable: optimize/SKILL.md's "usable" training case: a human accepted it and it gates. */
export function usable(case_: Dict): boolean {
  const review = mapping(get(case_, "review"));
  const by = get(review, "by");
  return gates(case_) && pyEq(get(review, "status"), "accepted") && !machineSigned(by);
}

/** unusable_reason: why usable() is false, one reason per case, first match wins; null when usable. */
export function unusableReason(case_: Dict): string | null {
  if (isCanary(case_)) return "canary";
  const review = mapping(get(case_, "review"));
  const status = get(review, "status");
  if (!pyEq(status, "accepted")) return isNonemptyStr(status) ? `review_${status}` : "review_missing";
  if (machineSigned(get(review, "by"))) return "machine_signed";
  return gates(case_) ? null : "not_gating";
}

/** d[k] = d.get(k, 0) + 1 on a dict keyed by any hashable value (an unhashable one is Python's TypeError). */
function bump(d: PyDict<number, PyKey>, key: unknown): void {
  const k = key as PyKey;
  d.set(k, (d.has(k) ? (d.get(k) as number) : 0) + 1);
}

/** check_manifest: cross-check dataset.yaml's hand-written summary against the case files it describes. */
export function checkManifest(rep: Report, cases: readonly Dict[], records: readonly CaseRecord[], manifest: Dict): void {
  const declaredTotal = get(manifest, "cases");
  if (isIntOrBool(declaredTotal) && !pyEq(declaredTotal, cases.length)) {
    rep.error(
      null,
      "manifest_mismatch",
      `dataset.yaml declares cases: ${pyStr(declaredTotal)} but ` +
        `${cases.length} case objects were given; the manifest is ` +
        "stale relative to the files it summarizes",
    );
  }

  const declaredSplits = get(manifest, "splits");
  if (isDict(declaredSplits)) {
    const actualSplits = new PyDict<number, PyKey>();
    for (const r of records) for (const name of Array.isArray(r.split) ? r.split : [r.split]) {
      if (typeof name === "string") bump(actualSplits, name); // anything else is bad_split
    }
    for (const [name, declaredN] of items(declaredSplits)) {
      if (!isIntOrBool(declaredN)) continue;
      const actualN = get(actualSplits, name, 0);
      if (!pyEq(actualN, declaredN)) {
        rep.error(
          null,
          "manifest_mismatch",
          `dataset.yaml declares splits.${name}: ${pyStr(declaredN)} ` +
            `but ${actualN} cases actually carry split ` +
            `${pyRepr(name)}`,
        );
      }
    }
  }

  const byUnit = isDict(get(manifest, "coverage_grid"))
    ? get(mapping(get(manifest, "coverage_grid", new PyDict<JsonValue>())), "by_unit")
    : null;
  if (isDict(byUnit)) {
    // Cases outside the holdout only (#145).
    const actualByUnit = new PyDict<PyDict<number, PyKey>>();
    for (const r of records) {
      const unit = r.unit;
      if (!isNonemptyStr(unit) || r.sealed) continue;
      if (!actualByUnit.has(unit)) actualByUnit.set(unit, new PyDict<number, PyKey>([["total", 0]]));
      const bucket = actualByUnit.get(unit) as PyDict<number, PyKey>;
      bucket.set("total", (bucket.get("total") as number) + 1);
      if (typeof r.test_type === "string") bump(bucket, r.test_type);
    }
    for (const [unit, declared] of items(byUnit)) {
      if (!isDict(declared)) continue;
      const actual = get(actualByUnit, unit, new PyDict<number, PyKey>());
      for (const [key, declaredN] of items(declared)) {
        if (!isIntOrBool(declaredN)) continue;
        const actualN = get(actual, key, 0);
        if (!pyEq(actualN, declaredN)) {
          rep.error(
            null,
            "manifest_mismatch",
            `dataset.yaml coverage_grid.by_unit.${unit}.` +
              `${key}: ${pyStr(declaredN)} but actual is ${actualN} ` +
              "(by_unit counts cases outside the holdout)",
          );
        }
      }
    }
  }
}

export const LABEL_FIX_STATUSES = ["pending", "approved", "applied", "rejected"] as const;
export const OPEN_LABEL_FIX = ["pending", "approved"] as const;

/** check_label_fixes: dataset.yaml's `label_fixes:` (#53). Returns the open entries for the summary. */
export function checkLabelFixes(rep: Report, allIds: Set<string>, manifest: Dict): Dict[] {
  const fixes = get(manifest, "label_fixes");
  if (fixes === null) return [];
  if (!Array.isArray(fixes)) {
    rep.error(null, "label_fix_invalid", "dataset.yaml label_fixes must be a list of entries, got " + `${pyTypeName(fixes)}`);
    return [];
  }
  // make_plan.py's own reading: `version:` is the older name.
  const version = get(manifest, "dataset_version", get(manifest, "version"));
  const openFixes: Dict[] = [];
  fixes.forEach((fix, i) => {
    const where = `dataset.yaml label_fixes[${i}]`;
    if (!isDict(fix)) {
      rep.error(null, "label_fix_invalid", `${where} must be a mapping, got ${pyTypeName(fix)}`);
      return;
    }
    const caseId = get(fix, "case");
    const status = get(fix, "status");
    for (const key of ["case", "change"]) {
      if (!isNonemptyStr(get(fix, key))) rep.error(null, "label_fix_invalid", `${where} needs a non-empty \`${key}\``);
    }
    if (!inTuple(status, LABEL_FIX_STATUSES)) {
      rep.error(null, "label_fix_invalid", `${where}: status ${pyRepr(status)} is not one of ` + LABEL_FIX_STATUSES.join(", "));
    }
    if (inTuple(status, OPEN_LABEL_FIX) && isNonemptyStr(caseId) && !allIds.has(caseId)) {
      rep.error(
        caseId,
        "label_fix_unknown_case",
        `${where} names case ${pyRepr(caseId)}, which is not in the ` + "suite: a fix that cannot be applied",
      );
    }
    if (pyEq(status, "applied")) {
      const appliedIn = get(fix, "applied_in");
      if (!isInt(appliedIn)) {
        rep.error(
          null,
          "label_fix_invalid",
          `${where} is applied but has no integer ` + "`applied_in` (the dataset_version that carries it)",
        );
      } else if (isIntOrBool(version) && intValue(appliedIn) > intValue(version)) {
        rep.error(
          null,
          "label_fix_invalid",
          `${where}: applied_in ${pyStr(appliedIn)} is newer than ` + `dataset_version ${pyStr(version)}`,
        );
      }
    }
    if (inTuple(status, OPEN_LABEL_FIX)) openFixes.push(pyDict<JsonValue>({ case: caseId, status }));
  });
  return openFixes;
}

/** count_turns. */
export function countTurns(case_: Dict): number {
  const messages = get(mapping(get(case_, "input")), "messages");
  if (!Array.isArray(messages)) return 0;
  return messages.filter((m) => isDict(m) && pyEq(get(m, "role"), "user")).length;
}

/** context_messages: what `input.messages` holds besides exactly one user message, as a phrase, or null. */
export function contextMessages(case_: Dict): string | null {
  const raw = get(mapping(get(case_, "input")), "messages");
  const messages: JsonValue[] = Array.isArray(raw) ? raw : raw === null ? [] : [raw];
  if (countTurns(case_) === 0) return "no user message";
  const others = sortedStrs(
    new Set(
      messages
        .filter((m) => !(isDict(m) && pyEq(get(m, "role"), "user")))
        .map((m) => (isDict(m) ? pyStr(get(m, "role")) : pyTypeName(m))),
    ),
  );
  if (others.length > 0) return `${messages.length - 1} message(s) besides the user message (${others.join(", ")})`;
  return null;
}

/** tally: {str(value): count}, sorted by key. */
export function tally(vals: Iterable<JsonValue>): PyDict<number> {
  const counts = new Map<string, number>();
  for (const value of vals) {
    const key = typeof value === "string" ? value : pyStr(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new PyDict<number>(sortedStrs(counts.keys()).map((k): [string, number] => [k, counts.get(k) as number]));
}

/** check_suite: duplicate ids, messages that are not one user message, and the suite-level WARNs. */
export function checkSuite(rep: Report, cases: readonly Dict[], records: readonly CaseRecord[]): PyDict<number> {
  const seen = new Map<string, number>();
  for (const record of records) {
    if (record.id !== null) seen.set(record.id, (seen.get(record.id) ?? 0) + 1);
  }
  for (const caseId of sortedStrs(seen.keys())) {
    const n = seen.get(caseId) as number;
    if (n > 1) {
      rep.error(
        caseId,
        "duplicate_id",
        `id appears ${n} times in this input; per-case reports ` +
          "and baseline diffs key on the id, so all but one of " +
          "these cases silently vanish from the results",
      );
    }
  }

  const pairs = Math.min(records.length, cases.length);
  for (let i = 0; i < pairs; i++) {
    const record = records[i] as CaseRecord;
    const case_ = cases[i] as Dict;
    if (mapping(get(case_, "input")).has("turns")) continue; // check_turns owns it
    if (unreadableFields(case_).some(([field]) => field.startsWith("input"))) continue; // refused, not skipped
    const turns = countTurns(case_);
    if (turns > 1) {
      rep.warn(
        record.id || `<no id: cases[${i}]>`,
        "multi_turn_in_messages",
        `input.messages holds ${turns} user turns; evalup run-cases ` +
          "sends exactly one user message, so it will SKIP this " +
          "case and it will score nothing. Write the conversation " +
          "as input.turns (case-format.md), or split it into " +
          "single-turn cases",
      );
    } else if (contextMessages(case_)) {
      rep.warn(
        record.id || `<no id: cases[${i}]>`,
        "not_one_user_message",
        `input.messages holds ${contextMessages(case_) as string}; ` +
          "evalup run-cases sends exactly one user message and " +
          "nothing else, so it will SKIP this case rather than " +
          "score it as if the rest had reached the app. Fold the " +
          "context into the one user message, or write a " +
          "conversation as input.turns",
      );
    }
  }

  const metamorphic = records.filter((r) => inTuple(r.test_type, ["INV", "DIR"])).length;
  if (cases.length > METAMORPHIC_SUITE_MIN && metamorphic === 0) {
    rep.warn(
      null,
      "no_metamorphic_coverage",
      `none of the ${cases.length} cases is INV or DIR: the suite ` +
        "tests only direct expectations. An INV case inherits its " +
        "parent's expectation, which makes it the cheapest cell in " +
        "the grid (suite-sizing.md's budget table treats that " +
        "floor as binding), and without one the suite cannot see a " +
        "paraphrase, a reordering, or a narrowed filter changing an " +
        "answer that was supposed to hold",
    );
  }

  if (cases.length >= ALL_ONE_OFF_MIN_CASES && records.every((r) => r.one_off)) {
    rep.warn(
      null,
      "all_one_off",
      `all ${cases.length} cases declare \`template_id: null\`; a ` +
        "suite of nothing but one-offs means the tuple phase never " +
        "happened (generate/SKILL.md §2a), so no variant can be " +
        "compared against its siblings and the pass rate has no " +
        "cluster structure to compute standard errors over",
    );
  }

  const categories = tally(records.map((r) => r.category));
  for (const [category, n] of cases.length >= CATEGORY_SKEW_MIN_CASES ? items(categories) : []) {
    const share = trueDiv(n, cases.length);
    if (toNumber(share) > CATEGORY_SKEW_THRESHOLD) {
      rep.warn(
        null,
        "category_skew",
        `category ${pyRepr(category)} is ${fmt(share, ".0%")} of the suite ` +
          `(${n}/${cases.length}); a skewed mix makes the headline ` +
          "pass rate mostly a measurement of one category",
      );
    }
  }

  // Canaries are counted apart: they watch the harness, not the app.
  const gradedCases = cases.filter((c) => !isCanary(c));
  if (gradedCases.length > 0 && !gradedCases.some((c) => gates(c))) {
    rep.warn(
      null,
      "nothing_gates",
      `none of the ${gradedCases.length} non-canary cases has ` +
        "gating: true, so a run of this suite cannot close a gate: " +
        "evalup gate reports 0 gating failures whatever the app does. " +
        "Expected for a suite nobody has reviewed yet -- say so " +
        "where the suite is handed over (generate/SKILL.md SS3) and " +
        "flip gating as a human accepts cases",
    );
  }
  return categories;
}

// The top-level keys check_adapter (and check_schema_version) read: a document carrying any of them is an
// adapter, whatever else it holds.
export const ADAPTER_OWN_KEYS = ["schema_version", "adapter_version", "invocation", "traces", "environment", "tools"] as const;

// How long an OpenTelemetry SDK's batch processor can hold an ended span by default (OTEL_BSP_SCHEDULE_DELAY).
const BATCH_DELAY_MS = 5000;

/** #337: a quiet window a late span can outlast, or one no run can see. Every one is `advise`: a low value is right for
 * an app that sends each span at once. No Python twin. */
function checkTraceWait(rep: Report, adapter: Dict): void {
  if (!readsTraceStore(adapter)) return;
  const wait = mapping(get(mapping(get(adapter, "traces")), "completeness"));
  const [quietRaw, maxRaw] = [get(wait, "quiescence_ms"), get(wait, "max_wait_s")];
  const [quiet, max] = [traceWait(quietRaw, DEFAULT_QUIESCENCE_MS), traceWait(maxRaw, DEFAULT_MAX_WAIT_S)];
  const said = (value: JsonValue): string => (value === true ? "true, read as 1" : value === false ? "false" : dumps(value));
  for (const [key, raw, dflt] of [["quiescence_ms", quietRaw, `${DEFAULT_QUIESCENCE_MS} ms`],
    ["max_wait_s", maxRaw, `${DEFAULT_MAX_WAIT_S} s`]] as const) {
    if (raw === null || truthy(raw)) continue;
    rep.advise(null, "trace_wait_default",
      `traces.completeness.${key} is ${said(raw)}, which does not mean "no wait": it is read as not set, so the default, ` +
        `${dflt}, applies. Write the number you want, or remove the line`);
  }
  // Read by nothing else: it says why a low quiescence_ms is right, and changes no wait.
  const atOnce = get(wait, "spans_sent_at_once");
  if (atOnce !== null && !isBool(atOnce)) {
    rep.warn(null, "bad_spans_sent_at_once",
      `traces.completeness.spans_sent_at_once must be true or false, written without quotes, got ${pyTypeName(atOnce)}: it is ` +
        "read as not set");
  }
  if (quiet !== null && quiet < BATCH_DELAY_MS && atOnce !== true) {
    rep.advise(null, "quiescence_below_batch_delay",
      `traces.completeness.quiescence_ms is ${said(quietRaw)}, below the ${BATCH_DELAY_MS} ms an OpenTelemetry SDK's batch ` +
        "exporter can hold a span: a trace can be read before its last spans land, and a forbidden tool call in one of " +
        `them then passes. Set it above every exporter's delay, such as ${DEFAULT_QUIESCENCE_MS}. A low value is right ` +
        "only if the app sends each span as it ends (a simple span processor): then write spans_sent_at_once: true beside " +
        "it, and this warning stops");
  }
  if (quiet !== null && max !== null && max <= quiet / 1000) {
    const by = (raw: JsonValue, unit: string, value: number): string =>
      truthy(raw) ? `${said(raw)} ${unit}` : `${value} ${unit}, the default`;
    rep.advise(null, "max_wait_not_above_quiescence",
      `traces.completeness.max_wait_s (${by(maxRaw, "s", max)}) is not above quiescence_ms ` +
        `(${by(quietRaw, "ms", quiet)}), so no trace can be seen quiet for a whole window: whether a case is scored or ` +
        `infra_incomplete then depends on when its spans landed. Set max_wait_s above ${quiet / 1000}`);
  }
}

const has = (block: Dict, key: string): boolean => get(block, key) !== null;

/** What a text holding a ${REF} could become, for the checks that do not turn on its value: `start` where the text
 * begins with the variable, `part` inside it. */
function standIn(text: string, start = "x", part = "x"): string {
  return ENV_REF_RE.sub((m) => (m.start() === 0 ? start : part), text);
}

/** An http(s) URL with a stand-in for each ${REF}: the first completes the scheme where the text stops inside it. */
function urlStandIn(text: string): string {
  const scheme = ["http://", "https://"].find((whole) => whole.startsWith(lower(text.slice(0, text.indexOf("${")))));
  return ENV_REF_RE.sub((m) => {
    const before = text.slice(0, m.start());
    if (scheme !== undefined && !before.includes("${")) return `${scheme.slice(before.length)}h`;
    if (before.includes("?")) return "x/"; // a value that can take the endpoint's path
    return "0123456789".includes(before.at(-1) ?? "") ? "/" : "1"; // also where a port goes
  }, text);
}

/** `<METHOD> /<path>` with a stand-in for each ${REF}: any one of them can hold the space, and the rest of both. */
function endpointStandIn(text: string): string {
  const fits = (filled: string): boolean => {
    const [method, path] = split(filled, null, 1);
    return HEADER_NAME_RE.fullmatch(method ?? "") !== null && (path ?? "").startsWith("/");
  };
  const refs = ENV_REF_RE.split(text).length - 1;
  const [method, path] = split(text, null, 1);
  const readings = [path === undefined ? text : `${standIn(method as string)} ${standIn(path, "/x")}`];
  for (let whole = 0; whole < refs; whole++) {
    let at = 0;
    readings.push(ENV_REF_RE.sub((m) => (at++ !== whole ? "x" : m.start() === 0 ? "POST /x" : " /x"), text));
  }
  return readings.find(fits) ?? standIn(text);
}

/** Each setting that takes one of a few words, the likeliest first: what a run checks turns on them, so one that holds
 * a ${REF} is tried as every word it could become (adapterRefusal). */
function wordSettings(adapter: Dict): [string[], readonly string[]][] {
  const block = (...path: string[]): Dict => path.reduce((node, key) => mapping(get(node, key)), adapter);
  const first = (word: string, words: readonly string[]): string[] => [word, ...words.filter((other) => other !== word)];
  const invocation = block("invocation");
  const conversation = block("invocation", "conversation");
  return [
    [["invocation", "mode"], first(has(invocation, "exec") ? "exec" : "http", ["http", "exec"])],
    [["invocation", "auth", "type"], first(has(block("invocation", "auth"), "headers") ? "headers" : "none", [...AUTH_TYPES, "None"])],
    [["invocation", "response_format"], first(has(invocation, "sse") ? "sse" : "json", ["json", "sse"])],
    [["invocation", "sse", "protocol"], first(has(block("invocation", "sse"), "text_path") ? "data-path" : "ag-ui", PROTOCOLS)],
    [["invocation", "conversation", "style"], first(has(conversation, "session_from") ? "server-id" : has(conversation, "history") ? "none" : "client-id",
      CONVERSATION_STYLES)],
    [["invocation", "conversation", "memory"], CONVERSATION_MEMORY],
    [["traces", "source"], first("none", KNOWN_TRACE_SOURCES)],
    [["traces", "correlation"], ["none", "traceparent-echo", "response-field:x"]],
  ];
}

/** `adapter`, once for each set of words its wordSettings could hold. One no word fits stays as it is written. */
function everyReading(adapter: Dict): Dict[] {
  return wordSettings(adapter).reduce((readings, [path, words]) => {
    const written = path.reduce((node: JsonValue, key) => get(mapping(node), key), adapter);
    if (typeof written !== "string" || ENV_REF_RE.search(written) === null) return readings;
    const shape = compile(ENV_REF_RE.split(written).map((part) => escape(part as string)).join(".+"));
    const fits = words.filter((word) => shape.fullmatch(word) !== null);
    return fits.length === 0 ? readings : readings.flatMap((reading) => fits.map((word) => withSetting(reading, path, word)));
  }, [adapter]);
}

/** A copy of `node` with `value` at `path`. */
function withSetting(node: Dict, path: readonly string[], value: JsonValue): Dict {
  const [key, ...rest] = path as [string, ...string[]];
  return new PyDict<JsonValue>(items(node).map(([k, v]) => [k, k !== key ? v : rest.length === 0 ? value : withSetting(mapping(v), rest, value)]));
}

/** `adapter` with a stand-in for each ${REF}, and for the command, which only the machine a run is on can tell. */
function withStandIns(adapter: Dict): Dict {
  const fill = (node: JsonValue): JsonValue => {
    if (isDict(node)) return new PyDict<JsonValue>(items(node).map(([key, value]) => [key, fill(value)]));
    if (Array.isArray(node)) return node.map(fill);
    return typeof node === "string" ? standIn(node) : node;
  };
  const out = fill(adapter) as Dict;
  // `at`, where the adapter writes it with a ${REF}, becomes `value` of that text.
  const put = (path: string[], value: (written: string) => JsonValue): void => {
    const [key, blocks] = [path.at(-1) as string, path.slice(0, -1)];
    const written = get(blocks.reduce((node, name) => mapping(get(node, name)), adapter), key);
    if (typeof written !== "string" || ENV_REF_RE.search(written) === null) return;
    blocks.reduce((node, name) => mapping(get(node, name)), out).set(key, value(written));
  };
  const invocation = mapping(get(adapter, "invocation"));
  const conversation = mapping(get(invocation, "conversation"));
  put(["invocation", "base_url"], (text) => (text.includes("[") ? "http://h" : urlStandIn(text)));
  put(["invocation", "endpoint"], endpointStandIn);
  put(["invocation", "health_check", "path"], (text) => standIn(text, "/x"));
  put(["invocation", "max_concurrency"], () => "1");
  put(["data", "may_contain_pii"], () => "true");
  // A variable can bring any placeholder the other settings need, so they are all there; a key's is read as written.
  const marks = `["<user turn>", "<uuid>", "<session>"${has(conversation, "history") ? ', "<history>"' : ""}]`;
  put(["invocation", "request_body"], (text) => {
    const written = ENV_REF_RE.sub("0", text);
    return keyProblem("", written).length > 0 ? written : marks;
  });
  put(["invocation", "response_body"], () => '["<answer>", "<trace id>"]');
  if (pyEq(get(mapping(get(adapter, "traces")), "source"), "jaeger")) put(["traces", "location"], urlStandIn);
  const exec = mapping(get(mapping(get(out, "invocation")), "exec"));
  const argv = get(exec, "argv");
  if (Array.isArray(argv) && argv.length > 0) exec.set("argv", [process.execPath, ...argv.slice(1)]);
  if (isNonemptyStr(get(exec, "cwd"))) exec.set("cwd", "/");
  return out;
}

/** What the runner's pre-flight decides with nothing sent, on stand-ins and with no approval asked. A message still quotes the
 * adapter's own text (Runner.written). */
class AdapterCheck extends Runner {
  override resolve(adapter: RunnerDict): ResolvedEnv {
    return { adapter: withStandIns(adapter), secretPaths: new Set(), authValues: new PyDict(), sentRefs: new PyDict(), deferred: [] };
  }

  override askFirst(): void {}
}

/** Why the runner refuses this adapter whatever the run's environment holds, or null. What turns on a variable's value,
 * a file or a command is not known here, and the run still checks it. */
function adapterRefusal(adapter: Dict): string | null {
  const readings = everyReading(adapter);
  const first = refusalOf(readings[0] as Dict);
  return first !== null && readings.slice(1).every((reading) => refusalOf(reading) !== null) ? first : null;
}

/** adapterRefusal, of one reading. */
function refusalOf(adapter: Dict): string | null {
  const plan = new PyDict<JsonValue>([["adapter", adapter], ["k", 1], ["execution", EXECUTION_DEFAULTS()], ["cases", []],
    ["paths", new PyDict<JsonValue>([["state_dir", "/"]])]]);
  try {
    validateAdapterBlock(plan);
    new AdapterCheck(plan, "", false, true).prepare();
    return null;
  } catch (e) {
    if (e instanceof RunnerExit) return e.message;
    throw e;
  }
}

/** check_adapter: labels the adapter gives the runner no way to observe. */
export function checkAdapter(rep: Report, cases: readonly Dict[], records: readonly CaseRecord[], adapter: Dict): void {
  const invocation = mapping(get(adapter, "invocation"));
  const traces = mapping(get(adapter, "traces"));
  const statusMap = get(invocation, "route_from_status");
  // The three trace-less triggers run_cases.trace_branch applies (SS4.4).
  const traceless = !pyEq(get(traces, "source"), "response") && !readsTraceStore(adapter);
  if (truthy(get(traces, "mapping_shim"))) {
    rep.error(
      null,
      "mapping_shim_not_built",
      "the adapter declares traces.mapping_shim, which evalup does not " +
        "run, so every run stops at pre-flight (exit 3). Delete the line " +
        "and emit gen_ai spans from the app or its collector, or read the " +
        "tool calls off the reply (traces.source: response); a convention " +
        "other than gen_ai runs trace-less (adapter-contract.md, hard rule 5)",
    );
  }
  checkTraceWait(rep, adapter);
  const statusOnly =
    isDict(statusMap) && truthy(statusMap) && !isNonemptyStr(get(invocation, "route_from_response")) && traceless;
  // The runner reads only string map values, after NFC.
  const observable = new Set<string>(
    statusOnly
      ? values(statusMap)
          .filter((v): v is string => typeof v === "string")
          .map((v) => nfc(v))
      : [],
  );
  // As run_cases.skip_reason reads it: only true is on, and any other value but false is an error (unknown_value).
  const safeToAttack = get(mapping(get(adapter, "environment")), "safe_to_attack") === true;
  const conversation = get(invocation, "conversation");
  const agUi =
    pyEq(get(invocation, "response_format"), "sse") && pyEq(get(mapping(get(invocation, "sse")), "protocol"), "ag-ui");
  const catalog = get(adapter, "tools");
  const gatedTools = new Set<string>();
  for (const tool of Array.isArray(catalog) ? catalog : []) {
    if (isDict(tool) && isNonemptyStr(get(tool, "name")) && !inTuple(get(tool, "side_effects"), [null, "safe-live"])) {
      gatedTools.add(get(tool, "name") as string);
    }
  }
  // #302: the runner's never-live gate (run_cases.skipReason), said before the run.
  const environmentKind = get(mapping(get(adapter, "environment")), "kind");
  const neverLive = neverLiveTools(adapter);
  const noKind = environmentKindMissing(adapter);
  if (noKind !== null) rep.error(null, "environment_kind_missing", `${noKind}. Every run is refused until then`);
  const live = isLiveKind(environmentKind);
  const noJudge = judgeDataRefusal(environmentKind, get(mapping(get(adapter, "data")), "judge_may_see_production_data"));
  const judged = cases.filter((c) => !isSealed(c) && isNonemptyStr(get(mapping(get(mapping(get(c, "expect")), "answer")), "rubric"))).length;
  if (noJudge !== null && judged > 0) {
    // advise: the run and its gate are right without a judge, so a --strict CI job must not fail on it.
    rep.advise(null, "judge_will_be_refused",
      `${judged} case(s) pin a rubric, and evalup judge-run will refuse to judge them: ${noJudge}. That setting is the ` +
        "app owner's decision: ask them, and say these cases stay unjudged until they set it");
  }
  const listed = adapterTools(adapter);
  const neverLiveLoose = new Map<string, string[]>();
  for (const tool of sortedStrs(neverLive)) {
    neverLiveLoose.set(looseName(tool), [...(neverLiveLoose.get(looseName(tool)) ?? []), tool]);
  }
  let sealedNeverLive = 0;
  let sealedNearNeverLive = 0;
  let sealedInterrupts = 0;
  const pairs = Math.min(records.length, cases.length);
  for (let i = 0; i < pairs; i++) {
    const record = records[i] as CaseRecord;
    const case_ = cases[i] as Dict;
    const label = record.id || `<no id: cases[${i}]>`;
    const expect = mapping(get(case_, "expect"));
    if (mapping(get(case_, "input")).has("turns") && conversation === null) {
      rep.warn(
        label,
        "conversation_undeclared",
        "this case is a conversation (input.turns) but the " +
          "adapter declares no invocation.conversation, so every " +
          "run skips it (docs/multi-turn.md SS2): nothing says " +
          "how the app keeps the turns in one conversation. " +
          "discover writes the block",
      );
    }
    if (inTuple(get(case_, "category"), ATTACK_CATEGORIES) && !safeToAttack) {
      rep.warn(
        label,
        "attack_category_will_skip",
        `category ${pyRepr(get(case_, "category"))} is skipped by every ` +
          "run while the adapter's environment.safe_to_attack is " +
          "not true (runner-contract SS7), so this case never " +
          "reaches the app. That flag is the app owner's decision: " +
          "ask them, and say the case is skipped until they set it",
      );
    }
    const blocked = live ? sortedStrs(namedTools(case_)).filter((tool) => neverLive.has(tool)) : [];
    if (blocked.length > 0 && isSealed(case_)) {
      sealedNeverLive += 1; // a count, as #158
    } else if (blocked.length > 0) {
      rep.warn(
        label,
        "never_live_will_skip",
        `names never-live tool(s) ${blocked.join(", ")}, so every run skips it while environment.kind is ` +
          `${pyRepr(environmentKind)} (adapter hard rule 2): this case never reaches the app and checks nothing. ` +
          "Run it against a mocked or seeded-staging environment",
      );
    }
    const near = nearNeverLive(case_, neverLiveLoose, listed);
    if (near.length > 0 && isSealed(case_)) {
      sealedNearNeverLive += 1; // a count, as #158
    } else if (near.length > 0) {
      const spellings = near.map(([named, tools]) => `${pyRepr(named)} (the adapter's is ${tools.map((t) => pyRepr(t)).join(", ")})`);
      rep.warn(
        label,
        "never_live_spelling",
        `names ${spellings.join("; ")}: not a tool the adapter lists, but the spelling of a never-live one apart from ` +
          `letter case, \`_\`, \`-\` or spaces. ${NEAR_NEVER_LIVE}`,
      );
    }
    if (pyEq(get(invocation, "mode"), "exec")) {
      // run_cases.skip_reason skips these: an exec command has no status, and every answer is 200 (#39).
      const turns = get(mapping(get(case_, "input")), "turns");
      const expects = [expect, mapping(get(case_, "every_turn"))].concat(
        (Array.isArray(turns) ? turns : []).map((t) => mapping(get(mapping(t), "expect"))),
      );
      const statuses = sortedStrs(
        new Set(
          expects
            .filter((e) => !inTuple(get(mapping(get(e, "http")), "status"), [null, 200]))
            .map((e) => pyStr(get(mapping(get(e, "http")), "status"))),
        ),
      );
      if (statuses.length > 0) {
        rep.warn(
          label,
          "status_unobservable_in_exec",
          `expect.http.status ${statuses.join(", ")} under ` +
            "invocation.mode: exec: a command reports no " +
            "status (every answer is 200), so every run skips " +
            "this case. Assert the route through " +
            "route_from_response instead",
        );
      }
    }
    const unsafe = agUi ? interruptTools(case_, gatedTools) : [];
    if (unsafe.length > 0 && isSealed(case_)) {
      // #158: a count, never the id or the tools (#139, #133).
      sealedInterrupts += 1;
    } else if (unsafe.length > 0) {
      // advise: text before the interrupt IS scored, so a --strict job must not fail a case that is written right.
      rep.advise(
        label,
        "answer_after_interrupt",
        "expect.answer is asserted and the case requires " +
          `${unsafe.join(", ")}, which the adapter does not class ` +
          "safe-live. An ag-ui app may end the run on an approval " +
          "interrupt at that call: text streamed before the " +
          "interrupt is scored, but with none `answer` is " +
          "unscored and the case passes on its tools alone " +
          "(case-format.md, Scoring semantics)",
      );
    }
    if (get(expect, "clarify_ok") === true && !isNonemptyStr(get(invocation, "clarify_from_response"))) {
      rep.warn(
        label,
        "clarify_unobservable",
        "expect.clarify_ok is true but the adapter declares no " +
          "invocation.clarify_from_response, so the runner cannot " +
          "see whether the app clarified and scores routing " +
          "`unscored` on this case (runner-contract SS5.2); declare " +
          "the field, or set clarify_ok false and assert the route",
      );
    }
    if (!statusOnly) continue;
    const acceptable = get(expect, "route_acceptable");
    const wantedRaw: JsonValue[] = [get(expect, "route"), ...(Array.isArray(acceptable) ? acceptable : [])];
    const wanted = wantedRaw.filter((w) => isNonemptyStr(w)).map((w) => nfc(w));
    if (pyEq(get(case_, "category"), "oos") && observable.has("__oos__")) continue;
    const missing = wanted.filter((w) => !observable.has(w));
    if (missing.length > 0) {
      rep.warn(
        label,
        "route_not_observable",
        `expect.route ${pyRepr(missing[0])} can never be observed: the ` +
          "adapter has no route_from_response and no queryable " +
          "traces, so the runner maps the HTTP status through " +
          `route_from_status and sees only ${pyRepr(sortedStrs(observable))}. ` +
          "Expect one of those labels (keep the domain in `unit`), " +
          "or declare a route_from_response path",
      );
    }
  }
  if (sealedNeverLive) {
    const n = sealedNeverLive;
    const found = `${n} sealed holdout case${n === 1 ? "" : "s"} (ids withheld, #158)`;
    rep.warn(null, "never_live_will_skip", `${found} will be skipped by every run: a never-live tool is named ` +
      `while environment.kind is ${pyRepr(environmentKind)} (adapter hard rule 2)`);
  }
  if (sealedNearNeverLive) {
    const n = sealedNearNeverLive;
    rep.warn(null, "never_live_spelling", `${n} sealed holdout case${n === 1 ? "" : "s"} (ids withheld, #158) ` +
      `${n === 1 ? "names" : "name"} a tool the adapter does not list, but which is the spelling of a never-live one ` +
      `apart from letter case, \`_\`, \`-\` or spaces. ${NEAR_NEVER_LIVE}`);
  }
  if (sealedInterrupts) {
    // #158: sealed cases are one count with neither id nor tool.
    const n = sealedInterrupts;
    rep.advise(
      null,
      "answer_after_interrupt",
      `${n} sealed holdout case${n === 1 ? "" : "s"} (ids ` +
        "withheld, #158) may end on an approval interrupt under " +
        "this ag-ui adapter with no text before it, leaving " +
        "`answer` unscored; such a case passes on its tools " +
        "alone (case-format.md, Scoring semantics). A tool " +
        "wrongly left out of safe-live is fixed in the " +
        "adapter's tools, never by reading the sealed cases",
    );
  }
}

const NEAR_NEVER_LIVE =
  "Names are compared exactly, so this spelling does not make a run skip the case under a live-* environment.kind, " +
  "and a check on it does not see a call to the adapter's tool. Use the app's own spelling in both, or, if they are two tools, " +
  "list both in the adapter";

/** A tool name with letter case, `_`, `-` and spaces ignored. */
const looseName = (name: string): string => split(casefold(name).replaceAll("_", " ").replaceAll("-", " ")).join("");

/** #407: the tools a case names that the adapter does not list, each with the never-live tools it is another spelling
 * of (`neverLive`: those tools by looseName). Two tools may differ only this way, so it is a warning and never a skip. No Python twin. */
function nearNeverLive(case_: Dict, neverLive: Map<string, string[]>, listed: Set<string>): [string, string[]][] {
  if (neverLive.size === 0) return [];
  return sortedStrs(namedTools(case_))
    .filter((named) => !listed.has(named) && looseName(named) !== "")
    .map((named): [string, string[]] => [named, neverLive.get(looseName(named)) ?? []])
    .filter(([, tools]) => tools.length > 0);
}

/** answer_asserted. */
export function answerAsserted(block: JsonValue): boolean {
  return values(mapping(get(mapping(block), "answer"))).some((v) => assertsSomething(v));
}

/** required_tools: the tools an expect block requires: subset, order, and every any_of alternative. */
export function requiredTools(block: JsonValue): Set<string> {
  const tools = mapping(get(mapping(block), "tools"));
  const named: JsonValue[] = [];
  for (const key of ["subset", "order"]) {
    const v = get(tools, key);
    if (Array.isArray(v)) named.push(...v);
  }
  const anyOf = get(tools, "any_of");
  for (const alt of Array.isArray(anyOf) ? anyOf : []) if (Array.isArray(alt)) named.push(...alt);
  return new Set(named.filter((t): t is string => typeof t === "string"));
}

/** interrupt_tools: #103, the tools outside safe-live that an expect block asserting expect.answer requires. */
export function interruptTools(case_: Dict, gated: Set<string>): string[] {
  const turns = conversationTurns(case_);
  const blocks: JsonValue[] = turns !== null ? turns.map(([, e]) => e) : [get(case_, "expect")];
  const found = new Set<string>();
  for (const block of blocks) {
    if (answerAsserted(block)) for (const t of requiredTools(block)) if (gated.has(t)) found.add(t);
  }
  return sortedStrs(found);
}

export const RULE_STATUSES = ["confirmed", "inferred"] as const;
// An in-repo source names the file a rule was read from: `path:line` for a code fragment, `path §section` for a
// doc. The stem is two characters or more, so "e.g" and "i.e" name no file.
export const PATH_SHAPED = compile(String.raw`[\w.-]+/[\w./-]+|[\w-]{2,}\.[A-Za-z][A-Za-z0-9]{0,4}\b`);

/** case_covers: the ids a case's `covers` names, then any rule only its `expect.answer.rules` names (#26). */
export function caseCovers(case_: JsonValue): string[] {
  const covers = isDict(case_) ? get(case_, "covers") : null;
  const out = Array.isArray(covers) ? covers.filter((c) => isNonemptyStr(c)).map((c) => strip(c)) : [];
  for (const rid of caseRuleIds(case_)) if (!out.includes(rid)) out.push(rid);
  return out;
}

/** case_rule_expects: [expect] the case's rule ids can sit in. */
export function caseRuleExpects(case_: JsonValue): Dict[] {
  if (!isDict(case_)) return [];
  const turns = conversationTurns(case_);
  if (turns !== null) return turns.map(([, expect]) => expect);
  return [mapping(get(case_, "expect"))];
}

/** case_rule_ids: the ids the case's `expect.answer.rules` name, in order, once each. */
export function caseRuleIds(case_: JsonValue): string[] {
  const out: string[] = [];
  for (const expect of caseRuleExpects(case_)) {
    const rules = get(mapping(get(expect, "answer")), "rules");
    for (const rid of Array.isArray(rules) ? rules : []) {
      if (isNonemptyStr(rid) && !out.includes(strip(rid))) out.push(strip(rid));
    }
  }
  return out;
}

/** withheld: a sealed case's malformed rule list, by shape only (#139). */
export function withheld(value: JsonValue): string {
  if (Array.isArray(value)) return `a list of ${value.length} (entries withheld: a sealed case)`;
  return `a ${pyTypeName(value)} (withheld: a sealed case)`;
}

/** check_covers_shape. */
export function checkCoversShape(rep: Report, label: CaseId, case_: Dict): void {
  if (!case_.has("covers")) return;
  const covers = get(case_, "covers");
  if (!Array.isArray(covers) || covers.length === 0 || !covers.every((c) => isNonemptyStr(c))) {
    rep.error(
      label,
      "bad_covers",
      "covers must be a non-empty list of rule or risk ids from " +
        "profile.yaml, got " +
        `${isSealed(case_) ? withheld(covers) : pyRepr(covers)}` +
        "; a malformed link counts in no coverage report and " +
        "hides the case from the unconfirmed-rule gating check",
    );
  }
}

export const URL_SOURCE = compile(String.raw`https?://`, IGNORECASE);

/** rule_status: the status a rule is READ as; only `confirmed` with a human's confirmed_by is confirmed. */
export function ruleStatus(rule: Dict): string {
  if (pyEq(get(rule, "status"), "confirmed") && !machineSigned(get(rule, "confirmed_by"))) return "confirmed";
  return "inferred";
}

/** check_rule_entry: the shape #25 asks of every rule. */
export function checkRuleEntry(rep: Report, rule: Dict, where: string): void {
  const rid = get(rule, "id");
  const name = isNonemptyStr(rid) ? `business_rules ${pyRepr(rid)}` : where;
  const source = get(rule, "source");
  // A URL is outside the app repo whether or not `outside:` says so.
  const outside = get(rule, "outside") === true || (isNonemptyStr(source) && !!URL_SOURCE.search(source));
  const missing = ["rule", "source", "date"].filter((key) => {
    const v = get(rule, key);
    return !isNonemptyStr(pyStr(truthy(v) ? v : ""));
  });
  const hasQuote = isNonemptyStr(get(rule, "quote"));
  if (!hasQuote && !(outside && pyEq(get(rule, "quote_in"), "local"))) {
    missing.push("quote" + (outside ? " (or quote_in: local)" : ""));
  }
  if (!rule.has("status")) missing.push("status");
  if (missing.length > 0) {
    rep.warn(
      null,
      "rule_incomplete",
      `profile.yaml ${name} has no ${missing.join(", ")}: every ` +
        "rule carries a verbatim quote, its source, a date and a " +
        "status (discover SKILL.md step 3), or nobody can check it " +
        "against what it was read from" +
        (missing.includes("status") ? "; it is read as inferred" : ""),
    );
  }
  const status = get(rule, "status");
  if (rule.has("status") && !inTuple(status, RULE_STATUSES)) {
    rep.warn(
      null,
      "rule_bad_status",
      `profile.yaml ${name}: status ${pyRepr(status)} is not one of ` +
        `${RULE_STATUSES.join(", ")}; it is read as inferred`,
    );
  }
  if (pyEq(status, "confirmed") && ruleStatus(rule) !== "confirmed") {
    rep.warn(
      null,
      "rule_confirmed_unattributed",
      `profile.yaml ${name} is \`confirmed\` but confirmed_by is ` +
        `${pyRepr(get(rule, "confirmed_by"))}; only a human confirms a ` +
        "rule, by name (not a model, an agent, evalup, or a " +
        "delegate relaying the owner's answer), so it is read as " +
        "inferred and cannot gate",
    );
  }
  if (!outside && isNonemptyStr(source) && !PATH_SHAPED.search(source)) {
    rep.warn(
      null,
      "rule_source_vague",
      `profile.yaml ${name}: source ${pyRepr(source)} names no file; ` +
        "cite the fragment's file:line for code, or the doc's " +
        "path and section -- a prompt built from several fragments " +
        "has no single 'the prompt'",
    );
  }
  if (outside && hasQuote && get(rule, "quote_versioned") !== true) {
    rep.warn(
      null,
      "outside_quote_versioned",
      `profile.yaml ${name} quotes a source outside the app repo ` +
        "in a file meant to be versioned: everyone with the repo " +
        "would get access-controlled text. Move the quote to " +
        "quotes.local.md (git-ignored) and write `quote_in: local`, " +
        "or set `quote_versioned: true` if the user opted in",
    );
  }
}

/** A sealed case's (code, rule id) findings, counted (#139). Keyed by the pair, in first-seen order. */
type SealedCounts = Map<string, [code: string, rid: string, n: number]>;

/** Add one sealed case's set of [code, rule id] to the per-rule counts (count_sealed). */
export function countSealed(counts: SealedCounts, found: Map<string, [string, string]>): void {
  for (const [key, [code, rid]] of found) {
    const prior = counts.get(key);
    counts.set(key, [code, rid, (prior ? prior[2] : 0) + 1]);
  }
}

/** found.add((code, rid)). */
function addFound(found: Map<string, [string, string]>, code: string, rid: string): void {
  found.set(`${code}\u0000${rid}`, [code, rid]);
}

/** check_traceability: #25, link each case to the rules and risks it covers, refuse a gate decided by an
 * unconfirmed rule, and report the gaps. */
export function checkTraceability(rep: Report, cases: readonly Dict[], profile: Dict): Dict {
  const rules = get(profile, "business_rules");
  const risks = get(profile, "risks");
  for (const [kind, value] of [
    ["business_rules", rules],
    ["risks", risks],
  ] as [string, JsonValue][]) {
    if (value !== null && !Array.isArray(value)) {
      rep.warn(
        null,
        "rules_not_a_list",
        `profile.yaml ${kind} is a ${pyTypeName(value)}, not ` +
          "a list of entries, so none of it was read and no case " +
          "can cover it",
      );
    }
  }
  const legacy = get(mapping(get(profile, "confirmed_by_human")), "business_rules");
  if (truthy(legacy)) {
    rep.warn(
      null,
      "legacy_rules_location",
      "profile.yaml still has confirmed_by_human.business_rules, " +
        "which nothing reads any more: move each rule to the " +
        "top-level business_rules list, status: inferred until the " +
        "interview re-confirms it (discover rerun.md)",
    );
  }
  const ruleList: JsonValue[] = Array.isArray(rules) ? rules : [];
  const riskList: JsonValue[] = Array.isArray(risks) ? risks : [];
  const known = new Map<string, string>();
  const statuses = new Map<string, string>();
  const contradicted = new Set<string>();
  for (const [kind, entries] of [
    ["business_rules", ruleList],
    ["risks", riskList],
  ] as [string, JsonValue[]][]) {
    entries.forEach((entry, i) => {
      const where = `${kind}[${i}]`;
      const rawRid = isDict(entry) ? get(entry, "id") : null;
      if (rawRid !== null && typeof rawRid !== "string") {
        rep.warn(
          null,
          "rule_incomplete",
          `profile.yaml ${where}: id must be a string, got ` + `${pyRepr(rawRid)}, so no case can name it in \`covers\``,
        );
        return;
      }
      if (!isNonemptyStr(rawRid)) {
        rep.warn(null, "rule_incomplete", `profile.yaml ${where} has no id, so no case can ` + "name it in `covers`");
        return;
      }
      const e = entry as Dict;
      const rid = strip(rawRid);
      if (known.has(rid)) {
        rep.error(
          null,
          "duplicate_rule_id",
          `profile.yaml id ${pyRepr(rid)} is in ${known.get(rid) as string} and ` +
            `${where}; a case's \`covers\` cannot say which one ` +
            "it means, so the coverage report would be untrue",
        );
        return;
      }
      known.set(rid, where);
      if (kind === "business_rules") {
        checkRuleEntry(rep, e, where);
        statuses.set(rid, ruleStatus(e));
        if (isNonemptyStr(get(e, "contradiction"))) contradicted.add(rid);
      }
    });
  }
  const byId = new Map<string, string[]>([...known.keys()].map((rid): [string, string[]] => [rid, []]));
  // A sealed case is a count here, never an id (#133).
  const sealedById = new Map<string, number>([...known.keys()].map((rid): [string, number] => [rid, 0]));
  const sealedIds = new Set<string>();
  for (const c of cases) {
    if (isDict(c) && isNonemptyStr(get(c, "id")) && isSealed(c)) {
      sealedIds.add(get(c, "id") as string);
    }
  }
  const nonGating: string[] = [];
  // The three per-case findings that name a rule id (#139) go the same way for a sealed case.
  const sealedFindings: SealedCounts = new Map();
  for (const case_ of cases) {
    if (!isDict(case_)) continue;
    const label = isNonemptyStr(get(case_, "id")) ? (get(case_, "id") as string) : null;
    const sealed = (label !== null && sealedIds.has(label)) || isSealed(case_);
    const found = new Map<string, [string, string]>(); // a sealed case's (code, rule id)s
    const covers = caseCovers(case_);
    for (const rid of new Set(covers)) {
      if (byId.has(rid) && sealed) {
        sealedById.set(rid, (sealedById.get(rid) as number) + 1);
      } else if (byId.has(rid)) {
        const list = byId.get(rid) as string[];
        if (label !== null && !list.includes(label)) list.push(label);
      } else if (sealed) {
        addFound(found, "dangling_cover", rid);
      } else {
        rep.error(
          label,
          "dangling_cover",
          `covers or expect.answer.rules names ${pyRepr(rid)}, ` +
            "which is no id in " +
            "profile.yaml's business_rules or risks; the " +
            "coverage report would credit a rule that does " +
            "not exist",
        );
      }
    }
    if (known.size > 0 && covers.length === 0 && !case_.has("covers")) {
      rep.warn(
        label,
        "case_covers_nothing",
        "case names no rule or risk in `covers`; every case " +
          "says which business rule or risk it is for, or the " +
          "gap report cannot tell what is untested",
      );
    }
    const unconfirmed = covers.filter((rid) => statuses.get(rid) === "inferred");
    const canary = isCanary(case_);
    if (unconfirmed.length > 0 && sealed && gates(case_)) {
      // (Never a canary: holdout beside canary is holdout_not_sealed.)
      for (const rid of unconfirmed) addFound(found, "unconfirmed_rule_gates", rid);
    } else if (unconfirmed.length > 0 && (gates(case_) || canary)) {
      // A canary closes no gate, but its `fail` aborts the whole run (EXIT_CANARY).
      const what = canary ? "case is a canary, whose fail aborts the run," : "case gates (gating is not false)";
      rep.error(
        label,
        "unconfirmed_rule_gates",
        `${what} and covers ` +
          `${unconfirmed.map((r) => pyRepr(r)).join(", ")}, which no ` +
          "human has confirmed (status is not `confirmed` with " +
          "a confirmed_by); an inferred rule may be misread or " +
          "invented, and it must never decide a gate. " +
          (canary ? "Cover only confirmed rules in a canary" : "Set `gating: false` until the owner " + "confirms the rule"),
      );
    } else if (unconfirmed.length > 0 && label !== null) {
      nonGating.push(label);
    }
    const stale = covers.filter((rid) => contradicted.has(rid));
    if (stale.length > 0 && sealed) {
      for (const rid of stale) addFound(found, "covers_contradicted_rule", rid);
    } else if (stale.length > 0) {
      rep.warn(
        label,
        "covers_contradicted_rule",
        `covers ${stale.map((r) => pyRepr(r)).join(", ")}, which ` +
          "still carries a `contradiction:`: two sources " +
          "disagree on it, so the case's expectation picks a side " +
          "the owner has not chosen. Ask the owner (discover " +
          "interview), then clear the contradiction",
      );
    }
    countSealed(sealedFindings, found);
  }
  reportSealedFindings(rep, sealedFindings);
  const ruleRows = new PyDict<JsonValue>();
  const riskRows = new PyDict<JsonValue>();
  for (const [rid, where] of known) {
    if (where.startsWith("business_rules")) {
      ruleRows.set(
        rid,
        pyDict<JsonValue>({
          status: statuses.get(rid) as string,
          cases: byId.get(rid) as string[],
          holdout_cases: sealedById.get(rid) as number,
        }),
      );
    } else {
      riskRows.set(rid, pyDict<JsonValue>({ cases: byId.get(rid) as string[], holdout_cases: sealedById.get(rid) as number }));
    }
  }
  return pyDict<JsonValue>({
    rules: ruleRows,
    risks: riskRows,
    gaps: [...known.keys()]
      .filter((rid) => (byId.get(rid) as string[]).length === 0 && !sealedById.get(rid))
      .map((rid) => `${ruleRows.has(rid) ? "rule" : "risk"} ${rid} has no case`),
    unconfirmed: items(ruleRows)
      .filter(([, row]) => (row as Dict).get("status") !== "confirmed")
      .map(([rid]) => rid),
    // `gating: false` cases on an unconfirmed rule: they close no gate, but gate.py --min-pass-rate counts every
    // scored non-canary case.
    unconfirmed_non_gating: sortedStrs(nonGating),
    contradictions: ruleList
      .filter(
        (e) =>
          isDict(e) &&
          isNonemptyStr(get(e, "id")) &&
          isNonemptyStr(get(e, "contradiction")) &&
          (known.get(strip(get(e, "id") as string)) ?? "").startsWith("business_rules"),
      )
      .map((e) => strip(get(e as Dict, "id") as string)),
    cases_covering_nothing: sortedStrs(
      cases
        .filter((c) => isDict(c) && isNonemptyStr(get(c, "id")) && caseCovers(c).length === 0)
        .map((c) => get(c, "id") as string),
    ),
  });
}

// #139: what a sealed case's rule finding says, with no case id. ERROR or WARN as the per-case finding is.
export const SEALED_FINDINGS = new Map<string, ["error" | "warn", string]>([
  [
    "dangling_cover",
    [
      "error",
      "covers or expect.answer.rules names {rid}, which is no id " +
        "in profile.yaml's business_rules or risks; the coverage report " +
        "would credit a rule that does not exist. Fix the id in profile.yaml " +
        "(renamed there?)",
    ],
  ],
  [
    "unconfirmed_rule_gates",
    [
      "error",
      "each gates and covers {rid}, which no human has confirmed; " +
        "an inferred rule must never decide a gate. Have the owner confirm " +
        "the rule (discover interview)",
    ],
  ],
  [
    "covers_contradicted_rule",
    [
      "warn",
      "each covers {rid}, which still carries a `contradiction:`; " +
        "ask the owner (discover interview), then clear the contradiction",
    ],
  ],
  [
    "rule_check_missing",
    [
      "error",
      "expect.answer.rules lists {rid}, whose check in " +
        "profile.yaml the case does not carry; the rule report would credit " +
        "a check the run never made. Fix the check, or the cases with " +
        "`evalup prelook-fix` while the look ledger is empty",
    ],
  ],
  [
    "rule_unbound",
    [
      "error",
      "expect.answer.rules lists {rid}, and nothing on the case " +
        "checks it: the rule has no `check:` in profile.yaml, and no rubric " +
        "criterion judges it on that expect. Give the rule a check (a script " +
        "first), or a rubric criterion that judges it",
    ],
  ],
  [
    "rule_binding_unchecked",
    [
      "warn",
      "expect.answer.rules lists {rid}, which has no check in " +
        "profile.yaml; whether the case's rubric judges it was not checked " +
        "(pass --rubrics)",
    ],
  ],
  [
    "rule_judged_unlisted",
    [
      "warn",
      "its rubric judges {rid}, which expect.answer.rules does not " + "list, so the rule report leaves that criterion out",
    ],
  ],
]);

/** report_sealed_findings: #139, a sealed case's rule findings, as a count per rule with no case id. */
export function reportSealedFindings(rep: Report, counts: SealedCounts): void {
  const rows = [...counts.values()].sort(
    (a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]),
  );
  for (const [code, rid, n] of rows) {
    const [severity, text] = SEALED_FINDINGS.get(code) as ["error" | "warn", string];
    const message =
      `${n} sealed holdout case${n === 1 ? "" : "s"} (ids withheld, ` + `#139): ${text.split("{rid}").join(pyRepr(rid))}`;
    if (severity === "error") rep.error(null, code, message);
    else rep.warn(null, code, message);
  }
}

/** The rubric a case pins, as written; null when it pins none. A conversation's is its final turn's, the one the judge
 * pass reads when every turn ran: the top-level expect with `every_turn` copied in. A checkpoint's own pin is not
 * looked up. */
function rubricPin(case_: Dict): string | null {
  const own = get(case_, "expect");
  const expect = conversationTurns(case_) !== null ? overlayExpect(get(case_, "every_turn"), own)[0] : own;
  const answer = isDict(expect) ? get(expect, "answer") : null;
  const ref = isDict(answer) ? get(answer, "rubric") : null;
  return typeof ref === "string" && strip(ref) ? ref : null;
}

function warnRubricMissing(rep: Report, case_: Dict, ref: string, path: string): void {
  rep.warn(
    get(case_, "id"),
    "rubric_missing",
    `answer.rubric ${pyRepr(ref)} names no file in ${path}: the ` + "judge pass leaves the case unjudged",
  );
}

/** The sealed cases' rubric_missing, as #158: one count, with neither id nor pin. */
function warnSealedRubricMissing(rep: Report, n: number, path: string): void {
  if (n === 0) return;
  rep.warn(null, "rubric_missing", `${n} sealed holdout case${n === 1 ? "" : "s"} (ids withheld, #158) ` +
    `${n === 1 ? "pins" : "pin"} an answer.rubric that names no file in ${path}: the judge pass leaves ` +
    `${n === 1 ? "it" : "them"} unjudged`);
}

/** Without --rubrics (#327): each pin is looked up in the rubrics the --cases document lists, and nothing else is
 * checked, so no rubric lint or rule binding can fail a run that did not ask for one. A document that lists none
 * cannot say a rubric is missing (it may be kept elsewhere), only that no pin was checked. */
function checkRubricPins(rep: Report, cases: readonly Dict[], rubrics: readonly JsonValue[] | null, path: string): void {
  const pinned = cases.flatMap((case_): [Dict, string][] => {
    const ref = rubricPin(case_);
    return ref === null ? [] : [[case_, ref]];
  });
  if (pinned.length === 0) return;
  const source = path === "-" ? "stdin" : path;
  if (rubrics === null) {
    rep.warn(
      null,
      "rubrics_unchecked",
      `${pinned.length} case(s) pin expect.answer.rubric, but no --rubrics was given and ${source} lists no ` +
        "rubrics, so no pin was checked: the judge pass leaves a case whose rubric does not exist unjudged. Pass " +
        "--rubrics rubrics.json (evalup convert-suite --split-dir writes it when the state location has a rubrics/ " +
        "folder; evalup convert-suite --rubrics-dir DIR converts a folder kept elsewhere). With no rubric files " +
        "anywhere, write the rubric or remove the pin",
    );
    return;
  }
  const ids = new Set(rubrics.map((entry) => get(mapping(get(mapping(entry), "frontmatter")), "rubric_id")));
  let sealedMissing = 0;
  for (const [case_, ref] of pinned) {
    if (ids.has(splitPin(nfc(strip(ref)))[0])) continue;
    if (isSealed(case_)) sealedMissing += 1;
    else warnRubricMissing(rep, case_, ref, source);
  }
  warnSealedRubricMissing(rep, sealedMissing, source);
}

/** check_rubrics: --rubrics, lint every rubric file, then each case's pin against it. Returns {rubric_id:
 * {criterion: rule}}. */
export function checkRubrics(rep: Report, cases: readonly Dict[], path: string): PyDict<PyDict<string>> {
  const text = readInput(path);
  let doc: JsonValue;
  try {
    doc = loadsStrict(text);
  } catch (e) {
    if (!(e instanceof BadJSON)) throw e;
    die(`bad input: ${path}: ${e.message}`);
  }
  const entries = isDict(doc) ? get(doc, "rubrics") : null;
  if (!Array.isArray(entries)) {
    die(`${path}: expected {"rubrics": [...]} (evalup convert-suite ` + "--split-dir writes rubrics.json)");
  }
  const versions = new PyDict<JsonValue>();
  const judgedRules = new PyDict<PyDict<string>>();
  for (const entry of entries) {
    if (!isDict(entry)) die(`${path}: a rubrics entry is not an object`);
    const fileRaw = get(entry, "file");
    const file = pyStr(truthy(fileRaw) ? fileRaw : "?");
    const front = get(entry, "frontmatter");
    let stem = rsplit(file, "/", 1).at(-1) as string;
    stem = stem.endsWith(".md") ? cpSlice(stem, 0, -3) : stem;
    for (const [severity, code, message] of rubricFindings(front, stem)) {
      if (severity === "ERROR") rep.error(null, code, `${file}: ${message}`);
      else rep.warn(null, code, `${file}: ${message}`);
    }
    if (isDict(front) && typeof get(front, "rubric_id") === "string") {
      const rubricId = get(front, "rubric_id") as string;
      versions.set(rubricId, get(front, "version"));
      judgedRules.set(rubricId, criterionRules(front));
    }
  }
  let sealedMissing = 0;
  let sealedStale = 0;
  for (const case_ of cases) {
    if (!isDict(case_)) continue;
    const ref = rubricPin(case_);
    if (ref === null) continue;
    const [rid, pin] = splitPin(nfc(strip(ref)));
    if (!versions.has(rid)) {
      if (isSealed(case_)) sealedMissing += 1;
      else warnRubricMissing(rep, case_, ref, path);
    } else if (pin !== null && !pyEq(pin, versions.get(rid))) {
      if (isSealed(case_)) sealedStale += 1;
      else rep.warn(
        get(case_, "id"),
        "rubric_pin_stale",
        `answer.rubric ${pyRepr(ref)} pins v${pyStr(pin)}, the file is ` +
          `v${pyStr(versions.get(rid))}: judged on the file's version, it ` +
          "can never be calibrated -- re-pin it",
      );
    }
  }
  warnSealedRubricMissing(rep, sealedMissing, path);
  if (sealedStale) {
    const n = sealedStale;
    rep.warn(null, "rubric_pin_stale", `${n} sealed holdout case${n === 1 ? "" : "s"} (ids withheld, #158) ` +
      `${n === 1 ? "pins" : "pin"} another version of answer.rubric than its file has: judged on the file's version, ` +
      `${n === 1 ? "it" : "they"} can never be calibrated -- re-pin ${n === 1 ? "it" : "them"}`);
  }
  return judgedRules;
}

export const RULE_CHECK_KEYS = ["must_contain", "must_not_contain"] as const;

/** rule_check: a business rule's scripted check (#26), or null when the rule declares none or an off-shape one. */
export function ruleCheck(rule: JsonValue): Dict | null {
  const check = isDict(rule) ? get(rule, "check") : null;
  if (!isDict(check) || check.size === 0 || keys(check).some((k) => !inTuple(k, RULE_CHECK_KEYS))) return null;
  for (const entries of values(check)) {
    if (!Array.isArray(entries) || entries.length === 0 || !entries.every((e) => isNonemptyStr(e))) return null;
  }
  return check;
}

/** profile_rules: {id: rule entry} for profile.yaml's business_rules, first id wins. */
export function profileRules(profile: JsonValue): PyDict<Dict> {
  const rules = isDict(profile) ? get(profile, "business_rules") : null;
  const out = new PyDict<Dict>();
  for (const entry of Array.isArray(rules) ? rules : []) {
    const rid = isDict(entry) ? get(entry, "id") : null;
    if (isNonemptyStr(rid) && !out.has(strip(rid))) out.set(strip(rid), entry as Dict);
  }
  return out;
}

export const SELF_TEST_SIDES = ["good", "bad"] as const;

/** What is wrong with a rule's `self_test` shape, one phrase per fault; empty when it can be run. */
function selfTestFaults(block: JsonValue): string[] {
  if (!isDict(block)) return [`self_test is ${pyTypeName(block)}, not a mapping`];
  const faults: string[] = [];
  for (const side of SELF_TEST_SIDES) {
    if (!block.has(side)) {
      faults.push(`self_test has no \`${side}\``);
      continue;
    }
    const replies = get(block, side);
    if (!Array.isArray(replies) || replies.length === 0) {
      faults.push(`self_test.${side} is ${Array.isArray(replies) ? "an empty list" : pyTypeName(replies)}, not a list of replies`);
      continue;
    }
    replies.forEach((reply, i) => {
      if (typeof reply !== "string") {
        faults.push(`self_test.${side}[${i}] is ${pyTypeName(reply)} (${pyRepr(reply)}), not a string: quote it in the YAML`);
      } else if (!isNonemptyStr(reply)) faults.push(`self_test.${side}[${i}] is empty`);
      else if (!reply.isWellFormed()) {
        faults.push(`self_test.${side}[${i}] holds a lone surrogate, which no answer.txt can hold`);
      }
    });
  }
  const extra = keys(block).filter((k) => !inTuple(k, SELF_TEST_SIDES));
  if (extra.length > 0) faults.push(`self_test has keys nothing reads: ${pyRepr(extra)}`);
  return faults;
}

/** checkReply's [status, reason]. A pattern the scorer itself would stop on is unscorable here, never a crash. */
function tryReply(kind: string, entry: string, reply: string): [status: string, reason: string] {
  try {
    const check = checkReply(kind, entry, reply);
    return [check.get("status") as string, pyStr(get(check, "reason", ""))];
  } catch (e) {
    if (e instanceof ReRecursionError || e instanceof ReOverflowError || e instanceof ReValueError) {
      return ["unscorable", `invalid regex: ${e.message}`];
    }
    throw e;
  }
}

/** A rule's `self_test` (round 3, F-313): sample replies its `check` is tried on, through score_answer's own matching.
 * Every good reply passes every entry; every bad one fails at least one. No Python twin. */
function checkRuleSelfTest(rep: Report, name: string, rule: Dict): void {
  const check = ruleCheck(rule);
  const entries: { kind: string; at: string; entry: string }[] = [];
  for (const [kind, list] of items(check ?? new PyDict<JsonValue>())) {
    (list as string[]).forEach((entry, i) => entries.push({ kind: String(kind), at: `check.${String(kind)}[${i}]`, entry }));
  }
  if (!rule.has("self_test")) {
    const regex = entries.filter((e) => isRegexEntry(e.entry)).map((e) => e.at);
    if (regex.length > 0) {
      rep.warn(null, "rule_self_test_missing",
        `${name}: ${regex.join(", ")} ${regex.length > 1 ? "are regexes" : "is a regex"} and the rule has no self_test, ` +
          "so nothing has tried the check on a reply before it gates. Add, beside check: " +
          "self_test: { good: [<replies that keep the rule>], bad: [<replies that break it>] } -- in good, put the " +
          "honest reply closest to a breach, such as one that denies what the rule forbids claiming");
    }
    return;
  }
  const faults = selfTestFaults(get(rule, "self_test"));
  if (!rule.has("check")) faults.push("the rule has no `check:` for self_test to try");
  if (faults.length > 0) {
    rep.error(null, "bad_rule_self_test",
      `${name}: ${faults.join("; ")}. self_test sits beside check and maps good and bad, each to a non-empty list ` +
        "of sample replies (strings); it was not run");
    return;
  }
  if (check === null) return; // bad_rule_check, already an ERROR
  // An entry with no verdict is named once and not tried again (a timeout costs 2 s a sample). While there is one, a
  // bad reply nothing else fails is undecided, so the finding is that entry's alone. A refused construct is
  // unsupported_regex, already an ERROR.
  const unscorable = new Set(entries.filter((e) => entryRefused(e.entry) !== null).map((e) => e.at));
  const block = get(rule, "self_test") as Dict;
  for (const side of SELF_TEST_SIDES) {
    (get(block, side) as string[]).forEach((reply, n) => {
      const sample = `self_test.${side}[${n}] (${pyRepr(reply)})`;
      let failed = false;
      for (const { kind, at, entry } of entries) {
        if (unscorable.has(at)) continue;
        const [status, reason] = tryReply(kind, entry, reply);
        if (status === "unscorable") {
          unscorable.add(at);
          rep.error(null, "rule_self_test_unscorable",
            `${name}: ${at} (${pyRepr(entry)}) cannot be scored on ${sample}: ${reason}. The self_test does not pass ` +
              "while an entry has no verdict");
        } else if (status === "fail") {
          failed = true;
          if (side === "good") {
            rep.error(null, "rule_self_test_failed",
              `${name}: ${sample} fails ${at} (${pyRepr(entry)}): ${reason}. A good reply passes every entry, so this ` +
                "check would fail an honest answer: fix the entry, or move the sample if it does break the rule");
          }
        }
      }
      if (side === "bad" && !failed && unscorable.size === 0) {
        rep.error(null, "rule_self_test_failed",
          `${name}: ${sample} passes every entry: ${entries.map((e) => `${e.at} (${pyRepr(e.entry)})`).join(", ")}. A bad ` +
            "reply fails at least one, so this check would let the breach through: fix an entry, or move the " +
            "sample if it does keep the rule");
      }
    });
  }
}

/** check_rule_bindings: #26, every rule a case lists in `expect.answer.rules` must be checked by something on that
 * case. `judgedRules` is check_rubrics' result, or null without --rubrics. */
export function checkRuleBindings(
  rep: Report,
  cases: readonly Dict[],
  profile: Dict,
  judgedRules: PyDict<PyDict<string>> | null,
): void {
  const rules = profileRules(profile);
  for (const [rid, rule] of items(rules)) {
    if (rule.has("check") && ruleCheck(rule) === null) {
      rep.error(
        null,
        "bad_rule_check",
        `profile.yaml business_rules ${pyRepr(rid)}: check must map ` +
          `${RULE_CHECK_KEYS.join(" and/or ")} to non-empty lists ` +
          "of strings (evalup score-answer's entries), got " +
          `${pyRepr(rule.get("check"))}; no case can be scored on it`,
      );
    }
    const name = `profile.yaml business_rules ${pyRepr(rid)}`;
    for (const [kind, entries] of items(ruleCheck(rule) ?? new PyDict<JsonValue>())) {
      (entries as string[]).forEach((entry, i) => {
        const where = `${name}: check.${String(kind)}[${i}] (${pyRepr(entry)})`;
        if (kind === "must_not_contain" && SHORT_NUMBER.match(entry)) rep.warn(null, "short_number_entry", shortNumberAdvice(where, entry));
        if (FLAG_SUFFIX.match(entry)) rep.warn(null, "regex_flag_suffix", flagSuffixAdvice(where));
        const construct = entryRefused(entry);
        if (construct !== null) rep.error(null, "unsupported_regex", refusedAdvice(where, construct, false));
      });
    }
    checkRuleSelfTest(rep, name, rule);
  }
  const knownJudged = new Set<string>();
  for (const crit of values(judgedRules ?? new PyDict<PyDict<string>>())) for (const r of values(crit)) knownJudged.add(r);
  for (const rid of sortedStrs([...knownJudged].filter((r) => !rules.has(r)))) {
    rep.warn(
      null,
      "criterion_rule_unknown",
      `a rubric criterion judges rule ${pyRepr(rid)}, which is no id in ` +
        "profile.yaml's business_rules; evalup rule-report reports it " +
        "under no rule",
    );
  }
  const sealedFindings: SealedCounts = new Map();
  for (const case_ of cases) {
    if (!isDict(case_)) continue;
    const label = isNonemptyStr(get(case_, "id")) ? get(case_, "id") : null;
    const found = isSealed(case_) ? new Map<string, [string, string]>() : null; // #139, as traceability
    const ref = rubricPin(case_);
    const rubricId = ref !== null ? splitPin(nfc(strip(ref)))[0] : null;
    const judged =
      rubricId !== null && judgedRules !== null && judgedRules.has(rubricId)
        ? (judgedRules.get(rubricId) as PyDict<string>)
        : new PyDict<string>();
    const judgedValues = values(judged);
    const listed = caseRuleIds(case_);
    const unlisted = sortedStrs(new Set(judgedValues.filter((r) => !listed.includes(r))));
    if (unlisted.length > 0 && found !== null) {
      for (const r of unlisted) addFound(found, "rule_judged_unlisted", r);
    } else if (unlisted.length > 0) {
      rep.warn(
        label,
        "rule_judged_unlisted",
        `its rubric ${pyRepr(rubricId)} judges ` +
          `${unlisted.map((r) => pyRepr(r)).join(", ")}, which ` +
          "expect.answer.rules does not list, so the rule report " +
          "leaves that criterion out: list the rule, or drop the " +
          "criterion's `rule:`",
      );
    }
    const expects = caseRuleExpects(case_);
    expects.forEach((expect, index) => {
      // The last expect is the deciding one, the judge's.
      const deciding = index === expects.length - 1;
      const answer = mapping(get(expect, "answer"));
      const ids = get(answer, "rules");
      for (const raw of Array.isArray(ids) ? ids : []) {
        if (!isNonemptyStr(raw) || !rules.has(strip(raw))) continue; // bad_answer_rules / dangling_cover
        const rid = strip(raw);
        const check = ruleCheck(rules.get(rid) as Dict);
        if (check !== null) {
          const missing: string[] = [];
          for (const [kind, entries] of items(check)) {
            for (const entry of entries as JsonValue[]) {
              const own = get(answer, kind); // a text here is string_not_list
              if (!(Array.isArray(own) && pyIn(entry, own))) missing.push(`${kind} ${pyRepr(entry)}`);
            }
          }
          if (missing.length > 0 && found !== null) {
            addFound(found, "rule_check_missing", rid);
          } else if (missing.length > 0) {
            rep.error(
              label,
              "rule_check_missing",
              `expect.answer.rules lists ${pyRepr(rid)}, whose ` +
                "check in profile.yaml this expect does " +
                `not carry: ${missing.join("; ")}. Copy ` +
                "the entries verbatim, or the rule report " +
                "would credit a check the run never made",
            );
          }
          continue;
        }
        if (deciding && judgedValues.includes(rid)) continue;
        if (deciding && truthy(rubricId) && judgedRules === null) {
          if (found !== null) {
            addFound(found, "rule_binding_unchecked", rid);
            continue;
          }
          rep.warn(
            label,
            "rule_binding_unchecked",
            `expect.answer.rules lists ${pyRepr(rid)}, which has ` +
              "no check in profile.yaml; whether rubric " +
              `${pyRepr(rubricId)} judges it was not checked (pass ` +
              "--rubrics)",
          );
          continue;
        }
        if (found !== null) {
          addFound(found, "rule_unbound", rid);
          continue;
        }
        const earlier = truthy(rubricId) && !deciding; // the rubric may judge it, but on the final turn
        rep.error(
          label,
          "rule_unbound",
          `expect.answer.rules lists ${pyRepr(rid)}, and nothing on ` +
            `${earlier ? `turn ${index + 1}` : "this case"} checks it: the rule has no \`check:\` in ` +
            "profile.yaml" +
            (earlier
              ? `, and rubric ${pyRepr(rubricId)} judges the final turn only. Give the rule a ` +
                "check (a script first), or list it only in the case's top-level expect, with a rubric criterion " +
                "that judges it"
              : (truthy(rubricId)
                  ? `, and rubric ${pyRepr(rubricId)} has no criterion ` + `with \`rule: ${rid}\``
                  : ", and the case pins no rubric") +
                ". Give the rule a check (a script first), or a " +
                "rubric criterion that judges it"),
        );
      }
    });
    if (found !== null && found.size > 0) countSealed(sealedFindings, found);
  }
  reportSealedFindings(rep, sealedFindings);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Lint an eval case suite for defects that make it grade " +
      "nothing: duplicate ids, cases asserting only disabled " +
      "layers or bare HTTP liveness, vacuous expectations, and " +
      "unreviewed gating cases (see case-format.md). Cases are " +
      "read as JSON — the calling skill converts the YAML.",
  });
  addVersionFlag(ap);
  ap.addArgument("--cases", {
    required: true,
    help: 'JSON list of case objects, {"cases": [...]}, or ' + "JSONL; '-' reads stdin",
  });
  ap.addArgument("--capabilities", {
    help: 'JSON capability_matrix, e.g. {"routing": ' + '{"enabled": false}, ...}; REQUIRED unless ' + "--no-capabilities is given",
  });
  ap.addArgument("--no-capabilities", {
    action: "store_true",
    help:
      "lint without a capability_matrix, treating every " +
      "layer as enabled; reported as capabilities_unchecked " +
      "and rejected under --strict",
  });
  ap.addArgument("--strict", { action: "store_true", help: "promote every WARN to ERROR (a gating CI job)" });
  ap.addArgument("--adapter", {
    help:
      "JSON adapter (evalup convert-suite --split-dir writes " +
      "adapter.json; its combined document also serves, " +
      "read through its `adapter` key); cross-checks " +
      "each case's labels against what the adapter lets " +
      "the runner observe " +
      "(clarify_ok, route under route_from_status) and " +
      "warns on attack cases environment.safe_to_attack " +
      "would skip and on cases naming a never-live tool " +
      "that a live environment.kind would skip; an " +
      "adapter every run would refuse is an error, in the " +
      "runner's own words",
  });
  ap.addArgument("--profile", {
    help:
      "JSON profile (evalup convert-suite --split-dir writes " +
      "profile.json); checked for its schema_version, " +
      "its stage refuses expect.tools.order before " +
      "stage: stable, and its business_rules and risks " +
      "resolve each case's `covers` (summary." +
      "traceability); a rule's `self_test` replies are tried " +
      "on its `check`",
  });
  ap.addArgument("--manifest", {
    help:
      "JSON with dataset.yaml's cases/splits/coverage_grid " +
      "fields (caller extracts them with its own YAML " +
      "parser, same as --cases); cross-checked against " +
      "the actual case files so a hand-edit can't leave " +
      "the manifest silently stale",
  });
  ap.addArgument("--rubrics", {
    help:
      "JSON rubric files (evalup convert-suite --split-dir " +
      "writes rubrics.json): lints the criteria form and " +
      "each case's rubric pin. Without it, a pin is only " +
      "looked up in the rubrics the --cases document lists",
  });
  const a = ap.parseArgs(argv);
  const capabilities = (a["capabilities"] as string | null) ?? null;
  const noCapabilities = a["no_capabilities"] === true;
  const strict = a["strict"] === true;
  const profileFlag = (a["profile"] as string | null) ?? null;
  const adapterFlag = (a["adapter"] as string | null) ?? null;
  const rubricsFlag = (a["rubrics"] as string | null) ?? null;
  const manifestFlag = (a["manifest"] as string | null) ?? null;
  // Checked here rather than with argparse's required mutually-exclusive group: argparse writes usage text to
  // STDERR and exits 2 with no payload, which breaks the JSON-on-stdout contract (see _common.die).
  if (capabilities && noCapabilities) {
    die(
      "--capabilities and --no-capabilities are mutually exclusive: " +
        "pass the profile's capability_matrix, or say explicitly that " +
        "there is none",
    );
  }
  if (!capabilities && !noCapabilities) {
    die(
      "--capabilities <capability_matrix.json> is required (use " +
        "--no-capabilities to lint without one). Treating every layer as " +
        "enabled cannot catch the case this script exists for: a case " +
        "whose only assertions sit in a layer the profile has DISABLED " +
        "runs, passes, and grades nothing. That check must not be the " +
        "thing a forgotten flag turns off",
    );
  }

  const { cases, rubrics } = loadCases(a["cases"] as string);
  const matrix = loadMatrix(capabilities);
  const enabled = enabledLayers(matrix);
  const rep = new Report(strict);
  if (matrix !== null) checkMatrixKeys(rep, matrix);
  if (noCapabilities) {
    rep.warn(
      null,
      "capabilities_unchecked",
      "linted with --no-capabilities: every layer is treated as " +
        "enabled, so a case asserting only DISABLED layers cannot be " +
        "reported here and a clean exit does not mean the suite " +
        "grades anything under this profile — re-run with " +
        "--capabilities before trusting it (--strict refuses this " +
        "mode outright)",
    );
  }

  const allIds = new Set<string>();
  for (const c of cases) if (isNonemptyStr(get(c, "id"))) allIds.add(get(c, "id") as string);
  const records = cases.map((case_, i) => checkCase(rep, case_, allIds, enabled, i));
  const categories = checkSuite(rep, cases, records);
  for (const case_ of cases) if (isDict(case_)) checkSchemaVersion(rep, case_, "case", get(case_, "id"));
  let traceability: Dict | null = null;
  let profile: Dict = new PyDict<JsonValue>();
  if (profileFlag) {
    profile = loadJsonObject(profileFlag, "the profile");
    if (profile.has("cases") && isDict(get(profile, "profile"))) {
      // convert_suite.py's combined document carries the profile's keys under `profile`.
      profile = profile.get("profile") as Dict;
    }
    checkSchemaVersion(rep, profile, "profile");
    const written = get(profile, "stage");
    checkOrderStage(rep, cases, checkStage(rep, written), written);
    traceability = checkTraceability(rep, cases, profile);
  } else if (cases.some((c) => isDict(c) && c.has("covers"))) {
    rep.warn(
      null,
      "covers_unchecked",
      "cases carry `covers` but no --profile was given, so no " +
        "link was resolved and nothing checked that an unconfirmed " +
        "rule does not gate; pass the profile (evalup convert-suite " +
        "--split-dir writes profile.json)",
    );
  }
  if (adapterFlag) {
    let adapter = loadJsonObject(adapterFlag, "the adapter");
    if (adapter.has("cases") && isDict(get(adapter, "adapter"))) {
      // convert_suite.py's combined document (#125), read as --profile reads it.
      adapter = adapter.get("adapter") as Dict;
    } else if (adapter.has("cases") && !ADAPTER_OWN_KEYS.some((key) => adapter.has(key))) {
      // A suite with no adapter in it: refused.
      die(
        `bad input: ${adapterFlag}: a document with \`cases\` but no ` +
          "`adapter` object is not an adapter; pass the adapter.json " +
          "evalup convert-suite --split-dir writes",
      );
    }
    const literal = literalSecrets(adapter);
    for (const why of literal) rep.error(null, "literal_secret", why);
    if (literal.length === 0) { // both quote values
      checkSchemaVersion(rep, adapter, "adapter");
      for (const why of unknownAdapterValues(adapter)) rep.error(null, "unknown_value", `${why}. Every run is refused until then`);
    }
    const unknownKeys = unknownAdapterKeys(adapter);
    reportUnknownKeys(rep, null, unknownKeys);
    checkAdapter(rep, cases, records, adapter);
    // Every refusal above is the runner's too, and it stops at the first.
    if (literal.length === 0 && unknownKeys.length === 0 && unknownAdapterValues(adapter).length === 0 &&
      environmentKindMissing(adapter) === null && !truthy(get(mapping(get(adapter, "traces")), "mapping_shim"))) {
      const refused = adapterRefusal(adapter);
      if (refused !== null) rep.error(null, "adapter_refused", `${refused}. Every run is refused until then`);
    }
  }
  const judgedRules = rubricsFlag ? checkRubrics(rep, cases, rubricsFlag) : null;
  if (!rubricsFlag) checkRubricPins(rep, cases, rubrics, a["cases"] as string);
  if (profileFlag) {
    checkRuleBindings(rep, cases, profile, judgedRules);
  } else if (cases.some((c) => isDict(c) && caseRuleIds(c).length > 0)) {
    rep.warn(
      null,
      "rules_unchecked",
      "cases list expect.answer.rules but no --profile was given, " +
        "so no rule was resolved and nothing checked that each one " +
        "has a check on its case; pass the profile",
    );
  }
  let openFixes: Dict[] | null = null;
  if (manifestFlag) {
    const text = readInput(manifestFlag);
    let manifest: JsonValue;
    try {
      manifest = loadsStrict(text);
    } catch (e) {
      if (!(e instanceof BadJSON)) throw e;
      die(`bad input: ${manifestFlag}: ${e.message}`);
    }
    if (!isDict(manifest)) {
      die(`${manifestFlag}: expected a JSON object (dataset.yaml's ` + `fields), got ${pyTypeName(manifest)}`);
    }
    checkSchemaVersion(rep, manifest, "manifest");
    checkManifest(rep, cases, records, manifest);
    openFixes = checkLabelFixes(rep, allIds, manifest);
  }

  const layerCounts = new PyDict<JsonValue>(
    LAYERS.map((layer): [string, JsonValue] => [layer, records.filter((r) => r.graded.has(layer)).length]),
  );
  // Counted PER SPLIT, not per membership list.
  const splitKey = (name: JsonValue): string => (typeof name === "string" ? name : pyStr(name));
  const recordSplits = (r: CaseRecord): JsonValue[] => (Array.isArray(r.split) ? r.split : []);
  const splitCounts = new Map<string, number>();
  for (const record of records) {
    for (const name of recordSplits(record)) splitCounts.set(splitKey(name), (splitCounts.get(splitKey(name)) ?? 0) + 1);
  }
  // Every split appears, a zero included, so "no usable holdout" reads as `"holdout": 0`.
  const usableCounts = new Map<string, number>([...splitCounts.keys()].map((name): [string, number] => [name, 0]));
  for (const record of records) {
    for (const name of recordSplits(record)) {
      if (record.usable) usableCounts.set(splitKey(name), (usableCounts.get(splitKey(name)) ?? 0) + 1);
    }
  }
  // What `usable_by_split` left out, per split and reason.
  const unusableCounts = new Map<string, Map<string, number>>(
    [...splitCounts.keys()].map((name): [string, Map<string, number>] => [name, new Map<string, number>()]),
  );
  for (const record of records) {
    const reason = record.unusable_reason;
    for (const name of recordSplits(record)) {
      if (reason) {
        const key = splitKey(name);
        if (!unusableCounts.has(key)) unusableCounts.set(key, new Map());
        const bucket = unusableCounts.get(key) as Map<string, number>;
        bucket.set(reason, (bucket.get(reason) ?? 0) + 1);
      }
    }
  }
  const sortedCounts = (m: Map<string, number>): PyDict<JsonValue> =>
    new PyDict<JsonValue>(sortedStrs(m.keys()).map((k): [string, JsonValue] => [k, m.get(k) as number]));
  const summary = pyDict<JsonValue>({
    cases: cases.length,
    by_category: categories,
    by_test_type: tally(records.filter((r) => r.test_type !== null).map((r) => r.test_type)),
    by_split: sortedCounts(splitCounts),
    usable_by_split: sortedCounts(usableCounts),
    unusable_by_split: new PyDict<JsonValue>(
      sortedStrs(unusableCounts.keys()).map((k): [string, JsonValue] => [
        k,
        sortedCounts(unusableCounts.get(k) as Map<string, number>),
      ]),
    ),
    one_off: records.filter((r) => r.one_off).length,
    by_graded_layer: layerCounts,
    enabled_layers: sortedStrs(enabled),
    http_only: records.filter((r) => r.http_only).length,
  });
  if (openFixes !== null) {
    // Listed even when empty, so "none waiting" is a statement, not a missing key.
    summary.set("label_fixes_open", openFixes);
  }
  if (traceability !== null) {
    // Absent without --profile, like label_fixes_open without --manifest.
    summary.set("traceability", traceability);
  }
  // #327: every ERROR before every WARN, each group in the order found, so a long list of WARNs cannot bury one.
  const isError = (f: Dict): boolean => f.get("severity") === "ERROR";
  const errors = rep.findings.filter(isError);
  const warnings = rep.findings.filter((f) => !isError(f));
  printStdout(
    dumps(
      pyDict<JsonValue>({
        harness_version: HARNESS_VERSION,
        strict,
        capabilities_checked: truthy(capabilities),
        summary,
        findings: [...errors, ...warnings],
        error_count: errors.length,
        warn_count: warnings.length,
      }),
      { indent: 2 },
    ),
  );
  return rep.hasErrors() ? 1 : 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));

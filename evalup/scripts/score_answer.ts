// Deterministic answer-content scorer for evalup: a 1:1 port of score_answer.py; each function here names its Python
// twin. What an entry means is in skills/generate/references/case-format.md (`answer`), `json_schema` in case-fields.md
// beside it, and docs/concepts.md
// ("How values are compared"). An entry with no verdict (an invalid or endless regex, a bool) is `unscorable`, never a
// fail. A regex sees the answer in NFC but is itself never normalised: that would rewrite the author's own pattern.
//
// The regex sites, as in Python: FENCE_RE and FLAG_SUFFIX_RE are evalup's own, compiled once and matched unbounded;
// a `/pattern/` entry is the user's, compiled and searched under runBounded in search_bounded, the one user
// pattern in this file. A pattern _pyre refuses (`\N{NAME}`; docs/python-differences.md) is a PyReError and reads
// "invalid regex"; validate_cases reports such an entry (unsupported_regex) and the runner refuses its plan, so a
// scored run never meets one.
//
// Where the port differs in form, not in result:
//   - parse_json_answer's (parsed, note, error) triple is an array; a parsed JSON `null` is told from a failure by
//     the error slot, as in Python.
import { ArgumentParser } from "./_argparse.ts";
import {
  isMain,
  REGEX_TIMEOUT_S,
  RegexTimeout,
  addVersionFlag,
  die,
  loadObject,
  loadText,
  nfc,
  optionalMapping,
  requireList,
  requireMapping,
  runBounded,
  printStdout,
  SCHEMA_KEYWORDS,
} from "./_common.ts";
import { plainSpans } from "./_match.ts";
import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  dumps,
  get,
  isBool,
  isDict,
  isInt,
  isList,
  isNumber,
  isStr,
  loads,
  pyDict,
  pyEq,
  pyTypeName,
  truthy,
} from "./_pyjson.ts";
import { fmt } from "./_pynum.ts";
import { DOTALL, type Match, type Pattern, PyReError, compile, search } from "./_pyre.ts";
import { cpLen, cpSlice, pyRepr, pyStr, sortedStrs, universalNewlines } from "./_pystr.ts";

/** SCHEMA_TYPES: the type name -> isinstance test. Keys in Python's order. */
const SCHEMA_TYPES = new Map<string, (v: JsonValue) => boolean>([
  ["object", (v) => isDict(v)],
  ["array", (v) => isList(v)],
  ["string", (v) => isStr(v)],
  ["integer", (v) => isInt(v)],
  ["number", (v) => isNumber(v)],
  ["boolean", (v) => isBool(v)],
  ["null", (v) => v === null],
]);
const FENCE_RE: Pattern = compile(String.raw`${"```"}(?:[A-Za-z0-9_+-]*)\s*\n(.*?)(?:\n)?${"```"}`, DOTALL);
// Case regexes are authored by humans and by the generator agent, so a catastrophic-backtracking pattern is a
// plausible accident rather than an attack; search_bounded bounds it.

/** normalize_entry: an unquoted YAML number coerces to its string form; a bool, None or container is None. */
export function normalizeEntry(entry: JsonValue): string | null {
  if (isStr(entry)) return entry;
  if (isBool(entry) || entry === null) return null;
  if (isNumber(entry)) return pyStr(entry);
  return null;
}

/** parse_json_answer: (parsed, note, error). Bare JSON first; failing that, the first parseable markdown code
 * fence. */
function parseJsonAnswer(answer: string): [JsonValue, string | null, string | null] {
  try {
    return [loads(answer), null, null];
  } catch (bareErr) {
    if (!(bareErr instanceof JSONDecodeError)) throw bareErr;
    for (const m of FENCE_RE.finditer(answer)) {
      let parsed: JsonValue;
      try {
        parsed = loads(m.group(1) as string);
      } catch (e) {
        if (!(e instanceof JSONDecodeError)) throw e;
        continue;
      }
      return [parsed, "answer was not bare JSON; validated the JSON " + "found inside a markdown code fence", null];
    }
    return [null, null, bareErr.message];
  }
}

/** search_bounded: re.search under _common.run_bounded's wall-clock bound. */
function searchBounded(pattern: string, text: string): Match | null {
  return runBounded(() => search(pattern, text));
}

const FLAG_SUFFIX_RE: Pattern = compile(String.raw`^/(.*)/([aiLmsux]{1,4})$`, DOTALL);

/** is_regex_entry: the /pattern/ marker, named once. */
export function isRegexEntry(entry: string): boolean {
  return cpLen(entry) > 2 && entry.startsWith("/") && entry.endsWith("/");
}

type Matched = boolean | null | "timeout" | "bad_flag_suffix";

/** entry_matches: True/False, or None if the entry is an invalid regex ("timeout" if it does not terminate). `whole`:
 * see plainSpans (#309). */
function entryMatches(entry: string, text: string, whole: boolean): Matched {
  if (isRegexEntry(entry)) {
    try {
      return searchBounded(cpSlice(entry, 1, -1), text) !== null;
    } catch (e) {
      if (e instanceof PyReError) return null;
      if (e instanceof RegexTimeout) return "timeout";
      throw e;
    }
  }
  if (FLAG_SUFFIX_RE.match(entry)) {
    // /pattern/i (Perl/JS-style trailing flags) is not this convention: refuse to guess and say so.
    return "bad_flag_suffix";
  }
  return plainSpans(nfc(entry), text, whole, 1).length > 0;
}

/** validate_schema */
function validateSchema(value: JsonValue, schema: PyDict<JsonValue>, path = "$"): string[] {
  const errors: string[] = [];
  const t = get(schema, "type");
  if (t !== null) {
    const allowed = isList(t) ? t : [t];
    const typeOk = (name: JsonValue): boolean => {
      const py = isStr(name) ? SCHEMA_TYPES.get(name) : undefined;
      if (py === undefined) return false;
      return py(value);
    };
    if (!allowed.some((x) => typeOk(x))) return [`${path}: expected type ${pyStr(t)}, ` + `got ${pyTypeName(value)}`];
  }
  // Membership is matched on type as well as value: in Python True == 1, so `true` would satisfy an enum of [1].
  if (
    schema.has("enum") &&
    !(schema.get("enum") as JsonValue[]).some((v) => pyEq(nfc(v), value) && isBool(v) === isBool(value))
  ) {
    errors.push(`${path}: ${pyRepr(value)} not in enum`);
  }
  if (isDict(value)) {
    // Key names are text too.
    for (const key of get(schema, "required", []) as string[]) {
      if (!value.has(nfc(key))) errors.push(`${path}.${key}: required key missing`);
    }
    const props = get(schema, "properties");
    for (const [key, sub] of (truthy(props) ? props : new PyDict()) as PyDict<JsonValue>) {
      if (value.has(nfc(key)) && isDict(sub)) {
        errors.push(...validateSchema(value.get(nfc(key)) as JsonValue, sub, `${path}.${key}`));
      }
    }
  }
  const items = get(schema, "items");
  if (isList(value) && isDict(items)) {
    value.forEach((item, i) => {
      errors.push(...validateSchema(item, items, `${path}[${i}]`));
    });
  }
  return errors;
}

/** check_schema_shape: every level of the schema is the shape validate_schema assumes, or it is an input error. */
function checkSchemaShape(schema: JsonValue, field = "expect.format.json_schema"): void {
  const s = requireMapping(field, schema);
  const declared = get(s, "type");
  if (declared !== null) {
    const names = isList(declared) ? declared : [declared];
    for (const name of names) {
      if (!isStr(name) || !SCHEMA_TYPES.has(name)) {
        die(
          `${field}.type: ${pyRepr(name)} is not a JSON Schema type -- one ` +
            `of ${pyRepr(sortedStrs(SCHEMA_TYPES.keys()))}`,
        );
      }
    }
  }
  if (s.has("required")) requireList(`${field}.required`, s.get("required"), { item: "key" });
  if (s.has("enum")) requireList(`${field}.enum`, s.get("enum"), { item: "value", ofStrings: false });
  if (s.has("properties")) {
    const props = requireMapping(`${field}.properties`, s.get("properties"));
    for (const [key, sub] of props) checkSchemaShape(sub, `${field}.properties.${key}`);
  }
  if (s.has("items")) checkSchemaShape(s.get("items") as JsonValue, `${field}.items`);
}

/** unsupported_keywords */
function unsupportedKeywords(schema: PyDict<JsonValue>, acc: Set<string>): void {
  for (const k of schema.keys()) if (!SCHEMA_KEYWORDS.has(k)) acc.add(k);
  const props = get(schema, "properties");
  for (const sub of ((truthy(props) ? props : new PyDict()) as PyDict<JsonValue>).values()) {
    if (isDict(sub)) unsupportedKeywords(sub, acc);
  }
  const items = get(schema, "items");
  if (isDict(items)) unsupportedKeywords(items, acc);
}

// Said in the OUTPUT, not only in a comment: the normalization is asymmetric on this path.
const REGEX_NFC_NOTE =
  "the answer was NFC-normalized before matching; the pattern " +
  "was not (normalizing regex source could change what a " +
  "character class means) — author patterns in NFC";
const REGEX_NOT_NFC_NOTE =
  " — WARNING: this pattern is not in NFC form (it contains decomposed " +
  "characters, e.g. 'e' + a combining accent). It cannot match those " +
  "characters in the normalized answer: rewrite it in NFC";

/** regex_note: the note a regex check carries, or None when normalization changed nothing on either side. */
function regexNote(pattern: string, answerChanged: boolean): string | null {
  const decomposed = nfc(pattern) !== pattern;
  if (!(answerChanged || decomposed)) return null;
  return REGEX_NFC_NOTE + (decomposed ? REGEX_NOT_NFC_NOTE : "");
}

/** content_check: `answer_changed`: main's NFC pass altered the app's text. */
function contentCheck(kind: string, entry: JsonValue, answer: string, answerChanged = false): PyDict<JsonValue> {
  const normalized = normalizeEntry(entry);
  if (normalized === null) {
    return pyDict<JsonValue>({
      check: kind,
      entry,
      status: "unscorable",
      reason: "entry must be a string or number, got " + `${pyTypeName(entry)}: quote it in the case YAML`,
    });
  }
  const check = scoredEntry(kind, entry, normalized, answer);
  if (isRegexEntry(normalized)) {
    const note = regexNote(cpSlice(normalized, 1, -1), answerChanged);
    if (note !== null) check.set("note", note);
  }
  return check;
}

/** scored_entry */
function scoredEntry(kind: string, entry: JsonValue, normalized: string, answer: string): PyDict<JsonValue> {
  if (normalized === "") {
    // validate_cases refuses it; a run without the validator must not count it (#309).
    return pyDict<JsonValue>({ check: kind, entry, status: "unscorable", reason: "an empty entry is in every answer" });
  }
  const wanted = kind === "must_contain";
  // Each kind errs towards a fail: a required 7 is not met by 17, and a forbidden 7 is still found in it, since a
  // forbidden fragment (a card's last digits) is meant to be caught inside a longer number.
  const matched = entryMatches(normalized, answer, wanted);
  if (matched === null) return pyDict<JsonValue>({ check: kind, entry, status: "unscorable", reason: "invalid regex" });
  if (matched === "timeout") {
    return pyDict<JsonValue>({
      check: kind,
      entry,
      status: "unscorable",
      reason:
        "regex did not terminate within " +
        `${fmt(REGEX_TIMEOUT_S, "g")}s (catastrophic backtracking): ` +
        "simplify the pattern",
    });
  }
  if (matched === "bad_flag_suffix") {
    return pyDict<JsonValue>({
      check: kind,
      entry,
      status: "unscorable",
      reason:
        "trailing /flag suffix (e.g. /i) is not supported by " +
        "this convention and was NOT applied — move the " +
        "flag inline as (?i:...) inside the slashes",
    });
  }
  if (matched === wanted) return pyDict<JsonValue>({ check: kind, entry, status: "pass" });
  return pyDict<JsonValue>({
    check: kind,
    entry,
    status: "fail",
    reason: wanted ? "not found in answer" : "found in answer",
  });
}

/** One entry scored on one reply, as main scores it. No Python twin: validate_cases tries a business rule's
 * `self_test` replies through it, so a sample's result is the run's result. */
export function checkReply(kind: string, entry: JsonValue, reply: string): PyDict<JsonValue> {
  const text = universalNewlines(reply); // as main reads answer.txt
  const answer = nfc(text);
  return contentCheck(kind, entry, answer, answer !== text);
}

export function main(argv: string[]): number {
  const ap = new ArgumentParser({
    description:
      "Score expect.answer must_contain/must_not_contain and " +
      "expect.format.json_schema against the final answer " +
      "(see case-format.md).",
  });
  addVersionFlag(ap);
  ap.addArgument("answer", { help: "file holding the app's final answer text" });
  ap.addArgument("expect", { help: "case 'expect' object JSON" });
  const a = ap.parseArgs(argv);
  // Normalized ONCE, here, rather than per check.
  const raw = loadText(a["answer"] as string) as string;
  const answer = nfc(raw);
  const answerChanged = answer !== raw;
  const expect = loadObject(a["expect"] as string);
  // `is not None`, not truthiness: only absence may default; a present value must be the right shape.
  const answerExpect = optionalMapping("expect.answer", get(expect, "answer"));
  const fmtBlock = optionalMapping("expect.format", get(expect, "format"));
  const jsonSchema = get(fmtBlock, "json_schema");
  if (jsonSchema !== null) {
    // Shape-checked on presence; an empty `json_schema: {}` stays the no-op it has always been.
    requireMapping("expect.format.json_schema", jsonSchema);
  }

  const checks: PyDict<JsonValue>[] = [];
  for (const kind of ["must_contain", "must_not_contain"]) {
    const entries = get(answerExpect, kind);
    if (entries === null) continue;
    // The CONTAINER is validated here; normalize_entry owns the per-entry rule.
    for (const entry of requireList(`expect.answer.${kind}`, entries, {
      item: "entry",
      plural: "entries",
      ofStrings: false,
    })) {
      checks.push(contentCheck(kind, entry, answer, answerChanged));
    }
  }

  if (truthy(jsonSchema)) {
    const schema = jsonSchema as PyDict<JsonValue>;
    checkSchemaShape(schema);
    const ignored = new Set<string>();
    unsupportedKeywords(schema, ignored);
    const notes: string[] = ignored.size > 0 ? [`unsupported keywords ignored: ${pyRepr(sortedStrs(ignored))}`] : [];
    const [parsed, fenceNote, parseError] = parseJsonAnswer(answer);
    if (parseError !== null) {
      checks.push(
        pyDict<JsonValue>({ check: "json_schema", status: "fail", reason: "answer is not valid JSON: " + `${parseError}` }),
      );
    } else {
      if (fenceNote) notes.push(fenceNote);
      const note = notes.join("; ");
      const errors = validateSchema(parsed, schema);
      const check = pyDict<JsonValue>({ check: "json_schema", status: errors.length > 0 ? "fail" : "pass" });
      if (errors.length > 0) check.set("reason", errors.join("; "));
      if (note) check.set("note", note);
      checks.push(check);
    }
  }

  const statuses = checks.map((c) => c.get("status") as string);
  let verdict: string;
  if (statuses.includes("fail")) verdict = "fail";
  else if (statuses.includes("pass")) verdict = "pass";
  else verdict = "unscored";
  const unscorable = statuses.filter((s) => s === "unscorable").length;
  printStdout(
    dumps(
      pyDict<JsonValue>({
        layer: "answer",
        // A "pass" carrying unscorable checks is a pass on the checks that ran. It is flagged, not downgraded:
        // consumers key on the verdict, so "unscored" would re-score every existing dataset.
        verdict,
        partially_unscored: verdict === "pass" && unscorable > 0,
        checks,
        unscorable,
      }),
      { indent: 2 },
    ),
  );
  return 0;
}

if (isMain(import.meta)) process.exit(main(process.argv.slice(2)));

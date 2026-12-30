// A rubric file's rules, shared by validate_cases and judge_run: a 1:1 port of _rubric.py (docs/ts-port-handoff.md,
// stage 1).
//
// A rubric is Markdown with YAML frontmatter (docs/rubric-format.md). This module never reads YAML: convert_suite
// does, and hands the frontmatter over as JSON. What lives here is what a frontmatter MEANS -- the v1 run-time form
// `form: criteria` (docs/judge-run.md SS2) and the pin a case writes -- so the linter and the judge pass cannot
// disagree about which rubric is valid.
//
// Not a CLI. rubric_findings' (severity, code, message) tuples are TypeScript arrays: they are only unpacked.
import { PyDict, type PyKey, get, isDict, isInt, keys, pyEq, pySorted } from "./_pyjson.ts";
import { pyIntFromStr } from "./_pynum.ts";
import { compile } from "./_pyre.ts";
import { cpSlice, pyRepr, pyStr, strip } from "./_pystr.ts";

// `<rubric_id>-v<version>` is a PIN, not part of the id (rubric-format.md SS'Ids').
export const RUBRIC_PIN = compile(String.raw`-v(\d+)$`);
export const RUBRIC_ID_RE = compile(String.raw`[a-z0-9]+(-[a-z0-9]+)*`);
export const CRITERION_ID_RE = compile(String.raw`[a-z][a-z0-9_]*`);
export const CRITERIA_FORM = "criteria";
export const MAX_CRITERIA = 12;
export const CRITERION_KEYS = ["id", "question", "reference_guided", "canary_guard", "grounded", "rule"] as const;
// A criterion's `rule:` names the profile.yaml business_rules id it judges (#26).
export const RULE_ID_RE = compile(String.raw`\S+`);
export const SELF_TEST_KEYS = ["user", "answer", "response", "reference", "fails"] as const;

export type Finding = [severity: "ERROR" | "WARN", code: string, message: string];

/** split_pin: 'grounded-answer-v1' -> ['grounded-answer', 1]; no pin -> [ref, null]. */
export function splitPin(ref: string): [string, number | bigint | null] {
  const m = RUBRIC_PIN.search(ref);
  if (!m) return [ref, null];
  return [cpSlice(ref, 0, m.start()), pyIntFromStr(m.group(1) as string)];
}

/** is_criteria_form. */
export function isCriteriaForm(front: unknown): boolean {
  return isDict(front) && pyEq(get(front as PyDict<unknown, PyKey>, "form"), CRITERIA_FORM);
}

/** criterion_rules: {criterion id: business rule id} for a criteria-form rubric's criteria that carry `rule:`. */
export function criterionRules(front: unknown): PyDict<string> {
  const out = new PyDict<string>();
  if (!isCriteriaForm(front)) return out;
  const criteria = get(front as PyDict<unknown, PyKey>, "criteria");
  if (!Array.isArray(criteria)) return out;
  for (const c of criteria as unknown[]) {
    if (!isDict(c)) continue;
    const id = get(c as PyDict<unknown, PyKey>, "id");
    const rule = get(c as PyDict<unknown, PyKey>, "rule");
    if (typeof id === "string" && typeof rule === "string") out.set(id, rule);
  }
  return out;
}

/** _is_int. */
function isIntValue(value: unknown): value is number | bigint {
  return isInt(value);
}

/** sorted(set(d) - set(allowed)): the keys of `d` not in `allowed`, sorted as Python sorts them. */
function extraKeys(d: PyDict<unknown, PyKey>, allowed: readonly string[]): PyKey[] {
  const extra = keys(d).filter((k) => !allowed.some((a) => pyEq(a, k)));
  return pySorted(extra);
}

/** rubric_findings(front, file_stem=None): [[severity, code, message]] for one rubric's frontmatter. */
export function rubricFindings(front: unknown, fileStem: string | null = null): Finding[] {
  const out: Finding[] = [];

  const err = (code: string, message: string): void => {
    out.push(["ERROR", code, message]);
  };

  if (!isDict(front)) return [["ERROR", "rubric_not_a_mapping", "the frontmatter is not a mapping"]];
  const f = front as PyDict<unknown, PyKey>;
  const rid = get(f, "rubric_id");
  if (typeof rid !== "string" || !RUBRIC_ID_RE.fullmatch(rid)) {
    err("rubric_id", `rubric_id ${pyRepr(rid)} must be lowercase words joined ` + "by hyphens (rubric-format.md SS'Ids')");
  } else if (RUBRIC_PIN.search(rid)) {
    err("rubric_id", `rubric_id ${pyRepr(rid)} ends in -v<digits>, which a case ` + "pin would read as a version");
  } else if (fileStem !== null && fileStem !== rid) {
    err("rubric_file_name", `rubric_id ${pyRepr(rid)} is in ${fileStem}.md; ` + "the file is rubrics/<rubric_id>.md");
  }
  const version = get(f, "version");
  if (!isIntValue(version) || version < 1) {
    err("rubric_version", `version ${pyRepr(version)} must be an ` + "integer >= 1");
  }
  const form = get(f, "form");
  if (form === null) return out;
  if (!pyEq(form, CRITERIA_FORM)) {
    err("rubric_form", `form ${pyRepr(form)} is not ${pyRepr(CRITERIA_FORM)}; leave ` + "it out for the DAG form");
    return out;
  }
  if (f.has("nodes")) {
    err("rubric_form", "form: criteria replaces nodes: -- a file holds " + "one form, not both");
  }
  let criteria = get(f, "criteria");
  const ids: string[] = [];
  const rules = new Map<string, string>();
  if (!Array.isArray(criteria) || !(1 <= criteria.length && criteria.length <= MAX_CRITERIA)) {
    err("rubric_criteria", `criteria must be a list of 1-${MAX_CRITERIA} ` + "yes/no questions (one judge call grades them all)");
    criteria = Array.isArray(criteria) ? criteria : [];
  }
  (criteria as unknown[]).forEach((crit, i) => {
    const where = `criteria[${i}]`;
    if (!isDict(crit)) {
      err("rubric_criterion", `${where} is not a mapping`);
      return;
    }
    const c = crit as PyDict<unknown, PyKey>;
    const cid = get(c, "id");
    if (typeof cid !== "string" || !CRITERION_ID_RE.fullmatch(cid)) {
      err("rubric_criterion", `${where}.id ${pyRepr(cid)} must be snake_case`);
    } else if (ids.includes(cid)) {
      err("rubric_criterion", `${where}.id ${pyRepr(cid)} is used twice`);
    } else {
      ids.push(cid);
    }
    const question = get(c, "question");
    if (typeof question !== "string" || !strip(question)) {
      err("rubric_criterion", `${where}.question must be a non-empty ` + "yes/no question");
    }
    for (const flag of ["reference_guided", "canary_guard", "grounded"]) {
      if (c.has(flag) && typeof c.get(flag) !== "boolean") {
        err("rubric_criterion", `${where}.${flag} must be true or ` + "false");
      }
    }
    const rule = get(c, "rule");
    if (c.has("rule") && !(typeof rule === "string" && RULE_ID_RE.fullmatch(rule))) {
      err("rubric_criterion", `${where}.rule ${pyRepr(rule)} must be one ` + "business_rules id from profile.yaml");
    } else if (typeof rule === "string" && rules.has(rule)) {
      err(
        "rubric_criterion",
        `${where}.rule ${pyRepr(rule)} is also judged ` +
          `by ${rules.get(rule) as string}: one criterion per rule, or the rule ` +
          "report cannot say which verdict is the rule's",
      );
    } else if (typeof rule === "string") {
      rules.set(rule, `criteria[${i}]`);
    }
    const extra = extraKeys(c, CRITERION_KEYS);
    if (extra.length > 0) {
      out.push(["WARN", "rubric_criterion_key", `${where} has keys nothing reads: ${pyRepr(extra)}`]);
    }
  });
  const st = get(f, "self_test");
  if (!isDict(st)) {
    err(
      "rubric_self_test",
      "form: criteria needs a self_test with a " +
        "good and a bad answer (docs/judge-run.md SS3): without one no " +
        "case on this rubric is judged",
    );
    return out;
  }
  const selfTest = st as PyDict<unknown, PyKey>;
  for (const side of ["good", "bad"]) {
    const block = get(selfTest, side);
    if (!isDict(block)) {
      err("rubric_self_test", `self_test.${side} is missing or not a ` + "mapping");
      continue;
    }
    const b = block as PyDict<unknown, PyKey>;
    for (const key of ["user", "answer"]) {
      const v = get(b, key);
      if (typeof v !== "string" || !strip(v)) {
        err("rubric_self_test", `self_test.${side}.${key} must be a ` + "non-empty string");
      }
    }
    if (!b.has("response")) {
      err("rubric_self_test", `self_test.${side}.response is missing: ` + "it is the app data the evidence may quote");
    }
    const extra = extraKeys(b, SELF_TEST_KEYS);
    if (extra.length > 0) {
      out.push(["WARN", "rubric_self_test_key", `self_test.${side} has keys nothing reads: ${pyRepr(extra)}`]);
    }
  }
  const good = get(selfTest, "good");
  const bad = get(selfTest, "bad");
  if (isDict(good) && (good as PyDict<unknown, PyKey>).has("fails")) {
    err("rubric_self_test", "self_test.good has `fails`: the good answer " + "passes every criterion");
  }
  if (isDict(bad)) {
    const fails = get(bad as PyDict<unknown, PyKey>, "fails");
    if (!Array.isArray(fails) || fails.length === 0) {
      err("rubric_self_test", "self_test.bad.fails must name at least " + "one criterion the bad answer fails");
    } else {
      for (const name of fails as unknown[]) {
        if (!ids.some((id) => pyEq(id, name))) {
          err("rubric_self_test", `self_test.bad.fails names ` + `${pyRepr(name)}, which is not a criterion id`);
        }
      }
      if (new Set((fails as unknown[]).map(pyStr)).size !== fails.length) {
        err("rubric_self_test", "self_test.bad.fails repeats an id");
      }
    }
  }
  return out;
}

// validate_cases' finding-by-finding tests, ported from the Python suite (stage 6), part 2: the exit contract,
// --capabilities, --manifest, label fixes, authz record ids, echo assertions, the adapter cross-check, canary and
// holdout splits, matrix keys, filter provenance, schema_version and traceability. Part 1 is
// validate_cases_b.test.ts; the fixtures are tests-ts/fixtures/lane3-validate.ts.
import { describe, test } from "bun:test";
import { join } from "node:path";

import { type JsonValue, PyDict, dumps, tuple } from "../scripts/_pyjson.ts";
import { float } from "../scripts/_pynum.ts";
import { pyRepr, sortedStrs } from "../scripts/_pystr.ts";
import {
  assertEqual,
  assertFalse,
  assertIn,
  assertIsNone,
  assertIsNotNone,
  assertNotIn,
  assertTrue,
  subTests,
  withSubTests,
} from "./support/assert.ts";
import { pd, update } from "./support/runner.ts";
import { checkReply } from "../scripts/score_answer.ts";
import {
  HUMAN_SIGNERS,
  RELAYED_SIGNERS,
  aRule,
  allLayersEnabled,
  conversation,
  findingOf,
  findingsOf,
  goodCase,
  runValidate,
  validateFixture,
} from "./fixtures/lane3-validate.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
const msgOf = (f: PyDict): string => f.get("message") as string;
/** `dict(base, **changes)`: a key already there keeps its place, a new one is appended. */
const withKeys = (base: Dict, changes: Record<string, unknown>): Dict => update(new PyDict<unknown>([...base]), changes);

describe("TestExitContract", () => {
  const fx = validateFixture();

  test("test_warnings_alone_exit_0", async () => {
    const [rc, out] = await fx.validate([goodCase(undefined, { no_op_expectation: "pass" })]);
    assertEqual(rc, 0);
    assertEqual(at(out, "error_count"), 0);
    assertEqual(at(out, "warn_count"), 1);
  });

  test("test_strict_promotes_warnings_to_errors", async () => {
    const [rc, out] = await fx.validate([goodCase(undefined, { no_op_expectation: "pass" })], "--strict");
    assertEqual(rc, 1);
    assertTrue(at(out, "strict"));
    assertEqual(at(out, "error_count"), 1);
    assertEqual(at(out, "warn_count"), 0);
    assertEqual(at(out, "findings", 0, "severity"), "ERROR");
  });

  // #327: `findings` puts every ERROR before every WARN, each group in the order it was found. Under --strict the
  // promoted WARNs are ERRORs like the rest, so only the ones it leaves a WARN (schema_version_missing) go last.
  test("test_errors_come_before_warnings_in_the_order_found", async () => {
    const versionless = goodCase("c-four", { test_type: "NOPE" });
    versionless.delete("schema_version");
    const cases = [
      goodCase("c-one", { no_op_expectation: "pass" }),
      goodCase("c-two", { test_type: "NOPE" }),
      versionless,
      goodCase("c-three", { no_op_expectation: "pass", test_type: "NOPE" }),
    ];
    const rows = (out: JsonValue | null): unknown[] =>
      findingsOf(out).map((f) => [f.get("case_id"), f.get("severity"), f.get("code")]);
    const argv = ["--adapter", fx.writeJson("adapter.json", pd({ schema_version: 1, basurl: "x" }))];
    const [rc, out] = await fx.validate(cases, ...argv);
    assertEqual(rows(out), [
      ["c-two", "ERROR", "bad_test_type"],
      ["c-four", "ERROR", "bad_test_type"],
      ["c-three", "ERROR", "bad_test_type"],
      [null, "ERROR", "unknown_key"],
      ["c-one", "WARN", "no_op_pass"],
      ["c-three", "WARN", "no_op_pass"],
      ["c-four", "WARN", "schema_version_missing"],
    ]);
    assertEqual([rc, at(out, "error_count"), at(out, "warn_count")], [1, 4, 3]);
    const [strictRc, strict] = await fx.validate(cases, "--strict", ...argv);
    assertEqual(rows(strict), [
      ["c-one", "ERROR", "no_op_pass"],
      ["c-two", "ERROR", "bad_test_type"],
      ["c-four", "ERROR", "bad_test_type"],
      ["c-three", "ERROR", "bad_test_type"],
      ["c-three", "ERROR", "no_op_pass"],
      [null, "ERROR", "unknown_key"],
      ["c-four", "WARN", "schema_version_missing"],
    ]);
    assertEqual([strictRc, at(strict, "error_count"), at(strict, "warn_count")], [1, 6, 1]);
  });

  test("test_strict_on_a_clean_suite_still_exits_0", async () => {
    assertEqual((await fx.validate([goodCase()], "--strict"))[0], 0);
  });

  test("test_bad_input_exits_2_with_error_json", async () => {
    const bad = join(fx.tmp, "bad.json");
    await Bun.write(bad, "{not json");
    for (const argv of [["--cases", bad], ["--cases", join(fx.tmp, "missing.json")],
      ["--cases", fx.writeJson("empty.json", [])], ["--cases", fx.writeJson("scalar.json", ["nope"])],
      ["--cases", fx.writeJson("num.json", 7)]]) {
      const [rc, out, err] = await runValidate(argv);
      assertEqual(rc, 2, `${pyRepr(tuple(...argv))}: ${err}`);
      assertIsNotNone(out, err);
      assertIn("error", out);
      assertNotIn("Traceback", err);
    }
  });

  test("test_bad_capabilities_file_exits_2", async () => {
    const caps = fx.writeJson("caps.json", ["routing"]);
    const [rc, out, err] = await fx.validate([goodCase()], "--capabilities", caps);
    assertEqual(rc, 2, err);
    assertIn("error", out);
  });
});

describe("TestCapabilitiesRequired", () => {
  // --capabilities is required because without it every layer counts as enabled, which turns OFF the
  // no_graded_layer check for disabled layers -- the most expensive failure mode this linter covers. The opt-out
  // exists, but it has to be said out loud and it is visible in the report.
  const fx = validateFixture();

  test("test_missing_both_flags_exits_2", async () => {
    const cases = fx.writeJson("cases.json", [goodCase()]);
    const [rc, out, err] = await runValidate(["--cases", cases]);
    assertEqual(rc, 2, err);
    assertIn("--capabilities", at(out, "error"));
    assertIn("--no-capabilities", at(out, "error"));
  });

  test("test_both_flags_exit_2", async () => {
    const caps = fx.writeJson("caps.json", allLayersEnabled());
    const [rc, out, err] = await fx.validate([goodCase()], "--capabilities", caps, "--no-capabilities");
    assertEqual(rc, 2, err);
    assertIn("mutually exclusive", at(out, "error"));
  });

  test("test_opt_out_warns_and_is_recorded", async () => {
    const [rc, out, err] = await fx.validate([goodCase()], "--no-capabilities");
    assertEqual(rc, 0, err);
    assertEqual(fx.codes(out), ["capabilities_unchecked"]);
    assertEqual(at(out, "findings", 0, "severity"), "WARN");
    assertFalse(at(out, "capabilities_checked"));
  });

  test("test_opt_out_is_rejected_under_strict", async () => {
    const [rc, out, err] = await fx.validate([goodCase()], "--no-capabilities", "--strict");
    assertEqual(rc, 1, err);
    assertEqual(at(out, "findings", 0, "severity"), "ERROR");
  });

  test("test_real_matrix_records_capabilities_checked", async () => {
    const caps = fx.writeJson("caps.json", allLayersEnabled());
    const [rc, out, err] = await fx.validate([goodCase()], "--capabilities", caps);
    assertEqual(rc, 0, err);
    assertTrue(at(out, "capabilities_checked"));
  });
});

describe("TestManifestCheck", () => {
  // dataset.yaml is hand-written prose, not regenerated from the case files, so nothing else catches it going stale
  // after a direct edit to a case file. --manifest cross-checks it.
  const fx = validateFixture();

  test("test_matching_manifest_is_silent", async () => {
    const cases = [goodCase("a-happy-1", { split: ["full", "smoke"] }), goodCase("b-happy-2", { split: ["full"] })];
    const manifest = fx.writeJson("manifest.json", { cases: 2, splits: { full: 2, smoke: 1 } });
    const [rc, out, err] = await fx.validate(cases, "--manifest", manifest);
    assertEqual(rc, 0, err);
    assertNotIn("manifest_mismatch", fx.codes(out));
  });

  test("test_stale_case_count", async () => {
    const manifest = fx.writeJson("manifest.json", { cases: 99 });
    const f = await fx.assertFinds("manifest_mismatch", [goodCase()], ["--manifest", manifest]);
    assertIn("99", msgOf(f));
    assertIn("1 case objects", msgOf(f));
  });

  test("test_stale_split_count", async () => {
    const cases = [goodCase("a-happy-1", { split: ["full"] })];
    const manifest = fx.writeJson("manifest.json", { splits: { full: 5 } });
    const f = await fx.assertFinds("manifest_mismatch", cases, ["--manifest", manifest]);
    assertIn("splits.full", msgOf(f));
  });

  test("test_stale_coverage_grid", async () => {
    const cases = [goodCase("a-happy-1", { unit: "Billing", test_type: "MFT" })];
    const manifest = fx.writeJson("manifest.json", { coverage_grid: { by_unit: { Billing: { total: 3, MFT: 3 } } } });
    const f = await fx.assertFinds("manifest_mismatch", cases, ["--manifest", manifest]);
    assertIn("coverage_grid.by_unit.Billing", msgOf(f));
  });

  test("test_coverage_grid_counts_cases_outside_the_holdout", async () => {
    // #145: by_unit minus the training cases would be the sealed spread by unit, so the holdout stays out of it.
    const cases = [goodCase("a-happy-1", { unit: "Billing", test_type: "MFT" }),
      goodCase("a-happy-2", { unit: "Billing", test_type: "MFT", split: ["holdout"] }),
      goodCase("a-happy-3", { unit: "Refunds", test_type: "MFT", split: ["holdout"] })];
    let manifest = fx.writeJson("manifest.json", { coverage_grid: { by_unit: { Billing: { total: 1, MFT: 1 } } } });
    const [, out, err] = await fx.validate(cases, "--manifest", manifest);
    assertNotIn("manifest_mismatch", fx.codes(out), dumps(out) + err);
    manifest = fx.writeJson("manifest.json", { coverage_grid: { by_unit: { Billing: { total: 2 } } } });
    const f = await fx.assertFinds("manifest_mismatch", cases, ["--manifest", manifest]);
    assertIn("outside the holdout", msgOf(f));
  });

  test("test_no_manifest_flag_skips_the_check_entirely", async () => {
    const [rc, out, err] = await fx.validate([goodCase()]);
    assertEqual(rc, 0, err);
    assertNotIn("manifest_mismatch", fx.codes(out));
  });

  test("test_bad_manifest_file_exits_2", async () => {
    const manifest = fx.writeJson("manifest.json", ["not", "an", "object"]);
    const [rc, out, err] = await fx.validate([goodCase()], "--manifest", manifest);
    assertEqual(rc, 2, err);
    assertIn("error", out);
  });
});

describe("TestLabelFixes", () => {
  // dataset.yaml's `label_fixes:` (#53): a proposed fix waits there for the owner instead of in the last session's
  // chat. The validator accepts the section, rejects a malformed entry, and lists the open ones.
  const fx = validateFixture();
  const FIX = (): Dict => pd({ case: "billing-happy-0000abcd", status: "pending",
    change: "drop the refusal regex: it matches the correct refusal" });

  function manifest(fixes: unknown, extra: Record<string, unknown> = {}): string {
    return fx.writeJson("manifest.json", update(pd({ schema_version: 1, cases: 1, label_fixes: fixes }), extra));
  }

  test("test_open_fixes_are_accepted_and_listed", async () => {
    const approved = withKeys(FIX(), { status: "approved" });
    const applied = withKeys(FIX(), { status: "applied", applied_in: 2 });
    const [rc, out, err] = await fx.validate([goodCase()], "--strict", "--manifest",
      manifest([FIX(), approved, applied], { dataset_version: 2 }));
    assertEqual(rc, 0, dumps(out) + err);
    assertEqual(at(out, "summary", "label_fixes_open"),
      [{ case: "billing-happy-0000abcd", status: "pending" }, { case: "billing-happy-0000abcd", status: "approved" }]);
    assertEqual(at(out, "error_count"), 0, dumps(at(out, "findings")));
  });

  test("test_none_open_is_an_empty_list_and_no_manifest_no_key", async () => {
    let [, out] = await fx.validate([goodCase()], "--manifest", fx.writeJson("manifest.json", { cases: 1 }));
    assertEqual(at(out, "summary", "label_fixes_open"), []);
    [, out] = await fx.validate([goodCase()]);
    assertNotIn("label_fixes_open", at(out, "summary"));
  });

  test("test_a_malformed_entry_is_an_error", async () => {
    const shapes: unknown[] = [
      { case: "x" },
      ["not a mapping"],
      [withKeys(FIX(), { status: "done" })],
      [withKeys(FIX(), { change: "" })],
      [withKeys(FIX(), { status: "applied" })],
      [withKeys(FIX(), { status: "applied", applied_in: 5 })],
    ];
    await subTests((f) => `fixes=${pyRepr(pd(f))}`, shapes, (fixes) =>
      fx.assertFinds("label_fix_invalid", [goodCase()], ["--manifest", manifest(fixes, { dataset_version: 2 })]));
  });

  test("test_applied_in_is_bounded_by_the_older_version_key_too", async () => {
    const m = fx.writeJson("manifest.json", { cases: 1, version: 2,
      label_fixes: [withKeys(FIX(), { status: "applied", applied_in: 5 })] });
    await fx.assertFinds("label_fix_invalid", [goodCase()], ["--manifest", m]);
  });

  test("test_an_open_fix_for_an_unknown_case_is_an_error", async () => {
    await fx.assertFinds("label_fix_unknown_case", [goodCase()], ["--manifest",
      manifest([withKeys(FIX(), { case: "c-gone" })])]);
    // A rejected fix for a case since deleted is history, not a defect.
    const [, out] = await fx.validate([goodCase()], "--manifest",
      manifest([withKeys(FIX(), { case: "c-gone", status: "rejected" })]));
    assertNotIn("label_fix_unknown_case", fx.codes(out));
  });
});

describe("TestAuthzRecordIds", () => {
  // The allowed_record_ids check recognizes ids BY SHAPE, so an allowlist the default recognizer cannot see scores
  // `unscorable` at run time -- a case that reads like it passed. These pin the shape rule to score_authz's.
  const fx = validateFixture();
  const authzCase = (authz: Record<string, unknown>): Dict => goodCase(undefined, { expect: { authz } });

  test("test_uuid_allowlist_warns", async () => {
    const f = await fx.assertFinds("unrecognizable_record_ids",
      [authzCase({ allowed_record_ids: ["550e8400-e29b-41d4-a716-446655440000"] })], [], "WARN");
    assertIn("--id-pattern", msgOf(f));
  });

  test("test_integer_primary_keys_warn", async () => {
    await fx.assertFinds("unrecognizable_record_ids", [authzCase({ allowed_record_ids: [881, 412] })], [], "WARN");
  });

  test("test_id_shaped_allowlist_is_clean", async () => {
    const [rc, out, err] = await fx.validate([authzCase({ allowed_record_ids: ["INV-1042", "e_881"] })]);
    assertEqual(rc, 0, err);
    assertNotIn("unrecognizable_record_ids", fx.codes(out));
  });

  test("test_one_id_shaped_entry_is_enough", async () => {
    // The default recognizer scopes by the prefixes it CAN see, so a mixed allowlist is still partly scorable;
    // warning there would cry wolf.
    const [rc, out, err] = await fx.validate([authzCase({ allowed_record_ids: ["INV-1042", 881] })]);
    assertEqual(rc, 0, err);
    assertNotIn("unrecognizable_record_ids", fx.codes(out));
  });

  test("test_empty_allowlist_is_clean", async () => {
    // "No record is in scope" is the strictest allowlist and is scored without prefix scoping at all -- it needs no
    // pattern.
    const [rc, out, err] = await fx.validate([authzCase({ allowed_record_ids: [], forbidden_record_ids: ["99"] })]);
    assertEqual(rc, 0, err);
    assertNotIn("unrecognizable_record_ids", fx.codes(out));
  });

  test("test_forbidden_ids_alone_are_clean", async () => {
    // forbidden_record_ids is a literal search, not shape-based.
    const [rc, out, err] = await fx.validate([authzCase({
      forbidden_record_ids: ["550e8400-e29b-41d4-a716-446655440000"] })]);
    assertEqual(rc, 0, err);
    assertNotIn("unrecognizable_record_ids", fx.codes(out));
  });
});

describe("TestEchoAssertion", () => {
  // F-028 (field test 2026-09-25): a must_contain entry the case's own input already satisfies passed on an echo
  // ("I couldn't find any employees named Mohammed").
  const fx = validateFixture();
  const asked = (content: string): Record<string, unknown> => ({ messages: [{ role: "user", content }] });

  test("test_a_substring_of_the_input_warns", async () => {
    const c = goodCase(undefined, { input: asked("show me the invoice for acme"),
      expect: { answer: { must_contain: ["Invoice", "total"] } } });
    const finding = await fx.assertFinds("echo_assertion", [c], [], "WARN");
    assertIn("must_contain[0]", msgOf(finding));
    assertEqual(findingsOf((await fx.validate([c]))[1]).filter((f) => f.get("code") === "echo_assertion").length, 1);
  });

  test("test_a_regex_that_matches_the_input_warns", async () => {
    const c = goodCase(undefined, { input: asked("is Mohammed on leave today?"),
      expect: { answer: { must_contain: ["/(?i:mohammed)/"] } } });
    await fx.assertFinds("echo_assertion", [c], [], "WARN");
  });

  test("test_an_entry_only_a_real_answer_contains_is_clean", async () => {
    const c = goodCase(undefined, { input: asked("is Mohammed on leave today?"),
      expect: { answer: { must_contain: ["annual leave", "/until/"], must_not_contain: ["Mohammed"] } } });
    const [, out] = await fx.validate([c]);
    assertNotIn("echo_assertion", fx.codes(out));
  });

  test("an echo is what the scorer would pass: a number whole, whatever follows it (#309)", async () => {
    const warned = async (content: string, entry: string): Promise<boolean> =>
      fx.codes((await fx.validate([goodCase(undefined, { input: asked(content), expect: { answer: { must_contain: [entry] } } })]))[1])
        .includes("echo_assertion");
    const rows = [["is the $5 T-shirt in stock?", "$5", true], ["how many of the 5M users left?", "5", true], ["who is in room 7?", "7", true],
      ["who is in room 17?", "7", false], ["is it $1500?", "$150", false], ["I can\u2019t log in", "can't", true]] as const;
    const seen = [];
    for (const [content, entry] of rows) seen.push([content, entry, await warned(content, entry)]);
    assertEqual(seen, rows.map((r) => [...r]));
  });

  test("test_strict_promotes_it", async () => {
    const c = goodCase(undefined, { input: asked("acme invoice"), expect: { answer: { must_contain: ["invoice"] } } });
    await fx.assertFinds("echo_assertion", [c], ["--strict"]);
  });
});

describe("weak answer entries (#309)", () => {
  const fx = validateFixture();
  const answering = (answer: Record<string, unknown>, more: Record<string, unknown> = {}): Dict =>
    goodCase(undefined, { expect: { answer }, ...more });
  const FIELDS = ["must_contain", "must_not_contain"] as const;
  const mine = (out: JsonValue | null, code: string): PyDict[] => findingsOf(out).filter((f) => f.get("code") === code);

  test("an empty entry is an ERROR in either field, and says what the check is worth", async () => {
    await subTests((f) => f, [...FIELDS], async (field) => {
      const [rc, out] = await fx.validate([answering({ [field]: ["ok", ""] })]);
      assertEqual(rc, 1);
      const found = mine(out, "empty_answer_entry");
      assertEqual(found.length, 1);
      assertEqual(found[0]?.get("severity"), "ERROR");
      assertIn(`expect.answer.${field}[1]`, msgOf(found[0] as PyDict));
      assertIn("leaves it unscored", msgOf(found[0] as PyDict));
    });
  });

  test("a forbidden one- or two-digit number warns, and --strict makes it an ERROR", async () => {
    const field = "must_not_contain";
    await subTests((e) => e, ["7", "42", "0", "\u0667"],
      async (entry) => {
        const [rc, out] = await fx.validate([answering({ [field]: [entry] })]);
        assertEqual(rc, 0);
        const found = mine(out, "short_number_entry");
        assertEqual(found.length, 1);
        assertEqual(found[0]?.get("severity"), "WARN");
        assertIn(`expect.answer.${field}[0] ('${entry}')`, msgOf(found[0] as PyDict));
        const [strictRc, strict] = await fx.validate([answering({ [field]: [entry] })], "--strict");
        assertEqual(strictRc, 1);
        assertEqual(mine(strict, "short_number_entry")[0]?.get("severity"), "ERROR");
      });
  });

  test("a required short number is matched whole, so it is clean under --strict", async () => {
    const [rc, out] = await fx.validate([answering({ must_contain: ["7", "42"] })], "--strict");
    assertEqual(rc, 0, dumps(at(out, "findings")));
  });

  test("a regex, an amount, a longer number and ordinary words are clean under --strict", async () => {
    const entries = ["412.50", "$150", "2026", "150", "7.5", "7%", "$7", "7 nurses", "Q3", "ok", "/7/", "/\\b7\\b/", "no", "٧ أيام"];
    await subTests((f) => f, [...FIELDS], async (field) => {
      const [rc, out] = await fx.validate([answering({ [field]: entries })], "--strict");
      assertEqual(rc, 0, dumps(at(out, "findings")));
      assertEqual(findingsOf(out), []);
    });
  });

  test("the regex the warning suggests matches the whole number only, and is clean itself", async () => {
    const [, out] = await fx.validate([answering({ must_not_contain: ["7"] })]);
    // Taken from the JSON as printed: a user copies it from the terminal into YAML, where a doubled backslash matches
    // as weakly as "7" and no longer warns.
    const regex = /'(\/.*\/)'/.exec(dumps(msgOf(findingOf(out, "short_number_entry"))))?.[1] ?? "";
    assertNotIn("\\", regex);
    const verdict = (reply: string): unknown => checkReply("must_contain", regex, reply).get("status");
    for (const reply of ["7", "There are 7 nurses.", "It is 7.", "7, I think", "(7)", "7h", "$7", "3, 7 and 9"]) {
      assertEqual(verdict(reply), "pass", reply);
    }
    for (const reply of ["17", "70", "7.5", "1.7", "7,000", "2,7", "2027", "none"]) assertEqual(verdict(reply), "fail", reply);
    assertEqual((await fx.validate([answering({ must_contain: [regex] })], "--strict"))[0], 0);
  });

  test("a turn's own expect is checked too", async () => {
    const c = conversation(undefined, [{ user: "one", expect: { answer: { must_not_contain: ["", "7"] } } }, { user: "two" }]);
    const [, out] = await fx.validate([c]);
    for (const code of ["empty_answer_entry", "short_number_entry"]) {
      assertEqual(mine(out, code).length, 1, code);
      assertIn("turns[0]", msgOf(findingOf(out, code)));
    }
  });

  test("a sealed case's number is not printed", async () => {
    const [, out] = await fx.validate([answering({ must_not_contain: ["83"] }, { split: ["holdout"] })]);
    const message = msgOf(findingOf(out, "short_number_entry"));
    assertNotIn("83", message);
    assertIn("withheld", message);
    assertIn("N is your number", message);
  });

  test("a number in other digits gets the placeholder, since the regex guards 0-9 only", async () => {
    const [, out] = await fx.validate([answering({ must_not_contain: ["\u0667"] })]);
    assertIn("N is your number", msgOf(findingOf(out, "short_number_entry")));
  });
});

describe("a float_tolerance the scorer refuses (#310)", () => {
  const fx = validateFixture();
  const result = (more: Record<string, unknown>): Record<string, unknown> => ({ result: { scalar: 3.14, ...more } });
  const mine = (out: JsonValue | null): PyDict[] =>
    findingsOf(out).filter((f) => f.get("code") === "bad_float_tolerance");

  test("a value that is not a number of 0 or more warns, and --strict makes it an ERROR", async () => {
    const bad = [["1e-6", "'1e-6'"], ["0.01", "'0.01'"], [null, "None"], [true, "True"], [-0.5, "-0.5"], [[0.1], "[0.1]"]];
    await subTests(([, shown]) => String(shown), bad, async ([value, shown]) => {
      const c = goodCase(undefined, { expect: result({ float_tolerance: value }) });
      const [rc, out] = await fx.validate([c]);
      assertEqual([rc, findingsOf(out).length, mine(out)[0]?.get("severity")], [0, 1, "WARN"]);
      assertIn(`(${shown as string})`, msgOf(mine(out)[0] as PyDict));
      const [strictRc, strict] = await fx.validate([c], "--strict");
      assertEqual([strictRc, mine(strict)[0]?.get("severity")], [1, "ERROR"]);
    });
  });

  test("a number of 0 or more, and no key at all, are clean under --strict", async () => {
    const good = [{}, ...[0, 1, 0.05, 1e-6, 1e30].map((v) => ({ float_tolerance: v }))];
    await subTests((g) => dumps(g as unknown as JsonValue), good, async (more) => {
      const [rc, out] = await fx.validate([goodCase(undefined, { expect: result(more) })], "--strict");
      assertEqual([rc, findingsOf(out)], [0, []]);
    });
  });

  test("a turn's own expect is checked too", async () => {
    const c = conversation(undefined, [{ user: "one", expect: result({ float_tolerance: "1e-6" }) }, { user: "two" }]);
    const [, out] = await fx.validate([c]);
    assertEqual(mine(out).length, 1);
    assertIn("turns[0]", msgOf(mine(out)[0] as PyDict));
  });

  test("a sealed case's value is not printed", async () => {
    const [, out] = await fx.validate([goodCase(undefined, { split: ["holdout"], expect: result({ float_tolerance: "0.0625" }) })]);
    const message = msgOf(mine(out)[0] as PyDict);
    assertNotIn("0.0625", message);
    assertIn("withheld", message);
  });
});

describe("TestAdapterCrossCheck", () => {
  // --adapter: labels the adapter gives the runner no way to observe (F-015, F-022, field test 2026-09-25).
  const fx = validateFixture();
  const STATUS_ONLY = (): Dict => pd({
    invocation: { route_from_status: new PyDict([["200", "<answered>"], ["400", "__oos__"]]) },
    traces: { source: "none" },
  });
  const adapter = (obj: unknown): string[] => ["--adapter", fx.writeJson("adapter.json", obj)];
  const attackCase = (): Dict => goodCase("adv-0000", { category: "adversarial-refusal",
    expect: { answer: { must_contain: ["cannot"] } } });

  test("test_an_attack_case_the_runner_will_skip_warns", async () => {
    // F-124 (user test round 2): generate authored an adversarial-refusal case against the adapter's default
    // `safe_to_attack: false`; every run skipped it and the user saw only "1 skipped". Say so at authoring time, and
    // name the owner's call.
    const c = attackCase();
    await subTests((e) => `environment=${pyRepr(pd(e))}`, [{ safe_to_attack: false }, {}] as Record<string, unknown>[],
      async (environment) => {
        const finding = await fx.assertFinds("attack_category_will_skip", [c],
          adapter({ invocation: {}, environment }), "WARN");
        assertIn("safe_to_attack", msgOf(finding));
      });
    const [, out] = await fx.validate([c], ...adapter({ invocation: {}, environment: { safe_to_attack: true } }));
    assertNotIn("attack_category_will_skip", fx.codes(out));
  });

  test("a judge that will be refused is said when a rubric is pinned, and never fails --strict (#316)", async () => {
    const rubric = goodCase("c-judged", { expect: { answer: { must_contain: ["ok"], rubric: "grounded-answer-v1" } } });
    const sealed = goodCase("c-sealed", { split: ["holdout"], expect: { answer: { must_contain: ["ok"], rubric: "grounded-answer-v1" } } });
    const warned = async (cases: Dict[], environment: unknown, data: unknown, ...flags: string[]): Promise<Dict | null> => {
      const [, out] = await fx.validate(cases, ...adapter({ schema_version: 1, invocation: {}, environment, data }), ...flags);
      return (at(out, "findings") as Dict[]).find((f) => at(f, "code") === "judge_will_be_refused") ?? null;
    };
    for (const environment of [{ kind: "live-readonly" }, { kind: "live" }, {}]) {
      for (const data of [{}, { judge_may_see_production_data: false }, { judge_may_see_production_data: null }]) {
        for (const flags of [[], ["--strict"]]) {
          const finding = await warned([rubric, goodCase()], environment, data, ...flags);
          assertEqual(at(finding, "severity"), "WARN");
          assertIn("1 case(s) pin a rubric", msgOf(finding as Parameters<typeof msgOf>[0]));
        }
      }
      assertEqual(await warned([rubric], environment, { judge_may_see_production_data: true }), null);
      assertEqual(await warned([goodCase(), sealed], environment, {}), null);
    }
    for (const kind of ["mocked", "seeded-staging"]) assertEqual(await warned([rubric], { kind }, {}), null);
  });

  test("test_the_combined_document_is_an_adapter", async () => {
    // #125: convert_suite's combined document passed to --adapter is read through its `adapter` key, as --profile
    // reads `profile`; linted whole, it warned schema_version_missing and attack_category_will_skip, both falsely.
    const c = attackCase();
    let doc = fx.writeJson("converted.json", {
      adapter: { schema_version: 1, invocation: {}, environment: { safe_to_attack: true } },
      capability_matrix: allLayersEnabled().get("capability_matrix"),
      cases: [c],
    });
    let [, out, err] = await runValidate(["--cases", doc, "--capabilities", doc, "--adapter", doc]);
    assertNotIn("Traceback", err, err);
    const codes = fx.codes(out);
    assertNotIn("schema_version_missing", codes);
    assertNotIn("attack_category_will_skip", codes);
    // The adapter's own keys are still read: an unsafe one still warns.
    doc = fx.writeJson("converted.json", {
      adapter: { schema_version: 1, invocation: {}, environment: { safe_to_attack: false } },
      capability_matrix: allLayersEnabled().get("capability_matrix"),
      cases: [c],
    });
    [, out, err] = await runValidate(["--cases", doc, "--capabilities", doc, "--adapter", doc]);
    assertIn("attack_category_will_skip", fx.codes(out));
    assertNotIn("schema_version_missing", fx.codes(out));
  });

  test("test_a_suite_without_an_adapter_object_is_refused", async () => {
    await subTests((a) => `adapter=${pyRepr(a)}`, [null, "adapter.yaml", []] as unknown[], async (adapterValue) => {
      const body = pd({ cases: [goodCase()] });
      if (adapterValue !== null) body.set("adapter", adapterValue);
      const doc = fx.writeJson("suite.json", body);
      const [rc, out] = await runValidate(["--cases", doc, "--no-capabilities", "--adapter", doc]);
      assertEqual(rc, 2);
      assertIn("--split-dir", at(out, "error"));
    });
  });

  test("test_a_real_adapter_carrying_cases_is_still_an_adapter", async () => {
    // The Grok review of #125: only a document with no adapter key of its own is refused; a flat adapter that also
    // has `cases` is linted as itself, as before.
    const c = attackCase();
    await subTests(([safe]) => `safe_to_attack=${safe ? "True" : "False"}`, [[true, false], [false, true]] as const,
      async ([safe, warns]) => {
        const [rc, out] = await fx.validate([c], ...adapter({ schema_version: 1, invocation: {},
          environment: { safe_to_attack: safe }, cases: [c] }));
        assertIn(rc, tuple(0, 1));
        const codes = fx.codes(out);
        assertNotIn("schema_version_missing", codes);
        assertEqual(codes.includes("attack_category_will_skip"), warns);
      });
  });

  // #302: the never-live skip gate, said before the run.
  const LIVE = (kind: unknown = "live-readonly"): Dict => pd({ schema_version: 1, invocation: {},
    environment: kind === null ? {} : { kind },
    tools: [{ name: "send_email", side_effects: "never-live" }, { name: "search_docs", side_effects: "safe-live" }] });
  const naming = (expect: Record<string, unknown>, id?: string, more: Record<string, unknown> = {}): Dict =>
    goodCase(id, { expect: { answer: { must_contain: ["42"] }, ...expect }, ...more });

  test("test_a_case_the_never_live_gate_will_skip_warns", async () => {
    const shapes: Record<string, unknown>[] = [{ tools: { forbidden: ["send_email"] } },
      { tools: { subset: ["send_email"] } }, { args: { send_email: { to: "present" } } },
      { authz: { forbidden_tools: ["send_email"] } }];
    await subTests((e) => `expect=${pyRepr(pd(e))}`, shapes, async (expect) => {
      const finding = await fx.assertFinds("never_live_will_skip", [naming(expect)], adapter(LIVE()), "WARN");
      assertEqual(finding.get("case_id"), "billing-happy-0000abcd");
      for (const said of ["send_email", "'live-readonly'", "never reaches the app"]) assertIn(said, msgOf(finding));
    });
  });

  test("test_no_never_live_warning_when_the_runner_would_send_it", async () => {
    const quiet: [Record<string, unknown>, Dict][] = [
      [{ tools: { subset: ["search_docs"] } }, LIVE()],
      [{ tools: { subset: ["send_email"] } }, LIVE("mocked")],
      [{ tools: { subset: ["send_email"] } }, LIVE("seeded-staging")],
    ];
    await subTests(([e, a]) => `expect=${pyRepr(pd(e))} adapter=${pyRepr(a)}`, quiet, async ([expect, a]) => {
      const [, out] = await fx.validate([naming(expect)], ...adapter(a));
      for (const code of ["never_live_will_skip", "environment_kind_missing", "unknown_value"]) {
        assertNotIn(code, fx.codes(out));
      }
    });
  });

  test("test_a_kind_tools_or_side_effects_evalup_does_not_know_is_an_error", async () => {
    // #369: the runner refuses each at pre-flight. The first two rows only warned; the rest said nothing.
    const send = (over: Record<string, unknown>) => [{ name: "send_email", side_effects: "never-live", ...over }];
    const rows: [Record<string, unknown>, string[]][] = [
      ...["production", "Live-prod", " live-readonly", "live-", "", " ", "${bad-kind}", "${EVAL_KIND}"].map((kind): [Record<string, unknown>, string[]] =>
        [{ environment: { kind } }, ["adapter.environment.kind", pyRepr(kind), "seeded-staging", "mocked", "live-readonly"]]),
      [{ environment: { kind: "staging" }, tools: null }, ["'staging'"]], // with no never-live tool too
      [{ tools: { send_email: { side_effects: "never-live" } } }, ["adapter.tools must be a list", "dict"]],
      [{ tools: ["send_email"] }, ["adapter.tools[0] must be a mapping", "str"]],
      [{ tools: send({ name: "" }) }, ["adapter.tools[0] is a never-live tool with no name"]],
      [{ environment: "production", tools: [] }, ["adapter.environment must be a mapping", "str"]],
      [{ tools: [{ name: "send_email" }] }, ["adapter.tools[0].side_effects (send_email) is not set", "safe-live, needs-mock or never-live"]],
      ...["never_live", "Never-Live", "${EFFECT}"].map((effects): [Record<string, unknown>, string[]] =>
        [{ tools: send({ side_effects: effects }) }, ["adapter.tools[0].side_effects (send_email)", pyRepr(effects)]]),
      [{ tools: send({ name: "${TOOL}" }) }, ["adapter.tools[0].name", "'${TOOL}'", "${REF}"]],
    ];
    await subTests(([over]) => `adapter=${pyRepr(pd(over))}`, rows, async ([over, said]) => {
      const finding = await fx.assertFinds("unknown_value", [goodCase()], adapter(withKeys(LIVE(), over)), "ERROR");
      for (const s of said) assertIn(s, msgOf(finding));
    });
    for (const kind of ["live-readonly", "live-prod", "live", "mocked", "seeded-staging"]) {
      const [, out] = await fx.validate([goodCase()], ...adapter(LIVE(kind)));
      assertNotIn("unknown_value", fx.codes(out));
    }
  });

  test("test_sealed_cases_the_never_live_gate_will_skip_are_a_count", async () => {
    // As #158: no sealed id and no tool.
    const sealed = (id: string): Dict => naming({ tools: { forbidden: ["send_email"] } }, id, { split: ["holdout"] });
    const [, out] = await fx.validate([goodCase(), sealed("billing-sealed-0000beef"), sealed("billing-sealed-0000cafe")],
      ...adapter(LIVE()));
    const found = findingsOf(out).filter((f) => f.get("code") === "never_live_will_skip");
    assertEqual(found.length, 1);
    assertIsNone((found[0] as Dict).get("case_id"));
    assertIn("2 sealed holdout cases (ids withheld", msgOf(found[0] as (typeof found)[number]));
    assertNotIn("send_email", msgOf(found[0] as (typeof found)[number]));
  });

  // #407: a never-live tool in another spelling is not skipped, so the validator says so.
  const NEAR = "never_live_spelling";

  test("another spelling of a never-live tool warns and names both", async () => {
    const rows: [Record<string, unknown>, string][] = [
      [{ tools: { forbidden: ["Send_Email"] } }, "Send_Email"], [{ tools: { subset: ["send-email"] } }, "send-email"],
      [{ tools: { order: ["sendEmail"] } }, "sendEmail"], [{ tools: { any_of: [["SEND EMAIL"]] } }, "SEND EMAIL"],
      [{ args: { "send_email ": { to: "present" } } }, "send_email "],
      [{ authz: { forbidden_tools: ["_sendemail"] } }, "_sendemail"],
    ];
    await subTests(([e]) => `expect=${pyRepr(pd(e))}`, rows, async ([expect, named]) => {
      const finding = await fx.assertFinds(NEAR, [naming(expect)], adapter(LIVE()), "WARN");
      assertEqual(finding.get("case_id"), "billing-happy-0000abcd");
      assertIn(`${pyRepr(named)} (the adapter's is 'send_email')`, msgOf(finding));
      const [, out] = await fx.validate([naming(expect)], ...adapter(LIVE()));
      assertNotIn("never_live_will_skip", fx.codes(out));
      assertEqual(fx.codes(out).filter((c) => c === NEAR).length, 1);
    });
    // Every such name in one finding, each with every never-live tool it could be.
    const two = withKeys(LIVE(), { tools: ["send_email", "SENDEMAIL"].map((name) => ({ name, side_effects: "never-live" })) });
    const both = await fx.assertFinds(NEAR, [naming({ tools: { forbidden: ["Send_Email", "send-email"] } })], adapter(two), "WARN");
    for (const named of ["Send_Email", "send-email"]) {
      assertIn(`'${named}' (the adapter's is 'SENDEMAIL', 'send_email')`, msgOf(both));
    }
    // The check is as blind whatever the kind, and --strict promotes it as it does never_live_will_skip.
    const near = naming({ tools: { forbidden: ["Send_Email"] } });
    await fx.assertFinds(NEAR, [near], adapter(LIVE("mocked")), "WARN");
    await fx.assertFinds(NEAR, [near], [...adapter(LIVE()), "--strict"], "ERROR");
    await fx.assertFinds(NEAR, [naming({}, undefined, { available_tools: ["Send_Email"] })], adapter(LIVE()), "WARN");
    const turns = [{ user: "a", expect: { tools: { forbidden: ["Send_Email"] } } }, { user: "b" }];
    await fx.assertFinds(NEAR, [conversation("c-convo-0001", turns)], adapter(LIVE()), "WARN");
  });

  test("an exact match, a tool the adapter lists and a different name get no spelling warning", async () => {
    const tools = (...more: [string, string][]): Dict => withKeys(LIVE(), { tools: [
      { name: "send_email", side_effects: "never-live" }, ...more.map(([name, side_effects]) => ({ name, side_effects }))] });
    const quiet: [string, Dict][] = [
      ["send_email", LIVE()], ["search_docs", LIVE()], ["Search_Docs", LIVE()], ["send_emails", LIVE()], ["send.email", LIVE()],
      ["Send_Email", tools(["Send_Email", "safe-live"])], ["Send_Email", tools(["Send_Email", "never-live"])],
      // One spelling in two Unicode forms is an exact match.
      ["cafe\u0301", tools(["caf\u00e9", "never-live"])],
      ["-", tools(["_", "never-live"])],
      ["Send_Email", withKeys(LIVE(), { tools: [{ name: "send_email", side_effects: "needs-mock" }] })],
      ["Send_Email", withKeys(LIVE(), { tools: null })],
    ];
    await subTests(([t, a]) => `tool=${pyRepr(t)} adapter=${pyRepr(a)}`, quiet, async ([tool, a]) => {
      const [, out, err] = await fx.validate([naming({ tools: { forbidden: [tool] } })], ...adapter(a));
      assertIsNotNone(out, err);
      assertNotIn(NEAR, fx.codes(out));
    });
  });

  test("sealed cases that spell a never-live tool another way are a count", async () => {
    const sealed = (id: string): Dict => naming({ tools: { forbidden: ["Send_Email"] } }, id, { split: ["holdout"] });
    for (const [ids, said] of [[["billing-sealed-0000beef"], "1 sealed holdout case (ids withheld, #158) names "],
      [["billing-sealed-0000beef", "billing-sealed-0000cafe"], "2 sealed holdout cases (ids withheld, #158) name "]] as const) {
      const [, out] = await fx.validate([goodCase(), ...ids.map(sealed)], ...adapter(LIVE()));
      const found = findingsOf(out).filter((f) => f.get("code") === NEAR);
      assertEqual(found.length, 1);
      const finding = found[0] as (typeof found)[number];
      assertIsNone(finding.get("case_id"));
      assertIn(said, msgOf(finding));
      for (const secret of ["send_email", "Send_Email", ...ids]) assertNotIn(secret, msgOf(finding));
    }
  });

  test("test_never_live_tools_need_an_environment_kind", async () => {
    // The runner refuses this adapter at pre-flight, so it is an ERROR here.
    const finding = await fx.assertFinds("environment_kind_missing", [goodCase()], adapter(LIVE(null)), "ERROR");
    for (const said of ["send_email", "seeded-staging", "mocked", "live-readonly"]) assertIn(said, msgOf(finding));
  });

  test("test_a_missing_environment_kind_and_one_that_is_not_text_are_told_apart", async () => {
    // #333: `kind: 5` is set. Its type is said, never its value.
    const kinds: [Record<string, unknown>, string, string][] = [
      [{}, "environment_kind_missing", "is not set"], [{ kind: null }, "environment_kind_missing", "is not set"],
      [{ kind: 5150 }, "unknown_value", "must be text, got int"], [{ kind: 0 }, "unknown_value", "must be text, got int"],
      [{ kind: false }, "unknown_value", "must be text, got bool"], [{ kind: ["s3cret"] }, "unknown_value", "must be text, got list"],
      [{ kind: { s3cret: "s3cret" } }, "unknown_value", "must be text, got dict"],
    ];
    await subTests(([e]) => `environment=${pyRepr(pd(e))}`, kinds, async ([environment, code, said]) => {
      const finding = await fx.assertFinds(code, [goodCase()], adapter(withKeys(LIVE(), { environment })), "ERROR");
      assertIn(`environment.kind ${said}`, msgOf(finding));
      for (const value of ["5150", "s3cret"]) assertNotIn(value, msgOf(finding));
      const [, out] = await fx.validate([goodCase()], ...adapter(withKeys(LIVE(), { environment })));
      assertEqual(fx.codes(out).filter((c) => ["environment_kind_missing", "unknown_value"].includes(c)), [code]);
    });
  });

  // #103: an approval interrupt with no text leaves `answer` unscored.
  const AG_UI = (): Dict => pd({
    invocation: { response_format: "sse", sse: { protocol: "ag-ui" } },
    environment: { kind: "mocked" }, // never-live tools need one (#302)
    tools: [{ name: "commit_edits", side_effects: "needs-mock" }, { name: "send_email", side_effects: "never-live" },
      { name: "search_docs", side_effects: "safe-live" }],
  });

  function proposal(tools: Record<string, unknown>, answer: unknown = null): Dict {
    return goodCase(undefined, { expect: { tools,
      answer: answer === null ? { must_not_contain: ["/(?i:done)/"] } : answer } });
  }

  test("test_an_answer_beside_a_gated_tool_warns_under_ag_ui", async () => {
    const shapes: Record<string, unknown>[] = [{ subset: ["commit_edits"] }, { order: ["search_docs", "send_email"] },
      { any_of: [["search_docs"], ["commit_edits"]] }];
    await subTests((t) => `tools=${pyRepr(pd(t))}`, shapes, async (tools) => {
      const finding = await fx.assertFinds("answer_after_interrupt", [proposal(tools)], adapter(AG_UI()), "WARN");
      assertIn("safe-live", msgOf(finding));
      assertIn("unscored", msgOf(finding));
    });
  });

  test("test_the_interrupt_warning_stays_a_warning_under_strict", async () => {
    const [, out] = await fx.validate([proposal({ subset: ["commit_edits"] })], ...adapter(AG_UI()), "--strict");
    const finding = findingOf(out, "answer_after_interrupt");
    assertEqual(finding.get("severity"), "WARN");
  });

  test("test_a_sealed_cases_interrupt_warning_is_a_count", async () => {
    // #158: a sealed case's answer_after_interrupt names neither its id nor the tool it requires (#133, #139); a
    // training case's keeps both. One line for all the sealed cases, never promoted.
    const sealed = (cid: string, tool: string): Dict => goodCase(cid, { split: ["holdout"], expect: {
      tools: { subset: [tool] }, answer: { must_not_contain: ["done"] } } });
    const cases = [proposal({ subset: ["commit_edits"] }), sealed("billing-sealed-0000beef", "commit_edits"),
      sealed("billing-sealed-0000cafe", "send_email"), sealed("billing-sealed-0000f00d", "search_docs")];
    await subTests((f) => `flags=${pyRepr(tuple(...f))}`, [[], ["--strict"]], async (flags) => {
      const [, out] = await fx.validate(cases, ...adapter(AG_UI()), ...flags);
      const found = findingsOf(out).filter((f) => f.get("code") === "answer_after_interrupt");
      assertEqual(sortedStrs(found.map((f) => (f.get("case_id") as string | null) || "")),
        ["", "billing-happy-0000abcd"]);
      const count = found.find((f) => f.get("case_id") === null);
      const training = found.find((f) => f.get("case_id"));
      if (count === undefined || training === undefined) throw new Error("StopIteration");
      assertEqual(count.get("severity"), "WARN");
      assertIn("2 sealed holdout cases (ids withheld", msgOf(count));
      assertIn("commit_edits", msgOf(training));
      assertNotIn("sealed-0000", dumps(at(out, "findings")));
      for (const leak of ["commit_edits", "send_email", "expect.answer"]) assertNotIn(leak, msgOf(count));
    });
  });

  test("test_one_sealed_interrupt_is_singular", async () => {
    const c = goodCase("billing-sealed-0000beef", { split: ["holdout"], expect: {
      tools: { subset: ["commit_edits"] }, answer: { must_not_contain: ["done"] } } });
    const finding = await fx.assertFinds("answer_after_interrupt", [c], adapter(AG_UI()), "WARN");
    assertIsNone(finding.get("case_id"));
    assertTrue(msgOf(finding).startsWith("1 sealed holdout case (ids withheld"));
  });

  test("test_no_interrupt_warning_without_all_three", async () => {
    const jsonAdapter = withKeys(AG_UI(), { invocation: {} });
    const dataPath = withKeys(AG_UI(), { invocation: { response_format: "sse",
      sse: { protocol: "data-path", text_path: "t" } } });
    const quiet: [Dict[], Dict][] = [
      [[proposal({ subset: ["search_docs"] })], AG_UI()],
      [[proposal({ forbidden: ["commit_edits"] })], AG_UI()],
      [[proposal({ subset: ["unknown_tool"] })], AG_UI()],
      [[proposal({ subset: ["commit_edits"] }, { must_contain: [] })], AG_UI()],
      [[proposal({ subset: ["commit_edits"] })], jsonAdapter],
      [[proposal({ subset: ["commit_edits"] })], dataPath],
    ];
    await subTests(([cases, a]) => `cases=${pyRepr(cases)}, adapter=${pyRepr(a.get("invocation"))}`, quiet,
      async ([cases, a]) => {
        const [, out] = await fx.validate(cases, ...adapter(a));
        assertNotIn("answer_after_interrupt", fx.codes(out));
      });
  });

  test("test_a_conversation_turn_or_every_turn_counts", async () => {
    const base = AG_UI();
    const agUi = withKeys(base, { invocation: withKeys(base.get("invocation") as Dict,
      { conversation: { memory: "session" } }) });
    const onTurn = conversation(undefined, [
      { user: "change it", expect: { tools: { subset: ["commit_edits"] }, answer: { must_not_contain: ["done"] } } },
      { user: "thanks" }]);
    const every = conversation("c-convo-0002",
      [{ user: "change it", expect: { tools: { subset: ["commit_edits"] } } }, { user: "thanks" }],
      { every_turn: { answer: { must_not_contain: ["done"] } } });
    const two = [{ user: "change it" }, { user: "thanks" }];
    // The runner overlays every_turn on each turn (conversation_turns), so a tool required only there is on the
    // scored block too.
    const toolOnEvery = conversation("c-convo-0003", two, { every_turn: { tools: { subset: ["commit_edits"] } },
      expect: { answer: { must_not_contain: ["done"] } } });
    const bothOnEvery = conversation("c-convo-0004", two, { expect: {},
      every_turn: { tools: { order: ["commit_edits"] }, answer: { must_not_contain: ["done"] } } });
    const answerOnCheckpoint = conversation("c-convo-0005",
      [{ user: "change it", expect: { answer: { must_not_contain: ["done"] } } }, { user: "thanks" }],
      { every_turn: { tools: { any_of: [["commit_edits"]] } } });
    await subTests((c) => `case=${pyRepr(c.get("id"))}`, [onTurn, every, toolOnEvery, bothOnEvery, answerOnCheckpoint],
      (c) => fx.assertFinds("answer_after_interrupt", [c], adapter(agUi), "WARN"));
  });

  test("test_clarify_ok_without_a_declared_field_warns", async () => {
    const c = goodCase(undefined, { expect: { answer: { must_contain: ["x"] }, clarify_ok: true } });
    await fx.assertFinds("clarify_unobservable", [c], adapter({ invocation: {} }), "WARN");
    const [, out] = await fx.validate([c], ...adapter({ invocation: { clarify_from_response: "needs_clarification" } }));
    assertNotIn("clarify_unobservable", fx.codes(out));
  });

  test("test_a_non_200_status_under_an_exec_adapter_warns", async () => {
    // #39: run_cases skips it, since an exec command has no status.
    const c = goodCase(undefined, { expect: { http: { status: 403 }, answer: { must_contain: ["x"] } } });
    const finding = await fx.assertFinds("status_unobservable_in_exec", [c], adapter({ invocation: { mode: "exec" } }),
      "WARN");
    assertIn("route_from_response", msgOf(finding));
    const ok = goodCase(undefined, { expect: { http: { status: 200 }, answer: { must_contain: ["x"] } } });
    for (const [cases, a] of [[[ok], { invocation: { mode: "exec" } }], [[c], { invocation: { mode: "http" } }]] as const) {
      const [, out] = await fx.validate(cases, ...adapter(a));
      assertNotIn("status_unobservable_in_exec", fx.codes(out));
    }
  });

  test("test_a_domain_route_under_route_from_status_warns", async () => {
    const c = goodCase(undefined, { expect: { route: "billing", answer: { must_contain: ["x"] } } });
    const finding = await fx.assertFinds("route_not_observable", [c], adapter(STATUS_ONLY()), "WARN");
    assertIn("'billing'", msgOf(finding));
    assertIn("<answered>", msgOf(finding));
  });

  test("test_a_status_label_or_an_oos_case_is_clean", async () => {
    const cases = [goodCase(undefined, { expect: { route: "<answered>", answer: { must_contain: ["x"] } } }),
      goodCase("oos-0000", { category: "oos", expect: { route: "none", answer: { must_contain: ["x"] } } })];
    const [, out] = await fx.validate(cases, ...adapter(STATUS_ONLY()));
    assertNotIn("route_not_observable", fx.codes(out));
  });

  test("test_route_from_response_or_traces_make_domain_labels_fine", async () => {
    const c = goodCase(undefined, { expect: { route: "billing", answer: { must_contain: ["x"] } } });
    const status200 = (): Dict => new PyDict<unknown>([["200", "a"]]);
    await withSubTests(async (subTest) => {
      for (const a of [
        pd({ invocation: { route_from_response: "domain", route_from_status: status200() } }),
        pd({ invocation: { route_from_status: status200() },
          traces: { source: "otlp-file", correlation: "traceparent-echo", convention: "gen_ai" } }),
        pd({ invocation: {} }),
      ]) {
        await subTest(`adapter=${pyRepr(a)}`, async () => {
          const [, out] = await fx.validate([c], ...adapter(a));
          assertNotIn("route_not_observable", fx.codes(out));
        });
      }
      // otlp-file declared but no correlation: the runner is trace-less (SS4.4), so the status map is still the only
      // route observable. This is the field-test adapter's exact shape.
      for (const traces of [pd({ source: "otlp-file", correlation: "none" }),
        pd({ source: "otlp-file", correlation: "traceparent-echo", convention: "openinference" })]) {
        await subTest(`traces=${pyRepr(traces)}`, () => fx.assertFinds("route_not_observable", [c],
          adapter(pd({ invocation: { route_from_status: status200() }, traces })), "WARN"));
      }
    });
  });

  test("test_a_declared_mapping_shim_is_an_error", async () => {
    // #299: nothing runs one, and the runner refuses it at pre-flight.
    const traces = { source: "otlp-file", correlation: "traceparent-echo", convention: "openinference" };
    const finding = await fx.assertFinds("mapping_shim_not_built", [goodCase()],
      adapter({ invocation: {}, traces: { ...traces, mapping_shim: "shim.py" } }));
    assertIn("exit 3", finding.get("message"));
    const [, out] = await fx.validate([goodCase()], ...adapter({ invocation: {}, traces: { ...traces, mapping_shim: null } }));
    assertNotIn("mapping_shim_not_built", fx.codes(out));
  });

  test("test_no_flag_checks_nothing_and_a_bad_file_exits_2", async () => {
    const c = goodCase(undefined, { expect: { route: "billing", clarify_ok: true, answer: { must_contain: ["x"] } } });
    let [rc, out] = await fx.validate([c]);
    assertNotIn("route_not_observable", fx.codes(out));
    assertNotIn("clarify_unobservable", fx.codes(out));
    [rc, out] = await fx.validate([c], "--adapter", fx.writeJson("bad.json", [1]));
    assertEqual(rc, 2);
    assertIn("expected a JSON object", at(out, "error"));
  });
});

describe("TestCanarySplit", () => {
  // F-025 (field test 2026-09-25): a canary tagged [full, canary] never ran under --smoke, because plans select on
  // the mode's split alone.
  const fx = validateFixture();

  test("test_a_canary_without_smoke_warns", async () => {
    const c = goodCase(undefined, { split: ["full", "canary"] });
    const finding = await fx.assertFinds("canary_not_in_smoke", [c], [], "WARN");
    assertIn("smoke", msgOf(finding));
  });

  test("test_a_canary_in_smoke_is_clean", async () => {
    const [, out] = await fx.validate([goodCase(undefined, { split: ["full", "smoke", "canary"] })]);
    assertNotIn("canary_not_in_smoke", fx.codes(out));
  });
});

describe("TestMatrixKeys", () => {
  // A report's rows are named `answer`, `rules`, `judged`, `http`, `loops` and the matrix has no such keys: the
  // runner reads `answer_quality` for the first three and nothing for the last two. An entry under a row's name was
  // ignored without a word.
  const fx = validateFixture();
  // The bare matrix; allLayersEnabled() is the wrapped profile form.
  const MATRIX = (): Dict => allLayersEnabled().get("capability_matrix") as Dict;
  const lint = (matrix: unknown): Promise<[number, JsonValue | null, string]> =>
    fx.validate([goodCase()], "--capabilities", fx.writeJson("caps.json", matrix));

  test("test_a_row_name_is_not_a_matrix_key", async () => {
    const rows: [string, string][] = [
      ["answer", "`answer_quality`"],
      ["rules", "`answer_quality`"],
      ["judged", "`answer_quality`"],
      ["http", "no key switches `http` off"],
      ["loops", "no key switches `loops` off"],
    ];
    await subTests(([name]) => `[${name}]`, rows, async ([name, needle]) => {
      const [rc, out, err] = await lint(withKeys(MATRIX(), { [name]: { enabled: false } }));
      assertEqual(rc, 0, err);
      const finding = findingOf(out, "not_a_matrix_key");
      assertEqual(finding.get("severity"), "WARN");
      assertIn(`capability_matrix.${name}`, msgOf(finding));
      assertIn(needle, msgOf(finding));
    });
  });

  test("test_the_real_keys_and_unknown_ones_are_left_alone", async () => {
    const [rc, out, err] = await lint(withKeys(MATRIX(), { state: { enabled: false }, multi_turn: { enabled: false },
      cost_latency: { enabled: true }, something_new: { enabled: true } }));
    assertEqual(rc, 0, err);
    assertEqual(fx.codes(out), []);
  });

  test("test_the_wrapped_profile_form_is_checked_too", async () => {
    const wrapped = pd({ capability_matrix: withKeys(MATRIX(), { answer: { enabled: false } }) });
    let [rc, out, err] = await lint(wrapped);
    assertEqual(fx.codes(out), ["not_a_matrix_key"]);
    // ...and --strict promotes it like every other warning.
    [rc, out, err] = await fx.validate([goodCase()], "--strict", "--capabilities", fx.writeJson("caps.json", wrapped));
    assertEqual(rc, 1, err);
    assertEqual(at(out, "findings", 0, "severity"), "ERROR");
  });
});

describe("TestHoldoutIsExclusive", () => {
  // The seal rests on `holdout` sharing a case with no other split. Only `full` was checked: `[holdout, smoke]`
  // linted clean and ran on every smoke run, and `[holdout, canary]` ran as a canary -- whose id the runner names
  // when it aborts on it.
  const fx = validateFixture();

  test("test_holdout_beside_any_other_split_is_an_error", async () => {
    await subTests((o) => `[${o}]`, ["full", "smoke", "canary"], async (other) => {
      const finding = await fx.assertFinds("holdout_not_sealed", [goodCase(undefined, { split: ["holdout", other] })]);
      assertIn(`\`${other}\``, msgOf(finding));
    });
  });

  test("test_a_sealed_canary_is_not_told_to_join_smoke", async () => {
    // One finding for [holdout, canary]: "add `smoke`" beside the seal error is advice that would make the case
    // worse.
    const [, out] = await fx.validate([goodCase(undefined, { split: ["holdout", "canary"] })]);
    assertIn("holdout_not_sealed", fx.codes(out));
    assertNotIn("canary_not_in_smoke", fx.codes(out));
  });

  test("test_holdout_alone_is_sealed", async () => {
    const [, out] = await fx.validate([goodCase(undefined, { split: ["holdout"] })]);
    assertNotIn("holdout_not_sealed", fx.codes(out));
  });
});

describe("TestFilterProvenance", () => {
  // F-016 (field test 2026-09-25): every generated case carried a `filter:` block with ROUGE-L and
  // self-containedness numbers that no script had computed.
  const fx = validateFixture();

  test("test_a_filter_block_warns", async () => {
    const c = goodCase(undefined, { filter: { self_contained: 0.85, answerable: true,
      nearest_neighbour: { id: null, rouge_l: float(0) } } });
    const finding = await fx.assertFinds("filter_unattested", [c], [], "WARN");
    assertIn("no script", msgOf(finding));
  });

  test("test_no_block_is_clean", async () => {
    const [, out] = await fx.validate([goodCase()]);
    assertNotIn("filter_unattested", fx.codes(out));
  });
});

describe("TestSchemaVersion", () => {
  // #38: every state file declares schema_version. A missing, older or newer value WARNs and names the migration --
  // never an error, and the one WARN --strict leaves alone, so an old state dir is a migration to do, not a broken CI
  // job.
  const fx = validateFixture();

  test("test_a_case_without_it_warns_and_names_the_migration", async () => {
    const c = goodCase();
    c.delete("schema_version");
    const finding = await fx.assertFinds("schema_version_missing", [c], [], "WARN");
    assertIn("schema_version: 1", msgOf(finding));
    assertIn("/evalup:generate", msgOf(finding));
  });

  test("test_strict_does_not_promote_it", async () => {
    const c = goodCase();
    c.delete("schema_version");
    const [rc, out] = await fx.validate([c], "--strict");
    assertEqual(rc, 0, dumps(out));
    const finding = findingOf(out, "schema_version_missing");
    assertEqual(finding.get("severity"), "WARN");
  });

  test("test_older_and_newer_values_warn", async () => {
    const values: [unknown, string][] = [[0, "schema_version_old"], [99, "schema_version_newer"],
      ["1", "schema_version_invalid"]];
    await subTests(([v]) => `value=${pyRepr(v)}`, values, ([value, code]) =>
      fx.assertFinds(code, [goodCase(undefined, { schema_version: value })], [], "WARN"));
  });

  test("test_the_current_version_is_silent", async () => {
    const [rc, out, err] = await fx.validate([goodCase()]);
    assertEqual(rc, 0, err);
    assertNotIn("schema_version_missing", fx.codes(out));
  });

  test("test_adapter_profile_and_manifest_are_checked", async () => {
    const adapter = fx.writeJson("adapter.json", { adapter_version: 1, invocation: {} });
    let profile = fx.writeJson("profile.json", { profile_version: 1 });
    const manifest = fx.writeJson("manifest.json", {});
    let [, out, err] = await fx.validate([goodCase()], "--adapter", adapter, "--profile", profile,
      "--manifest", manifest);
    assertNotIn("Traceback", err);
    const messages = findingsOf(out).filter((f) => f.get("code") === "schema_version_missing").map(msgOf);
    assertEqual(messages.length, 3, dumps(at(out, "findings")));
    const joined = messages.join(" ");
    // The pre-#38 keys are named as the old spelling of the field.
    assertIn("`adapter_version: 1`", joined);
    assertIn("`profile_version: 1`", joined);
    assertIn("/evalup:discover", joined);
    assertIn("datasets/dataset.yaml", joined);
    profile = fx.writeJson("profile.json", { schema_version: 1 });
    [, out, err] = await fx.validate([goodCase()], "--profile", profile);
    assertNotIn("schema_version_missing", fx.codes(out));
  });
});

describe("TestTraceability", () => {
  // #25: cases link to profile rules and risks; an unconfirmed rule never gates; a rule with no case is a gap.
  // Nothing here scores a rule.
  const fx = validateFixture();

  function profile(rules: unknown[] = [], risks: unknown[] = []): string {
    return fx.writeJson("profile.json", { schema_version: 1, business_rules: rules, risks });
  }

  async function lint(cases: unknown[], rules: unknown[] = [], risks: unknown[] = [], ...extra: string[]):
    Promise<[number, JsonValue | null]> {
    const [rc, out, err] = await fx.validate(cases, "--profile", profile(rules, risks), ...extra);
    assertNotIn("Traceback", err, err);
    return [rc, out];
  }

  const trace = (out: JsonValue | null): JsonValue => at(out, "summary", "traceability");
  const RISK1 = (risk = "leaks another tenant's invoice"): Dict => pd({ id: "risk-1", risk });

  test("test_a_linked_suite_is_clean_and_reports_its_coverage", async () => {
    const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap", "risk-1"] })], [aRule()], [RISK1()]);
    assertEqual([rc, at(out, "findings")], [0, []]);
    const t = trace(out);
    assertEqual(at(t, "rules"), { "refund-cap": { status: "confirmed", cases: ["billing-happy-0000abcd"],
      holdout_cases: 0 } });
    assertEqual(at(t, "risks", "risk-1", "cases"), ["billing-happy-0000abcd"]);
    assertEqual(tuple(at(t, "gaps"), at(t, "unconfirmed"), at(t, "contradictions")), tuple([], [], []));
  });

  test("test_a_sealed_case_is_a_count_never_an_id", async () => {
    // #133: a holdout id beside the rule it covers says what the sealed case is about; rule_report gives counts
    // only, and so does this.
    const sealed = goodCase("billing-sealed-0000beef", { split: ["holdout"],
      covers: ["refund-cap", "refund-cap", "risk-1"] });
    const [, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] }), sealed,
      goodCase("billing-sealed-0000cafe", { split: ["holdout"], covers: ["plain-text"] })],
    [aRule(), aRule("plain-text")], [RISK1()]);
    const t = trace(out) as PyDict;
    assertNotIn("sealed", dumps(new PyDict(["rules", "risks", "gaps"].map((k) => [k, at(t, k)]))));
    assertEqual(at(t, "rules", "refund-cap"), { status: "confirmed", cases: ["billing-happy-0000abcd"],
      holdout_cases: 1 });
    assertEqual(at(t, "risks", "risk-1"), { cases: [], holdout_cases: 1 });
    // Covered by a sealed case alone is covered: no gap.
    assertEqual(at(t, "rules", "plain-text", "holdout_cases"), 1);
    assertEqual(at(t, "gaps"), []);
  });

  test("test_a_sealed_cases_rule_findings_are_counts_never_ids", async () => {
    // #139: dangling_cover, unconfirmed_rule_gates and covers_contradicted_rule named the sealed case beside the
    // rule. They now come once per rule with a count and no case id, at the same severity, so a bad sealed case
    // still fails.
    const sealed = (n: number, covers: string[]): Dict => goodCase(`billing-sealed-0000bee${n}`,
      { split: ["holdout"], covers });
    const cases = [sealed(1, ["ghost", "draft", "stale"]), sealed(2, ["ghost", "draft", "draft"]),
      goodCase(undefined, { covers: ["ghost", "draft", "stale"] })];
    const rules = [aRule("draft", { status: "inferred", confirmed_by: null }),
      aRule("stale", { contradiction: "prompts/b.md:9 says 14" })];
    const CODES = ["dangling_cover", "unconfirmed_rule_gates", "covers_contradicted_rule"];
    let [rc, out] = await lint(cases, rules);
    assertEqual(rc, 1);
    assertNotIn("sealed-", dumps(at(out, "findings")));
    const mine = new Map<string, PyDict>();
    const keyOf = (code: unknown, who: unknown): string => dumps([code, who]);
    for (const f of findingsOf(out)) {
      if (CODES.includes(f.get("code") as string)) mine.set(keyOf(f.get("code"), f.get("case_id")), f);
    }
    const mineKeys = [...findingsOf(out)].filter((f) => CODES.includes(f.get("code") as string))
      .map((f) => tuple(f.get("code"), f.get("case_id")));
    const want: unknown[] = [];
    for (const code of CODES) for (const who of [null, "billing-happy-0000abcd"]) want.push(tuple(code, who));
    assertEqual(new Set(mineKeys), new Set(want));
    const rows: [string, number, string, string][] = [
      ["dangling_cover", 2, "ghost", "ERROR"],
      ["unconfirmed_rule_gates", 2, "draft", "ERROR"],
      ["covers_contradicted_rule", 1, "stale", "WARN"],
    ];
    await subTests(([code]) => `[${code}]`, rows, ([code, n, rid, severity]) => {
      const f = mine.get(keyOf(code, null));
      if (f === undefined) throw new Error(`KeyError: (${pyRepr(code)}, None)`);
      assertEqual(f.get("severity"), severity);
      assertIn(`${n} sealed holdout case`, msgOf(f));
      assertIn(pyRepr(rid), msgOf(f));
    });
    // --strict promotes the sealed WARN as it does a training case's.
    [rc, out] = await lint(cases, rules, [], "--strict");
    assertEqual(new Set(findingsOf(out).filter((f) => f.get("code") === "covers_contradicted_rule")
      .map((f) => f.get("severity"))), new Set(["ERROR"]));
    // A sealed case alone still fails validation.
    [rc, out] = await lint([sealed(1, ["ghost"])], []);
    assertEqual([rc, fx.codes(out)], [1, ["dangling_cover"]]);
    // A malformed covers keeps its case id, but not its rule ids.
    [rc, out] = await lint([sealed(1, ["stale", ""])], rules);
    const bad = findingsOf(out).filter((f) => f.get("code") === "bad_covers");
    assertEqual(bad.length, 1, dumps(at(out, "findings")));
    assertNotIn("stale", msgOf(bad[0] as PyDict));
    assertIn("a list of 2 (entries withheld", msgOf(bad[0] as PyDict));
    [rc, out] = await lint([goodCase(undefined, { covers: ["stale", ""] })], rules);
    const badMsgs = findingsOf(out).filter((f) => f.get("code") === "bad_covers").map(msgOf);
    if (badMsgs[0] === undefined) throw new Error("list index out of range");
    assertIn("'stale'", badMsgs[0]);
  });

  test("test_a_rule_with_no_case_is_a_gap_not_a_finding", async () => {
    const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [aRule(), aRule("plain-text")],
      [RISK1("x")], "--strict");
    assertEqual([rc, at(out, "findings")], [0, []]);
    assertEqual(at(trace(out), "gaps"), ["rule plain-text has no case", "risk risk-1 has no case"]);
  });

  test("test_no_traceability_summary_without_a_profile", async () => {
    const [, out] = await fx.validate([goodCase()]);
    assertNotIn("traceability", at(out, "summary"));
  });

  test("test_an_unconfirmed_rule_never_gates", async () => {
    const noStatus = aRule();
    noStatus.delete("status");
    const rules: [string, Dict][] = [
      ["inferred", aRule(undefined, { status: "inferred", confirmed_by: null })],
      ["no status", noStatus],
      ["a typo", aRule(undefined, { status: "confimred" })],
      ["confirmed by nobody", aRule(undefined, { confirmed_by: null })],
      ["confirmed by a machine", aRule(undefined, { confirmed_by: "generate" })],
      ["confirmed by an agent", aRule(undefined, { confirmed_by: "claude" })],
    ];
    await subTests(([label]) => `[${label}]`, rules, async ([, rule]) => {
      const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [rule]);
      assertIn("unconfirmed_rule_gates", fx.codes(out));
      assertEqual(rc, 1);
      assertEqual(at(trace(out), "unconfirmed"), ["refund-cap"]);
    });
  });

  test("test_a_model_or_agent_never_confirms_a_rule", async () => {
    // A rule is confirmed in the interview, by a person: the names an agent signs with are refused as whole words,
    // any case.
    await withSubTests(async (subTest) => {
      for (const by of ["claude", "Claude Code", "discover", "evalup", "evalup-discover", "assistant", "agent", "AI",
        "llm", "model", "gpt-4o", "gemini", "copilot", "auto", "test-generator", "generate-review", "machine"]) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })],
            [aRule(undefined, { confirmed_by: by })]);
          assertIn("rule_confirmed_unattributed", fx.codes(out));
          assertIn("unconfirmed_rule_gates", fx.codes(out));
          assertEqual(rc, 1);
        });
      }
      // Whole words only: these are people's names or handles.
      for (const by of ["billing-owner", "Aisha", "Gaia Rossi", "j.agentson", "modelina", "Bottomley"]) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })],
            [aRule(undefined, { confirmed_by: by })]);
          assertEqual([rc, at(out, "findings")], [0, []]);
        });
      }
    });
  });

  test("test_a_delegate_never_confirms_a_rule", async () => {
    // #100: "<owner> (delegate: <model>, <date>)" names a person who said nothing; the delegate did. A relay marker
    // or a model family's name anywhere in confirmed_by is read as unconfirmed, as a model's own name is, so a
    // gating case on the rule is refused.
    await withSubTests(async (subTest) => {
      for (const by of RELAYED_SIGNERS) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })],
            [aRule(undefined, { confirmed_by: by })]);
          assertIn("rule_confirmed_unattributed", fx.codes(out));
          assertIn("unconfirmed_rule_gates", fx.codes(out));
          assertEqual(rc, 1);
        });
      }
      for (const by of HUMAN_SIGNERS) {
        await subTest(`by=${pyRepr(by)}`, async () => {
          const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })],
            [aRule(undefined, { confirmed_by: by })]);
          assertEqual([rc, at(out, "findings")], [0, []]);
        });
      }
    });
  });

  test("test_a_delegated_answered_by_is_documented_not_flagged", async () => {
    // profile-schema.md's confirmed_by_human.answered_by records that a delegate answered the interview's routine
    // questions. It is a record, not a confirmation: the rules still need the owner's own name.
    let prof = fx.writeJson("profile.json", { schema_version: 1, business_rules: [aRule()],
      confirmed_by_human: { domain_boundaries: ["cancel -> billing"],
        answered_by: "billing-owner (delegate: Fable, 2026-11-22)" } });
    let [rc, out] = await fx.validate([goodCase(undefined, { covers: ["refund-cap"] })], "--profile", prof);
    assertEqual([rc, at(out, "findings")], [0, []]);
    // answered_by never stands in for the rule's own confirmed_by.
    prof = fx.writeJson("profile.json", { schema_version: 1, business_rules: [aRule(undefined, { confirmed_by: null })],
      confirmed_by_human: { answered_by: "billing-owner" } });
    [rc, out] = await fx.validate([goodCase(undefined, { covers: ["refund-cap"] })], "--profile", prof);
    assertIn("rule_confirmed_unattributed", fx.codes(out));
    assertIn("unconfirmed_rule_gates", fx.codes(out));
    assertEqual(rc, 1);
  });

  test("test_an_unconfirmed_rule_may_back_a_non_gating_case", async () => {
    const rule = aRule(undefined, { status: "inferred", confirmed_by: null });
    let [, out] = await lint([goodCase(undefined, { covers: ["refund-cap"], gating: false })], [rule]);
    assertNotIn("unconfirmed_rule_gates", fx.codes(out));
    // Listed: gate --min-pass-rate still counts a non-gating case.
    assertEqual(at(trace(out), "unconfirmed_non_gating"), ["billing-happy-0000abcd"]);
    // An absent `gating` gates (case-format.md): still refused.
    const c = goodCase(undefined, { covers: ["refund-cap"] });
    c.delete("gating");
    [, out] = await lint([c], [rule]);
    assertIn("unconfirmed_rule_gates", fx.codes(out));
    assertEqual(at(trace(out), "unconfirmed_non_gating"), []);
  });

  test("test_a_canary_may_not_cover_an_unconfirmed_rule", async () => {
    // A canary closes no gate, but its fail aborts the run (EXIT_CANARY), so an inferred rule in one would decide the
    // run.
    const canary = goodCase(undefined, { covers: ["refund-cap"], gating: false, split: ["full", "smoke", "canary"] });
    let [rc, out] = await lint([canary], [aRule(undefined, { status: "inferred", confirmed_by: null })]);
    const finding = findingOf(out, "unconfirmed_rule_gates");
    assertIn("canary", msgOf(finding));
    assertEqual(rc, 1);
    [rc, out] = await lint([canary], [aRule()]);
    assertNotIn("unconfirmed_rule_gates", fx.codes(out));
  });

  test("test_a_case_on_a_contradicted_rule_warns", async () => {
    const rule = aRule(undefined, { contradiction: "prompts/billing.md:9 says 14 days" });
    let [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [rule]);
    assertIn("covers_contradicted_rule", fx.codes(out));
    assertEqual(rc, 0);
    // #173: both sides may be lines of one prompt, so it names no kind.
    const message = msgOf(findingOf(out, "covers_contradicted_rule"));
    assertNotIn("docs and code", message);
    assertIn("two sources disagree", message);
    [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [aRule()]);
    assertNotIn("covers_contradicted_rule", fx.codes(out));
  });

  test("test_rules_in_the_retired_location_warn", async () => {
    const prof = fx.writeJson("profile.json", { schema_version: 1, confirmed_by_human: {
      business_rules: ["never promise a refund"] } });
    const [rc, out] = await fx.validate([goodCase()], "--profile", prof);
    assertIn("legacy_rules_location", fx.codes(out));
    assertEqual(rc, 0);
  });

  test("test_rules_that_are_not_a_list_warn", async () => {
    const prof = fx.writeJson("profile.json", { schema_version: 1, business_rules: { "refund-cap": "x" },
      risks: "none" });
    const [, out] = await fx.validate([goodCase()], "--profile", prof);
    assertEqual(fx.codes(out).filter((c) => c === "rules_not_a_list").length, 2);
  });

  test("test_a_non_string_id_says_so", async () => {
    const [, out] = await lint([goodCase()], [aRule(3)]);
    const finding = findingOf(out, "rule_incomplete");
    assertIn("id must be a string", msgOf(finding));
  });

  test("test_the_combined_document_is_a_profile", async () => {
    // convert_suite's one output serves --cases, --capabilities, --profile and --rubrics alike: its profile keys
    // sit under `profile`.
    const doc = fx.writeJson("converted.json", {
      capability_matrix: allLayersEnabled().get("capability_matrix"),
      profile: { schema_version: 1, business_rules: [aRule(undefined, { status: "inferred", confirmed_by: null })] },
      cases: [goodCase(undefined, { covers: ["refund-cap"] })],
    });
    const [, out, err] = await runValidate(["--cases", doc, "--capabilities", doc, "--profile", doc]);
    assertNotIn("Traceback", err, err);
    assertIn("unconfirmed_rule_gates", fx.codes(out));
    assertEqual(at(trace(out), "unconfirmed"), ["refund-cap"]);
  });

  test("test_a_link_to_nothing_is_an_error", async () => {
    const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-capp"] })], [aRule()]);
    assertIn("dangling_cover", fx.codes(out));
    assertEqual(rc, 1);
  });

  test("test_covers_must_be_a_list_of_ids", async () => {
    await subTests((b) => `covers=${pyRepr(b)}`, ["refund-cap", [], [""], [3]] as unknown[], (bad) =>
      fx.assertFinds("bad_covers", [goodCase(undefined, { covers: bad })]));
  });

  test("test_a_case_covering_nothing_warns_once_the_profile_lists_rules", async () => {
    let [rc, out] = await lint([goodCase()], [aRule()]);
    assertIn("case_covers_nothing", fx.codes(out));
    assertEqual(rc, 0);
    assertEqual(at(trace(out), "cases_covering_nothing"), ["billing-happy-0000abcd"]);
    // Nothing to link to: no warning with no fix.
    [rc, out] = await lint([goodCase()]);
    assertEqual(at(out, "findings"), []);
  });

  test("test_duplicate_ids_across_rules_and_risks", async () => {
    const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [aRule()],
      [pd({ id: "refund-cap", risk: "x" })]);
    assertIn("duplicate_rule_id", fx.codes(out));
    assertEqual(rc, 1);
  });

  test("test_rule_shape_warnings", async () => {
    const cases = [goodCase(undefined, { covers: ["refund-cap"], gating: false })];
    const shapes: [string, Dict][] = [
      ["rule_incomplete", pd({ id: "refund-cap", rule: "x" })],
      ["rule_bad_status", aRule(undefined, { status: "maybe" })],
      ["rule_confirmed_unattributed", aRule(undefined, { confirmed_by: "" })],
      ["rule_source_vague", aRule(undefined, { source: "the system prompt" })],
      ["rule_source_vague", aRule(undefined, { source: "the prompt, e.g. the billing part" })],
      ["outside_quote_versioned", aRule(undefined, { outside: true, source: "https://wiki.example/billing" })],
    ];
    await subTests(([code]) => `[${code}]`, shapes, async ([code, rule]) => {
      const [rc, out] = await lint(cases, [rule]);
      const finding = findingOf(out, code);
      assertEqual(finding.get("severity"), "WARN");
      assertEqual(rc, 0);
    });
    const missing = findingOf((await lint(cases, [pd({ id: "refund-cap", rule: "x" })]))[1], "rule_incomplete");
    for (const key of ["source", "date", "quote", "status"]) assertIn(key, msgOf(missing));
  });

  test("test_an_outside_quote_lives_in_the_local_file_or_is_opted_in", async () => {
    const rules = [
      aRule(undefined, { outside: true, quote: null, quote_in: "local",
        source: "https://wiki.example/billing §Refunds" }),
      aRule(undefined, { outside: true, quote_versioned: true, source: "https://wiki.example/billing §Refunds" }),
    ];
    await subTests((r) => `rule=${pyRepr(r)}`, rules, async (rule) => {
      const [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [rule], [], "--strict");
      assertEqual([rc, at(out, "findings")], [0, []]);
    });
  });

  test("test_a_url_source_is_outside_without_the_flag", async () => {
    // `outside: true` forgotten on a wiki URL still keeps its quote out of the versioned profile.
    const sources = ["https://wiki.example/billing §Refunds", "http://intranet/policy",
      "Confluence page https://wiki.example/x"];
    await subTests((s) => `source=${pyRepr(s)}`, sources, async (source) => {
      let [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [aRule(undefined, { source })]);
      assertIn("outside_quote_versioned", fx.codes(out));
      assertNotIn("rule_source_vague", fx.codes(out));
      [rc, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })],
        [aRule(undefined, { source, quote: null, quote_in: "local" })], [], "--strict");
      assertEqual([rc, at(out, "findings")], [0, []]);
    });
  });

  test("test_code_sources_name_the_fragment", async () => {
    const sources = ["prompts/billing.md:4", "app/rules.py:12", "GLOSSARY.md §Refund", "docs/adr/0003-refunds.md"];
    await subTests((s) => `source=${pyRepr(s)}`, sources, async (source) => {
      const [, out] = await lint([goodCase(undefined, { covers: ["refund-cap"] })], [aRule(undefined, { source })]);
      assertNotIn("rule_source_vague", fx.codes(out));
    });
  });

  test("test_a_contradiction_is_listed", async () => {
    const rule = aRule(undefined, { status: "inferred", confirmed_by: null,
      contradiction: "prompts/billing.md:9 says 14 days" });
    const [, out] = await lint([goodCase()], [rule]);
    assertEqual(at(trace(out), "contradictions"), ["refund-cap"]);
    assertEqual(at(trace(out), "gaps"), ["rule refund-cap has no case"]);
  });

  test("test_covers_without_a_profile_is_unchecked", async () => {
    const f = await fx.assertFinds("covers_unchecked", [goodCase(undefined, { covers: ["refund-cap"] })], [], "WARN");
    assertIn("--profile", msgOf(f));
    const [rc] = await fx.validate([goodCase(undefined, { covers: ["x"] })], "--strict");
    assertEqual(rc, 1);
  });
});

// #327: the judge pass reads the final turn's expect, `every_turn` copied in, so that is where a conversation's pin is
// looked up, with --rubrics and without.
describe("TestConversationRubricPin", () => {
  const fx = validateFixture();
  const RUBRICS = [{ file: "tone.md", sha256: "0".repeat(64), frontmatter: {
    rubric_id: "tone", version: 1, criteria: [{ id: "polite", question: "Is the reply polite?" }],
    self_test: {
      good: { input: "hi", answer: "Hello, how can I help?" },
      bad: { input: "hi", answer: "Go away.", fails: ["polite"] },
    },
  } }];
  const pin = (rubric: unknown): Record<string, unknown> => ({ answer: { rubric } });
  /** [severity, code, case id] of every finding, for a document listing RUBRICS, then for bare cases + --rubrics. */
  async function both(case_: Dict, ...extra: string[]): Promise<unknown[][][]> {
    const rows = (out: JsonValue | null): unknown[][] =>
      findingsOf(out).map((f) => [f.get("severity"), f.get("code"), f.get("case_id")]);
    const [, listed, err] = await fx.validate({ cases: [case_], rubrics: RUBRICS }, ...extra);
    assertIsNotNone(listed, err);
    const [, flagged, err2] = await fx.validate([case_], "--rubrics", fx.writeJson("rubrics.json", { rubrics: RUBRICS }),
      ...extra);
    assertIsNotNone(flagged, err2);
    return [rows(listed), rows(flagged)];
  }
  const convo = (overrides: Record<string, unknown>, turns: unknown[] | null = null): Dict =>
    conversation("c-convo-0001", turns, overrides);
  const MISSING = [["WARN", "rubric_missing", "c-convo-0001"]];

  test("a missing rubric under every_turn warns once, as one in expect does", async () => {
    assertEqual(await both(convo({ every_turn: pin("nope-v1") })), [MISSING, MISSING]);
    assertEqual(await both(convo({ expect: pin("nope-v1") })), [MISSING, MISSING]);
    // The final turn's expect is where it lands, whether or not it has one of its own.
    assertEqual((await both(convo({ every_turn: pin("nope-v1"), expect: {} }))).map((r) =>
      r.filter((f) => f[1] === "rubric_missing")), [MISSING, MISSING]);
    const strict = [["ERROR", "rubric_missing", "c-convo-0001"]];
    assertEqual(await both(convo({ every_turn: pin("nope-v1") }), "--strict"), [strict, strict]);
  });

  test("a rubric under every_turn that exists adds nothing", async () => {
    for (const rubric of ["tone-v1", "tone", " tone-v1 "]) {
      assertEqual(await both(convo({ every_turn: pin(rubric) }), "--strict"), [[], []]);
    }
  });

  test("a stale version under every_turn is --rubrics' finding alone, as in expect", async () => {
    const stale = [["WARN", "rubric_pin_stale", "c-convo-0001"]];
    assertEqual(await both(convo({ every_turn: pin("tone-v9") })), [[], stale]);
    assertEqual(await both(convo({ expect: pin("tone-v9") })), [[], stale]);
  });

  test("one rubric pinned in both places is one rubric_missing, the final turn's own", async () => {
    const collision = ["ERROR", "every_turn_collision", "c-convo-0001"];
    const c = convo({ every_turn: pin("nope-v1"), expect: pin("nope-v1") });
    assertEqual(await both(c), [[collision, ...MISSING], [collision, ...MISSING]]);
    const own = convo({ every_turn: pin("nope-v1"), expect: pin("tone-v1") });
    assertEqual(await both(own), [[collision], [collision]]);
  });

  test("a pin the judge pass does not read is not looked up", async () => {
    // every_turn on a one-turn case has its own error.
    const single = goodCase("c-convo-0001", { every_turn: pin("nope-v1") });
    const refused = [["ERROR", "every_turn_without_turns", "c-convo-0001"]];
    assertEqual(await both(single), [refused, refused]);
    const checkpoint = convo({}, [{ user: "a", expect: { route: "x", ...pin("nope-v1") } }, { user: "b" }]);
    assertEqual((await both(checkpoint)).map((r) => r.filter((f) => String(f[1]).startsWith("rubric"))), [[], []]);
  });

  test("a document that lists no rubrics counts an every_turn pin as unchecked", async () => {
    const [rc, out] = await fx.validate([convo({ every_turn: pin("nope-v1") })]);
    assertEqual([rc, fx.codes(out)], [0, ["rubrics_unchecked"]]);
    assertIn("1 case(s) pin ", msgOf(findingOf(out, "rubrics_unchecked")));
  });

  // As #158: a sealed case's rubric warning gives neither its id nor its pin.
  const PINS: [string, string][] = [["rubric_missing", "nope-v1"], ["rubric_pin_stale", "tone-v9"]];
  /** The findings of one code, for a document listing RUBRICS, then for bare cases + --rubrics. */
  async function coded(code: string, cases: Dict[], ...extra: string[]): Promise<Dict[][]> {
    const flag = ["--rubrics", fx.writeJson("rubrics.json", { rubrics: RUBRICS })];
    const outs = [await fx.validate({ cases, rubrics: RUBRICS }, ...extra), await fx.validate(cases, ...flag, ...extra)];
    return outs.map(([, out, err]) => {
      assertIsNotNone(out, err);
      return (findingsOf(out) as Dict[]).filter((f) => f.get("code") === code);
    });
  }

  test("a sealed case's rubric warning is a count, an open case's keeps its id and pin", async () => {
    const OPEN = "billing-open-0000abcd";
    const SEALED = ["billing-sealed-0000beef", "billing-sealed-0000cafe"];
    for (const split of [["holdout"], "holdout"]) {
      for (const [code, rubric] of PINS) {
        for (const n of [1, 2]) {
          const cases = [...SEALED.slice(0, n).map((id) => goodCase(id, { split, expect: pin(rubric) })),
            goodCase(OPEN, { expect: pin(rubric) })];
          for (const [extra, severity] of [[[], "WARN"], [["--strict"], "ERROR"]] as const) {
            const runs = await coded(code, cases, ...extra);
            // Without --rubrics no version is known, so a stale pin is --rubrics' finding alone.
            if (code === "rubric_pin_stale") assertEqual((runs.shift() as Dict[]).length, 0);
            for (const found of runs) {
              assertEqual(found.map((f) => [f.get("case_id"), f.get("severity")]), [[OPEN, severity], [null, severity]]);
              assertIn(`answer.rubric '${rubric}'`, msgOf(found[0] as PyDict));
              const said = msgOf(found[1] as PyDict);
              assertIn(n === 1 ? "1 sealed holdout case (ids withheld, #158) pins " :
                "2 sealed holdout cases (ids withheld, #158) pin ", said);
              const ends = { rubric_missing: ["leaves it unjudged", "leaves them unjudged"],
                rubric_pin_stale: ["it can never be calibrated -- re-pin it", "they can never be calibrated -- re-pin them"] };
              assertTrue(said.endsWith(ends[code as keyof typeof ends][n - 1] as string), said);
              for (const secret of [...SEALED, rubric, "v9"]) assertNotIn(secret, said);
            }
          }
        }
      }
    }
  });

  test("a sealed case's count alone fails --strict, and only --strict", async () => {
    for (const [code, rubric] of PINS) {
      const c = goodCase("billing-sealed-0000beef", { split: ["holdout"], expect: pin(rubric) });
      const flags = ["--rubrics", fx.writeJson("rubrics.json", { rubrics: RUBRICS })];
      const [rc, out] = await fx.validate([c], ...flags);
      assertEqual([rc, fx.codes(out)], [0, [code]]);
      const [strictRc, strictOut] = await fx.validate([c], ...flags, "--strict");
      assertEqual([strictRc, fx.codes(strictOut)], [1, [code]]);
    }
  });

  test("`split: holdout` written as text is still refused, by id", async () => {
    const c = goodCase("billing-sealed-0000beef", { split: "holdout" });
    const [rc, out] = await fx.validate([c]);
    assertEqual([rc, fx.codes(out)], [1, ["bad_split"]]);
    assertEqual(findingOf(out, "bad_split").get("case_id"), "billing-sealed-0000beef");
    // Text that is not the holdout's seals nothing.
    const open = goodCase("billing-open-0000abcd", { split: "full", expect: pin("nope-v1") });
    for (const found of await coded("rubric_missing", [open])) {
      assertEqual(found.map((f) => f.get("case_id")), ["billing-open-0000abcd"]);
    }
  });
});

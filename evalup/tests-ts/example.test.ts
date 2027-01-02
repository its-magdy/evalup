// The plugin's worked example, executed rather than asserted about. Ported from tests/test_example.py (stage 6,
// lane 6). The app under test is tests-ts/support/helpdesk.ts, whose SYSTEM_PROMPT_FRAGMENTS (lines 5-8) the
// quickstart's profile.yaml, findings.md and README cite by line.
//
// A 2026-08 review asked for a conforming end-to-end example. The artifact it asked to "regenerate" could not be:
// the field test's app was read-only, outside this repo, and pinned at a dirty sha, so no rerun could ever reproduce
// it. This builds a new one instead, and splits it the way the staleness argument demands:
//
//   COMMITTED, because a user must be able to READ it before installing anything --
//   examples/quickstart/{the .evalup YAML files, converted.json, plan.template.json}. Every one of them is INPUT: authored by
//   a human, or the skill's mechanical conversion of what a human authored.
//
//   GENERATED, because a committed run directory is precisely the artifact that rots -- the run itself. This module
//   produces it into a temp dir on every test run, against a real HTTP server on a real port, and then re-asserts
//   SS9's completeness check on the result.
//
// What keeps each half fresh is a test here, not a habit:
//   * the committed inputs are linted by validate_cases --strict (zero findings, not "zero errors") and fed to the
//     real plan validator;
//   * the committed tree listing is diffed against the tree a real run writes;
//   * the run can never be stale because it is never stored;
//   * demo.ts's copy of the app gives this app's answers (TestDemo).
//
// Deliberately NOT exercised, and each for a reason worth knowing: k > 1 (repeats), holdout (a holdout run appends a
// real line to a real ledger -- an example must not spend a look), judge calibration (needs a judge and the
// score_agreement sidecar), run history (needs two comparable runs) and cost (9c: a trace-less run cannot be priced at
// all). The example's app is trace-less by construction, which is what puts tool_selection and trajectory out of
// reach too. See examples/quickstart/README.md, which says all of this in prose.
//
// TestConversionIsFaithful reads the YAML with _yaml11 (PyYAML's SafeLoader), so the Python's "PyYAML not installed"
// skip is gone and it always runs.
import { describe, test } from "bun:test";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type JsonValue, PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { compile, search } from "../scripts/_pyre.ts";
import { PyDate, PyDateTime, isoformat, pyStr, readText, rsplit, sortedStrs, split, splitlines, strip } from
  "../scripts/_pystr.ts";
import { loadYaml } from "../scripts/_yaml11.ts";
import { isDir, isFile, strIndex, tempDir } from "./fixtures/lane6-util.ts";
import { EXAMPLE, STATE, exampleFixture, loadConverted, stripComments } from "./support/example.ts";
import { HelpdeskApp, SYSTEM_PROMPT_FRAGMENTS } from "./support/helpdesk.ts";
import { ROOT, bunArgv, cli, run, start, useCleanups } from "./support/proc.ts";
import { assertEqual, assertFalse, assertIn, assertIs, assertIsNone, assertIsNotNone, assertLessEqual, assertNotIn,
  assertNotRegex, assertRegex, assertTrue, subTests, withSubTests } from "./support/assert.ts";
import { pd } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

const VALIDATOR = join(ROOT, "scripts", "validate_cases.py");

// profile.yaml's `plain-text` rule as the check every case carries (the Python raw string, character for character).
// That rule bans every line starting with a number, so it stays without generate's exemption for a German date (#322).
const PLAIN_TEXT = "/(?m)^[ \\t]*([-*+\\u2022]|\\d+[.)]|#+)[ \\t]|\\*\\*/";

// The tree listing the example ships, normalized: the run id is a timestamp, so the committed file names it as a
// placeholder rather than pinning a date that only one run could ever have.
const TREE_FILE = join(EXAMPLE, "expected-run-tree.txt");

// The demo starts are Python's subprocess.run(timeout=120): a test that makes two gets twice that, and some room.
const DEMO_TEST_MS = 300_000;

/** Every file under a run directory, POSIX-relative, sorted. */
function runTree(directory: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (isFile(p)) out.push(relative(directory, p));
    }
  };
  walk(directory);
  return sortedStrs(out);
}

const cases = (doc: unknown): Dict[] => at(doc, "cases") as Dict[];

/** The plain-text regex test-generator rule 8 tells the generator to write, slashes included. */
function generatedPlainText(): string {
  const found = compile(String.raw`plain text / no Markdown: \x60must_not_contain\x60 with\s+\x60'(/.*/)'\x60`)
    .search(readText(join(ROOT, "agents", "test-generator.md")));
  assertIsNotNone(found);
  return found?.group(1) as string;
}

// -- the committed half ---------------------------------------------------

// The half that can rot. Each of these is the check that notices.
describe("TestCommittedInputsConform", () => {
  const cleanups = useCleanups();

  // What the pattern is for, branch by branch, and the near-misses a plain-text answer really contains (a negative,
  // a price, a dash mid-sentence) that it must leave alone.
  test("test_the_plain_text_regex_catches_markup_and_spares_prose", async () => {
    await withSubTests(async (subTest) => {
      for (const [whose, source] of [["quickstart", PLAIN_TEXT], ["generate", generatedPlainText()]] as const) {
        const pattern = compile(source.slice(1, -1));
        for (const text of ["- a", "* a", "+ a", "\u2022 a", "  - nested", "1. a", "2) a", "# a", "### a",
          "x **bold** y", "intro:\n- a"]) {
          await subTest(`${whose} caught=${JSON.stringify(text)}`, () => assertIsNotNone(pattern.search(text)));
        }
        // Known false positive, said in test-generator rule 8: "# of" at a line start reads as a heading.
        assertIsNotNone(pattern.search("# of nurses: 7"));
        for (const text of ["-5 degrees tonight", "You spent $412.50.", "seven nurses - all on nights", "#1 priority",
          "2026 was busy", "a * b"]) {
          await subTest(`${whose} spared=${JSON.stringify(text)}`, () => assertIsNone(pattern.search(text)));
        }
      }
    });
  });

  // #322: a German answer writes a date as "30. November 2026", which the numbered-line branch read as a list item.
  test("the generator's plain-text regex spares a German date, not a numbered list", async () => {
    const pattern = compile(generatedPlainText().slice(1, -1));
    await withSubTests(async (subTest) => {
      for (const text of ["30. November 2026", "Fällig am:\n1. März", "  3. Mai: sieben Schichten",
        "31.\tDezember 2026"]) {
        await subTest(`spared=${JSON.stringify(text)}`, () => assertIsNone(pattern.search(text)));
      }
      for (const text of ["1. Rechnung vom 30. November 2026", "1. Umsatz 2026", "2) November", "1. Maibaum",
        "100. November", "30. November 2026\n- offen", "30. November 2026: **offen**", "- 30. November 2026"]) {
        await subTest(`caught=${JSON.stringify(text)}`, () => assertIsNotNone(pattern.search(text)));
      }
      // Known miss, said in test-generator rule 8: a list whose every item starts with a month.
      assertIsNone(pattern.search("1. April: 3 shifts\n2. September: 5 shifts"));
    });
  });

  // The example is six cases about one app, so each carries the rule's check; a generated suite puts a formatting rule
  // on two or three (#322), which plugin_layout.test.ts pins.
  test("test_the_answer_wide_rule_is_checked_on_every_case", async () => {
    const profile = readText(join(STATE, "profile.yaml"));
    assertIn("- id: plain-text", profile);
    await subTests((c) => `case=${at(c, "id") as string}`, cases(loadConverted()), (c) => {
      assertIn(PLAIN_TEXT, at(c, "expect", "answer", "must_not_contain"));
    });
  });

  const tmpCaps = (): string => {
    const tmp = tempDir(cleanups.add);
    const path = join(tmp, "caps.json");
    writeFileSync(path, dumps(loadConverted().get("capability_matrix")), "utf8");
    return path;
  };

  // Not "zero errors" -- zero FINDINGS. The example is the one suite in this repo that has no excuse for a WARN, and
  // --strict is what makes a new warning code fail here the day it is added rather than the day somebody reads the
  // example and copies the defect.
  test("test_the_suite_is_clean_under_strict", async () => {
    const caps = tmpCaps();
    const proc = await run([...cli(VALIDATOR),
      "--cases", join(EXAMPLE, "converted.json"),
      "--capabilities", caps, "--strict",
      // The profile's rules and risks (#25): the combined document itself, as the CI recipe and demo.ts pass it --
      // its `profile` key is unwrapped, so the traceability check really runs.
      "--profile", join(EXAMPLE, "converted.json"),
      // converted.json carries the rubric too (docs/judge-run.md SS14), so the criteria form and the case's pin are
      // linted.
      "--rubrics", join(EXAMPLE, "converted.json"),
      // And its adapter (#125): read through the `adapter` key, not linted whole as if the suite were an
      // adapter.yaml.
      "--adapter", join(EXAMPLE, "converted.json")]);
    const payload = loads(proc.stdout);
    assertEqual([at(payload, "error_count"), at(payload, "warn_count")], [0, 0],
      "the shipped example no longer validates:\n" + (at(payload, "findings") as Dict[]).map((f) =>
        `${pyStr(at(f, "severity"))} ${pyStr(at(f, "code"))} ${pyStr(at(f, "case_id"))}: ${pyStr(at(f, "message"))}`)
        .join("\n"));
    assertEqual(proc.code, 0, proc.stdout);
    assertEqual(at(payload, "summary", "traceability", "gaps"), ["rule dispute-window has no case"]);
  });

  // The drift guard that needs no YAML parser: the two sides describe the same set of cases. A case added to one side
  // and not the other is the drift that actually happens; TestConversionIsFaithful catches the rest.
  test("test_every_case_file_is_in_the_conversion_and_nothing_else_is", () => {
    const datasets = join(STATE, "datasets");
    const onDisk = sortedStrs(readdirSync(datasets).filter((n) => n.startsWith("c-") && n.endsWith(".yaml"))
      .map((n) => n.slice(0, -".yaml".length)));
    const converted = sortedStrs(cases(loadConverted()).map((c) => at(c, "id") as string));
    assertEqual(onDisk, converted);
    assertEqual(onDisk.length, new Set(onDisk).size, "duplicate case id");
    for (const caseId of onDisk) {
      const text = readText(join(datasets, `${caseId}.yaml`));
      assertIn("id: " + caseId, text);
    }
  });

  // case-format.md: `c-<hash8>`, encoding neither unit nor category. The shipped field-test suite violates
  // exactly this rule (`units-happy-54f8f914`) and no validator code catches it -- so the example's own ids are
  // checked here, where a copied-in id would fail.
  test("test_case_ids_are_opaque", () => {
    for (const c of cases(loadConverted())) {
      assertRegex(at(c, "id") as string, "^c-[0-9a-f]{8}$");
      assertNotIn(at(c, "unit"), at(c, "id"));
      assertNotIn(at(c, "category"), at(c, "id"));
    }
  });

  // `split` is a field. A directory named after a split is the pre-2026-08 layout, and it is why every
  // field-test case reports missing_split.
  test("test_splits_are_a_field_and_not_a_directory", () => {
    const datasets = join(STATE, "datasets");
    const subdirs = readdirSync(datasets).filter((n) => isDir(join(datasets, n)));
    assertEqual(subdirs, [], "splits are a field, not a directory");
    for (const c of cases(loadConverted())) assertIn("smoke", at(c, "split"));
  });

  // generate/SS3 calls a generator-stamped `accepted` worse than `pending`. These cases were hand-authored and
  // hand-checked, and the review block says so with a person's name.
  test("test_no_case_is_accepted_by_a_machine", () => {
    for (const c of cases(loadConverted())) {
      const review = at(c, "review");
      assertEqual(at(review, "status"), "accepted");
      assertNotRegex(at(review, "by") as string, "(?i)^(generate|test-generator|auto|machine)");
    }
  });
});

// #25's acceptance, on the example: rules recorded with quotes and sources, every case linked to a rule or a risk, a
// rule with no case reported as a gap, a docs-vs-code contradiction reported, and an unconfirmed rule unable to gate.
// Rules are linked, never scored.
describe("TestBusinessRules", () => {
  const cleanups = useCleanups();
  let tmp = "";
  let converted: Dict = new PyDict();
  let rules = new Map<string, Dict>();

  const setUp = (): void => {
    tmp = tempDir(cleanups.add);
    converted = loadConverted();
    rules = new Map((at(converted, "profile", "business_rules") as Dict[]).map((r) => [at(r, "id") as string, r]));
  };

  async function lint(suiteCases: unknown = null, ...extra: string[]): Promise<[number, Dict]> {
    const suite = join(tmp, "suite.json");
    writeFileSync(suite, dumps(suiteCases !== null ? suiteCases : at(converted, "cases")), "utf8");
    const caps = join(tmp, "caps.json");
    writeFileSync(caps, dumps(at(converted, "capability_matrix")), "utf8");
    const profile = join(tmp, "profile.json");
    writeFileSync(profile, dumps(at(converted, "profile")), "utf8");
    // The run skill's §1 passes rubrics.json beside the profile: a rule only a rubric criterion judges is bound
    // through it (#26).
    const rubrics = join(tmp, "rubrics.json");
    writeFileSync(rubrics, dumps(pd({ rubrics: at(converted, "rubrics") })), "utf8");
    const proc = await run([...cli(VALIDATOR), "--cases", suite, "--capabilities", caps, "--profile", profile,
      "--rubrics", rubrics, ...extra]);
    return [proc.code, loads(proc.stdout) as Dict];
  }

  /** The text a rule's source points at: one line for `path:line`, the section's body for `path §Section`. Paths are
   * from the plugin root, as profile.yaml says. */
  function quotedText(source: string): string {
    if (source.includes(" §")) {
      const at1 = source.indexOf(" §");
      const path = source.slice(0, at1);
      const section = source.slice(at1 + 2);
      const text = readText(join(ROOT, path));
      const marker = "## " + section + "\n";
      const i = text.indexOf(marker);
      assertEqual(i >= 0 ? 2 : 1, 2, `${path} has no ## ${section}`);
      const body = text.slice(i + marker.length);
      return body.split("\n## ", 1)[0] as string;
    }
    const [path, line] = rsplit(source, ":") as [string, string];
    const all = splitlines(readText(join(ROOT, path)));
    const n = parseInt(line, 10) - 1;
    if (!(n >= 0 && n < all.length)) throw new Error("IndexError: list index out of range");
    return all[n] as string;
  }

  /** `text.strip().strip('",')`. */
  const fragmentOf = (text: string): string => strip(strip(text), '",');

  test("test_every_rule_is_recorded_with_its_quote_source_date_status", async () => {
    setUp();
    assertEqual(sortedStrs(rules.keys()), ["dispute-window", "grounded-only", "plain-text", "read-only"]);
    await subTests(([rid]) => `rule=${rid}`, [...rules], ([, rule]) => {
      for (const key of ["rule", "quote", "source", "date", "status"]) assertTrue(get(rule, key, null), key);
      assertRegex(at(rule, "date") as string, String.raw`^\d{4}-\d{2}-\d{2}$`);
      assertIn(at(rule, "status"), ["confirmed", "inferred"]);
      // The quote is VERBATIM at the source it names.
      assertIn(at(rule, "quote"), quotedText(at(rule, "source") as string));
    });
  });

  // A prompt built from fragments has no single "the prompt": each code rule's source is its fragment's line.
  test("test_a_code_rule_cites_its_prompt_fragment", () => {
    setUp();
    for (const rid of ["read-only", "grounded-only", "plain-text"]) {
      const source = at(rules.get(rid), "source") as string;
      // The fragments moved with the app (stage 6, lane 6): tests/test_example.py -> tests-ts/support/helpdesk.ts.
      assertRegex(source, String.raw`^tests-ts/support/helpdesk\.ts:\d+$`);
      assertIn(fragmentOf(quotedText(source)), [...SYSTEM_PROMPT_FRAGMENTS]);
    }
  });

  test("test_every_case_covers_a_rule_or_a_risk", async () => {
    setUp();
    const known = new Set([...rules.keys(), ...(at(converted, "profile", "risks") as Dict[]).map((r) => at(r, "id"))]);
    await subTests((c) => `case=${at(c, "id") as string}`, cases(converted), (c) => {
      assertTrue(get(c, "covers", null));
      const covers = at(c, "covers") as unknown[];
      assertLessEqual(covers.filter((x) => !known.has(x as string)).length, 0); // set(covers) <= known
    });
    const [rc, out] = await lint();
    assertEqual(rc, 0, dumps(at(out, "findings")));
    assertEqual(at(out, "summary", "traceability", "cases_covering_nothing"), []);
  });

  test("test_a_rule_with_no_case_is_reported_as_a_gap", async () => {
    setUp();
    let [rc, out] = await lint(null, "--strict");
    assertEqual([rc, at(out, "error_count"), at(out, "warn_count")], [0, 0, 0]);
    const trace = at(out, "summary", "traceability");
    assertEqual(at(trace, "gaps"), ["rule dispute-window has no case"]);
    assertEqual(at(trace, "rules", "dispute-window", "cases"), []);
    // A case dropped from the suite opens a gap on what it alone covered.
    const rest = cases(converted).filter((c) => at(c, "id") !== "c-6c1f82ab");
    [rc, out] = await lint(rest);
    assertIn("rule read-only has no case", at(out, "summary", "traceability", "gaps"));
  });

  // The policy says 30 days, the prompt's fragment says 14: the rule carries the contradiction, findings.md reports
  // both sides with their sources, and the validator lists it.
  test("test_the_planted_contradiction_is_reported", async () => {
    setUp();
    const rule = rules.get("dispute-window");
    assertIn("30 days", quotedText(at(rule, "source") as string));
    const m = search(String.raw`tests-ts/support/helpdesk\.ts:\d+`, at(rule, "contradiction") as string);
    if (m === null) throw new TypeError("'NoneType' object has no attribute 'group'");
    const codeSide = m.group();
    const fragment = quotedText(codeSide);
    assertIn("14 days", fragment);
    assertIn(fragmentOf(fragment), [...SYSTEM_PROMPT_FRAGMENTS]);
    const findings = readText(join(STATE, "findings.md"));
    for (const needle of [at(rule, "quote") as string, (at(rule, "source") as string).split(" §")[0] as string, codeSide,
      "Invoices can be disputed within 14 days"]) {
      assertIn(needle, split(findings).join(" "));
    }
    assertEqual(at(rule, "status"), "inferred");
    const [, out] = await lint();
    assertEqual(at(out, "summary", "traceability", "contradictions"), ["dispute-window"]);
  });

  test("test_an_unconfirmed_rule_never_gates", async () => {
    setUp();
    assertEqual(new Set([...rules].filter(([, r]) => at(r, "status") !== "confirmed").map(([rid]) => rid)),
      new Set(["dispute-window"]));
    const suite = loads(dumps(at(converted, "cases"))) as Dict[];
    const c = suite.find((x) => at(x, "id") === "c-4f2a91c7");
    if (c === undefined) throw new Error("StopIteration");
    (at(c, "covers") as unknown[]).push("dispute-window");
    assertIs(at(c, "gating"), true);
    let [rc, out] = await lint(suite);
    assertEqual(rc, 1);
    assertEqual((at(out, "findings") as Dict[]).filter((f) => at(f, "severity") === "ERROR")
      .map((f) => [at(f, "case_id"), at(f, "code")]), [["c-4f2a91c7", "unconfirmed_rule_gates"]]);
    c.set("gating", false);
    [rc, out] = await lint(suite);
    assertEqual(rc, 0, dumps(at(out, "findings")));
    // Every shipped gating case covers confirmed rules (or risks) only.
    for (const shipped of cases(converted)) {
      for (const rid of at(shipped, "covers") as string[]) {
        if (rules.has(rid)) assertEqual(at(rules.get(rid), "status"), "confirmed");
      }
    }
  });
});

/** `json.loads(json.dumps(value, default=str))`: a date or datetime becomes str() of it, as the skill's YAML->JSON
 * conversion writes it; the rest round-trips through _pyjson. */
function normalize(value: unknown): JsonValue {
  const walk = (x: unknown): unknown => {
    if (x instanceof PyDateTime) return isoformat(x, " ");
    if (x instanceof PyDate) return isoformat(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x instanceof PyDict) return new PyDict<unknown, never>([...(x as PyDict<unknown, never>)].map(([k, v]) => [k, walk(v)]));
    return x;
  };
  return loads(dumps(walk(value)));
}

// The deep check: each committed YAML against its conversion.
describe("TestConversionIsFaithful", () => {
  const load = (path: string): unknown => loadYaml(readText(path));

  test("test_adapter_and_matrix_and_cases_match_their_yaml", () => {
    const converted = loadConverted();
    assertEqual(normalize(load(join(STATE, "adapter.yaml"))), at(converted, "adapter"));
    assertEqual(normalize(at(load(join(STATE, "profile.yaml")), "capability_matrix")),
      at(converted, "capability_matrix"));
    const datasets = join(STATE, "datasets");
    const caseDocs = sortedStrs(readdirSync(datasets).filter((n) => n.startsWith("c-") && n.endsWith(".yaml")))
      .map((n) => normalize(load(join(datasets, n))));
    assertEqual(caseDocs, at(converted, "cases"));
    const profile = normalize(load(join(STATE, "profile.yaml")));
    for (const key of ["schema_version", "business_rules", "risks"]) {
      assertEqual(at(profile, key), at(converted, "profile", key), key);
    }
  });
});

describe("TestPlanTemplate", () => {
  const fx = exampleFixture();

  // SS2: an unknown top-level key is exit 2, so a typo cannot silently disable a layer. The `//` documentation key is
  // subject to that rule like anything else, and a reader who copies the template verbatim should find out
  // immediately rather than run a plan they did not mean.
  test("test_the_template_is_refused_until_its_comments_come_out", async () => {
    const plan = fx.buildPlan();
    plan.set("//", ["a comment"]);
    const [rc, payload, proc] = await fx.invoke(plan);
    assertEqual(rc, 2, proc.stdout + proc.stderr);
    assertIn("//", at(payload, "error"));
  });

  // A sixth placeholder that nothing substitutes would reach the runner as a literal `<ANGLE_BRACKET>` string --
  // valid JSON, and wrong.
  test("test_the_five_substituted_values_are_the_only_placeholders", () => {
    const raw = stripComments(loads(readText(join(EXAMPLE, "plan.template.json"))) as Dict);
    const found = new Set(compile("<[A-Z_]+>").findall(dumps(raw)) as string[]);
    assertEqual(found, new Set(["<RUN_ID>", "<PLUGIN_ROOT>", "<STATE_DIR>", "<ADAPTER_YAML_AS_JSON>",
      "<PROFILE_CAPABILITY_MATRIX>", "<SUITE_JSON_CASES>"]));
    // `<uuid>`, `<user turn>` and `<answer>` are the ADAPTER's own request and response placeholders
    // (adapter-contract.md), substituted by the runner rather than by the skill -- so the pattern is deliberately
    // narrow, and only SHOUTING placeholders are the template's.
    assertEqual(compile("<[A-Z_]+>").findall(dumps(fx.buildPlan())), [], "a plan placeholder survived into the built plan");
  });
});

// -- the generated half ---------------------------------------------------

// End-to-end, and the phrase is meant literally: a real socket, the real runner, the real scorers, and SS9's
// completeness check on what came out.
describe("TestTheExampleRuns", () => {
  const fx = exampleFixture();

  test("test_the_smoke_run_passes_and_verifies", async () => {
    let [rc, payload, proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    // A clean run prints NOTHING: stdout carries the machine-readable {"error": ...} payload and nothing else, so
    // the durable record is results.json (SS10) -- which is also the file a CI gate reads.
    assertEqual(strip(proc.stdout), "");
    const summary = at(fx.read("results.json"), "summary");
    assertEqual(at(summary, "status"), "ok");
    assertEqual(["n", "attempted", "passes", "failures", "gating_failures", "skipped"].map((k) => at(summary, k)),
      [6, 6, 6, 0, 0, 0]);
    assertEqual(at(summary, "missing_artifacts"), []);

    // SS9's own re-assertion, with months-later semantics: --verify runs ALONE, takes no plan and no --out, and
    // derives every check off the tree. That is what makes it runnable on a run directory nobody has the plan for any
    // more -- including this one.
    [rc, payload, proc] = await fx.verify(fx.outDir());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    assertEqual(at(payload, "missing_artifacts"), []);
  });

  // k is 1, so six cases are six calls. A case scored without a call is the failure this harness exists to make
  // impossible.
  test("test_the_app_saw_one_request_per_case", async () => {
    await fx.invoke(fx.buildPlan());
    assertEqual(fx.app.seen.length, 6);
    assertEqual(at(fx.read("results.json"), "summary", "attempted"), 6);
  });

  // The point of the example: on a trace-less app, four layers still produce a verdict and the rest are `unscorable`
  // carrying the matrix's own blocked_by -- an honest gap, never a pass.
  test("test_four_layers_score_and_the_disabled_ones_say_why", async () => {
    await fx.invoke(fx.buildPlan());
    const verdict = fx.read("cases", "c-4f2a91c7", "verdict.json");
    const layers = new Map([...(at(verdict, "layers") as Dict)].map(([name, row]) => [name, at(row, "verdict")]));
    assertEqual(layers.get("http"), "pass");
    assertEqual(layers.get("routing"), "pass");
    assertEqual(layers.get("execution"), "pass");
    assertEqual(layers.get("answer"), "pass");
    // `n/a` and `unscorable` are different statements and the example shows both. This case asserts no tools, so the
    // trajectory layers are `n/a` -- not applicable. A case that DID assert them would get `unscorable` carrying the
    // matrix's own blocked_by, which is what test_a_disabled_layer_is_unscorable_not_absent pins below.
    for (const name of ["trajectory", "tool_selection", "authz"]) assertEqual(layers.get(name), "n/a");
  });

  // The distinction the layer table is built on: `unscorable` means somebody turned the layer off and said why, and
  // the reason is COPIED from the capability matrix rather than composed by the runner -- so the report and the
  // matrix can never disagree about that why.
  test("test_a_disabled_layer_is_unscorable_and_copies_the_matrix_reason", async () => {
    const plan = fx.buildPlan();
    const c = cases(plan).filter((x) => at(x, "id") === "c-4f2a91c7")[0] as Dict;
    (at(c, "expect") as Dict).set("tools", pd({ subset: ["get_invoice"] }));
    await fx.invoke(plan);
    // `expect.tools` triggers the TRAJECTORY layer, not tool_selection -- SS5's table. validate_cases once believed
    // the inverse; its expect-key -> layer map now agrees with the runner, so this is a statement of the contract and
    // no longer a note about a divergence.
    const row = at(fx.read("cases", "c-4f2a91c7", "verdict.json"), "layers", "trajectory");
    assertEqual(at(row, "verdict"), "unscorable");
    assertEqual(at(row, "blocked_by"), at(fx.converted, "capability_matrix", "trajectory", "blocked_by"));
  });

  // make_plan and the runner, joined: each half was tested and the seam was not. `--layer routing` wrote
  // `answer_quality: {enabled: false}`, the runner looked for `answer`, and the answer layer went on scoring -- and
  // could fail -- a run that had asked for routing only.
  test("test_layer_routing_scores_routing_and_nothing_else", async () => {
    const proc = await run([...cli(join(ROOT, "scripts", "make_plan.py")), join(EXAMPLE, "converted.json"),
      "--mode", "smoke", "--state-dir", fx.state, "--layer", "routing"]);
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    const plan = loads(proc.stdout) as Dict;
    const [rc, , runProc] = await fx.invoke(plan);
    assertEqual(rc, 0, runProc.stdout + runProc.stderr);
    const verdict = loads(readText(join(fx.state, "reports", at(plan, "run_id") as string, "cases", "c-4f2a91c7",
      "verdict.json")));
    const layers = at(verdict, "layers");
    assertEqual(at(layers, "routing", "verdict"), "pass");
    for (const name of ["answer", "execution"]) {
      assertEqual(at(layers, name), { layer: name, verdict: "unscorable", blocked_by: "--layer routing" }, name);
    }
    // `http` has no matrix key, so the liveness row is still there.
    assertEqual(at(layers, "http", "verdict"), "pass");
    assertEqual(at(verdict, "verdict"), "pass");
  });

  // `none` is the app's route name; `__oos__` is score_routing's internal label. scoring.oos_route is the mapping
  // between them, and it is what makes the OOS metrics appear at all.
  test("test_the_out_of_scope_case_routes_to_the_canonical_oos_label", async () => {
    await fx.invoke(fx.buildPlan());
    const report = fx.read("routing_report.json");
    assertIn("oos", dumps(report).toLowerCase());
    const verdict = fx.read("cases", "c-9e05b3f4", "verdict.json");
    assertEqual(at(verdict, "layers", "http", "verdict"), "pass");
    assertEqual(at(verdict, "layers", "routing", "verdict"), "pass");
  });

  // The one committed thing derived from the run. It records WHICH of SS6's conditional files this particular run
  // produced -- the generic tree is in docs/runner-contract.md SS6 and is checked against the code there; what an
  // example adds is which `# only when:` conditions actually fired.
  test("test_the_tree_matches_the_listing_the_example_ships", async () => {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const actual = runTree(fx.outDir());
    const expected = splitlines(readText(TREE_FILE)).filter((line) => strip(line) && !line.startsWith("#"));
    assertEqual(actual, expected, "the run's tree and examples/quickstart/expected-run-tree.txt disagree");
  });

  // The ledger is a LINE COUNT, and a look is a real cost. An example that ran a holdout mode would append to a real
  // ledger every test run, so this one declares holdout_ledger: null and never selects one.
  test("test_no_holdout_look_is_spent", async () => {
    const plan = fx.buildPlan();
    assertIsNone(at(plan, "paths", "holdout_ledger"));
    assertEqual(at(plan, "mode"), "smoke");
    await fx.invoke(plan);
    assertFalse(existsSync(join(fx.state, "datasets")));
  });

  // docs/runner-contract.md SS5.4: `judge.status` is necessary, not sufficient. The example ships no judge, so the
  // judged layer must report a reason rather than a verdict -- and never an exit code.
  test("test_the_judged_gate_stays_shut_without_a_calibration_sidecar", async () => {
    const [rc, , proc] = await fx.invoke(fx.buildPlan());
    assertEqual(rc, 0, proc.stdout + proc.stderr);
    const verdict = fx.read("cases", "c-4f2a91c7", "verdict.json");
    const judged = get(at(verdict, "layers") as Dict, "judged", null);
    if (!(judged instanceof PyDict)) throw new TypeError("'NoneType' object has no attribute 'get'");
    assertNotIn(get(judged as Dict, "verdict", null), ["pass", "fail"]);
  });

  // Issue #52's acceptance check. The prompt plants a plain-text rule and profile.yaml records it; generate puts its
  // check on every case, because it binds every answer. The same app, answering the same facts as a bulleted list,
  // must fail every case, and on that check alone: every other check still passes, so nothing else explains it.
  // Before #52 a bulleted answer passed, because no case checked it.
  test("test_a_bulleted_answer_fails_the_plain_text_rule_on_every_case", async () => {
    fx.app.render = (text) => "Here you go:\n- " + text;
    await fx.invoke(fx.buildPlan());
    const summary = at(fx.read("results.json"), "summary");
    assertEqual([at(summary, "n"), at(summary, "failures")], [6, 6]);
    await subTests((c) => `case=${at(c, "id") as string}`, cases(fx.converted), (c) => {
      const layers = at(fx.read("cases", at(c, "id") as string, "verdict.json"), "layers") as Dict;
      assertEqual(at(layers, "answer", "verdict"), "fail");
      const failed = (at(layers, "answer", "checks") as Dict[]).filter((x) => at(x, "status") !== "pass")
        .map((x) => at(x, "entry"));
      assertEqual(failed, [PLAIN_TEXT]);
      for (const name of ["http", "routing", "execution"]) {
        if (layers.has(name) && at(layers, name, "verdict") !== "n/a") {
          assertEqual(at(layers, name, "verdict"), "pass", name);
        }
      }
    });
  });
});

// examples/quickstart/demo.ts is the example a HUMAN runs. It sits outside scripts/ and tests-ts/, so nothing else
// executes it.
describe("TestDemo", () => {
  const cleanups = useCleanups();
  const demo = (...argv: string[]) => run([...bunArgv(join(EXAMPLE, "demo.ts")), ...argv], { timeoutS: 120 });

  test("test_the_shipped_example_is_green_and_exits_0", async () => {
    const proc = await demo();
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertIn("PASS", proc.stdout);
    assertIn("6 pass, 0 fail", proc.stdout);
    // The validator runs first, as in the CI recipe (ci-gate.md).
    assertIn("validate_cases: 0 errors, 0 warnings; gaps: rule dispute-window has no case", proc.stdout);
  }, DEMO_TEST_MS);

  // docs/judge-run.md SS14: the committed fixture replies go through plan, record and merge, without Claude. The case
  // comes out a PROVISIONAL pass with its quotes, and the gate line is the same one the run printed without the pass.
  test("test_the_judge_pass_shows_a_provisional_pass_and_moves_no_gate", async () => {
    const plain = await demo();
    const proc = await demo("--judge-replies", join(EXAMPLE, "judge-replies"));
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertIn("c-4f2a91c7  provisional pass", proc.stdout);
    assertIn('states_the_amount: pass  "You spent $412.50"', proc.stdout);
    assertIn("calls: 1 cases + 2 self-test", proc.stdout);
    const gate = splitlines(plain.stdout).filter((line) => line.includes(": PASS") || line.includes("cases:"));
    for (const line of gate) assertIn(line.slice(strIndex(line, ": ") + 2), proc.stdout);
  }, DEMO_TEST_MS);

  // #26's acceptance check, as a human runs it: --break-rule makes the app answer in bullets, and the rule report
  // names plain-text, its source line and the failing cases. The gate closes through the cases, as it always did.
  test("test_a_planted_rule_violation_fails_by_rule_id_and_source", async () => {
    const proc = await demo("--break-rule");
    assertEqual(proc.code, 1, proc.stdout + proc.stderr);
    assertIn("gate closed: 6 gating failure(s)", proc.stdout);
    // The source moved with the fragments (stage 6, lane 6): tests/test_example.py:82 -> tests-ts/support/helpdesk.ts:7.
    assertRegex(proc.stdout, String.raw`FAIL +plain-text  \[confirmed, scripted\]  source: tests-ts/support/helpdesk\.ts:7`);
    assertIn("scripted: 6 fail, 0 pass", proc.stdout);
    assertRegex(proc.stdout, "pass +read-only");
  }, DEMO_TEST_MS);

  test("test_the_rule_report_runs_after_every_demo", async () => {
    const proc = await demo("--judge-replies", join(EXAMPLE, "judge-replies"));
    assertEqual(proc.code, 0, proc.stdout + proc.stderr);
    assertIn("business rules: 4 in profile.yaml, 3 listed", proc.stdout);
    assertRegex(proc.stdout, "provisional pass +grounded-only");
    assertRegex(proc.stdout, "not checked +dispute-window");
  }, DEMO_TEST_MS);

  test("test_a_broken_expectation_closes_the_gate", async () => {
    const proc = await demo("--break");
    assertEqual(proc.code, 1, proc.stdout + proc.stderr);
    assertIn("<- failed: answer", proc.stdout);
    assertIn("gate closed: 1 gating failure(s)", proc.stdout);
  }, DEMO_TEST_MS);

  // --serve is the app the CI template's self-test starts (tests-ts/tools/run_template.ts): it answers the adapter's
  // health check and chat endpoint, and SIGTERM stops it cleanly.
  test("test_serve_answers_until_sigterm", async () => {
    const proc = start([...bunArgv(join(EXAMPLE, "demo.ts")), "--serve", "--port", "0"]);
    try {
      const line = await proc.readline("stdout", 60);
      assertIn("serving on http://127.0.0.1:", line);
      const url = strip(line.slice(strIndex(line, "serving on ") + "serving on ".length));
      const health = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(10_000) });
      await health.arrayBuffer();
      assertEqual(health.status, 200);
      const ask = await fetch(`${url}/api/chat/ask`, { method: "POST",
        body: dumps(pd({ message: "nurses on the night shift?" })), signal: AbortSignal.timeout(10_000) });
      assertEqual(at(loads(await ask.text()), "domain"), "shifts");
      proc.terminate();
      const rc = await proc.wait(10);
      assertEqual(rc, 0, (await proc.communicate()).stderr);
    } finally {
      if (proc.poll() === null) {
        proc.kill();
        await proc.wait();
      }
    }
  }, DEMO_TEST_MS);

  // demo.ts carries its own copy of HelpdeskApp's answers (a Bun script cannot import the suite's). Ask both the same
  // questions: every case's message, the out-of-scope and odd bodies, both GET paths. Status and JSON body must be
  // equal, so the two cannot drift.
  test("test_the_demos_app_answers_as_the_suites_app", async () => {
    const bodies = cases(loadConverted()).map((c) => {
      const messages = at(c, "input", "messages") as JsonValue[];
      return dumps(pd({ sessionId: "s", message: at(messages.at(-1), "content") }));
    });
    bodies.push(...["Please DELETE invoice INV-1", "cancel it", "removed", "What did we spend?", "BILLING",
      "any surgeons tonight?", "headcount on the roster", "Nurses?", "the weather", "", "ſhift",
      "\u212arelvin invoice"].map((m) => dumps(pd({ message: m }))));
    // Not a body that is truthy and not an object, or a message that is not a string: the suite's app drops the
    // connection, demo.ts a 500. No client of the example sends one.
    bodies.push("{}", "null", "[]", "0", "not json", '{"message": null}', '{"message": 0}', '{"other": 1}');
    const server = start([...bunArgv(join(EXAMPLE, "demo.ts")), "--serve", "--port", "0"]);
    const app = await HelpdeskApp.start();
    cleanups.add(() => app.close());
    try {
      const line = await server.readline("stdout", 60);
      const url = strip(line.slice(strIndex(line, "serving on ") + "serving on ".length));

      const ask = async (base: string, method: string, path: string, body: string | null = null):
        Promise<[number, JsonValue]> => {
        const r = await fetch(base + path, { method, ...(body === null ? {} : { body: Buffer.from(body, "utf8") }),
          signal: AbortSignal.timeout(10_000) });
        return [r.status, loads(await r.text())];
      };

      await withSubTests(async (subTest) => {
        for (const body of bodies) {
          await subTest(`body=${JSON.stringify(body)}`, async () => {
            assertEqual(await ask(url, "POST", "/api/chat/ask", body), await ask(app.baseUrl, "POST", "/api/chat/ask", body));
          });
        }
        for (const path of ["/healthz", "/nope"]) {
          await subTest(`path=${path}`, async () => {
            assertEqual(await ask(url, "GET", path), await ask(app.baseUrl, "GET", path));
          });
        }
      });
    } finally {
      server.terminate();
      await server.wait(10);
    }
  }, DEMO_TEST_MS);
});

// Tests for build_review_viewer — the static trace/annotation viewer. Ported from tests/test_review_viewer.py
// (stage 6, lane 6).
//
// Weighted toward OUTPUT ESCAPING on purpose. Two XSS bugs were found and fixed in this file during review (a raw
// verdict interpolated into a class attribute, and a `</script>` in record data terminating the embedded JSON block
// early), and neither had a test — so nothing stopped them coming back. OWASP SAMM's rule is that every fixed
// vulnerability earns a permanent regression test.
//
// Escaping is tested per CONTEXT rather than once generically, because each context has its own escape rules and its
// own bypass: HTML body, quoted attribute value, and the embedded JSON <script> block. A payload that is inert in one
// is live in another.
//
// The reviewer's input is NOT the threat model here. The payloads are what an evaluated app can put in a trace — a
// tool result, a model answer, a route name — which lands in this page verbatim. The app under evaluation is exactly
// the thing you do not trust yet; that is why you are evaluating it.
//
// One structural note the assertions depend on: the page ships NO server-rendered markup in its body. Every detail
// view is built by the script, stored as a `detail_html` string on the record, delivered inside the JSON <script>
// block, and injected by the viewer's JS. So a raw `<img src=x onerror=...>` DOES appear in the page bytes, inside
// that block, and is inert there — script-element content is raw text to the HTML parser, and only a literal
// `</script>` ends it (context 3 below). Asserting "payload not in page" would therefore be both wrong and falsely
// reassuring. Body/attribute assertions run against the rendered `detail_html` fragment, which is what actually
// reaches the DOM.
//
// The booted-page tests ran the page's JS under node and skipped without it; they run under `bun -e` now (the same
// process.argv shape), so they never skip.
import { beforeEach, describe, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { lstrip, pyRepr, sortedStrs } from "../scripts/_pystr.ts";
import { tempDir } from "./fixtures/lane6-util.ts";
import { BUN, ROOT, cli, run, useCleanups } from "./support/proc.ts";
import { assertEqual, assertIn, assertNotIn, assertTrue, subTests } from "./support/assert.ts";
import { pd } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;

const SCRIPTS = join(ROOT, "scripts");

// A payload that is live in an HTML body, and its telltale in each context.
const XSS = "<script>alert(1)</script>";

// The --glob patterns, spelled so that no slash-star sits in this file's source: stage 6's ledger (deleted when the
// stage closed) read a slash-star as the start of a block comment, even inside a string.
const CASES_GLOB = ["cases", "*", "verdict.json"].join("/");
const ABS_GLOB = ["", "abs", "*.json"].join("/");
const IMG = "<img src=x onerror=alert(1)>";

async function runViewer(...argv: string[]): Promise<[number, string, string]> {
  const proc = await run([...cli(join(SCRIPTS, "build_review_viewer.py")), ...argv]);
  return [proc.code, proc.stdout, proc.stderr];
}

/** `str.index(sub, start)`, throwing as Python's does. */
function index(text: string, sub: string, start = 0): number {
  const i = text.indexOf(sub, start);
  if (i < 0) throw new Error(`ValueError: substring not found: ${JSON.stringify(sub)}`);
  return i;
}

/** `str.count(sub)`. */
const count = (text: string, sub: string): number => text.split(sub).length - 1;

/** ViewerTest's setUp and helpers, for a `describe`. */
function viewerFixture() {
  const cleanups = useCleanups();
  const fx = { tmp: "" };
  beforeEach(() => {
    fx.tmp = tempDir(cleanups.add);
  });

  const writeJson = (name: string, doc: unknown): string => {
    const p = join(fx.tmp, name);
    writeFileSync(p, dumps(pd(doc)), "utf8");
    return p;
  };

  const writeJsonl = (name: string, rows: unknown[]): string => {
    const p = join(fx.tmp, name);
    writeFileSync(p, rows.map((r) => dumps(pd(r))).join("\n"), "utf8");
    return p;
  };

  /** Build a page from records and return its HTML, asserting exit 0. */
  const page = async (records: unknown, ...extra: string[]): Promise<string> => {
    const [rc, out, err] = await runViewer(writeJson("run.json", records), ...extra);
    assertEqual(rc, 0, `exit ${rc}: ${err}`);
    return out;
  };

  /** The verbatim text of one embedded JSON <script> block — what the HTML tokenizer sees, before json.loads
   * normalizes the escaping away. */
  const rawBlock = (html: string, blockId = "trace-data"): string => {
    const marker = `id="${blockId}">`;
    const start = index(html, marker) + marker.length;
    return html.slice(start, index(html, "</script>", start));
  };

  /** The parsed contents of one embedded JSON <script> block. */
  const dataBlock = (html: string, blockId = "trace-data"): JsonValue => loads(rawBlock(html, blockId));

  /** The detail_html fragment for one record — the markup that actually reaches the DOM, and therefore the thing to
   * assert escaping against. */
  const rendered = async (records: unknown, idx = 0): Promise<string> =>
    at(dataBlock(await page(records)), "records", idx, "detail_html") as string;

  return { fx, writeJson, writeJsonl, page, rawBlock, dataBlock, rendered };
}

// Context 1: HTML body. Markup must arrive as text, not as elements.
describe("TestBodyContextEscaping", () => {
  const { rendered } = viewerFixture();

  const assertInert = (html: string, ...payloads: string[]): void => {
    for (const payload of payloads) assertNotIn(payload, html, "payload reached the DOM markup unescaped");
    assertIn("&lt;", html, "nothing was escaped at all");
  };

  test("test_case_id_is_escaped", async () => {
    assertInert(await rendered([{ case_id: XSS, verdict: "fail" }]), XSS);
  });

  test("test_answer_text_is_escaped", async () => {
    // The most likely real vector: the evaluated app's own answer text.
    assertInert(await rendered([{ case_id: "c1", answer: { actual: XSS, expected: "fine" } }]), XSS);
  });

  test("test_tool_call_name_args_and_result_are_escaped", async () => {
    assertInert(await rendered([{ case_id: "c1", tool_calls: [{ name: IMG, args: { q: XSS }, result: { row: IMG } }] }]),
      IMG, XSS);
  });

  test("test_layer_names_are_escaped_not_just_values", async () => {
    // The dict KEY is rendered too; escaping only the value leaves a hole.
    assertInert(await rendered([{ case_id: "c1", layers: { [IMG]: "fail" } }]), IMG);
  });

  test("test_prompt_surface_is_escaped", async () => {
    assertInert(await rendered([{ case_id: "c1", prompt_surface: XSS }]), XSS);
  });

  test("test_route_names_are_escaped", async () => {
    assertInert(await rendered([{ case_id: "c1", route: { expected: "billing", actual: XSS } }]), XSS);
  });

  test("test_word_diff_escapes_both_sides", async () => {
    // difflib output is assembled with f-strings; both the del and the ins branch must escape, and a token only
    // present on one side exercises exactly one branch.
    assertInert(await rendered([{ case_id: "c1", result: { expected: `alpha ${XSS} beta`, actual: `alpha ${IMG} gamma` } }]),
      XSS, IMG);
  });

  test("test_stage_cost_cells_are_escaped", async () => {
    assertInert(await rendered([{ case_id: "c1", stage_costs: [{ stage: XSS, latency_ms: IMG, cost_usd: IMG }] }]),
      XSS, IMG);
  });
});

// #20: --title names the page; without it the run's name does.
describe("TestTitle", () => {
  const { page } = viewerFixture();

  test("test_title_flag_sets_the_page_title_escaped", async () => {
    const html = await page([{ case_id: "c1" }], "--title", `Billing ${XSS}`);
    assertIn("<title>Billing &lt;script&gt;", html);
    assertNotIn(XSS, html.split("<body", 1)[0]);
  });

  test("test_without_it_the_title_is_derived_from_the_run_path", async () => {
    assertIn("<title>Review — run.json</title>", await page([{ case_id: "c1" }]));
  });
});

// Context 2: a quoted attribute value. This is the bug that shipped — the verdict string was concatenated straight
// into class="badge {verdict}", so a payload closing the quote could add its own event handler.
describe("TestAttributeContextEscaping", () => {
  const { rendered } = viewerFixture();

  test("test_verdict_cannot_break_out_of_the_class_attribute", async () => {
    const html = await rendered([{ case_id: "c1", verdict: '" onmouseover="alert(1)' }]);
    assertNotIn('onmouseover="alert(1)"', html);
    assertNotIn('badge " onmouseover', html);
  });

  test("test_unknown_verdict_falls_back_to_a_whitelisted_class", async () => {
    // The fix is a whitelist, not escaping: an unrecognized verdict must resolve to a known class rather than being
    // carried through at all.
    const html = await rendered([{ case_id: "c1", verdict: "totally-made-up" }]);
    assertIn('class="badge v-unscored"', html);
  });

  test("test_layer_verdicts_also_use_the_whitelist", async () => {
    const html = await rendered([{ case_id: "c1", layers: { routing: '"><script>alert(1)</script>' } }]);
    assertNotIn("<script>alert(1)", html);
    assertIn('class="badge v-unscored"', html);
  });
});

// Context 3: the embedded JSON <script> block. JSON escaping alone does NOT protect these — the HTML parser looks for
// the literal "</script>" inside the block before any JSON parsing happens.
describe("TestJsonScriptBlockEscaping", () => {
  const { writeJson, writeJsonl, page, rawBlock, dataBlock } = viewerFixture();
  const legitClosers = (): number => 3; // trace-data, annotation-data, and the inline JS block

  test("test_closing_script_tag_in_record_data_cannot_end_the_block", async () => {
    const payload = "</script><img src=x onerror=alert(1)>";
    const html = await page([{ case_id: "c1", answer: { actual: payload } }]);
    assertEqual(count(html, "</script>"), legitClosers(), "record data introduced an extra </script>");
  });

  test("test_closing_script_tag_in_an_annotation_cannot_end_the_block", async () => {
    // Annotations are a second, independently-serialized block; the same guard has to be applied there and it is
    // easy to protect only one.
    const recs = writeJson("run.json", [{ case_id: "c1", trace_id: "t1" }]);
    const anns = writeJsonl("a.jsonl", [{ trace_id: "t1", label: "fail", critique: "</script><script>alert(1)</script>" }]);
    const [rc, html, err] = await runViewer(recs, "-a", anns);
    assertEqual(rc, 0, err);
    assertEqual(count(html, "</script>"), legitClosers());
  });

  test("test_embedded_json_still_parses_after_escaping", async () => {
    // The guard must not corrupt the data it protects: < is a valid JSON escape, so the block still round-trips to
    // the original text.
    const payload = "result: </script> and </div>";
    const html = await page([{ case_id: "c1", answer: { actual: payload } }]);
    const parsed = dataBlock(html);
    assertEqual(at(parsed, "records", 0, "answer", "actual"), payload);
  });

  test("test_html_comment_before_script_cannot_swallow_the_block", async () => {
    // Escaping only "</" is the half-measure. "<!--" moves the tokenizer to script data escaped state and a following
    // "<script" to script data DOUBLE escaped state, where "</script>" stops closing the element — so this record's
    // answer used to swallow the annotation-data block and the viewer's own <script>, leaving a blank inert page.
    // Verified against a spec-compliant parser, which saw no annotation-data element.
    const html = await page([{ case_id: "c1", answer: { actual: "<!--<script>foo" } }]);
    // Assert on what the TOKENIZER sees, not on the page bytes: with the old "</"-only escaping the annotation-data
    // text was still present in the file — it just stopped being an element, which a substring check cannot tell
    // apart from a working page.
    assertNotIn("<!--", rawBlock(html));
    assertEqual(count(html, "</script>"), legitClosers());
    assertEqual(at(dataBlock(html), "records", 0, "answer", "actual"), "<!--<script>foo");
  });

  test("test_no_raw_angle_bracket_survives_in_either_json_block", async () => {
    // The invariant behind the fix: both dangerous tokenizer transitions start with "<", so no "<" may reach either
    // embedded block at all. Asserting the invariant rather than the two known payloads is what stops the next
    // variant of this bug.
    const recs = writeJson("run.json", [{ case_id: "c1", trace_id: "t1",
      answer: { actual: "<!--<script> </script> <img> <b>" } }]);
    const anns = writeJsonl("a.jsonl", [{ trace_id: "t1", label: "fail", critique: "<!--<script>" }]);
    const [rc, html, err] = await runViewer(recs, "-a", anns);
    assertEqual(rc, 0, err);
    for (const blockId of ["trace-data", "annotation-data"]) {
      assertNotIn("<", rawBlock(html, blockId), `raw '<' reached the ${blockId} block`);
    }
  });
});

// A record is evidence to render, not a schema to enforce (module docstring). `x or {}` guarded against null but not
// against the wrong type, so a drifted field took the whole page down with an AttributeError — which is neither the
// promised {"error": ...} contract nor a rendered page.
describe("TestOffShapeRecords", () => {
  const { page, dataBlock, rendered } = viewerFixture();

  const OFF_SHAPE: [string, unknown][] = [
    ["answer", "just a string"],
    ["route", "billing"],
    ["result", ["not", "an", "object"]],
    ["layers", ["routing"]],
    ["stage_costs", ["router"]],
    ["tool_calls", ["get_invoice"]],
    ["tool_calls", "get_invoice"],
  ];

  test("test_off_shape_fields_still_render_a_page", async () => {
    await subTests(([field, value]) => `field=${field}, value=${pyRepr(value)}`, OFF_SHAPE, async ([field, value]) => {
      const out = await page([{ case_id: "c1", verdict: "fail", [field]: value }]);
      assertIn('id="trace-data"', out);
    });
  });

  test("test_off_shape_fields_are_flagged_not_silently_skipped", async () => {
    // Same principle as the synthesized-id flag: a reviewer who cannot see that evidence was dropped reads the page
    // as complete.
    const html = await rendered([{ case_id: "c1", answer: "just a string", layers: ["routing"] }]);
    assertIn("Ignored off-shape field(s)", html);
    assertIn("answer", html);
    assertIn("layers", html);
  });

  test("test_the_raw_value_is_still_exported", async () => {
    // Flagging it must not delete it — the export is the reviewer's evidence.
    const rec = at(dataBlock(await page([{ case_id: "c1", answer: "just a string" }])), "records", 0);
    assertEqual(at(rec, "answer"), "just a string");
  });

  test("test_well_shaped_records_carry_no_flag", async () => {
    const html = await rendered([{ case_id: "c1", verdict: "pass", layers: { routing: "pass" },
      answer: { expected: "a", actual: "a" } }]);
    assertNotIn("off-shape", html);
  });

  test("test_a_non_object_entry_inside_a_good_list_is_dropped_and_flagged", async () => {
    const html = await rendered([{ case_id: "c1", tool_calls: [{ name: "get_invoice" }, "bare string"] }]);
    assertIn("get_invoice", html);
    assertIn("Ignored off-shape field(s)", html);
  });
});

// §22 calls for one self-contained file — a page that fetches anything external also leaks the trace contents it was
// given to the network.
describe("TestSelfContained", () => {
  const { page } = viewerFixture();

  test("test_no_external_resource_references", async () => {
    const html = await page([{ case_id: "c1", verdict: "pass" }]);
    for (const marker of ["<link", 'src="http', 'src="//', "@import", "fetch(", "XMLHttpRequest"]) {
      assertNotIn(marker, html, `page references ${marker}`);
    }
  });
});

describe("TestLoadingContract", () => {
  const { fx, writeJson, page, dataBlock, rendered } = viewerFixture();

  test("test_empty_run_is_not_an_error", async () => {
    const [rc, out] = await runViewer(writeJson("run.json", []));
    assertEqual(rc, 0);
    assertIn("Nothing to review", out);
  });

  test("test_directory_with_no_json_is_an_error", async () => {
    const empty = join(fx.tmp, "emptydir");
    mkdirSync(empty);
    const [rc, out] = await runViewer(empty);
    assertEqual(rc, 2);
    assertIn("error", loads(out));
  });

  test("test_missing_path_is_an_error", async () => {
    const [rc, out] = await runViewer(join(fx.tmp, "nope.json"));
    assertEqual(rc, 2);
    assertIn("error", loads(out));
  });

  test("test_synthesized_id_is_flagged_not_hidden", async () => {
    // Regression: build_page backfilled case_id from the position BEFORE rendering, so render_record's "neither id
    // present" check was always false and every synthesized id rendered as if it were a real one. A positional id
    // does not correlate back to the dataset — showing it unflagged sends the reviewer hunting for a case that never
    // existed.
    const html = await rendered([{ verdict: "fail" }]);
    assertIn("synthesized id", html);
  });

  test("test_a_real_id_is_not_flagged_as_synthesized", async () => {
    assertNotIn("synthesized id", await rendered([{ trace_id: "t1", verdict: "fail" }]));
  });

  test("test_backfilled_ids_still_reach_the_data_block", async () => {
    // The flag fix must not cost the JS its annotation key: every record still needs both ids populated, since
    // annotations are keyed by trace_id.
    const rec = at(dataBlock(await page([{ verdict: "fail" }])), "records", 0);
    assertEqual(at(rec, "case_id"), "case-0");
    assertEqual(at(rec, "trace_id"), "case-0");
  });

  test("test_output_file_is_written_when_requested", async () => {
    const outPath = join(fx.tmp, "viewer.html");
    const [rc, , err] = await runViewer(writeJson("run.json", [{ case_id: "c1" }]), "-o", outPath);
    assertEqual(rc, 0, err);
    assertIn("c1", readFileSync(outPath, "utf8"));
  });
});

// Absent and null are different, and the backfill has to treat them the same way. `setdefault` cannot: it tests key
// EXISTENCE, so a record written as {"trace_id": null} — what a harness emits in the trace-less mode the span tree
// explicitly supports — kept the null and never got an id.
describe("TestIdBackfillWithExplicitNulls", () => {
  const { page, dataBlock } = viewerFixture();
  const recordsFrom = async (records: unknown): Promise<Dict[]> => at(dataBlock(await page(records)), "records") as Dict[];

  test("test_explicit_null_ids_are_backfilled_like_absent_ones", async () => {
    const recs = await recordsFrom([{ case_id: null, trace_id: null, verdict: "fail" }]);
    assertEqual(at(recs[0], "case_id"), "case-0");
    assertEqual(at(recs[0], "trace_id"), "case-0");
  });

  // The bug this actually caused. The viewer keys annotations by trace_id (latest[r.trace_id]), and JS coerces a
  // null key to the single string "null" — so every trace-less record shared ONE entry: annotating one marked them
  // all annotated, and the "unannotated only" filter hid the rest. Reviewed work silently disappearing is worse than
  // a crash.
  test("test_null_ids_do_not_collide_into_one_annotation_key", async () => {
    const recs = await recordsFrom([{ trace_id: null, verdict: "fail" }, { trace_id: null, verdict: "pass" },
      { trace_id: null, verdict: "fail" }]);
    const ids = recs.map((r) => at(r, "trace_id"));
    assertEqual(new Set(ids).size, 3, `annotation keys collide: ${pyRepr(ids)}`);
    assertNotIn(null, ids);
  });

  test("test_a_null_id_still_renders_the_synthesized_flag", async () => {
    const html = at(dataBlock(await page([{ case_id: null, verdict: "fail" }])), "records", 0, "detail_html");
    assertIn("synthesized id", html);
  });

  test("test_one_real_id_still_backfills_the_other", async () => {
    const recs = await recordsFrom([{ case_id: "c1", trace_id: null }]);
    assertEqual(at(recs[0], "case_id"), "c1");
    assertEqual(at(recs[0], "trace_id"), "c1");
  });
});

// A directory scan matches on filename, which says nothing about content.
//
// Pointed at a real run root, the scan swept up manifest.json and a canary response and rendered them as two
// synthesized-id "cases" — a page with zero real cases, exit 0, and nothing to tell the reviewer the run was not
// there. Meanwhile the actual records sat one level down and the correct path reported "no *.json files found —
// check the path".
describe("TestDirectoryScan", () => {
  const { fx, writeJson, dataBlock } = viewerFixture();

  const runDir = (files: [string, unknown][]): string => {
    const d = join(fx.tmp, "run");
    mkdirSync(d, { recursive: true });
    for (const [name, doc] of files) {
      const path = join(d, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, dumps(pd(doc)), "utf8");
    }
    return d;
  };

  const MANIFEST = { run_id: "r1", dataset_version: "3", cases: ["a", "b"] };
  const CANARY = { message: "ok" };
  const records = (out: string): Dict[] => at(dataBlock(out), "records") as Dict[];

  test("test_run_artifacts_are_not_rendered_as_cases", async () => {
    const d = runDir([["manifest.json", MANIFEST], ["canary_response.json", CANARY],
      ["c1.json", { case_id: "c1", verdict: "fail" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertEqual(records(out).map((r) => at(r, "case_id")), ["c1"]);
  });

  // Dropped evidence is always reported — the same rule offshape_fields follows. On stderr, so a page piped to
  // stdout stays valid HTML.
  test("test_skipped_files_are_reported_not_silent", async () => {
    const d = runDir([["manifest.json", MANIFEST], ["c1.json", { case_id: "c1" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertIn("manifest.json", err);
    assertIn("skipped", err);
    assertTrue(lstrip(out).startsWith("<!doctype html"));
  });

  // Not "nothing to review": that page means a run legitimately produced no cases, and printing it here would read as
  // a finished, empty run when the truth is the path is one level off.
  test("test_a_directory_of_only_artifacts_errors_and_names_the_fix", async () => {
    const d = runDir([["manifest.json", MANIFEST], ["canary_response.json", CANARY]]);
    const [rc, out] = await runViewer(d);
    assertEqual(rc, 2);
    const error = at(loads(out), "error");
    assertIn("manifest.json", error);
    assertIn("--glob", error);
  });

  // The layout `run` actually writes: reports/<id>/cases/<case-id>/<name>.json. Previously unreachable — the run root
  // rendered artifacts and the cases directory reported no *.json files, because it holds directories.
  test("test_glob_reaches_a_nested_run_layout", async () => {
    const d = runDir([
      ["manifest.json", MANIFEST],
      ["cases/units-happy/verdict.json", { case_id: "units-happy", verdict: "pass" }],
      ["cases/units-happy/response.json", { case_id: "units-happy", body: "raw" }],
      ["cases/oos-refusal/verdict.json", { case_id: "oos-refusal", verdict: "fail" }],
    ]);
    const [rc, out, err] = await runViewer(d, "--glob", CASES_GLOB);
    assertEqual(rc, 0, err);
    const recs = records(out);
    assertEqual(sortedStrs(recs.map((r) => at(r, "case_id") as string)), ["oos-refusal", "units-happy"]);
    // response.json carries a case_id too, so only the glob keeps the raw responses from doubling every case.
    assertEqual(recs.length, 2);
  });

  test("test_an_unmatched_glob_says_so_without_guessing", async () => {
    const d = runDir([["c1.json", { case_id: "c1" }]]);
    const [rc, out] = await runViewer(d, "--glob", CASES_GLOB);
    assertEqual(rc, 2);
    assertIn(CASES_GLOB, at(loads(out), "error"));
  });

  // trace_id is the viewer's primary key — the latest[] map, the already-annotated dot, the "unannotated only"
  // filter and every exported annotation are keyed by it. Two records sharing one is the same defect the
  // explicit-null backfill fixed, one level up: annotating either marked both done and hid the other.
  test("test_duplicate_case_ids_get_distinct_trace_ids", async () => {
    const d = runDir([["a.json", { case_id: "billing-1", verdict: "fail" }],
      ["b.json", { case_id: "billing-1", verdict: "pass" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    const recs = records(out);
    assertEqual(recs.length, 2);
    const ids = recs.map((r) => at(r, "trace_id"));
    assertEqual(new Set(ids).size, 2, pyRepr(ids));
    // The case_id is left alone: only the viewer's own key is suffixed.
    assertEqual(recs.map((r) => at(r, "case_id")), ["billing-1", "billing-1"]);
  });

  test("test_duplicate_id_is_flagged_in_the_rendered_page", async () => {
    // Same rule as the synthesized-id flag: a reviewer who cannot see that an id was rewritten reads it as the
    // dataset's own.
    const d = runDir([["a.json", { case_id: "dup", verdict: "fail" }], ["b.json", { case_id: "dup", verdict: "pass" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    const second = records(out)[1];
    assertEqual(at(second, "duplicate_trace_id"), "dup");
    assertIn("Duplicate id", at(second, "detail_html"));
  });

  // The suffix is the VIEWER's ("dup#1"), but the export is appended to the user's tracked annotations JSONL, so on
  // its own it leaks upstream as an id present in no dataset — and it is not stable either, being the record's
  // position under whatever --glob built the page.
  //
  // A source-level check: this asserts the export path reads the field the record carries. The record half is
  // covered by test_duplicate_id_is_flagged_in_the_rendered_page.
  test("test_the_export_carries_the_original_id_not_only_the_suffixed_one", async () => {
    const d = runDir([["a.json", { case_id: "dup", verdict: "fail" }], ["b.json", { case_id: "dup", verdict: "pass" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertIn("entry.duplicate_trace_id = r.duplicate_trace_id", out);
  });

  test("test_distinct_ids_are_never_rewritten", async () => {
    const d = runDir([["a.json", { case_id: "a", verdict: "pass" }], ["b.json", { case_id: "b", verdict: "fail" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    for (const r of records(out)) {
      assertNotIn("#", at(r, "trace_id"));
      assertNotIn("duplicate_trace_id", r);
    }
  });

  // The convention records a tool result only on success, so an errored call has none — and "(no result captured)"
  // told the reviewer that tracing was misconfigured on exactly the records where the app had failed.
  test("test_errored_tool_call_is_not_shown_as_uncaptured", async () => {
    const rec = { case_id: "c1", verdict: "fail", tool_calls: [
      { name: "get_invoice", args: { id: 1 }, result: null, error: "500" }] };
    const [rc, out, err] = await runViewer(writeJson("r.json", [rec]));
    assertEqual(rc, 0, err);
    const detail = at(dataBlock(out), "records", 0, "detail_html");
    assertIn("errored: 500", detail);
    assertNotIn("(no result captured)", detail);
  });

  // The is_record filter guarded only the dict branch, so a run artifact that happens to be a top-level ARRAY walked
  // past it and rendered as synthesized-id "cases" — the exact failure RECORD_KEYS exists to stop, one shape over.
  test("test_array_shaped_run_artifacts_are_skipped_too", async () => {
    const d = runDir([["stages.json", [{ stage: "route", cost_usd: 0.01 }, { stage: "answer", cost_usd: 0.2 }]],
      ["c1.json", { case_id: "c1", verdict: "pass" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertEqual(records(out).map((r) => at(r, "case_id")), ["c1"]);
    assertIn("stages.json", err);
  });

  test("test_an_array_of_real_records_is_still_read", async () => {
    // The filter must not cost the legitimate array-of-cases layout.
    const d = runDir([["all.json", [{ case_id: "a", verdict: "pass" }, { case_id: "b", verdict: "fail" }]]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertEqual(records(out).map((r) => at(r, "case_id")), ["a", "b"]);
    assertEqual(err, "");
  });

  // Path.glob RAISES on an absolute or empty pattern, which is exit 1 and a traceback — the flag added to make this
  // script easier to point at a run was the one input that escaped the exit-2 JSON contract.
  test("test_a_rejected_glob_keeps_the_error_contract", async () => {
    const d = runDir([["c1.json", { case_id: "c1" }]]);
    for (const pattern of [ABS_GLOB, ""]) {
      const [rc, out, err] = await runViewer(d, "--glob", pattern);
      assertEqual(rc, 2, `${pyRepr(pattern)}: ${err}`);
      const error = at(loads(out), "error");
      assertIn("--glob", error);
      assertNotIn("Traceback", err);
    }
  });

  // One shared message described only the absolute-path cause, so `--glob ''` was told it was "not an absolute path"
  // — advice that does not apply and cannot be acted on. The two causes have different fixes.
  test("test_each_rejected_glob_names_the_fix_that_fits_it", async () => {
    const d = runDir([["c1.json", { case_id: "c1" }]]);
    let [, out] = await runViewer(d, "--glob", "");
    assertNotIn("absolute", at(loads(out), "error"));
    [, out] = await runViewer(d, "--glob", ABS_GLOB);
    assertIn("absolute", at(loads(out), "error"));
  });

  test("test_flat_directory_default_is_unchanged", async () => {
    const d = runDir([["a.json", { case_id: "a", verdict: "pass" }], ["b.json", { case_id: "b", verdict: "fail" }]]);
    const [rc, out, err] = await runViewer(d);
    assertEqual(rc, 0, err);
    assertEqual(records(out).length, 2);
    assertEqual(err, "");
  });
});

// Boots the page's own JS against a stub DOM and reports which records the viewer considers annotated. Asserting on a
// reimplementation of the join would prove nothing — the bug being guarded is in the shipped JS, so the shipped JS is
// what runs. The observable is the one the reviewer sees: the "done" dot on each list row, plus the "N labelled"
// counter. Run as `bun -e HARNESS page` (process.argv[1] is the page, as under `node -e`); the text is the Python's,
// unchanged. It is JavaScript the child runs, not a pattern from a Python test.
const HARNESS = String.raw`
const fs = require('fs');
const page = fs.readFileSync(process.argv[1], 'utf8');
function block(id) {
  const m = page.match(new RegExp('id="' + id + '">([\\s\\S]*?)</script>'));
  return m[1];
}
const rows = [];
function el(id) {
  return { id: id, value: '', textContent: '', innerHTML: '',
           style: {}, focus() {}, select() {}, addEventListener() {},
           scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
           appendChild(c) { if (id === 'trace-list') rows.push(c.innerHTML); },
           setAttribute() {}, click() {} };
}
const stats = el('stats');
const nodes = { 'trace-data': { textContent: block('trace-data') },
                'annotation-data': { textContent: block('annotation-data') },
                'stats': stats };
global.document = {
  getElementById: (id) => nodes[id] || (nodes[id] = el(id)),
  createElement: (t) => el(t),
  addEventListener() {},
  body: el('body'),
};
global.localStorage = { getItem: () => null, setItem() {} };
global.window = global;
const js = page.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)[1];
new Function(js)();
const done = rows.filter((h) => h.indexOf('dot done') !== -1)
                 .map((h) => h.match(/<b>([^<]*)<\/b>/)[1]);
console.log(JSON.stringify({ done: done, stats: stats.textContent }));
`;

/** BootedPage: the tests that actually RUN the page's JS. */
function bootedPage() {
  const v = viewerFixture();

  const boot = async (records: unknown, annotations: unknown[]): Promise<JsonValue> => {
    const pagePath = join(v.fx.tmp, "page.html");
    const [rc, , err] = await runViewer(v.writeJson("run.json", records), "-a", v.writeJsonl("a.jsonl", annotations),
      "-o", pagePath);
    assertEqual(rc, 0, err);
    const proc = await run([BUN, "-e", HARNESS, pagePath]);
    assertEqual(proc.code, 0, proc.stderr);
    return loads(proc.stdout);
  };

  const annotation = (caseId: string, traceId: string, extra: Record<string, unknown> = {}): Dict => {
    const out = pd({ trace_id: traceId, case_id: caseId, label: "fail", category: "hallucinated-count",
      reviewer: "priya", ts: "2026-08-02T14:03:00Z" });
    for (const [k, val] of Object.entries(extra)) out.set(k, val);
    return out;
  };

  return { boot, annotation };
}

// case_id, trace_id and category are all AUTHORED strings, and on a plain {} they collide with Object.prototype.
//
// Same failure the case_id join exists to prevent, reached through the lookup instead of the key: byCase['toString']
// is the inherited FUNCTION, so the guard read as "this annotation matches a record", annotationKey took .trace_id off
// it (undefined), and every such annotation collapsed onto latest[undefined]. On the read side latest['constructor']
// is truthy on an EMPTY map, so an unreviewed trace rendered a done dot and dropped out of the "unannotated" filter —
// work the reviewer never did, reported as done. Hence Object.create(null) for byCase/latest/counts, and the
// Object.prototype.hasOwnProperty.call form those maps then require (MDN: null-prototype objects have no
// .hasOwnProperty of their own).
describe("TestPrototypeNamedIds", () => {
  const { boot, annotation } = bootedPage();
  const NAMES = ["toString", "constructor", "valueOf", "__proto__", "hasOwnProperty"];

  test("test_a_prototype_named_case_id_is_not_born_annotated", async () => {
    const recs = NAMES.map((n, i) => pd({ case_id: n, trace_id: "t" + String(i), verdict: "pass" }));
    const out = await boot(recs, []);
    assertEqual(at(out, "done"), []);
    assertIn("0 labelled", at(out, "stats"));
  });

  test("test_a_prototype_named_trace_id_is_not_born_annotated", async () => {
    const recs = NAMES.map((n, i) => pd({ case_id: "c" + String(i), trace_id: n, verdict: "pass" }));
    const out = await boot(recs, []);
    assertEqual(at(out, "done"), []);
    assertIn("0 labelled", at(out, "stats"));
  });

  test("test_a_prototype_named_case_id_still_joins_its_own_annotation", async () => {
    // The fix must not cost the join it sits inside: these ids are legal case names, not merely hazards to
    // neutralize.
    const recs = [{ case_id: "toString", trace_id: "t1" }, { case_id: "plain", trace_id: "t2" }];
    const out = await boot(recs, [annotation("toString", "t1")]);
    assertEqual(at(out, "done"), ["toString"]);
    assertIn("1 labelled", at(out, "stats"));
  });

  test("test_an_unmatched_prototype_named_annotation_lands_on_nothing", async () => {
    // No record has this case_id, so the annotation belongs to no row — and must not mark an unrelated one done.
    const recs = [{ case_id: "plain", trace_id: "t1" }];
    const out = await boot(recs, [annotation("valueOf", "gone")]);
    assertEqual(at(out, "done"), []);
  });

  test("test_duplicate_hasownproperty_case_ids_do_not_crash_the_page", async () => {
    // byCase.hasOwnProperty was the collision guard AND a writable key: the first record replaced the method with a
    // record object, so the second threw "is not a function" and the whole viewer script died at load — a blank
    // page, not a degraded one.
    const recs = [{ case_id: "hasOwnProperty", trace_id: "t1" }, { case_id: "hasOwnProperty", trace_id: "t2" }];
    assertEqual(at(await boot(recs, []), "done"), []);
  });

  test("test_a_proto_case_id_is_still_seen_as_a_collision", async () => {
    // `byCase['__proto__'] = r` never creates an OWN property (the setter swallows it), so the duplicate guard could
    // never fire for that id.
    const recs = [pd({ case_id: "__proto__", trace_id: "t1" }), pd({ case_id: "__proto__", trace_id: "t2" })];
    const out = await boot(recs, [annotation("__proto__", "t2")]);
    // Ambiguous case_id -> fall back to trace_id, which annotates t2 only.
    assertEqual(at(out, "done"), ["__proto__"]);
    assertIn("1 labelled", at(out, "stats"));
  });
});

// Loading an annotations JSONL has to land each annotation on the record it belongs to, and trace_id alone cannot do
// that.
//
// Two records sharing a trace_id get the later one suffixed to "abc#1", where the number is that record's POSITION
// under whatever --glob built the page. Export already carries the original id and case_id for exactly this reason
// (annotation-ux.md: "case_id is never suffixed — join on those, not on the #N id"), but the load path keyed straight
// off trace_id — so one case added ahead of the duplicate renumbered it, and a previously-reviewed record came back
// with no dot, back inside the "unannotated only" filter, and missing from the taxonomy counts. Silent, and it looks
// like work you never did.
describe("TestAnnotationJoinOnLoad", () => {
  const { boot, annotation } = bootedPage();
  const DUPES = (): Dict[] => [pd({ case_id: "c1", trace_id: "abc", verdict: "fail" }),
    pd({ case_id: "c2", trace_id: "abc", verdict: "pass" })];

  test("test_a_suffixed_record_keeps_its_annotation_when_the_order_shifts", async () => {
    // The regression: annotated when c2 was record 1 and got "abc#1", then one case lands ahead of it and it
    // renumbers to "abc#2".
    const prior = annotation("c2", "abc#1", { duplicate_trace_id: "abc" });
    const shifted = [pd({ case_id: "c0", trace_id: "zzz" }), ...DUPES()];
    assertEqual(at(await boot(shifted, [prior]), "done"), ["c2"]);
  });

  test("test_the_stable_case_still_matches", async () => {
    const prior = annotation("c2", "abc#1", { duplicate_trace_id: "abc" });
    assertEqual(at(await boot(DUPES(), [prior]), "done"), ["c2"]);
  });

  test("test_an_annotation_without_case_id_still_matches_on_trace_id", async () => {
    // Lines written before case_id was exported, and hand-written ones. The join is a fallback chain, not a re-key:
    // dropping trace_id matching would strand every such line as unannotated.
    const prior = { trace_id: "abc", label: "pass" };
    assertEqual(at(await boot(DUPES(), [prior]), "done"), ["c1"]);
  });

  test("test_an_ambiguous_case_id_does_not_move_an_annotation", async () => {
    // Two records can also share a case_id; then case_id identifies no single record and guessing one would attach a
    // reviewer's verdict to a trace they never read. Fall back to trace_id, which at least is unique on the page.
    const recs = [{ case_id: "same", trace_id: "t1" }, { case_id: "same", trace_id: "t2" }];
    const prior = annotation("same", "t2");
    assertEqual(at(await boot(recs, [prior]), "done"), ["same"]);
    assertIn("1 labelled", at(await boot(recs, [prior]), "stats"));
  });

  test("test_taxonomy_counts_one_record_once", async () => {
    // latest[] is keyed per record; a join that mapped two annotations onto the same key must collapse them, not
    // double the category count.
    const out = await boot(DUPES(), [
      annotation("c2", "abc#1", { duplicate_trace_id: "abc" }),
      annotation("c2", "abc#2", { duplicate_trace_id: "abc" })]);
    assertIn("1 labelled", at(out, "stats"));
  });
});

// verdict.json is a verdict, not a record: pointed at a run_cases run, every case used to render "No trajectory data
// / Nothing to diff" (2026-09-21 audit). The viewer joins each verdict with its siblings.
describe("TestARealRunDirectoryIsReadable", () => {
  const { fx } = viewerFixture();

  const runDir = (opts: { holdout?: boolean; message?: string; answer?: string } = {}): string => {
    const holdout = opts.holdout ?? false;
    const message = opts.message ?? "night shift headcount?";
    const answer = opts.answer ?? "There are 7 nurses.";
    const root = join(fx.tmp, "reports", "smoke-20260901T120000Z");
    const c = join(root, "cases", "c-0a0a0a0a");
    mkdirSync(c, { recursive: true });
    writeFileSync(join(root, "manifest.yaml"), "{}", "utf8");
    writeFileSync(join(c, "verdict.json"), dumps(pd({
      case_id: "c-0a0a0a0a", verdict: "fail", holdout, latency_s: 0.25, layers: {
        routing: { layer: "routing", verdict: "pass", row: { expected: "shifts", observed: "shifts" } },
        answer: { layer: "answer", verdict: "fail", checks: [
          { check: "must_contain", entry: "$999.99", status: "fail", reason: "not found in answer" }] },
        authz: { layer: "authz", verdict: "n/a" } } })), "utf8");
    writeFileSync(join(c, "request.json"), dumps(pd({ body: { message } })), "utf8");
    writeFileSync(join(c, "expect.json"), dumps(pd({ result: { scalar: 7 } })), "utf8");
    writeFileSync(join(c, "actual.json"), dumps(pd({ scalar: 3 })), "utf8");
    writeFileSync(join(c, "answer.txt"), answer, "utf8");
    return root;
  };

  test("test_the_request_the_answer_and_the_reason_are_on_the_page", async () => {
    const [rc, html, err] = await runViewer(runDir());
    assertEqual(rc, 0, err);
    for (const needle of ["night shift headcount?", "There are 7 nurses.", "not found in answer",
      "Checks that did not pass", "Router decision", "250 ms"]) {
      assertIn(needle, html);
    }
    assertNotIn("Nothing to diff", html);
    assertNotIn("No trajectory data", html);
  });

  test("test_joined_material_is_escaped_like_everything_else", async () => {
    const [rc, html, err] = await runViewer(runDir({ message: XSS, answer: IMG }));
    assertEqual(rc, 0, err);
    assertNotIn(XSS, html);
    assertNotIn(IMG, html);
  });

  test("test_a_sealed_holdout_case_is_never_put_on_the_page", async () => {
    const [rc, html, err] = await runViewer(runDir({ holdout: true, message: "SEALED-QUESTION", answer: "SEALED-ANSWER" }));
    assertEqual(rc, 0, err);
    assertNotIn("SEALED-QUESTION", html);
    assertNotIn("SEALED-ANSWER", html);
    assertIn("holdout", err);
  });
});

// #316: the page holds the run's raw answers, so under may_contain_pii it is git-ignored where it is written, for a
// run made before the runner wrote these lines too.
describe("a page of a run that may hold personal data", () => {
  const { fx } = viewerFixture();

  const build = async (pii: unknown, out: string, of = ""): Promise<[number, string, string]> => {
    const root = join(fx.tmp, ".evalup", "reports", "r1");
    mkdirSync(join(root, "cases", "c1"), { recursive: true });
    writeFileSync(join(root, "manifest.yaml"), dumps(pd({ run_id: "r1", data_may_contain_pii: pii })));
    writeFileSync(join(root, "cases", "c1", "verdict.json"), dumps(pd({ case_id: "c1", verdict: "pass" })));
    mkdirSync(dirname(join(fx.tmp, out)), { recursive: true });
    return runViewer(join(root, of), "-o", join(fx.tmp, out));
  };
  const read = (rel: string): string | null => {
    const path = join(fx.tmp, rel);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const RUN_LINES = "*/cases/\n*/judge/\n*/simulations/\n*/run.log\n*.html\n";

  test("is ignored in the state's folders, once, the user's lines kept", async () => {
    mkdirSync(join(fx.tmp, ".evalup", "reports"), { recursive: true });
    writeFileSync(join(fx.tmp, ".evalup", "reports", ".gitignore"), "*/cases/\nmine\n");
    for (let i = 0; i < 2; i++) {
      assertEqual((await build(true, ".evalup/reports/r1/viewer.html"))[0], 0);
      assertEqual(read(".evalup/reports/.gitignore"), "*/judge/\n*/simulations/\n*/run.log\n*.html\n*/cases/\nmine\n");
    }
    assertEqual((await build(true, ".evalup/work/v.html", "cases/c1/verdict.json"))[0], 0);
    assertEqual(read(".evalup/work/.gitignore"), "*.html\n");
    assertEqual((await build(true, ".evalup/judge/a/v[1].htm"))[0], 0);
    assertEqual(read(".evalup/judge/.gitignore"), "/a/v\\[1\\].htm\n".replace("\\]", "]"));
  });

  test("changes nothing without the flag, on stdout, or outside the state", async () => {
    for (const pii of [false, null]) {
      assertEqual((await build(pii, ".evalup/reports/r1/viewer.html"))[0], 0);
      assertEqual(read(".evalup/reports/.gitignore"), null);
    }
    assertEqual((await build(true, "page.html"))[0], 0);
    assertEqual((await runViewer(join(fx.tmp, ".evalup", "reports", "r1")))[0], 0);
    assertEqual([read(".gitignore"), read(".evalup/reports/.gitignore"), read(".evalup/.gitignore")], [null, null, null]);
  });

  test("is not written past a linked .gitignore", async () => {
    mkdirSync(join(fx.tmp, ".evalup", "reports"), { recursive: true });
    writeFileSync(join(fx.tmp, "mine.txt"), "mine\n");
    symlinkSync(join(fx.tmp, "mine.txt"), join(fx.tmp, ".evalup", "reports", ".gitignore"));
    assertEqual((await build(true, ".evalup/reports/r1/viewer.html"))[0], 2);
    assertEqual([read("mine.txt"), read(".evalup/reports/r1/viewer.html")], ["mine\n", null]);
    rmSync(join(fx.tmp, ".evalup", "reports", ".gitignore"));
    assertEqual((await build(true, ".evalup/reports/r1/viewer.html"))[0], 0);
    assertEqual(read(".evalup/reports/.gitignore"), RUN_LINES);
  });
});

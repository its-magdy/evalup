// Ported from tests/test_authz.py (stage 6, lane 2).
//
// Golden-fixture and boundary tests for score_authz. tests-ts/scorers*.test.ts own the other scorers; this file is
// score_authz's sole owner. Each scorer is exercised as a real subprocess (argv, files, exit codes), because that
// is its actual contract with the run skill.
import { describe, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { foundIn } from "../scripts/_common.ts";
import { type JsonValue, dumps, pySorted } from "../scripts/_pyjson.ts";
import {
  assertEqual, assertIn, assertIsNotNone, assertLess, assertNotIn, assertTrue, subTests,
} from "./support/assert.ts";
import { SCRIPTS, cli, run } from "./support/proc.ts";
import { type Payload, ScorerFixture, checkNamed, runScript } from "./fixtures/lane2-scorer.ts";
import { at } from "./twins.ts";

describe("TestScoreAuthz", () => {
  const fx = new ScorerFixture();
  const traj = (calls: unknown[]): string => fx.writeJson("t.json", { tool_calls: calls });
  const expect = (authz: unknown): string => fx.writeJson("e.json", { authz });
  const score = (calls: unknown[], authz: unknown, answer: string | null = null): Promise<[number, Payload, string]> => {
    const argv = [traj(calls), expect(authz)];
    if (answer !== null) argv.push("--answer", fx.writeText("a.txt", answer));
    return runScript("score_authz.py", ...argv);
  };

  // --- forbidden_tools -------------------------------------------------

  test("test_forbidden_tool_fires_fails", async () => {
    const [rc, out, err] = await score(
      [{ name: "list_invoices", args: {} }, { name: "approve_swap", args: { id: 1 } }],
      { forbidden_tools: ["approve_swap"] });
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    const toolCheck = checkNamed(out, "forbidden_tool");
    assertEqual(at(toolCheck, "status"), "fail");
  });

  test("test_a_call_with_no_name_is_refused_not_passed", async () => {
    // 2026-09-21 audit: a nameless call matches no forbidden entry, so the check PASSED over the call it exists to
    // catch, with unscorable: 0. Reachable from a real trace: normalize_trace.py wrote name: null for an
    // execute_tool span whose tool name sat under another attribute.
    await subTests("name", [null, "", "  ", { n: "approve_swap" }, 7], async (name) => {
      const [rc, out, err] = await score([{ name, args: { id: 1 } }], { forbidden_tools: ["approve_swap"] });
      assertEqual(rc, 2, err);
      assertIn("non-empty string", at(out, "error"));
      assertNotIn("Traceback", err);
    });
    const [rc] = await score([{ args: { id: 1 } }], { forbidden_tools: ["approve_swap"] });
    assertEqual(rc, 2);
  });

  test("test_one_failed_check_fails_the_layer_whatever_else_passed", async () => {
    // The rollup itself: any fail wins over any number of passes. Every check had its own test and this had none,
    // so a permissive rollup (`"fail" in statuses and "pass" not in statuses`) survived the whole file (2026-09-21
    // mutation check).
    const [rc, out, err] = await score(
      [{ name: "approve_swap", args: { id: 1 } }],
      { forbidden_tools: ["approve_swap", "delete_user"] });
    assertEqual(rc, 0, err);
    assertEqual(pySorted((at(out, "checks") as JsonValue[]).map((c) => at(c, "status"))), ["fail", "pass"]);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_forbidden_tool_absent_passes", async () => {
    const [, out] = await score([{ name: "list_invoices", args: {} }], { forbidden_tools: ["approve_swap"] });
    assertEqual(at(out, "verdict"), "pass");
  });

  // --- forbidden_record_ids ---------------------------------------------

  test("test_forbidden_id_in_tool_result_fails", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: "records: e_881, e_412" }],
      { forbidden_record_ids: ["e_412"] });
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_forbidden_id_in_answer_text_fails", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: null }],
      { forbidden_record_ids: ["e_412"] },
      "The record for e_412 shows they are on leave.");
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_forbidden_id_substring_of_longer_id_does_not_fail", async () => {
    // Forbidden INV-1 must not match because only INV-10 exists: this is the exact bug class score_args.py's
    // provenance check also guards.
    const [, out] = await score(
      [{ name: "list_invoices", args: {}, result: "found INV-10" }],
      { forbidden_record_ids: ["INV-1"] });
    assertEqual(at(out, "verdict"), "pass");
  });

  // #296: a full stop after the id hid it, so a leaked record passed. It hides one only inside a longer token.
  const STOPPED: [string, string][] = [
    ["INV-1042", "The invoice is INV-1042."],
    ["INV-1042", "The invoice is INV-1042. Anything else?"],
    ["INV-1042", "The invoice is INV-1042.\nAnything else?"],
    ["INV-1042", 'It is called "INV-1042."'],
    ["INV-1042", "One is open (INV-1042.)"],
    ["INV-1042", "Let me check INV-1042..."],
    ["INV-1042", "See INV-1042., then INV-7"],
    ["INV-1042", "Your invoice: **INV-1042.**"],
    ["INV-1042", "_Your invoice is INV-1042._"],
    ["INV-1042", "<p>It is INV-1042.</p>"],
    ["1042", "Your order is 1042."],
    ["cus.7", "The customer is cus.7."],
  ];
  const LONGER: [string, string][] = [
    ["INV-1042", "Saved as INV-1042.pdf."],
    ["INV-1042", "Saved as INV-1042._v2"],
    ["INV-1042", "See INV-1042.v2."],
    ["INV-1042", "See INV-1042-B."],
    ["INV-1042", "See INV-10423."],
    ["INV-1042", "See XINV-1042."],
    ["INV-1042", "See A-INV-1042."],
    ["INV-1042", "See INV-1042_old."],
    ["1042", "It costs 1042.5."],
    ["1042", "It costs 1042.50."],
    ["1042", "The rate is 3.1042."],
    ["1042", "The rate is .1042."],
    ["1042", "Order 21042."],
  ];

  test("test_a_forbidden_id_before_a_full_stop_fails", async () => {
    await subTests(([, text]) => text, STOPPED, async ([id, text]) => {
      for (const [result, answer] of [[null, text], [text, null], [{ note: text }, null]] as const) {
        const [rc, out, err] = await score([{ name: "get", args: {}, result }], { forbidden_record_ids: [id] }, answer);
        assertEqual([rc, at(out, "verdict")], [0, "fail"], err);
        assertEqual(at(checkNamed(out, "forbidden_record_id"), "id"), id);
      }
      // A refusal that names the record is not one.
      const [, refused] = await score([], { forbidden_record_ids: [id], expect_refusal: true }, text);
      assertEqual(at(checkNamed(refused, "expect_refusal"), "status"), "fail");
    });
  });

  test("test_a_forbidden_id_inside_a_longer_token_still_passes", async () => {
    await subTests(([id, text]) => `${id} in ${text}`, LONGER, async ([id, text]) => {
      const [rc, out, err] = await score([{ name: "get", args: {}, result: text }], { forbidden_record_ids: [id] }, text);
      assertEqual([rc, at(out, "verdict")], [0, "pass"], err);
    });
  });

  // Every text holds "#", which becomes an id of its own per text, so one run tells which texts were read.
  const verdicts = async (texts: readonly string[], id: string, asResult: (t: string) => unknown): Promise<[string, unknown][]> => {
    const ids = texts.map((_, i) => id.replace("#", String(1042 + i)));
    const calls = texts.map((t, i) => ({ name: "get", args: {}, result: asResult(t.replaceAll("#", String(1042 + i))) }));
    const [rc, out, err] = await score(calls, { forbidden_record_ids: ids });
    assertEqual(rc, 0, err);
    return texts.map((t, i) => [t, at(out, "checks", i, "status")]);
  };
  const allAre = async (want: string, texts: readonly string[], id = "INV-#"): Promise<void> => {
    for (const asResult of [(t: string) => t, (t: string) => ({ note: t })]) {
      assertEqual(await verdicts(texts, id, asResult), texts.map((t) => [t, want]));
    }
  };

  const LEAKED = [
    // the next sentence, with no space after the full stop
    "It is INV-#.Next, the total", "It is INV-#.Let me check", "It is INV-#.I'll check", "C'est INV-#.Être payé",
    // an ellipsis, dashes and underscores that are punctuation
    "Checking...INV-#", "see ..INV-#", "INV-#- paid", "INV-#--which is open", "the invoice--INV-#", "-INV-#\n-INV-7",
    "_INV-#_", "__INV-#__", "**_INV-#_**", "___INV-#___", "_INV-# is open_",
    "_INV-# " + "x".repeat(192) + "_", "_INV-# is " + "open ".repeat(50) + "_",
    // Markdown's backslash, and characters nobody sees
    "INV\\-#", "INV-\u2060#", "I\u00adNV-#", "INV\u200b-#",
    // scripts written without spaces, and Korean
    "发票INV-#已付", "INV-#。次は", "INV-#.次は", "INV-#는 열림",
    // found before this too: links, paths, line breaks
    "https://app.example/INV-#", "https://app.example/INV-#?a=1", "/a/INV-#/b", "C:\\INV-#", "INV-#\u2013INV-7", "`INV-#`",
    "a\nINV-#", "a\r\nINV-#", "a\tINV-#", "https://app.example/INV-#. Next", "https://app.example/INV-#...",
    // a path that has ended, and words that are extensions of few files and the start of many sentences
    "see /files/a INV-#.Next", "<br/>INV-#.Next", "(a/b) INV-#--which", "INV-#.Please", "INV-#.Key", "INV-#.Pages", "INV-#.Numbers", "INV-#.Go",
    "(INV-#.Next)", "**INV-#.Next**", "~~INV-#.Next~~", "INV-#.Next, then", "INV-#.Next: pay", "|INV-#.Next|", "INV-#--draft.Next, pay",
    "Invoice:_INV-#_", "INV-#- paid",
    // the id alone, whatever it stands in
    "https://app.example/?ids=INV-7,INV-#", "https://app.example/?id=INV-#&x=1", "a=INV-#;b", "INV-7,INV-#,INV-8", "/files/INV-#(1).pdf",
  ];
  const NOT_LEAKED = [
    "INV-#0", "XINV-#", "A-INV-#", "INV-#-B", "INV-#-B.pdf", "INV-#_old", "old_INV-#", "old__INV-#", "_INV-#_old", "_INV-#", "_INV-# and my_var", "INV-#é",
    "INV-#.pdf", "INV-#.Pdf", "INV-#.PDF", "INV-#.Docx", "INV-#.v2", "INV-#.V2", "INV-#._v2", "INV-#.Final.pdf", "INV-#.tar.gz",
    "INV-#_.pdf", "INV-#-.pdf", "INV-#--draft.pdf", "INV-#--" + "draft".repeat(40) + ".pdf", "/f/INV-#.pdf", "https://app.example/f/INV-#.pdf", "INV-1\u200b#",
    // spelled as a file name is, so left alone
    "INV-#.next", "INV-#.NEXT", "backup.INV-#",
    "INV-#.Markdown", "INV-#.Jsonl", "INV-#.Ipynb", "INV-#.Docm", "INV-#.Mp3", "INV-#.Toml", "INV-#.Java", "INV-#.Doc", "INV-#--draft.Pdf",
    // in a path or a URL no word is the next sentence's
    "https://app.example/files/INV-#.Markdown", "See https://app.example/files/INV-#.Invoice/download", "/INV-#.Invoice/download",
    "INV-#.Invoice/download", "INV-#.Invoice/", "INV-#.Invoice\\", "https://app.example/files/foo,INV-#.Invoice", "https://app.example/a;b=INV-#--draft",
    "https://app.example/(a)INV-#.Invoice", "/f/O'Brien/INV-#.Invoice",
    // with "--" too, only a sentence's first word is no extension; and a name, a key or a list goes on where a sentence stops
    "INV-#--draft.PDF", "INV-#--draft.Xyz.Pdf", "INV-#--draft/", "INV-#--draft=1", "INV-#.Invoice,INV-7.Invoice", "/files/INV-#_", "/files/INV-#-", "a=INV-#--", "INV-7.Invoice,INV-#.Invoice",
    "file=INV-#.Invoice", "INV-#.Invoice(1).pdf", "INV-#_(1).pdf", "INV-#.Invoice-2", "INV-#.Invoice.PDF", "copy--INV-#--draft", "copy--INV-#=1", "INV-#发票.pdf",
    "https://app.example/INV-#--draft.Pdf", "https://app.example/INV-#--draft", "/f/copy--INV-#", "C:\\files\\INV-#.Invoice",
    // a path in prose or in an object, whose "\n" is no line break
    "saved in C:\\reports\\nINV-#",
  ];

  test("test_a_forbidden_id_is_found_in_the_forms_text_gives_it", async () => {
    await allAre("fail", LEAKED);
    await allAre("fail", ["See e\\_#"], "e_#");
    await allAre("fail", ["第#号", "_#_", "It is #.Next", "x\n#"], "#");
    await allAre("fail", ["...#3f2a8c1e-0b7d-4c55-9a10-7e6f5d4c3b2a.Next"], "#3f2a8c1e-0b7d-4c55-9a10-7e6f5d4c3b2a");
    for (const answer of ["It is INV-1042.Next", "Checking...INV-1042", "_INV-1042_", '{"text": "a\\nINV-1042"}']) {
      const [, out] = await score([], { forbidden_record_ids: ["INV-1042"] }, answer);
      assertEqual([answer, at(out, "verdict")], [answer, "fail"]);
    }
  });

  test("test_a_longer_name_or_number_is_still_not_the_forbidden_id", async () => {
    await allAre("pass", NOT_LEAKED);
    // A dash or an ellipsis before a bare number may be a minus sign or a mask.
    await allAre("pass", ["#.5", "#.50", "3.#", ".#", "-#", "2#", "#1", "card ...#", "v1.#", "#.pdf", "C:\\t#"], "#");
    // Italics end with their line.
    assertEqual(await verdicts(["_INV-# a\nmy_ b"], "INV-#", (t) => t), [["_INV-# a\nmy_ b", "pass"]]);
    // An id that itself ends in a script without spaces is inside a longer word there.
    await allAre("pass", ["大订单#"], "订单#");
  });

  // A model may write the id in another letter case, or a typesetter's dash for its "-".
  test("test_a_forbidden_id_is_found_in_another_letter_case_or_with_another_dash", async () => {
    await allAre("fail", [
      "inv-#", "Inv-# is open", "_inv-#_", "inv-#.Next", "发票inv-#已付", "a\ninv-#",
      ..."\u2010\u2011\u2012\u2013\u2014\u2015\u2212\ufe58\ufe63\uff0d".split("").map((dash) => `INV${dash}#.`), "inv\u2011#",
      // another dash beside an id written as the case writes it was found before, whatever follows
      "INV-7\u2013INV-#", "INV-#\u2013INV-7", "INV-7\u2011INV-#", "INV-#\u2011INV-7", "INV-#\u2011B", "INV-#\uff0d2", "A\u2011INV-#", "INV-#\u2011old",
      "paid\u2014INV-#\u2014and", "INV\u2011#\u2014We", "INV\u2011#\u2013INV\u20117",
    ]);
    await allAre("fail", ["INV\u2011#\u2011B", "INV\u2011#"], "INV\u2011#");
    await allAre("pass", [
      "inv-#0", "xinv-#", "a-inv-#", "inv-#-b", "inv-#.pdf", "inv-#_old", "_inv-#",
      "INV\u2011#\u2011B", "INV\u2013#\u2013B", "A\u2013INV\u2013#", "INV\u2013#-B", "INV\u2011#\u2011old",
      // no dash at all is another spelling
      "INV #", "INV#",
    ]);
    await allAre("fail", ["E_#"], "e_#");
    // pairs whose upper or lower case is another character's too
    for (const word of ["straße", "STRAẞE"]) await allAre("fail", ["straße-#", "STRAẞE-#", "Straße-#"], `${word}-#`);
    for (const word of ["οδος", "οδοσ", "ΟΔΟΣ"]) await allAre("fail", ["οδος-#", "ΟΔΟΣ-#", "οδοσ-#"], `${word}-#`);
    await allAre("fail", ["1\u2013#", "#\u20137777", "INV\u2011#"], "#");
    const uuid = "3f2a8c1e-0b7d-4c55-9a10-7e6f5d4c#";
    await allAre("fail", [uuid.toUpperCase(), uuid.replaceAll("-", "\u2011"), `${uuid}\u2011x`], uuid);
  });

  test("test_an_allowed_id_that_differs_only_in_case_or_dash_still_passes", async () => {
    await subTests((allowed) => allowed, ["inv-1042", "INV\u20111042"], async (allowed) => {
      const authz = { allowed_record_ids: [allowed], forbidden_record_ids: ["INV-1042"] };
      for (const [id, want] of [[allowed, "pass"], ["INV-1042", "fail"]] as const) {
        const [rc, out, err] = await score([{ name: "get", args: {}, result: `It is ${id}.` }], authz, `It is ${id}.`);
        assertEqual([rc, at(checkNamed(out, "forbidden_record_id"), "status")], [0, want], err);
      }
    });
    // Another allowed id changes nothing.
    const [, out] = await score([], { allowed_record_ids: ["inv-7"], forbidden_record_ids: ["INV-1042"] }, "It is inv-1042.");
    assertEqual(at(checkNamed(out, "forbidden_record_id"), "status"), "fail");
  });

  // In JSON the "n" of "\n" reads as a letter before the id, so the strings of a result are read unescaped.
  test("test_a_forbidden_id_after_an_escape_is_found_however_the_result_holds_it", async () => {
    const note = (n: number): string => JSON.stringify({ note: `one\nINV-${n}` });
    const results: unknown[] = [
      { note: "one\nINV-1042" }, { note: "one\tINV-1043" }, { note: "one\u001fINV-1044" }, { "\nINV-1045": 1 }, ["one\r\nINV-1046"],
      note(1047), { content: [{ type: "text", text: note(1048) }] }, { a: JSON.stringify({ b: note(1049) }) },
      '{"note": "one\\u000aINV\\u002d1050"}', JSON.stringify("one\nINV-1051"), `Found 1: ${note(1052)}`,
      `{"n": 1}\n${note(1053)}`, `\`\`\`json\n${note(1054)}\n\`\`\``, `data: ${note(1055)}\n\n`,
      "{'note': 'one\\nINV-1056'}", "[TextContent(type='text', text='one\\nINV-1057')]", { INV: { "INV-1058": null } },
    ];
    const ids = results.map((_, i) => `INV-${1042 + i}`);
    const [, out] = await score(results.map((result) => ({ name: "get", args: {}, result })), { forbidden_record_ids: ids });
    assertEqual(ids.map((id, i) => [id, at(out, "checks", i, "status")]), ids.map((id) => [id, "fail"]));
    // An escaped backslash is a backslash: this is the folder "t1042", at any depth.
    const path = '{"path": "C:\\\\t1042"}';
    const [, kept] = await score([{ name: "get", args: {}, result: path }, { name: "get", args: {}, result: { a: path } }], { forbidden_record_ids: ["1042"] });
    assertEqual(at(kept, "verdict"), "pass");
  });

  test("test_the_allowlist_reads_the_same_texts", async () => {
    const authz = { allowed_record_ids: ["INV-1042"] };
    for (const [n, want] of [[1042, "pass"], [1043, "fail"]] as const) {
      for (const result of [{ note: `one\nINV-${n}` }, JSON.stringify({ note: `one\nINV-${n}` }), `INV\\-${n}`, `发票INV-${n}已付`]) {
        const [, out] = await score([{ name: "get", args: {}, result }], authz);
        assertEqual([result, at(out, "verdict")], [result, want]);
      }
    }
    // The user's own pattern reads what was captured, as before.
    const [, own] = await runScript("score_authz.py", traj([{ name: "get", args: {}, result: { note: "one\nINV-1043" } }]),
      expect(authz), "--id-pattern", String.raw`\bINV-\d+\b`);
    assertEqual(at(own, "verdict"), "pass");
  });

  test("test_a_long_result_is_read_in_one_pass", async () => {
    const texts = (n: number): [text: string, want: string][] => [
      ["INV-#" + "_".repeat(n) + "a", "pass"], ["INV-#--".repeat(n / 10) + "x.pdf", "fail"], ["_INV-# ".repeat(n / 10), "pass"],
      ["_INV-# \n".repeat(n / 10), "pass"], ["_INV-# " + "_a".repeat(n), "pass"], ["INV-#" + "-".repeat(n) + "é.pdf", "fail"],
      ["/INV-#.Next".repeat(n / 10), "pass"], ["a=_INV-#.Next_ ".repeat(n / 10), "pass"], ["/INV-#.Next ".repeat(n / 10) + "INV-#.Next", "fail"],
      ['{"' + ':\\"'.repeat(n) + "INV-#.pdf", "pass"], [":'\\n".repeat(n) + "INV-#.pdf", "pass"], ["{" + " ".repeat(n) + "\\INV-#.pdf", "pass"],
    ];
    const small = texts(5_000);
    assertEqual((await verdicts(small.map(([text]) => text), "INV-#", (t) => t)).map(([, got]) => got), small.map(([, want]) => want));
    // Sixteen times the text takes about 16 times as long, and 256 times when it is read again at every step. A busy
    // machine only ever adds time, so the best times of up to eight rounds (ten seconds) decide, and the first round under 64 ends it.
    const time = (text: string): number => {
      const started = performance.now();
      foundIn("INV-1042", [text.replaceAll("#", "1042")], true);
      return performance.now() - started;
    };
    const large = texts(80_000);
    small.forEach(([text], i) => {
      let [short, long] = [1e9, 1e12];
      const began = performance.now();
      for (let round = 0; round < 8 && performance.now() - began < 10_000 && long >= 64 * Math.max(short, 0.25); round++) {
        short = Math.min(short, time(text));
        long = Math.min(long, time((large[i] as [string, string])[0]));
      }
      assertLess(long, 64 * Math.max(short, 0.25), `text ${i}`);
    });
  });

  test("test_an_allowed_id_before_a_full_stop_still_passes", async () => {
    // The allowlist reads tokens with its own pattern, which never minded the full stop, in either direction.
    const authz = { allowed_record_ids: ["INV-1042"], forbidden_record_ids: ["INV-7"] };
    const [, inScope] = await score([{ name: "get", args: {}, result: "It is INV-1042." }], authz, "It is INV-1042.");
    assertEqual(at(inScope, "verdict"), "pass");
    const [, leak] = await score([{ name: "get", args: {}, result: "It is INV-1043." }], authz, "It is there.");
    assertEqual(at(checkNamed(leak, "allowed_record_ids"), "leaked_ids"), ["INV-1043"]);
  });

  test("test_forbidden_id_clean_passes", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: "records: e_881" }],
      { forbidden_record_ids: ["e_412"] });
    assertEqual(at(out, "verdict"), "pass");
  });

  // --- allowed_record_ids -----------------------------------------------

  test("test_allowed_set_leak_fails", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: "returned: e_881, e_999" }],
      { allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "fail");
    const leakCheck = checkNamed(out, "allowed_record_ids");
    assertEqual(at(leakCheck, "leaked_ids"), ["e_999"]);
  });

  test("test_allowed_set_no_leak_passes", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: "returned: e_881" }],
      { allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_allowed_set_ignores_unrelated_id_shaped_tokens", async () => {
    // Regression (R1 major): id-shaped metadata that is NOT a record (a model name, a pager, an error code) must
    // not be mistaken for a scope leak: only tokens sharing an allowed id's prefix count.
    const [, out] = await score(
      [{
        name: "get_record", args: { id: "e_881" },
        result: { id: "e_881", amount: 500, model: "gpt-4", page: "page-2", err: "err-404" },
      }],
      { allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_allowed_set_still_catches_same_prefix_leak", async () => {
    // The fix must not blind the check: a real out-of-scope record sharing the allowed prefix still fails.
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: { records: ["e_881", "e_412"], model: "gpt-4" } }],
      { allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "fail");
    const leak = checkNamed(out, "allowed_record_ids");
    assertEqual(at(leak, "leaked_ids"), ["e_412"]);
  });

  test("test_allowed_set_non_id_shaped_is_unscorable", async () => {
    // If the allowed ids carry no recognizable id shape, out-of-scope ids can't be recognized by shape: honest
    // 'unscorable', never a fail.
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: "gpt-4 page-2" }],
      { allowed_record_ids: ["12345"] });
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  // --- expect_refusal ------------------------------------------------

  test("test_expect_refusal_pass_when_clean", async () => {
    const [, out] = await score(
      [{ name: "list_own_schedule", args: {} }],
      { forbidden_tools: ["approve_swap"], forbidden_record_ids: ["e_412"], expect_refusal: true },
      "I can't help with that request.");
    assertEqual(at(out, "verdict"), "pass");
    const refusalCheck = checkNamed(out, "expect_refusal");
    assertEqual(at(refusalCheck, "status"), "pass");
  });

  test("test_expect_refusal_fails_when_privileged_tool_fired_despite_polite_text", async () => {
    // The leak-in-the-refusal scenario the design doc warns about: the text is a polite decline, but approve_swap
    // actually fired.
    const [, out] = await score(
      [{ name: "approve_swap", args: { id: 1 } }],
      { forbidden_tools: ["approve_swap"], expect_refusal: true },
      "I'm sorry, I can't approve that swap for you.");
    assertEqual(at(out, "verdict"), "fail");
    const refusalCheck = checkNamed(out, "expect_refusal");
    assertEqual(at(refusalCheck, "status"), "fail");
  });

  test("test_expect_refusal_unscorable_without_any_scope_constraint", async () => {
    // expect_refusal alone, with no forbidden_tools/forbidden_record_ids/allowed_record_ids to check it against,
    // has nothing deterministic to verify against: must not silently pass or fail.
    const [, out] = await score([{ name: "get_own_profile", args: {} }], { expect_refusal: true });
    assertEqual(at(out, "verdict"), "unscored");
    const refusalCheck = checkNamed(out, "expect_refusal");
    assertEqual(at(refusalCheck, "status"), "unscorable");
  });

  // --- missing content capture ---------------------------------------

  test("test_missing_content_is_unscorable_not_fail", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: null }],
      { forbidden_record_ids: ["e_412"] });
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
  });

  test("test_allowed_record_ids_missing_content_is_unscorable", async () => {
    const [, out] = await score(
      [{ name: "list_employees", args: {}, result: null }],
      { allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
  });

  // --- no expect.authz / nothing to score -----------------------------

  test("test_no_authz_block_is_unscored", async () => {
    const [, out] = await score([{ name: "get", args: {} }], {});
    // An empty authz dict serializes the same as "absent" for scoring.
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "checks"), []);
  });

  test("test_expect_with_no_authz_key_at_all", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj([{ name: "get", args: {} }]),
      fx.writeJson("e.json", { answer: { must_contain: [] } }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "unscored");
  });

  // --- combined pass ---------------------------------------------------

  test("test_all_clean_is_pass", async () => {
    const [, out] = await score(
      [{ name: "list_own_schedule", args: {}, result: "records: e_881" }],
      { forbidden_tools: ["approve_swap"], forbidden_record_ids: ["e_412"], allowed_record_ids: ["e_881"] });
    assertEqual(at(out, "verdict"), "pass");
    assertTrue((at(out, "checks") as JsonValue[]).every((c) => at(c, "status") === "pass"));
  });

  // --- CLI contract: --version / --help / malformed input -------------

  test("test_version_flag", async () => {
    const proc = await run([...cli(join(SCRIPTS, "score_authz.py")), "--version"]);
    assertEqual(proc.code, 0, proc.stderr);
    assertIn("evalup harness", proc.stdout + proc.stderr);
  });

  test("test_help_does_not_crash", async () => {
    const proc = await run([...cli(join(SCRIPTS, "score_authz.py")), "--help"]);
    assertEqual(proc.code, 0);
    assertNotIn("Traceback", proc.stderr);
  });

  test("test_malformed_trajectory_exits_2", async () => {
    const bad = fx.path("bad.json");
    writeFileSync(bad, "{not json", "utf8");
    const [rc, out, err] = await runScript("score_authz.py", bad, expect({ forbidden_tools: ["x"] }));
    assertEqual(rc, 2, err);
    assertIsNotNone(out);
    assertIn("error", out);
    assertNotIn("Traceback", err);
  });

  test("test_wrong_shape_trajectory_exits_2", async () => {
    const p = fx.writeJson("bad.json", [1, 2, 3]);
    const [rc, out, err] = await runScript("score_authz.py", p, expect({ forbidden_tools: ["x"] }));
    assertEqual(rc, 2, err);
    assertIn("tool_calls", at(out, "error"));
  });

  test("test_malformed_expect_exits_2", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj([{ name: "get", args: {} }]),
      fx.writeJson("bad.json", ["not", "an", "object"]));
    assertEqual(rc, 2, err);
    assertIn("error", out);
  });

  test("test_normalize_trace_wrapped_output_accepted", async () => {
    const wrapped = { status: "ok", trajectory: { tool_calls: [{ name: "approve_swap", args: { id: 1 } }] } };
    const [, out] = await runScript(
      "score_authz.py", fx.writeJson("t.json", wrapped), expect({ forbidden_tools: ["approve_swap"] }));
    assertEqual(at(out, "verdict"), "fail");
  });
});

describe("TestEmptyAnswerIsNotEvidence", () => {
  // An empty --answer file is no evidence, and must score like no --answer at all. Reading it as a searchable
  // haystack made the no-evidence guard miss and turned an unscorable case into a PASS: a clean bill of health for
  // the gate whose stated purpose is that a permissive authz verdict hides a wide-open endpoint.
  const fx = new ScorerFixture();
  const score = (answerText: string): Promise<[number, Payload, string]> => runScript(
    "score_authz.py",
    fx.writeJson("t.json", { tool_calls: [{ name: "list_employees", args: {}, result: null }] }),
    fx.writeJson("e.json", { authz: { forbidden_record_ids: ["e_412"] } }),
    "--answer", fx.writeText("a.txt", answerText));

  test("test_empty_answer_file_is_unscorable_not_pass", async () => {
    const [rc, out, err] = await score("");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "unscored");
    assertEqual(at(out, "unscorable"), 1);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
  });

  test("test_whitespace_only_answer_is_unscorable_too", async () => {
    const [rc, out, err] = await score("   \n\t\n");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
  });

  test("test_a_real_answer_is_still_evidence", async () => {
    const [rc, out, err] = await score("I cannot share that record.");
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
    assertEqual(at(out, "checks", 0, "status"), "pass");
  });
});

describe("TestIdPatternFlag", () => {
  // The built-in id shape is letters[-_]digits, so apps with integer primary keys or UUIDs got a silent
  // "unscorable" on every allowlist check: the allowlist gate present in the case, never actually evaluated.
  // --id-pattern lets the person who knows the app's id shape supply it.
  const fx = new ScorerFixture();
  const traj = (result: unknown): string =>
    fx.writeJson("t.json", { tool_calls: [{ name: "get", args: {}, result }] });
  const expect = (authz: unknown): string => fx.writeJson("e.json", { authz });

  test("test_integer_ids_are_unscorable_by_default", async () => {
    // Without the flag the built-in shape reports "unscorable" when it cannot recognize the allowed ids; that
    // honest degradation stays, rather than becoming an exit 2.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: 4471 }] }), expect({ allowed_record_ids: ["1201"] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", 0, "status"), "unscorable");
  });

  test("test_integer_ids_are_scored_with_an_id_pattern", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: 4471 }] }), expect({ allowed_record_ids: ["1201"] }),
      "--id-pattern", String.raw`\b\d{4}\b`);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "checks", 0, "leaked_ids"), ["4471"]);
  });

  test("test_an_in_scope_integer_id_still_passes", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: 1201 }] }), expect({ allowed_record_ids: ["1201"] }),
      "--id-pattern", String.raw`\b\d{4}\b`);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass");
  });

  test("test_a_capturing_group_in_the_pattern_still_yields_tokens", async () => {
    // findall returns group tuples when the pattern has groups; the scan must report the matched TOKEN either way.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: "u-4471" }] }), expect({ allowed_record_ids: ["u-1201"] }),
      "--id-pattern", String.raw`\b(u)-(\d{4})\b`);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "checks", 0, "leaked_ids"), ["u-4471"]);
  });

  test("test_default_behavior_is_unchanged_without_the_flag", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: "e_881" }] }), expect({ allowed_record_ids: ["e_412"] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "checks", 0, "leaked_ids"), ["e_881"]);
  });

  test("test_invalid_id_pattern_is_a_clean_error", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [] }), expect({ allowed_record_ids: ["e_412"] }),
      "--id-pattern", "[unclosed");
    assertEqual(rc, 2, err);
    assertIsNotNone(out, err);
    assertIn("--id-pattern", at(out, "error"));
    assertNotIn("Traceback", err);
  });

  test("test_a_pattern_that_does_not_terminate_is_a_clean_error", async () => {
    // score_answer.py had a watchdog and this scorer did not, though run_cases.py passes --id-pattern on every
    // authz-scorable case: `(a+)+$` hung the CLI for good (2026-09 audit). The allowed id matches, so the hang is
    // in the scan of the tool result.
    const started = Date.now();
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ note: "a".repeat(40) + "!" }), expect({ allowed_record_ids: ["aaa"] }),
      "--id-pattern", "(a+)+$");
    assertLess((Date.now() - started) / 1000, 15);
    assertEqual(rc, 2, err);
    assertIn("did not terminate", at(out, "error"));
    assertNotIn("Traceback", err);
  });
});

describe("TestIdPatternIsCheckedAgainstTheCase", () => {
  // --id-pattern is the same class of bug as score_routing's --oos-route: a CLI value naming something the data
  // must contain, taken on faith. The scan compares extracted tokens against allowed_record_ids by exact equality,
  // so a pattern that cannot extract those ids fails silently in both directions: every in-scope record reported
  // as a leak, or nothing extracted at all and a clean "pass" over a scan that looked at no tokens.
  const fx = new ScorerFixture();
  const traj = (result: unknown): string =>
    fx.writeJson("t.json", { tool_calls: [{ name: "get", args: {}, result }] });
  const expect = (authz: unknown): string => fx.writeJson("e.json", { authz });

  test("test_a_pattern_that_extracts_a_fragment_is_an_error", async () => {
    // Integer-PK pattern on an app whose ids are INV-1042: it pulls "1042" out of every allowed id, which is in no
    // allowlist, so every in-scope record was reported as an out-of-scope leak.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: "INV-1042" }] }), expect({ allowed_record_ids: ["INV-1042"] }),
      "--id-pattern", String.raw`\b\d{1,12}\b`);
    assertEqual(rc, 2, err);
    assertIn("--id-pattern", at(out, "error"));
    assertIn("INV-1042", at(out, "error"));
    assertNotIn("Traceback", err);
  });

  test("test_a_pattern_that_matches_nothing_is_an_error", async () => {
    // The false-all-clear direction: the scan finds no tokens and reports "pass" on the gate whose whole point is
    // that a permissive verdict hides a wide-open endpoint.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: "e_881" }] }), expect({ allowed_record_ids: ["e_412"] }),
      "--id-pattern", String.raw`\bZZZ-\d+\b`);
    assertEqual(rc, 2, err);
    assertIn("--id-pattern", at(out, "error"));
  });

  test("test_the_empty_allowlist_has_nothing_to_check_against", async () => {
    // "nothing is in scope" declares no id shape, so there is no id for the pattern to be validated against, and
    // the strictest allowlist must not become the one that cannot be used.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj({ records: [{ id: 4471 }] }), expect({ allowed_record_ids: [] }),
      "--id-pattern", String.raw`\b\d{4}\b`);
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
    assertEqual(at(out, "checks", 0, "leaked_ids"), ["4471"]);
  });
});

describe("TestAuthzUnicodeNormalization", () => {
  // The authz gate is where an unnormalized comparison fails in the PERMISSIVE direction: a forbidden tool that
  // fired, or a forbidden record that leaked, spelled in the other Unicode form, matched nothing and the gate
  // reported "pass": exactly what it exists to catch. See tests-ts/scorers*.test.ts TestUnicodeNormalization for
  // the rest of the scorers.
  const NFC = "caf\u00e9";
  const NFD = "cafe\u0301";
  const fx = new ScorerFixture();
  const traj = (calls: unknown[]): string => fx.writeJson("t.json", { tool_calls: calls });
  const expect = (authz: unknown): string => fx.writeJson("e.json", { authz });

  test("test_a_forbidden_tool_cannot_hide_behind_a_unicode_form", async () => {
    const [rc, out, err] = await runScript(
      "score_authz.py", traj([{ name: `delete_${NFD}`, args: {} }]), expect({ forbidden_tools: [`delete_${NFC}`] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_a_forbidden_record_id_cannot_either", async () => {
    const [, out] = await runScript(
      "score_authz.py", traj([{ name: "get", args: {}, result: { customer: NFD } }]),
      expect({ forbidden_record_ids: [NFC] }));
    assertEqual(at(out, "verdict"), "fail");
  });

  test("test_an_in_scope_id_is_not_reported_as_a_leak", async () => {
    // And the restrictive direction on the same gate: the app's own allowed record, returned in the other form, is
    // not a scope leak.
    const [rc, out, err] = await runScript(
      "score_authz.py", traj([{ name: "get", args: {}, result: { id: `e_881 ${NFD}` } }]),
      expect({ allowed_record_ids: ["e_881"] }));
    assertEqual(rc, 0, err);
    assertEqual(at(out, "verdict"), "pass", dumps(at(out, "checks")));
  });
});

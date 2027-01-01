// #309: the answer, amount and argument checks accepted wrong values and rejected right ones. Each table holds both
// sides: what must pass and what must not. `compare` and `checkReply` are the scorers' own; the last test runs the CLIs.
import { describe, expect, test } from "bun:test";

import { foundIn } from "../scripts/_common.ts";
import type { JsonValue } from "../scripts/_pyjson.ts";
import { loads } from "../scripts/_pyjson.ts";
import { checkReply } from "../scripts/score_answer.ts";
import { compare } from "../scripts/score_execution.ts";
import { ScorerFixture, runScript } from "./fixtures/lane2-scorer.ts";
import { at } from "./twins.ts";

type Row = readonly [entry: string, reply: string, want: "pass" | "fail"];

const texts = (kind: string, rows: readonly Row[]): void => {
  expect(rows.map(([entry, reply]) => [entry, reply, checkReply(kind, entry, reply).get("status")])).toEqual(
    rows.map((r) => [...r]));
};

describe("answer text: typography", () => {
  test("quotes, dashes and special spaces are the plain ones, on either side", () => {
    texts("must_contain", [
      ["I can't", "Sorry, I can\u2019t.", "pass"], ["I can\u2019t", "Sorry, I can't.", "pass"],
      ['the "Night" shift', "the \u201cNight\u201d shift", "pass"],
      ["read-only", "It is read\u2011only.", "pass"], ["10\u201320", "10-20 days", "pass"], ["10-20", "10\u201320 days", "pass"],
      ["-5", "It is \u22125 today", "pass"], ["10 days", "10\u202fdays", "pass"], ["10\u00a0days", "10 days", "pass"],
      ["can't", "cannot", "fail"], ["read-only", "read only", "fail"], ["10 days", "10days", "fail"],
    ]);
    texts("must_not_contain", [["I can't", "I can\u2019t", "fail"], ["read-only", "read\u2011only", "fail"], ["read-only", "read only", "pass"]]);
  });

  test("an entry that is only a mark asks for that mark", () => {
    texts("must_not_contain", [["\u2014", "a well-known fact", "pass"], ["\u2014", "yes \u2014 no", "fail"], ["\u2019", "can't", "pass"]]);
    texts("must_contain", [["\u201c", '"hi"', "fail"], ["-", "a\u2013b", "fail"]]);
  });

  test("a regex reads the reply as it was written", () => {
    texts("must_not_contain", [["/\u2014/", "a well-known fact", "pass"], ["/\u2014/", "yes \u2014 no", "fail"]]);
    texts("must_contain", [["/7/", "17", "pass"]]);
  });
});

describe("answer text: a number is matched whole", () => {
  test("not inside a longer number, on either edge", () => {
    texts("must_contain", [
      ["$150", "It is $1500", "fail"], ["7", "17", "fail"], ["7", "70", "fail"], ["7", "7.5", "fail"], ["5", "1.5", "fail"],
      ["5", "costs .5 more", "fail"], ["500", "1,500", "fail"], ["1", "1,500", "fail"], ["500", "1\u202f500", "fail"],
      ["1", "1'500", "fail"], ["$150", "$150.75", "fail"], ["$150.", "$150.75", "fail"], ["1,500", "11,500", "fail"], ["1,500", "1,500,000", "fail"],
      ["INV-10", "INV-100", "fail"], ["5%", "15%", "fail"], ["5%", "2.5%", "fail"], ["7:30", "17:30", "fail"], ["412.5", "412.55", "fail"],
      ["$1", "$1.500.000", "fail"], ["500", "1.500,00 euros", "fail"], ["\u0667", "\u0661\u0667", "fail"], ["5 million", "1.5 million", "fail"],
    ]);
  });

  test("beside punctuation, words, lists, dates and versions it still matches", () => {
    texts("must_contain", [
      ["7", "7", "pass"], ["7", "It is 7.", "pass"], ["7", "7, 8 and 9", "pass"], ["7", "1,3,7", "pass"], ["7", "(7)", "pass"],
      ["7", "7th", "pass"], ["7", "17 or 7", "pass"], ["7", "3-7", "pass"], ["7", "-7", "pass"], ["7", "No.7", "pass"], ["2026", "05.12.2026", "pass"],
      ["12", "05.12.2026", "pass"], ["3.1", "3.1.4", "pass"], ["2026", "2026-05-17", "pass"], ["150", "$150!", "pass"],
      ["$150", "US$150", "pass"], ["5", "5kg", "pass"], ["7", "7:30", "pass"], ["-5", "about -5", "pass"], ["1,500", "$1,500.", "pass"],
      ["7", "\ud83d\ude00 7 \ud83d\ude00", "pass"], ["7", "\ud83d\ude00 17 \ud83d\ude00", "fail"],
    ]);
  });

  test("zeros that change nothing may be left out", () => {
    texts("must_contain", [
      ["$150", "$150.00", "pass"], ["5", "5.0", "pass"], ["412.5", "412.50", "pass"], ["7:30", "07:30", "pass"], ["7", "05/07", "pass"],
      [".5", "0.5", "pass"], ["\u20ac150", "\u20ac150,00", "pass"],
      ["$150", "$150.05", "fail"], ["7", "107", "fail"], ["7", "1.07", "fail"], [".5", "1.5", "fail"], ["15", "150", "fail"],
    ]);
  });

  test("a decimal comma counts where a currency shows it is one", () => {
    texts("must_contain", [["7", "7,50 \u20ac", "fail"], ["\u20ac7", "\u20ac7,50", "fail"], ["50 \u20ac", "7,50 \u20ac", "fail"],
      ["7,50", "7,50 \u20ac", "pass"], ["7", "7,50", "pass"]]);
  });

  test("what follows a number is not read: a multiplier, a size, a word", () => {
    // Multipliers are the amount check's. In a sentence the letter after a number is as often a size or a word.
    texts("must_contain", [
      ["$5", "The $5 T-shirt is in stock.", "pass"], ["$5", "A $5 B&B voucher", "pass"], ["$5", "$5 K-cup", "pass"], ["4", "It is a 4K TV.", "pass"],
      ["5", "about 5 bn people", "pass"], ["5", "5bn", "pass"], ["$5", "$5M", "pass"], ["$5", "$5 million", "pass"], ["5", "5k", "pass"],
      ["5", "5 million", "pass"], ["$5M", "$5M", "pass"], ["5 million", "5 million", "pass"], ["$5", "$5 more", "pass"], ["5", "5m wide", "pass"],
      ["5", "5 kg", "pass"], ["12", "Gate 12B", "pass"], ["5", "5 millionaires", "pass"],
      ["$5", "The $50 T-shirt", "fail"], ["$5", "The $5.50 T-shirt", "fail"], ["4", "a 14K ring", "fail"], ["5", "15 bn people", "fail"],
      ["$5", "$5.5M", "fail"], ["5M", "15M", "fail"], ["5k", "2.5k", "fail"], ["5 million", "15 million", "fail"],
    ]);
  });

  test("readings that are left as they were", () => {
    // Each has two readings, and the one that keeps a right answer passing is kept: a list "7,5" or the decimal 7,5;
    // "1 500" as two numbers or one; a hyphen before a number as a minus, a bullet or a range.
    texts("must_contain", [["7", "Die Antwort ist 7,5.", "pass"], ["500", "Total: 1 500 EUR", "pass"], ["5", "It fell to -5 today", "pass"]]);
  });

  test("a negative entry is not the end of a range or a code", () => {
    texts("must_contain", [["-5", "3-5 days", "fail"], ["-5", "3\u20135 days", "fail"], ["-$5", "-$5", "pass"], ["-5", "(-5)", "pass"]]);
  });

  test("a forbidden number is still found inside a longer one", () => {
    texts("must_not_contain", [["4242", "4111111111114242", "fail"], ["7", "17", "fail"], ["7", "18", "pass"]]);
  });
});

test("a long run of digits stays quick", () => {
  const long = "1".repeat(200_000);
  texts("must_contain", [["1", long, "fail"], ["1", `${long} 1`, "pass"], ["1", "1.1,".repeat(50_000), "fail"]]);
});

test("an empty entry is not scored", () => {
  for (const kind of ["must_contain", "must_not_contain"]) expect(checkReply(kind, "", "x").get("status")).toBe("unscorable");
});

const amounts = (want: "pass" | "fail", rows: readonly (readonly [JsonValue, JsonValue])[], tol: JsonValue = 0): void => {
  expect(rows.filter(([e, a]) => (compare(e, a, tol) === null ? "pass" : "fail") !== want)).toEqual([]);
};

describe("amounts", () => {
  test("a multiplier is read, never dropped", () => {
    amounts("pass", [[5000000, "5 million"], [5000000, "$5M"], [5000, "5k"], [5000, "5K"], [5000000, "\u00a35m"], [5e9, "$5 bn"], [500000, "\u20b95 lakh"],
      [4350000, "4.35 million"], ["$5M", "$5,000,000"], [5000000, "5 million USD"], [5000000, "5 MUSD"], [5000000, "5M\u20ac"], [5000000, "5M users"]]);
    amounts("fail", [[5, "5 million"], [5, "$5M"], [5, "5k"], [5, "\u00a35m"], [5, "$5 bn"], [5, "\u20b95 lakh"], ["$5M", "$5"], [5000, "5M"], ["$5M", "\u20ac5M"],
      [5, "5 \u0645\u0644\u064a\u0648\u0646"]]);
  });

  test("a letter that is hardly a multiplier stays a unit", () => {
    amounts("pass", [[300, "300 K"], [5, "5 m"], [5, "5m"], [512, "512 B"], [2, "2 t"], [5, "5 kg"], [5, "5 mm"], [5, "5 minutes"]]);
    amounts("pass", [["5M", "5 M"], ["5m", "5 M"], ["300 K", "300K"], ["$5M", "$5m"]]);
    amounts("pass", [["5 M", "5.1 M"]], 0.2);
  });

  test("the whole list of multipliers: a word, bn and mln; k, K and M on the number; any other only beside a currency", () => {
    // Without a currency the other spellings are the units they were before #309, and keep that verdict.
    amounts("pass", [
      [5e6, "5 million"], [5e6, "5 Million"], [5e6, "5million"], [500, "5 hundred"], [3e5, "3 lakhs"], [1e7, "1 crore"], [5e9, "5 bn"], [5e9, "5bn"], [5e6, "5 mln"],
      [5000, "5k"], [5000, "5K"], [1e6, "1M"],
      [1, "1 cr"], [1, "1m"], [5, "5MM"], [5, "5 M"], [512, "512B"], [5, "5 k"], [5, "5T"], [5, "5 mn"], [5, "5tn"], [5, "5 mio"], [5, "5 grand"], [5, "5 B"],
      [1e7, "\u20b91 cr"], [1e6, "$1m"], [5e6, "$5MM"], [5e6, "$5 M"], [512e9, "$512B"], [5000, "$5 k"], [5e12, "$5 T"], [5e9, "\u20ac5 b"], [5e6, "5 mn USD"], [5e12, "5tn \u20ac"],
    ]);
    amounts("fail", [
      [5, "5 million"], [5, "5million"], [5, "5 hundred"], [3, "3 lakhs"], [1, "1 crore"], [5, "5 bn"], [5, "5bn"], [5, "5 mln"], [5, "5k"], [5, "5K"], [1, "1M"],
      [1e7, "1 cr"], [1e6, "1m"], [5e6, "5MM"], [5e6, "5 M"], [512e9, "512B"], [5000, "5 k"], [5e12, "5T"], [5e6, "5 mn"], [5e12, "5tn"], [5e6, "5 mio"], [5000, "5 grand"],
      [1, "\u20b91 cr"], [1, "$1m"], [5, "$5MM"], [5, "$5 M"], [512, "$512B"], [5, "$5 k"], [5, "$5 T"], [5, "\u20ac5 b"], [5, "5 mn USD"], [5, "5tn \u20ac"],
    ]);
  });

  test("multipliers one after another are all multiplied, or the text is no number", () => {
    amounts("pass", [[5e5, "5 hundred thousand"], [5e9, "5 thousand million"], [5e9, "5K million"], [2e15, "2 million billion"], [5e11, "$5 hundred thousand million"]]);
    amounts("fail", [[500, "5 hundred thousand"], [5, "5 hundred thousand"], [5000, "5 hundred thousand"], [5000, "5 thousand million"], [5e6, "5 thousand million"],
      [5000, "5K million"], [2e6, "2 million billion"], [2e9, "2 million billion"],
      // a multiplier left over as the unit is refused, whatever is expected
      [5, "5 million m"], [5e6, "5 million m"], [5e12, "5 million m"], [5, "5K bn"], [5000, "5K bn"], [5e12, "5K bn"], [5, "$5M k"], [5e6, "$5M k"],
      [5, "5 thousand thousand thousand thousand"], [5e9, "5 thousand thousand thousand thousand"], [5e12, "5 thousand thousand thousand thousand"],
      [5, "5 m thousand"], [5000, "5 m thousand"]]);
  });

  test("\"1.000\" beside a currency is read as 1 only where it was before", () => {
    // "10.000 \u20ac" is ten thousand to most who write it so; reading it as 10 would pass an answer a thousand times too big.
    amounts("fail", [[10, "10.000 \u20ac"], [1, "1.000 \u20ac"], [1, "EUR 1.000"], [2, "2.000 z\u0142"], [1.5, "1.500 \u20ac"], [12.345, "12.345 \u20ac"], [1, "US$1.000"],
      [-1.5, "(1.500)"], [-1.5, "\u22121.500"], [-1, "-$1.000"], [1, "\u20b91.000"], [1.5, "1.500 M\u20ac"],
      // nor is it guessed to be the thousands
      [10000, "10.000 \u20ac"], [1000, "EUR 1.000"], [1500, "1.500"], [1000, "\u20ac1.000"], [1.5, "1,500 \u20ac"], [1.5, "\u20ac1,500"]]);
    amounts("pass", [[1, "\u20ac1.000"], [1, "$1.000"], [1, "1.000 EUR"], [1.5, "1.500"], [-1.5, "-1.500"], [1.5, "1.500 kg"], [1.5, "1.500 M"],
      // one reading only
      [1500, "1,500 \u20ac"], [1500, "EUR 1,500"], [1500, "1.500,00 \u20ac"], [0.125, "0.125 \u20ac"], [1.5, "1.5000 \u20ac"], [1.5, "1.50 \u20ac"], [1e7, "10.000.000 \u20ac"], [10000, "10,000 \u20ac"]]);
  });

  test("a currency on either side, and the sign on either side of it", () => {
    amounts("pass", [[5, "5 \u20ac"], [5, "5\u20ac"], [5, "USD 5"], [5, "USD5"], [5, "US$5"], [500, "\u20b9500"], [500, "Rs. 500"], [5, "5 z\u0142"], [5, "kr 5"],
      [-5, "-$5"], [-5, "$-5"], [-5, "\u22125"], [-5, "-5 \u20ac"], [-5, "\u20ac -5"], [-5, "-USD 5"], [-5, "($5)"], [-5, "(5.00)"], [5, "+$5"]]);
    amounts("fail", [[5, "-$5"], [5, "($5)"], [5, "\u22125"], [-5, "$5"], [-5, "(-5)"], [5, "--5"], [5, "Level 5"], [5, "INV 5"], [6, "5 \u20ac"], [5, "5\u00b2"], [5, "5\u00bd"]]);
  });

  test("two named currencies must be the same one", () => {
    amounts("pass", [["$5", "USD 5"], ["$5", "5 USD"], ["$5", "$5 USD"], ["\u20ac5", "5 EUR"], ["\u20ac5", "5 \u20ac"], ["CAD 5", "$5 CAD"], ["CAD 5", "CA$5"], ["USD 5", 5], ["USD 5", "5"]]);
    amounts("fail", [["USD 5", "EUR 5"], ["$5", "5 \u20ac"], ["$5", "CAD 5"], ["$5", "$5 CAD"], ["US$5", "CA$5"], ["\u00a55", "CNY 5"], ["$5", "5%"], ["5 kg", "5 \u20ac"]]);
  });

  test("\"1.500\" with a multiplier is no number: one and a half million, or fifteen hundred", () => {
    amounts("fail", [[1.5, "1.500 million"], [1.5e6, "1.500 million"], [1.5e9, "1.500 million"], [1.5e6, "1.500M"], [1.5e9, "1.500M"], [1.5, "1.500M"],
      [1.5e6, "$1.500 million"], [1.5e9, "$1.500 million"], [1.5e6, "1.500k"], [1500, "1.500k"], [1.5e6, "$1.500 M"]]);
    // one reading each
    amounts("pass", [[1.5e6, "1.5 million"], [1.5e9, "1,500 million"], [1.5e12, "1.500.000 million"], [1.5e9, "1.500,00 million"], [1.25e6, "1.2500 million"], [1.5e6, "1.50M"]]);
    amounts("fail", [[1.5e6, "1,500 million"], [1500, "1,500 million"], [1.5, "1.5 million"]]);
  });

  test("a spelling that was not read before does not pass by taking a multiplier's letter for a unit", () => {
    // "5.50 M" and "1500 M" equalled 5.5 and 1500 before #309 and still do. "5,50 M" and "1 500 M" were not read.
    amounts("fail", [[5.5, "5,50 M"], [5.5e6, "5,50 M"], [5.5, "5,50 MM"], [5.5, "5,50 cr"], [1500, "1 500 M"], [1.5e9, "1 500 M"], [1500, "1,500B"], [1.5e12, "1,500B"],
      [-5, "(5 M)"], [-5, "\u22125m"]]);
    amounts("pass", [[5.5, "5.50 M"], [1500, "1500 M"], [5, "5 mm"], [-5, "-5m"], [5.5, "5,50 kg"], [1500, "1 500 kg"], [5.5e6, "$5,50 M"], [1.5e9, "\u20ac1 500 M"], [5.5e6, "5,50 million"]]);
  });

  test("\"0,125\" was read before, as 125: its decimal reading takes no multiplier's letter for a unit either", () => {
    const letters = ["M", "MM", "T", "B", "K", "k", "m", "mn", "t", "cr"];
    amounts("fail", [...letters.flatMap((x): [number, string][] => [[0.125, `0,125 ${x}`], [125, `0,125 ${x}`]]), [0.75, "0,750 M"], [0.125, "0,125 MM"], [-0.125, "-0,125 B"],
      [0.5, "0,5 M"], [0.5, "0,50 M"], [0.125, "$0,125 M"]]);
    amounts("pass", [[0.125, "0,125 kg"], [0.125, "0,125"], [0.125, "0.125 M"], [0.125, "0,125 EUR"], [125000, "$0,125 M"], [125000, "0,125 million"], [125000, "0,125M"],
      [1500, "1,500 M"], [1500, "1,500 m"]]);
  });

  test("two different currencies on one amount are no amount", () => {
    amounts("fail", [[5, "USD 5 EUR"], ["USD 5", "USD 5 EUR"], ["EUR 5", "USD 5 EUR"], [5, "kr 5 EUR"], [5, "US$5 EUR"], [-5, "-$5 EUR"], [5, "CAD 5 \u20ac"], [5, "5 \u20ac USD"]]);
    amounts("pass", [[5, "USD 5 USD"], [5, "EUR 5 \u20ac"], ["CAD 5", "$5 CAD"], [5, "$5 kg"],
      // read before #309, and left so: "$" stands for more than one currency
      [5, "$5 EUR"]]);
    amounts("fail", [["$5", "$5 EUR"], ["EUR 5", "$5 EUR"]]);
  });

  test("a long value stays quick", () => {
    const n = 200_000;
    amounts("fail", [[5, `5${" ".repeat(n)}x!`], [5, `5 ${"M".repeat(n)}!`], [5, `5${" thousand".repeat(n / 10)}`], [5, `1${",111".repeat(n / 4)}!`], [5, `$${" ".repeat(n)}6${" ".repeat(n)}kg`]]);
    amounts("pass", [[5, `5${" ".repeat(n)}kg`], [1.5, `\u20ac1.500${" ".repeat(n)}kg`], [5, `$${" ".repeat(n)}5${" ".repeat(n)}kg`]]);
  });

  test("separators and decimals", () => {
    amounts("pass", [[1500, "1,500.00"], [1500, "1500"], [1500, "1 500"], [1500, "1\u202f500"], [1500, "1\u2019500"], [1500, "1.500,00 \u20ac"], [1500, "1 500,00 \u20ac"],
      [5.5, "5,50"], [0.125, "0,125"], [1.5, "1.500"], [1500, "1,500"], [1500000, "1.500.000"], [100000, "\u20b91,00,000"], [1200, "1200 hrs"]]);
    amounts("fail", [[1500, "1.500"], [1.5, "1,500"], [150000, "1.500,00"], [550, "5,50"], [125, "0,125"], [1234567, "1234,567"], [1500, "15,00"], [1500, "1,500,000"], [15, "1 5"], [1500, "1,500 000"]]);
  });

  test("zero padding is part of a code the case quotes", () => {
    amounts("pass", [["007", "007"], [7, "007"], [7, "07"], ["7 hrs", "07 hrs"], ["0", "0.0"], ["05.00", "5"]]);
    amounts("fail", [["7", "007"], ["007", "7"], ["007", 7], ["02134", 2134], ["007", "0007"]]);
  });

  test("whole numbers past a double's precision", () => {
    const id = loads("12345678901234567");
    amounts("pass", [["12345678901234567", id], [id, "12,345,678,901,234,567"]]);
    amounts("fail", [["12345678901234567", "12345678901234568"], [id, loads("12345678901234568")], ["12345678901234567 kg", "12345678901234568 kg"]]);
    amounts("pass", [["12345678901234567", "12345678901234568"]], 1);
  });

  test("text cells fold typography, and a JSON cell has no key order", () => {
    amounts("pass", [["O'Brien", "O\u2019Brien"], ["night-shift", "Night\u2011Shift"], [loads('{"a": 1, "b": [2.0]}'), loads('{"b": [2], "a": 1.0}')], [true, "true"]]);
    amounts("fail", [["-", "\u2014"], [loads('{"a": 1}'), loads('{"a": true}')], [loads("[1, 2]"), loads("[2, 1]")], [true, 1], [1, true], ["Night", "Day"]]);
  });
});

describe("arguments", () => {
  const fx = new ScorerFixture();
  /** One call `s` with each row's observed argument, after a call whose result is `result`; every row's status. */
  const statuses = async (result: string, rows: readonly (readonly [observed: string, expected: string])[]): Promise<unknown[]> => {
    const args = rows.map(([o], i) => `"a${i}": ${o}`).join(", ");
    const specs = rows.map(([, e], i) => `"a${i}": ${e}`).join(", ");
    const [rc, out, err] = await runScript("score_args.py",
      fx.writeText("t.json", `{"tool_calls": [{"name": "q", "args": {}, "result": ${result}}, {"name": "s", "args": {${args}}}]}`),
      fx.writeText("e.json", `{"args": {"s": {${specs}}}}`));
    expect(rc, err).toBe(0);
    return rows.map((_, i) => at(out, "checks", i, "status"));
  };
  const sourced = async (result: string, table: Record<string, string>): Promise<void> => {
    const seen = await statuses(result, Object.keys(table).map((o) => [o, '"from_tool_result"']));
    expect(Object.keys(table).map((o, i) => [o, seen[i]])).toEqual(Object.entries(table));
  };

  test("a sourced value is found however the result writes it, and an invented one is not", async () => {
    await sourced(JSON.stringify({ note: 'one\nORD-123 and "big deal"\tx', inner: '{"id": "a\\nORD-124"}', md: "_ORD-125_ ORD-126.Next e\\_881 ORD-128.Markdown /f/ORD-129.Invoice" }), {
      '"ORD-123"': "pass", '"ORD-124"': "pass", '"ORD-125"': "pass", '"ORD-126"': "pass", '"e_881"': "pass", '"and \\"big deal\\""': "pass",
      '"ORD-12"': "fail", '"nORD-12"': "fail", '"ORD-127"': "fail", '"ORD-128"': "fail", '"ORD-129"': "fail", '"RD-123"': "fail",
      // the letter case and the dash are compared as written: only forbidden_record_ids ignores them
      '"ord-123"': "fail", '"ORD\u2011123"': "fail",
    });
  });

  test("a sourced number may be spelled with other zeros", async () => {
    await sourced('{"amount": 1500.0, "rate": "12.50", "id": 2000, "n": 5, "v": 1.1}', {
      "1500": "pass", '"1500"': "pass", "1500.0": "pass", "12.5": "pass", "2000.0": "pass", "12.50": "pass",
      "150": "fail", "15000": "fail", "1500.5": "fail", "-1500": "fail", "12.51": "fail", "200": "fail", '"1.10"': "fail",
      "5.0": "pass", "6.0": "fail",
    });
  });

  test("a sourced value may end a sentence, and is not a piece of a longer one", async () => {
    await sourced(JSON.stringify("The total is 1500. Order ORD-123. Rate 12.50. Paid 2500.0."), {
      "1500": "pass", '"ORD-123"': "pass", "2500.0": "pass", '"Order"': "pass",
      // other zeros are read in a whole value only, never in a sentence
      "12.5": "fail", "2500": "fail",
      "150": "fail", '"ORD-12"': "fail", '"RD-123"': "fail", "500": "fail", "2500.5": "fail", '"Ord"': "fail",
    });
    await sourced(JSON.stringify("see report-7.pdf, v1500.0.1 and 1500.25"), { '"report-7"': "fail", "1500": "fail", "1500.25": "pass", '"report-7.pdf"': "pass" });
  });

  test("a sourced number is found between commas, as it always was", async () => {
    // A comma parts fields in CSV and in a list, so nothing here reads "123,456" as one number. That leaves 500 found
    // in "1,500", as before #309.
    await sourced(JSON.stringify("order_id,qty\n123,456\n124,250"), { "123": "pass", "456": "pass", "124": "pass", "250": "pass", "125": "fail", "455": "fail" });
    await sourced(JSON.stringify("values=101,102,103 and 400,500 and (500,600)"), { "102": "pass", "103": "pass", "500": "pass", "600": "pass", "104": "fail" });
    await sourced(JSON.stringify("total 1,500 USD"), { "500": "pass", '"1,500"': "pass", "1500": "fail", "150": "fail" });
    await sourced(JSON.stringify("total 1500 USD"), { "500": "fail", "150": "fail", "1500": "pass" });
  });

  test("the last group of a thousands number is not found by its \".0\"", async () => {
    // N in "N.0" is #309's reading, and is not taken right after a digit and a mark that groups thousands.
    await sourced(JSON.stringify("1,500.00"), { "500": "fail", "500.0": "fail", "1500": "fail" });
    await sourced(JSON.stringify("Balance: $1,250.0"), { "250": "fail", '"250"': "fail" });
    await sourced(JSON.stringify("a,123,456.00"), { "456": "fail", "123": "pass" });
    await sourced(JSON.stringify("1 500.0 and 2\u00a0600.0 and 3\u202f700.0 and 4'800.0 and 5\u2019900.00"), { "500": "fail", "600": "fail", "700": "fail", "800": "fail", "900": "fail" });
    // What the text says as written is found as before.
    await sourced(JSON.stringify("The total is 1500. x 2500.0. Order ORD-123. qty: 300.00, id=450."), { "1500": "pass", "2500.0": "pass", '"ORD-123"': "pass", '"300.00"': "pass", "450": "pass", '"1500"': "pass" });
  });

  test("other zeros are read in a whole value of the result: a JSON number, or a string that is one plain decimal", async () => {
    const result = { total: 1500.0, rate: "12.50", qty: 150, neg: -350.0, padded: " 2500.00\n", small: 5, zero: "0", deep: [{ rows: [[450.000]] }], id: "007", big: "1234.5000" };
    const table = {
      "1500": "pass", '"1500"': "pass", "12.5": "pass", "150.0": "pass", "-350": "pass", "2500": "pass", "5.0": "pass", "0.0": "pass", "450": "pass", "1234.5": "pass",
      "350": "fail", "-1500": "fail", "15000": "fail", "150.5": "fail", "12.51": "fail", "7.0": "fail", "250": "fail", '"12.5"': "fail",
    };
    await sourced(JSON.stringify(result), table);
    await sourced(JSON.stringify(JSON.stringify(result)), table); // JSON held as text
    await sourced(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }), table); // an MCP result
    await sourced(JSON.stringify("1500.00"), { "1500": "pass" });
    await sourced("1500.0", { "1500": "pass", "150": "fail" });
    await sourced("[350.0, 2, [450.0]]", { "350": "pass", "450": "pass" });
    await sourced(JSON.stringify('[{"total": 350.0}, [450.0], "550.00"]'), { "350": "pass", "450": "pass", "550": "pass" });
    // Text that is a list of bare numbers may be one number in brackets, and is left to found_in.
    await sourced(JSON.stringify(["[1,500]", "[15.000]", "[160,5]", "[1700.0]"]), { "500.0": "fail", "15.0": "fail", "160.0": "fail", "1700": "fail", "500": "pass" });
    // Whole numbers too long for a double are compared digit by digit.
    await sourced('{"a": 12345678901234567, "b": "12345678901234569.0"}', { "12345678901234567.0": "fail", "12345678901234568": "fail", "12345678901234569": "pass", "12345678901234560": "fail" });
  });

  test("other zeros are never read inside text", async () => {
    // One line of the result per text, each with a number of its own in place of `value`'s digits, so one run tells which
    // text was read; then every text again as the whole result and as a value of an object.
    const never = async (texts: readonly string[], value: string): Promise<void> => {
      const digits = value.replace(".0", "");
      const numbers = texts.map((_, i) => String(Number(digits) + 1 + i));
      const lines = texts.map((t, i) => t.replaceAll(digits, numbers[i] as string));
      const table = Object.fromEntries(numbers.map((n) => [n + value.slice(digits.length), "fail"]));
      await sourced(JSON.stringify(lines.join("\n")), table);
      await sourced(JSON.stringify(lines), table);
      await sourced(JSON.stringify(Object.fromEntries(lines.map((line, i) => [`k${i}`, line]))), table);
    };
    // A sentence, a currency, a unit, a multiplier or a sign beside the number, on either side and at any distance.
    await never(["The total is 150.0.", "x 150.0.", "total: 150.0", "total=150.00", "$150.00", "150.00 USD", "EUR 150.0", "150.0 \u20ac", "150.0%", "150.0 kg", "a,150.0,b", "id,total\nA,150.0",
      "x\t150.0\ty", "| 150.0 |", "150.0 USD million", "150.0 EUR bn", "150.0 \u20ac million", "Revenue: 150.0 USD million.", "150.0 USD -", "150.0 EUR CR", "150.0 million", "150.0\tmillion",
      "150.0k", "150.0e3", "150.0\u00d710^3", "- EUR 150.0", "Balance: - EUR 150.0", "\u2212 EUR 150.0", "minus EUR 150.0", "negative USD 150.0", "( USD 150.0", "\"minus 150.0\"", "[minus 150.0]",
      "minus\t150.0", "minus: 150.0", "less 150.0", "debit 150.0", "-\t150.0", "(\t150.0", "\u2212150.0", "-\u20ac150.0", "(150.0)", "+150.0", "150.0-", "EURm 150.0", "150.0 150.0",
      "150.0,", "150.0.", "\"150.0\"", "\u00a0150.0", "150.0\u2009", "\u0661\u0665\u0660.0"], "150");
    // A mark between the digits, whether or not anything here knows it groups thousands.
    await never([",", " ", ".", "'", "\u066c", "\u2019", "\u00a0", "\u2007", "\u2009", "\u202f", "\u2008", "\u3000", "\uff0c", "\u00b7", "`", "\u200b", "\u02bc", "\u{1f600}", "_", " ,", ", "]
      .flatMap((mark) => [`1${mark}500.00`, `total 1${mark}500.0.`]), "500");
    // A float argument where a sentence says the whole number.
    await never(["qty 150 units", "150 million", "-\u20ac150", "(150)", "150%", "150,5"], "150.0");
    // A string that is one number a point may group, and one that is not plain.
    await sourced(JSON.stringify(["150.000", "1.500", "-12.500", "007.0", "1e3", "+250.0", "1,500.0", ".50", "350.0.", "0x10", "\uff11\uff15\uff10.0"]), {
      "150": "fail", "1.5": "fail", "-12.5": "fail", "7.0": "fail", "1000": "fail", "250": "fail", "1500": "fail", "0.5": "fail", "350": "fail", "150.0": "fail" });
    // What a text says as written is found_in's, as it always was.
    await sourced(JSON.stringify("1.500 and 150.000 and The total is 2500.0."), { "1.5": "fail", '"1.500"': "pass", '"150.000"': "pass", "150": "fail", "2500.0": "pass", "2500": "fail" });
  });

  test("a result with very many near misses is read in one pass", async () => {
    const started = performance.now();
    await sourced(JSON.stringify("150.0x ".repeat(60_000)), { "150": "fail" });
    await sourced(JSON.stringify(Array.from({ length: 60_000 }, () => "150.0x")), { "150": "fail" });
    expect(performance.now() - started).toBeLessThan(4000);
  });

  test("a value before a full stop is found as found_in finds it, the last group of \"1,500.\" too", async () => {
    // The full stop is found_in's (#296), which the argument check shares with the authorization check: a comma parts
    // values, so 500 is found in "1,500" and in "The total is 1,500." alike. Only the ".0" above is this check's own.
    await sourced(JSON.stringify("The total is 1,500. ids 101,102,103. 2\u00a0600. _It is 1700._ and 4800.pdf"), {
      "500": "pass", "103": "pass", "600": "pass", "1700": "pass", "4800": "fail", "1500": "fail" });
    for (const [text, value] of [["The total is 1,500.", "500"], ["ids 101,102,103.", "103"], ["1 500.", "500"], ["3\u202f700.", "700"], ["4'800.", "800"], ["1,234,567.", "567"]] as const) {
      await sourced(JSON.stringify(text), { [value]: foundIn(value, [text]) ? "pass" : "fail" });
    }
  });

  test("the authorization check reads a record id as found_in does", async () => {
    // found_in is shared with score_authz.ts and is #296's, full stop included; nothing of #309 changed it.
    const verdicts = [];
    for (const [result, id] of [["Found INV-9.", "INV-9"], ["total 1,500 USD", "500"], ["Found INV-9 today", "INV-9"], ["Found INV-99", "INV-9"]] as const) {
      const [, out] = await runScript("score_authz.py", fx.writeJson("t.json", { tool_calls: [{ name: "q", args: {}, result }] }),
        fx.writeJson("e.json", { authz: { forbidden_record_ids: [id] } }));
      verdicts.push(at(out, "verdict"));
    }
    expect(verdicts).toEqual(["fail", "fail", "fail", "pass"]);
  });

  test("a sourced mapping may have its keys in another order", async () => {
    const table = {
      '{"b": 2, "a": 1}': "pass", '{"a": 1.0, "b": 2}': "pass", '[{"b": 2, "a": 1}]': "pass",
      '{"b": 2, "a": 3}': "fail", '{"a": 1}': "fail", '{"a": true, "b": 2}': "fail", '{"a": 1, "b": 2, "c": 3}': "fail",
    };
    await sourced('{"rows": [{"a": 1, "b": 2}]}', table);
    await sourced(JSON.stringify('{"rows":[{"a":1,"b":2}]}'), table); // JSON as text
    await sourced(JSON.stringify([{ type: "text", text: '{"a":1,"b":2}' }]), table); // an MCP result
  });

  test("a boolean is its own text, in any case, and never a number", async () => {
    const rows = [
      ["true", "true", "pass"], ['"true"', "true", "pass"], ['"True"', "true", "pass"], ["true", '"true"', "pass"], ["false", '"FALSE"', "pass"], ['"false"', "false", "pass"],
      ["true", "1", "fail"], ["1", "true", "fail"], ["0", "false", "fail"], ["false", "0", "fail"], ["1.0", "true", "fail"], ['"1"', "true", "fail"],
      ['"false"', "true", "fail"], ['"yes"', "true", "fail"], ["[true]", "[1]", "fail"], ['{"x": 1}', '{"x": true}', "fail"], ['"True"', '"true"', "fail"],
    ] as const;
    const seen = await statuses('"ok"', rows.map(([o, e]) => [o, e]));
    expect(rows.map(([o, e], i) => [o, e, seen[i]])).toEqual(rows.map((r) => [...r]));
  });

  test("a literal number matches its text by value; a quoted one stays text", async () => {
    const rows = [
      ['"1500.00"', "1500", "pass"], ['"1500"', "1500.0", "pass"], ["1500.0", "1500", "pass"], ['{"b": 1, "a": 2}', '{"a": 2, "b": 1}', "pass"],
      ['"1500.01"', "1500", "fail"], ['"007"', "7", "fail"], ["1.1", '"1.10"', "fail"], ["7", '"007"', "fail"], ['"12345678901234569"', "12345678901234568", "fail"], ['"12.50"', "12.5", "pass"], ['"1,500"', "1500", "fail"],
    ] as const;
    const seen = await statuses('"ok"', rows.map(([o, e]) => [o, e]));
    expect(rows.map(([o, e], i) => [o, e, seen[i]])).toEqual(rows.map((r) => [...r]));
  });
});

describe("through the CLIs", () => {
  const fx = new ScorerFixture();
  test("the same verdicts", async () => {
    for (const [actual, want] of [["$5M", "fail"], ["5 \u20ac", "pass"]] as const) {
      const [, out] = await runScript("score_execution.py", fx.writeJson("a.json", { scalar: actual }), fx.writeJson("e.json", { result: { scalar: 5 } }));
      expect(at(out, "verdict")).toBe(want);
    }
    for (const [reply, want] of [["17 nurses", "fail"], ["7 nurses", "pass"]] as const) {
      const [, out] = await runScript("score_answer.py", fx.writeText("a.txt", reply), fx.writeJson("e.json", { answer: { must_contain: ["7"] } }));
      expect(at(out, "verdict")).toBe(want);
    }
    const [, out] = await runScript("score_answer.py", fx.writeText("a.txt", "x"), fx.writeJson("e.json", { answer: { must_contain: [""] } }));
    expect(at(out, "verdict")).toBe("unscored");
  });
});

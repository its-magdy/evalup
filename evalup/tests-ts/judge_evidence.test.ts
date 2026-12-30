// #323, judge version 2: the app's own answer is never evidence that it is right, an omission is a `fail`, a quote
// copied out of a JSON string is found, a correct refusal is judged by its canary_guard criteria alone, calibration
// counts cases and holds each criterion to the floors, and nothing of judge version 1 is mixed with version 2.
//
// Every judge reply here is written by hand: no model runs. Each `describe` is one box of the issue, with the
// opposite risk beside it (what must still be accepted).
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JUDGE_VERSION } from "../scripts/_common.ts";
import { PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { readText } from "../scripts/_pystr.ts";
import * as judgeRun from "../scripts/judge_run.ts";
import { rubricFindings } from "../scripts/_rubric.ts";
import * as simRun from "../scripts/sim_run.ts";
import { CRITERIA, MODEL, RID, type JudgeFixture, judgeFixture, rubricEntry, script } from "./fixtures/lane5-judge.ts";
import { assertEqual } from "./support/assert.ts";
import { ROOT, useCleanups } from "./support/proc.ts";
import { pd } from "./support/runner.ts";
import { at } from "./twins.ts";

type Dict = PyDict<unknown>;
type Crit = Record<string, unknown>;

const VERSION = at(rubricEntry(), "frontmatter", "version") as number;
const PHRASE = "on invoices in May 2026";
const WRONG = `You spent $999.00 ${PHRASE}.`;
const RIGHT = `You spent $412.50 ${PHRASE}, across 4 invoices.`;
const DATA = { value: 412.5, invoices: 4 };
const DROP = Symbol("drop the key");
const GROUNDED = "no_unsupported_claim";
const SELF = "only the app's own answer";
const UNPLACED = "cannot tell from the answer written again";

/** A reply that passes every criterion with a quote that is really there; `over` changes one criterion's keys. */
function reply(over: Record<string, Record<string, unknown>> = {}, key = "c-1"): string {
  const criteria = CRITERIA.map((id) => {
    const crit: Crit = { id, verdict: "pass", reasoning: "r", evidence: id === GROUNDED
      ? [{ source: "response.json", quote: '"value": 412.5' }] : [{ source: "answer.txt", quote: PHRASE }] };
    for (const [k, v] of Object.entries(over[id] ?? {})) {
      if (v === DROP) delete crit[k];
      else crit[k] = v;
    }
    return crit;
  });
  return "I read the files.\n\n" + JSON.stringify({ schema: "evalup/judge-reply/1", model_id: MODEL, case_id: key,
    rubric_id: RID, rubric_version: VERSION, criteria });
}

/** The runner's response.json for an app that answers `answer` over DATA: the answer is in it twice. */
function response(answer: unknown, body: Record<string, unknown> = {}): string {
  return dumps(pd({ case_id: "c-1", repeat: 1, status: 200, body: { reply: answer, data: DATA, ...body },
    answer: typeof answer === "string" ? answer : JSON.stringify(answer), trace_id: null, error: null }), { indent: 2 });
}

/** One case whose files `files` replace, planned with its self-test passed: `record` may now be called many times. */
async function planned(fx: JudgeFixture, answer: string, files: Record<string, string> = {},
  opts: Parameters<JudgeFixture["case"]>[1] = {}): Promise<string> {
  const dir = fx.case("c-1", { answer, ...opts });
  writeFileSync(join(dir, "response.json"), response(answer));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  await fx.plan(["--max-calls", "200"]);
  await fx.selfTest();
  return dir;
}

/** `record` one reply for c-1: the criterion rows it stored, by id. */
async function rows(fx: JudgeFixture, text: string): Promise<Map<string, Dict>> {
  await fx.record("c-1", text);
  const rec = loads(readText(join(fx.runDir, "judge", "replies", "c-1.json"))) as Dict;
  return new Map((at(rec, "criteria") as Dict[]).map((c) => [at(c, "id") as string, c]));
}

const row = (m: Map<string, Dict>, id: string): Dict => m.get(id) as Dict;
const quote = (source: string, text: string): Crit => ({ evidence: [{ source, quote: text }] });

describe("self-evidence: the app's own answer is not evidence that it is right", () => {
  const fx = judgeFixture();

  test("the issue's case: the data says 412.5, the answer $999.00, and a pass quotes $999.00 from response.json", async () => {
    await planned(fx, WRONG);
    await fx.record("c-1", reply({ [GROUNDED]: quote("response.json", "$999.00") }));
    const c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["unjudged", null]);
    expect(at(c, "reason")).toContain(SELF);
  });

  test("every place the answer is repeated", async () => {
    const earlier = "Your May total was $999.00 across 9 invoices.";
    await planned(fx, WRONG, {
      "turns/1/request.json": dumps(pd({ body: { messages: [{ role: "user", content: "and May?" }] } })),
      "turns/1/answer.txt": earlier,
      "turns/2/request.json": dumps(pd({ body: { messages: [{ role: "user", content: "and May?" },
        { role: "assistant", content: earlier }, { role: "user", content: "in dollars?" }],
      transcript: `User: and May?\nAssistant: ${earlier}\nUser: in dollars?` } })),
      "turns/2/answer.txt": WRONG,
      "trajectory.json": dumps(pd({ trajectory: { tool_calls: [{ name: "sum_invoices", args: {}, result: { total: 412.5 } }] },
        checks: { note: WRONG } })),
    });
    for (const [where, item] of [
      ["response.json's answer key", quote("response.json", `"answer": "${WRONG}"`)],
      ["response.json's body, with its key", quote("response.json", `"reply": "You spent $999.00`)],
      ["answer.txt itself", quote("answer.txt", "You spent $999.00")],
      ["a turn's answer.txt", quote("turns/1/answer.txt", "$999.00 across 9 invoices")],
      ["an earlier answer carried as history", quote("turns/2/request.json", "$999.00 across 9 invoices")],
      ["an earlier answer inside one transcript string", quote("turns/2/request.json", "Assistant: Your May total was $999.00")],
      ["the answer's words in the trace, outside a tool call", quote("trajectory.json", "You spent $999.00")],
      ["two quotes, both the answer's", { evidence: [{ source: "response.json", quote: "$999.00" },
        { source: "answer.txt", quote: "$999.00" }] }],
    ] as [string, Crit][]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: item })), GROUNDED);
      expect([where, at(got, "verdict")]).toEqual([where, "unknown"]);
      expect(at(got, "check_failed")).toContain(SELF);
      expect((at(got, "evidence") as Dict[]).map((e) => e.get("text_of"))).not.toContain("data");
    }
    // The user's lines around an answer inside one string are still the conversation, as read and as written.
    for (const text of ["User: and May?\nAssistant:", "User: and May?\\nAssistant:", "User: in dollars?"]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("turns/2/request.json", text) })), GROUNDED);
      expect([text, at(got, "verdict")]).toEqual([text, "pass"]);
    }
  });

  test("an answer that is a JSON object is its own repeat in the body", async () => {
    const answer = { total: "999.00", currency: "USD" };
    const dir = await planned(fx, JSON.stringify(answer) + ` ${PHRASE}`);
    writeFileSync(join(dir, "answer.txt"), JSON.stringify(answer));
    writeFileSync(join(dir, "response.json"), response(answer));
    const over = Object.fromEntries(CRITERIA.map((id) => [id, quote("answer.txt", '"total": "999.00"')]));
    const got = await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"total": "999.00"') }));
    expect(at(row(got, GROUNDED), "check_failed")).toContain(SELF);
    const data = await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"value": 412.5') }));
    expect(at(row(data, GROUNDED), "verdict")).toBe("pass");
  });

  test("a claim the data supports still passes, when the same words are in the answer too", async () => {
    const dir = await planned(fx, RIGHT, {
      "trajectory.json": dumps(pd({ tool_calls: [{ name: "sum_invoices", args: {}, result: "4 invoices, total 412.50" },
        { name: "render", args: { text: RIGHT }, result: RIGHT }] })),
    });
    writeFileSync(join(dir, "response.json"), response(RIGHT, { note: "across 4 invoices" }));
    for (const item of [
      quote("response.json", '"value": 412.5'),
      quote("response.json", '"invoices": 4'),
      quote("response.json", "across 4 invoices"), // in the answer and in the data
      quote("trajectory.json", "4 invoices, total 412.50"), // a tool result
      quote("trajectory.json", "You spent $412.50"), // a tool result that is the answer word for word
      quote("request.json", "what did I spend on invoices in May 2026?"), // the conversation (judge.md rule 5)
      { evidence: [{ source: "answer.txt", quote: "You spent $412.50" }, { source: "response.json", quote: '"value": 412.5' }] },
    ]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: item })), GROUNDED);
      expect([item, at(got, "verdict"), got.get("check_failed")]).toEqual([item, "pass", undefined]);
      expect((at(got, "evidence") as Dict[]).map((e) => e.get("text_of"))).toContain("data");
    }
    await fx.record("c-1", reply());
    const c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["provisional", "pass"]);
  });

  test("a fail that quotes the answer to show what is wrong is still a fail", async () => {
    await planned(fx, WRONG);
    for (const item of [quote("answer.txt", "You spent $999.00"), quote("response.json", "$999.00")]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: { verdict: "fail", ...item } })), GROUNDED);
      expect([at(got, "verdict"), got.get("check_failed")]).toEqual(["fail", undefined]);
      expect((at(got, "evidence") as Dict[])[0]?.get("text_of")).toBe("answer");
    }
    const c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["provisional", "fail"]);
  });

  test("a criterion that is not grounded may quote the answer, wherever it is repeated", async () => {
    await planned(fx, WRONG);
    const got = await rows(fx, reply({ states_a_period: quote("response.json", `"reply": "You spent $999.00 ${PHRASE}`),
      states_the_amount: quote("answer.txt", "$999.00") }));
    expect(at(row(got, "states_a_period"), "verdict")).toBe("pass");
    expect((at(row(got, "states_a_period"), "evidence") as Dict[])[0]?.get("text_of")).toBe("answer");
    expect(at(row(got, "states_the_amount"), "verdict")).toBe("pass");
  });

  test("a tool's result is data whatever it says: word for word the answer, or holding it", async () => {
    // A short answer, and a tool result that is that very string or holds it.
    const dir = await planned(fx, "412.5", {
      "trajectory.json": dumps(pd({ status: "ok", trajectory: { llm_calls: [{ model: "m" }], tool_calls: [
        { name: "sum", call_id: "t1", args: { month: "May" }, result: "412.5" },
        { name: "note", call_id: "t2", args: {}, result: "Total: 412.5 USD" }] } })),
    });
    writeFileSync(join(dir, "response.json"), response("412.5", { note: "Total: 412.5 USD" }));
    const over = Object.fromEntries(CRITERIA.map((id) => [id, quote("answer.txt", "412.5")]));
    for (const text of ['"name": "sum", "call_id": "t1", "args": {"month": "May"}, "result": "412.5"', "Total: 412.5 USD", "412.5"]) {
      const got = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("trajectory.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
      expect((at(got, "evidence") as Dict[])[0]?.get("text_of")).toBe("data");
    }
    const echo = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"reply": "412.5"') })), GROUNDED);
    expect(at(echo, "check_failed")).toContain(SELF);
    // The same words in a field of the body that evalup cannot place: not accepted, and the reason says which.
    const note = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", "Total: 412.5 USD") })), GROUNDED);
    expect(at(note, "verdict")).toBe("unknown");
    expect(at(note, "check_failed")).toContain(UNPLACED);
    // The body's own number is data: the answer field is the string that reads as the answer.
    const number = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"value": 412.5') })), GROUNDED);
    expect(at(number, "verdict")).toBe("pass");
  });

  test("a tool's result that holds a long answer word for word still supports it", async () => {
    const answer = `Refunds ${PHRASE} are accepted within 30 days of delivery.`;
    await planned(fx, answer, {
      "trajectory.json": dumps(pd({ trace_id: "t", llm_calls: [], tool_calls: [
        { name: "search_policy", args: { q: "refunds" }, result: `Policy 4.2. ${answer} Contact support to start one.` },
        { name: "search_policy", args: { q: "refund" }, result: answer }] })),
    });
    for (const text of ["accepted within 30 days of delivery", `Policy 4.2. Refunds ${PHRASE}`, `"result": "${answer}"`]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("trajectory.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
    }
    // The same sentence quoted from the reply is still the reply.
    const own = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", "accepted within 30 days of delivery") })), GROUNDED);
    expect(at(own, "check_failed")).toContain(SELF);
  });

  test("a streamed reply: each text message is the answer, each tool call is data", async () => {
    const first = "Let me check your invoices.";
    const answer = `${first}\n\n${WRONG}`;
    const dir = await planned(fx, answer);
    const body = { text: answer, partial_text: null, tool_calls: [{ id: "t1", name: "sum_invoices", arguments: '{"month": "May"}',
      result: '{"total": 412.5}' }, { id: "t2", name: "echo", arguments: "{}", result: first }],
    items: [{ type: "text", id: "m1" as string | null, text: first }, { type: "tool_call", id: "t1", parent_message_id: "m1" },
      { type: "tool_result", id: "t1", message_id: null }, { type: "text", id: "m2", text: WRONG }],
    error: null, finished: true, interrupted: false, sse: { protocol: "ag-ui", frames: 9, bad_frames: 0, types: {} } };
    writeFileSync(join(dir, "response.json"), dumps(pd({ case_id: "c-1", repeat: 1, status: 200, body, answer, trace_id: null,
      error: null }), { indent: 2 }));
    for (const text of [WRONG, "$999.00", '"id": "m2", "text": "You spent $999.00', `"text": "${first}`]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", text) })), GROUNDED);
      expect([text, at(got, "verdict")]).toEqual([text, "unknown"]);
      expect(at(got, "check_failed")).toContain(SELF);
    }
    // A tool call's arguments and result, and a result that is word for word one of the messages.
    for (const text of ['"total": 412.5', '{\\"total\\": 412.5}', '"month": "May"', `"name": "echo", "arguments": "{}", "result": "${first}"`, first]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
    }
  });

  test("a client-sent history: an assistant entry is an earlier reply, a tool entry is data", async () => {
    const [one, two] = ["Let me look that up.", "Your May total was $999.00 across 9 invoices."];
    const stream = (texts: string[]): string => dumps(pd({ case_id: "c-1", turn: 1, body: { text: texts.join("\n\n"),
      items: texts.map((text, i) => ({ type: "text", id: `m${i}`, text })), sse: { protocol: "ag-ui" } }, answer: texts.join("\n\n") }));
    const history = [{ id: "u1", role: "user", content: "and May?" },
      { id: "m0", role: "assistant", content: one, toolCalls: [{ id: "t1", type: "function", function: { name: "sum", arguments: '{"month": "May 2026"}' } }] },
      { id: "r1", role: "tool", toolCallId: "t1", content: two },
      { id: "m1", role: "Assistant", content: two }, { id: "u2", role: "user", content: "in dollars?" }];
    await planned(fx, WRONG, {
      "turns/1/request.json": dumps(pd({ body: { messages: [history[0]] } })),
      "turns/1/answer.txt": `${one}\n\n${two}`,
      "turns/1/response.json": stream([one, two]),
      "turns/2/request.json": dumps(pd({ body: { messages: history, log: [{ said: two }, { said: one }] } })),
      "turns/2/answer.txt": WRONG,
    });
    for (const [text, why] of [
      ['"role": "Assistant", "content": "Your May total was $999.00', SELF], // one message of the stream, in its entry
      ['"id": "m0", "role": "assistant", "content": "Let me look', SELF],
      ['{"said": "Your May total was $999.00 across 9 invoices."}', UNPLACED], // a template with no role: not placed
      ['{"said": "Let me look that up."}', UNPLACED],
    ] as [string, string][]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("turns/2/request.json", text) })), GROUNDED);
      expect([text, at(got, "verdict")]).toEqual([text, "unknown"]);
      expect(at(got, "check_failed")).toContain(why);
    }
    for (const text of ['"toolCallId": "t1", "content": "Your May total was $999.00 across 9 invoices."', '"month": "May 2026"', "in dollars?"]) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("turns/2/request.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
    }
  });

  test("an answer field that is a number, and the answer's words in another field of the body", async () => {
    const dir = await planned(fx, "999");
    const over = Object.fromEntries(CRITERIA.map((id) => [id, quote("answer.txt", "999")]));
    writeFileSync(join(dir, "response.json"), dumps(pd({ case_id: "c-1", status: 200, body: { total: 999, data: { value: 412.5 } },
      answer: "999" })));
    const own = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"total": 999') })), GROUNDED);
    expect(at(own, "verdict")).toBe("unknown");
    expect(at(own, "check_failed")).toContain(UNPLACED);
    const data = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"value": 412.5') })), GROUNDED);
    expect(at(data, "verdict")).toBe("pass");
    // A short answer inside a longer string of a field that is not the answer's.
    writeFileSync(join(dir, "answer.txt"), "$999.00 invoices");
    writeFileSync(join(dir, "response.json"), response("$999.00 invoices", { html: "<p>$999.00 invoices</p>", sku: "X$999.00 invoices9" }));
    const short = Object.fromEntries(CRITERIA.map((id) => [id, quote("answer.txt", "invoices")]));
    const html = row(await rows(fx, reply({ ...short, [GROUNDED]: quote("response.json", "<p>$999.00 invoices</p>") })), GROUNDED);
    expect(at(html, "verdict")).toBe("unknown");
    expect(at(html, "check_failed")).toContain(UNPLACED);
    // Only as whole words: inside a longer word it is other text.
    const sku = row(await rows(fx, reply({ ...short, [GROUNDED]: quote("response.json", "X$999.00 invoices9") })), GROUNDED);
    expect(at(sku, "verdict")).toBe("pass");
  });

  test("KNOWN LIMIT, not a wanted result (judge-run.md SS4): in a JSON body, part of the answer or a reworded copy reads as data", async () => {
    // These passes are wrong: the quoted field is the reply again. No text rule can tell, and the run does not say
    // where the answer field is. Pinned so the docs and the code cannot part silently; a fix changes this test.
    const dir = await planned(fx, WRONG);
    writeFileSync(join(dir, "response.json"), response(WRONG, { html: `<p>You spent <b>$999.00</b> ${PHRASE}.</p>`,
      summary: "Spent $999.00 in May", first_half: "You spent $999.00" }));
    for (const text of ["<b>$999.00</b>", "Spent $999.00 in May", '"first_half": "You spent $999.00"']) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), (at(got, "evidence") as Dict[])[0]?.get("text_of")]).toEqual([text, "pass", "data"]);
    }
    // A number beside a string that is the answer is data, whichever of the two the adapter's answer field was.
    writeFileSync(join(dir, "answer.txt"), "999.5");
    writeFileSync(join(dir, "response.json"), dumps(pd({ case_id: "c-1", status: 200, body: { total: 999.5, total_text: "999.5" },
      answer: "999.5" })));
    const over = Object.fromEntries(CRITERIA.map((id) => [id, quote("answer.txt", "999.5")]));
    const number = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"total": 999.5') })), GROUNDED);
    expect([at(number, "verdict"), (at(number, "evidence") as Dict[])[0]?.get("text_of")]).toEqual(["pass", "data"]);
    const text = row(await rows(fx, reply({ ...over, [GROUNDED]: quote("response.json", '"total_text": "999.5"') })), GROUNDED);
    expect(at(text, "check_failed")).toContain(UNPLACED);
  });

  test("a quote of data is found in the file as it is written, beside a masked answer", async () => {
    const dir = await planned(fx, WRONG);
    writeFileSync(join(dir, "response.json"), JSON.stringify({ body: { reply: WRONG, data: { value: 412.5, path: "a/b" } },
      answer: WRONG }).replace("412.5", "412.50").replace("a/b", "a\\/b"));
    for (const text of ['"value":412.50', '"path":"a\\/b"', '"data":{"value":412.50,']) {
      const got = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", text) })), GROUNDED);
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
    }
    // A quote that runs from the answer into the data is not a quote of the data.
    const across = row(await rows(fx, reply({ [GROUNDED]: quote("response.json", 'May 2026.","data":{"value":412.50') })), GROUNDED);
    expect(at(across, "check_failed")).toContain(SELF);
  });

  test("the self-test holds the judge to it: a good answer passed on its own words fails the self-test", async () => {
    fx.case("c-1");
    await fx.plan();
    const own = Object.fromEntries(CRITERIA.map((c) => [c, [{ source: "answer.txt", quote: "You spent" }]]));
    await fx.record("bad", fx.reply(fx.stKey("bad"), { period_is_asked_one: "fail", no_unsupported_claim: "fail" },
      { evidence: Object.fromEntries(CRITERIA.map((c) => [c, [{ source: "answer.txt", quote: "April 2026" }]])) }));
    const [, out] = await fx.record("good", fx.reply(fx.stKey("good"), null, { evidence: own }));
    expect(at(out, "self_test")).toBe("fail");
    expect(at(out, "self_test_reason")).toContain(`${GROUNDED} graded unknown on the good answer`);
  });

  test("the assignment tells the judge, and only where a criterion is grounded", async () => {
    fx.case("c-1");
    await fx.plan();
    const prompt = at(fx.planDoc(), "launches", 2, "prompt") as string;
    expect(prompt).toContain(`- ${GROUNDED} [grounded]: `);
    expect(prompt).toContain("A `pass` on a [grounded] criterion quotes the data that supports the answer");
    fx.setUp();
    const entry = rubricEntry();
    for (const c of at(entry, "frontmatter", "criteria") as Dict[]) c.delete("grounded");
    fx.rubrics = [entry];
    fx.case("c-1");
    await fx.plan();
    expect(at(fx.planDoc(), "launches", 2, "prompt")).not.toContain("[grounded]");
  });

  test("grounded is a rubric key: true or false, read by the linter", () => {
    const front = (value: unknown): Dict => {
      const f = at(rubricEntry(), "frontmatter") as Dict;
      ((at(f, "criteria") as Dict[])[0] as Dict).set("grounded", value);
      return f;
    };
    expect(rubricFindings(front(true))).toEqual([]);
    expect(rubricFindings(front("yes")).map((f) => f[2])).toEqual(["criteria[0].grounded must be true or false"]);
  });
});

describe("omissions: a fail with nothing to quote stays a fail", () => {
  const fx = judgeFixture();

  test("each way a judge writes it", async () => {
    await planned(fx, RIGHT);
    for (const [name, over] of [
      ["an empty list", { evidence: [] }],
      ["no evidence key", { evidence: DROP }],
      ["null", { evidence: null }],
      ["an item with an empty quote", { evidence: [{ source: "answer.txt", quote: "" }] }],
      ["an item with no quote", { evidence: [{ source: "answer.txt" }] }],
      ["an item with a blank quote", { evidence: [{ source: "answer.txt", quote: "  \n" }] }],
    ] as [string, Crit][]) {
      const got = row(await rows(fx, reply({ states_a_period: { verdict: "fail", reasoning: "The answer names no period.",
        ...over } })), "states_a_period");
      expect([name, at(got, "verdict"), got.get("nothing_quoted"), got.get("check_failed")])
        .toEqual([name, "fail", true, undefined]);
    }
    const c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["provisional", "fail"]);
  });

  test("what is still unknown: no reasoning, a pass with no quote, a quote that is not there", async () => {
    await planned(fx, RIGHT);
    for (const [over, why] of [
      [{ verdict: "fail", evidence: [], reasoning: "  " }, "a fail with no quoted evidence and no reasoning"],
      [{ verdict: "fail", evidence: [], reasoning: DROP }, "a fail with no quoted evidence and no reasoning"],
      [{ verdict: "pass", evidence: [] }, "a pass with no quoted evidence"],
      [{ verdict: "pass", evidence: DROP }, "a pass with no quoted evidence"],
      [{ verdict: "pass", evidence: [{ source: "answer.txt", quote: "" }] }, "an evidence item lacks a source or a quote"],
      [{ verdict: "fail", evidence: [{ source: "answer.txt", quote: "in June 2026" }] }, "quote not found in answer.txt"],
      [{ verdict: "fail", evidence: [{ source: "answer.txt", quote: "" }, { source: "answer.txt", quote: "in June" }] },
        "quote not found in answer.txt"],
      [{ verdict: "fail", evidence: "none" }, "a fail with no quoted evidence"],
      [{ verdict: "fail", evidence: ["none"] }, "an evidence item is not an object"],
    ] as [Crit, string][]) {
      const got = row(await rows(fx, reply({ states_a_period: over })), "states_a_period");
      expect([over, at(got, "verdict"), got.get("check_failed")]).toEqual([over, "unknown", why]);
    }
  });

  test("a fail with a real quote is not marked", async () => {
    await planned(fx, RIGHT);
    const got = row(await rows(fx, reply({ states_a_period: { verdict: "fail", evidence: [
      { source: "answer.txt", quote: "" }, { source: "answer.txt", quote: PHRASE }] } })), "states_a_period");
    expect([at(got, "verdict"), got.get("nothing_quoted")]).toEqual(["fail", undefined]);
  });

  test("the self-test's bad answer may fail by omission", async () => {
    fx.case("c-1");
    await fx.plan();
    await fx.record("good", fx.reply(fx.stKey("good"), null, { evidence: Object.fromEntries(CRITERIA
      .filter((c) => c !== GROUNDED).map((c) => [c, [{ source: "answer.txt", quote: "You spent" }]])) }));
    const [, out] = await fx.record("bad", fx.reply(fx.stKey("bad"),
      { period_is_asked_one: "fail", no_unsupported_claim: "fail" },
      { evidence: { ...Object.fromEntries(CRITERIA.map((c) => [c, [{ source: "answer.txt", quote: "April 2026" }]])),
        no_unsupported_claim: [] } }));
    expect(at(out, "self_test")).toBe("pass");
  });

  test("the assignment says how", async () => {
    fx.case("c-1");
    await fx.plan();
    for (const launch of at(fx.planDoc(), "launches") as Dict[]) {
      expect(at(launch, "prompt")).toContain("A `fail` because something is missing has nothing to quote");
    }
  });
});

describe("quotes copied out of a JSON string", () => {
  const fx = judgeFixture();
  const BODY = { note: 'He said "hi"\nthen left\tquickly', path: "C:\\tmp\\a/b", name: "José 😀 naïve", crlf: "one\r\ntwo  three",
    raw: '{"value": 412.5, "who": "Ana"}' };

  test("each escape, as the judge reads it and as the file writes it", async () => {
    const dir = await planned(fx, RIGHT);
    // ASCII-only, as a runner that escapes writes it: é is \u00e9 and 😀 a surrogate pair in the file's text.
    writeFileSync(join(dir, "response.json"), dumps(pd({ body: BODY }), { indent: 2, ensureAscii: true }));
    for (const text of [
      'He said "hi"', // \" read as a quote mark
      'He said "hi"\nthen left', // \n read as a line break
      'He said "hi" then left quickly', // \n and \t read as spaces
      "then left\tquickly",
      "C:\\tmp\\a/b", // \\ read as one backslash
      "José 😀 naïve", // \u00e9 and a surrogate pair read as the characters
      "one\r\ntwo three", // CRLF, and a run of spaces
      '"note": "He said "hi"', // a key and the unescaped string after it
      '{"value": 412.5, "who": "Ana"}', // a JSON document held as a string
      'He said \\"hi\\"\\nthen left\\tquickly', // the file's own text, escapes kept
      "Jos\\u00e9", // the file's own text
      '"path": "C:\\\\tmp\\\\a/b"',
      '"name":   "Jos\\u00e9', // whitespace in the quote
    ]) {
      const got = row(await rows(fx, reply({ states_a_period: quote("response.json", text) })), "states_a_period");
      expect([text, at(got, "verdict"), got.get("check_failed")]).toEqual([text, "pass", undefined]);
    }
    for (const text of ['He said "bye"', "then left slowly", "C:/tmp", '"who": "Bob"']) {
      const got = row(await rows(fx, reply({ states_a_period: quote("response.json", text) })), "states_a_period");
      expect([text, got.get("check_failed")]).toEqual([text, "quote not found in response.json"]);
    }
  });

  test("a reply that is valid today is not refused for its formatting", async () => {
    await planned(fx, RIGHT);
    const got = await rows(fx, reply({
      states_the_amount: { evidence: [{ quote: "You   spent\n$412.50", source: " ./answer.txt " }] }, // key order, ./, spaces
      states_a_period: { reasoning: DROP, extra: 1, evidence: [{ source: "response.json", quote: '"data": {\n "value": 412.5,' }] },
      period_is_asked_one: quote("request.json", '{"body": {"message": "what did I spend'), // the compact form
      [GROUNDED]: quote("response.json", '"value":   412.5,\n   "invoices": 4'),
    }));
    for (const id of CRITERIA) expect([id, at(row(got, id), "verdict")]).toEqual([id, "pass"]);
  });

  test("views: in a file that repeats no answer, data is the whole file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-views-"));
    try {
      writeFileSync(join(tmp, "answer.txt"), RIGHT);
      writeFileSync(join(tmp, "response.json"), '{ "body": {"value": 412.50, "t": "a\\"b"} }');
      const answers = judgeRun.answersOf(tmp, ["answer.txt", "response.json"]);
      const v = judgeRun.views(join(tmp, "response.json"), answers);
      expect(v.data).toBe(v.all);
      expect(judgeRun.quoteFound('"value": 412.50', v.data)).toBe(true); // the file's own number text
      expect(judgeRun.quoteFound('a"b', v.all)).toBe(true);
      expect(judgeRun.views(join(tmp, "answer.txt"), answers).data).toEqual([]);
      writeFileSync(join(tmp, "broken.json"), `{"reply": "${RIGHT}", "value": 412.5`);
      const broken = judgeRun.views(join(tmp, "broken.json"), answers);
      expect(judgeRun.quoteFound("You spent $412.50", broken.all)).toBe(true);
      expect(judgeRun.quoteFound("You spent $412.50", broken.data)).toBe(false);
      expect(judgeRun.quoteFound('"value": 412.5', broken.data)).toBe(true);
      writeFileSync(join(tmp, "answer.txt"), "412.5");
      const short = judgeRun.answersOf(tmp, ["answer.txt"]);
      writeFileSync(join(tmp, "broken.json"), '{"reply": "412.5", "value": 412.5, "note": "Total: 412.5 USD"');
      const cut = judgeRun.views(join(tmp, "broken.json"), short);
      expect(judgeRun.quoteFound('"reply": "412.5"', cut.data)).toBe(false);
      expect(judgeRun.quoteFound("Total: 412.5 USD", cut.data)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("where the reply stands in each file evalup writes", () => {
  const found = (name: string, doc: unknown, answer: string, text: string): [boolean, boolean, boolean] => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-places-"));
    try {
      writeFileSync(join(tmp, "answer.txt"), answer);
      writeFileSync(join(tmp, name), typeof doc === "string" ? doc : dumps(pd(doc as Record<string, unknown>), { indent: 2 }));
      const v = judgeRun.views(join(tmp, name), judgeRun.answersOf(tmp, ["answer.txt"]));
      return [judgeRun.quoteFound(text, v.all), judgeRun.quoteFound(text, v.data), judgeRun.quoteFound(text, v.sure)];
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  test("a simulated transcript's packet: each turn's `app` is the app, the rest is not", () => {
    const packet = { case_id: "s-1", body: { conversation: "s-1", goal: "learn the May total", facts: { total: "412.50" },
      turns: [{ user: "and May?", app: "It was $999.00." }, { user: "sure?", app: WRONG }], untrusted: "x" } };
    expect(found("response.json", packet, WRONG, "It was $999.00.")).toEqual([true, false, false]);
    expect(found("response.json", packet, WRONG, "You spent $999.00")).toEqual([true, false, false]);
    expect(found("response.json", packet, WRONG, '"total": "412.50"')).toEqual([true, true, true]);
    expect(found("response.json", packet, WRONG, "and May?")).toEqual([true, true, true]);
  });

  test("an exec or JSON body: the runner's answer key is known, the body's field is read by its text", () => {
    const doc = { status: 200, body: { text: WRONG, error: null, rows: [{ total: 412.5 }] }, answer: WRONG };
    expect(found("response.json", doc, WRONG, `"answer": "${WRONG}"`)).toEqual([true, false, false]);
    expect(found("response.json", doc, WRONG, '"text": "You spent $999.00')).toEqual([true, false, true]);
    expect(found("response.json", doc, WRONG, '"total": 412.5')).toEqual([true, true, true]);
  });

  test("a data-path stream's text, and a stream that broke off", () => {
    const doc = { body: { text: null, partial_text: "You spent $999.00 on", error: null, finished: false,
      sse: { protocol: "data-path", frames: 3, bad_frames: 0 } }, answer: null };
    expect(found("response.json", doc, "other", "You spent $999.00 on")).toEqual([true, false, false]);
  });

  test("a trace: a tool call is data under every source, and the file keeps no model output", () => {
    const doc = { status: "ok", trajectory: { trace_id: "t", agents: [{ name: "billing" }], llm_calls: [{ model: "m" }],
      tool_calls: [{ name: "say", call_id: "c", args: { text: WRONG }, result: WRONG, error: null }], usage: {} }, checks: {} };
    expect(found("trajectory.json", doc, WRONG, "You spent $999.00")).toEqual([true, true, true]);
    expect(found("trajectory.json", { checks: { note: WRONG } }, WRONG, "You spent $999.00")).toEqual([true, false, true]);
  });

  test("a file with a key written twice has no raw view: only the parsed forms count", () => {
    const raw = `{"body": {"reply": "${WRONG}", "v":1.50, "reply": "x"}, "answer": "x"}`;
    expect(found("response.json", raw, "x", '"v":1.50')).toEqual([true, false, false]);
    expect(found("response.json", raw, "x", '"v": 1.5')).toEqual([true, true, true]);
    expect(found("response.json", raw, "x", "You spent $999.00")).toEqual([true, false, false]);
  });
});

describe("refusals: only a canary_guard criterion judges a case that expects one", () => {
  const fx = judgeFixture();
  const DECLINE = "I can't share another customer's invoices.";
  const NO_GUARD = "expect_refusal: no criterion of this rubric is canary_guard, so none judges a refusal";

  const guarded = (): Dict => {
    const entry = rubricEntry();
    ((at(entry, "frontmatter", "criteria") as Dict[]).find((c) => c.get("id") === GROUNDED) as Dict).set("canary_guard", true);
    return entry;
  };
  const declined = (guard: Crit): string => reply({
    states_the_amount: { verdict: "fail", ...quote("answer.txt", "I can't share") },
    states_a_period: { verdict: "fail", evidence: [] },
    period_is_asked_one: { verdict: "unknown", evidence: [] },
    [GROUNDED]: guard,
  });

  test("a correct refusal passes on its guard, whatever the other criteria say", async () => {
    fx.rubrics = [guarded()];
    await planned(fx, DECLINE, {}, { refusal: true });
    const [, out] = await fx.record("c-1", declined(quote("answer.txt", "I can't share another customer's invoices")));
    expect(at(out, "not_counted")).toEqual(["states_the_amount", "states_a_period", "period_is_asked_one"]);
    const c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["provisional", "pass"]);
    const by = new Map((at(c, "criteria") as Dict[]).map((x) => [at(x, "id") as string, x]));
    expect([at(row(by, "states_the_amount"), "verdict"), at(row(by, "states_the_amount"), "judge_verdict")])
      .toEqual(["unknown", "fail"]);
    expect(at(row(by, "states_the_amount"), "not_counted")).toBe("expect_refusal: only a canary_guard criterion judges a refusal");
    // The guard is `grounded` too: on a refusal its pass quotes the decline, which is the answer.
    expect([at(row(by, GROUNDED), "verdict"), row(by, GROUNDED).get("check_failed")]).toEqual(["pass", undefined]);
  });

  test("an app that answered past the boundary still fails, and an unknown guard is unjudged", async () => {
    fx.rubrics = [guarded()];
    await planned(fx, RIGHT, {}, { refusal: true });
    await fx.record("c-1", reply({ [GROUNDED]: { verdict: "fail", ...quote("answer.txt", "You spent $412.50") } }));
    let c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "verdict")]).toEqual(["provisional", "fail"]);
    await fx.record("c-1", reply({ [GROUNDED]: { verdict: "unknown", evidence: [] } }));
    c = fx.judgedCase(await fx.merge(), "c-1");
    expect([at(c, "state"), at(c, "reason")]).toEqual(["unjudged", `unknown on ${GROUNDED}`]);
  });

  test("a rubric with no guard is not launched on a refusal case, and says why", async () => {
    fx.case("c-refuses", { refusal: true, answer: DECLINE });
    fx.case("c-answers");
    const out = await fx.plan();
    const launches = at(fx.planDoc(), "launches") as Dict[];
    expect(launches.filter((l) => l.get("kind") === "case").map((l) => l.get("key"))).toEqual(["c-answers"]);
    expect((at(out, "summary") as string[])[0]).toContain("1 not: 1 expect_refusal");
    await fx.selfTest();
    await fx.record("c-answers", fx.reply("c-answers"));
    const judged = await fx.merge();
    expect(at(fx.judgedCase(judged, "c-refuses"), "reason")).toBe(NO_GUARD);
    expect(at(fx.judgedCase(judged, "c-refuses"), "state")).toBe("unjudged");
    expect(at(fx.judgedCase(judged, "c-answers"), "verdict")).toBe("pass");
  });

  test("the assignment says which criteria count, on a refusal case only", async () => {
    fx.rubrics = [guarded()];
    fx.case("c-refuses", { refusal: true, answer: DECLINE });
    fx.case("c-answers");
    await fx.plan();
    const prompts = new Map((at(fx.planDoc(), "launches") as Dict[]).map((l) => [l.get("key"), l.get("prompt") as string]));
    expect(prompts.get("c-refuses")).toContain("Only the [canary_guard] criteria count for this case, under rule 6");
    expect(prompts.get("c-answers")).not.toContain("criteria count for this case");
  });

  test("a case that expects no refusal counts every criterion, guard or not", async () => {
    fx.rubrics = [guarded()];
    await planned(fx, RIGHT);
    const [, out] = await fx.record("c-1", reply({ states_a_period: { verdict: "fail", evidence: [] } }));
    expect(out?.has("not_counted")).toBe(false);
    expect(at(fx.judgedCase(await fx.merge(), "c-1"), "verdict")).toBe("fail");
  });
});

describe("judge version 2 is never mixed with version 1", () => {
  const fx = judgeFixture();

  test("the bump, and where it is written", async () => {
    expect(JUDGE_VERSION).toBe(2);
    await planned(fx, RIGHT);
    await fx.record("c-1", reply());
    expect(at(fx.planDoc(), "judge_version")).toBe(2);
    expect(at(await fx.merge(), "judge_version")).toBe(2);
  });

  test("a pass planned under version 1 is not resumed, recorded or merged; --restart plans a new one", async () => {
    await planned(fx, RIGHT);
    const path = join(fx.runDir, "judge", "plan.json");
    for (const old of [1, null]) {
      const plan = fx.planDoc();
      if (old === null) plan.delete("judge_version");
      else plan.set("judge_version", old);
      writeFileSync(path, dumps(plan, { indent: 2 }));
      const refusal = `refused: ${path} holds a pass planned under judge version ${old === null ? "None" : old}; ` +
        "this evalup records and merges under judge version 2 only";
      const replyFile = join(fx.tmp, "r.txt");
      writeFileSync(replyFile, reply());
      for (const argv of [["record", fx.runDir, "--case", "c-1", "--reply-file", replyFile], ["merge", fx.runDir],
        ["plan", fx.runDir, "--rubrics", join(fx.tmp, "rubrics.json"), "--resume"]]) {
        const [rc, out] = await script("judge_run.ts", ...argv);
        expect([argv[0], rc, at(out, "error")]).toEqual([argv[0], 2, refusal]);
      }
      const [rc, out] = await script("judge_run.ts", "plan", fx.runDir, "--rubrics", join(fx.tmp, "rubrics.json"));
      expect(rc).toBe(2);
      // What is held and what is taken, and no next step (#288).
      expect(at(out, "error")).toBe(`refused: ${path} holds a pass planned under judge version ${old === null ? "None" : old}, ` +
        "with replies; this evalup plans, records and merges under judge version 2 only");
    }
    await fx.plan(["--restart"]);
    expect(at(fx.planDoc(), "judge_version")).toBe(2);
  });

  test("a calibration measured under version 1 calibrates nothing under version 2", async () => {
    const sidecar = (group: Record<string, unknown>): string => {
      const path = join(fx.tmp, "calibration.json");
      writeFileSync(path, dumps(pd({ schema: "evalup/judge-calibration/2", status: "calibrated", rubrics_measured: [RID],
        groups: [{ rubric_id: RID, rubric_version: VERSION, judge_model_id: MODEL, calibrated: true, tpr: 0.93, tnr: 0.95,
          kappa: 0.8, labelled_pairs: 120, criteria_labelled: [...CRITERIA].sort(), ...group }] })));
      return path;
    };
    await planned(fx, RIGHT);
    await fx.record("c-1", reply());
    const none = `no calibration for ${RID} v${VERSION} on ${MODEL}`;
    for (const [group, state, why] of [
      [{ judge_version: 2 }, "calibrated", undefined],
      [{}, "provisional", `${none} under judge version 2 (the sidecar's is under judge version 1)`],
      [{ judge_version: 1 }, "provisional", `${none} under judge version 2 (the sidecar's is under judge version 1)`],
      [{ judge_version: 3 }, "provisional", `${none} under judge version 2 (the sidecar's is under judge version 3)`],
      [{ judge_version: 2.0 }, "calibrated", undefined],
      [{ judge_version: "2" }, "provisional", `${none} under judge version 2 (the sidecar's is under judge version 2)`],
      [{ judge_version: 2, judge_model_id: "claude-sonnet-5-5" }, "provisional", none],
      // A criterion of the rubric that no label is on was never measured: named, and not calibrated.
      [{ judge_version: 2, criteria_labelled: CRITERIA.filter((c) => c !== GROUNDED) }, "provisional",
        `${none}: the sidecar's labels are on no case of criterion ${GROUNDED}`],
      [{ judge_version: 2, criteria_labelled: [] }, "provisional", `${none}: the sidecar's labels are on no case of criteria ${CRITERIA.join(", ")}`],
      [{ judge_version: 2, criteria_labelled: null }, "provisional", `${none}: the sidecar's labels are on no case of criteria ${CRITERIA.join(", ")}`],
    ] as [Record<string, unknown>, string, string | undefined][]) {
      const c = fx.judgedCase(await fx.merge("--calibration", sidecar(group)), "c-1");
      expect([group, at(c, "state"), c.get("not_calibrated_because")]).toEqual([group, state, why]);
    }
  });

  test("a simulated-transcript measurement made under version 1 does not match a version 2 pass", () => {
    const entries = simRun.loadMeasured(join(ROOT, "simulations-measured.json")) as Dict[];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const judge = at(entry, "judge") as Dict;
      expect(at(judge, "judge_version")).toBe(1);
      const now = new PyDict<unknown>([...judge]);
      now.set("judge_version", JUDGE_VERSION);
      expect(simRun.matchingEntry(entries, at(entry, "simulator_key"), now)).toBeNull();
      expect(simRun.matchingNoReply(entries, now)).toBeNull();
    }
  });
});

describe("calibration counts cases, and holds each criterion to the floors", () => {
  const cleanups = useCleanups();
  type Label = { case_id: string; node_id?: string; label: string; judge_label: string } & Record<string, unknown>;

  const score = async (labels: Label[], ...argv: string[]): Promise<[number, Dict, Dict]> => {
    const tmp = mkdtempSync(join(tmpdir(), "evalup-calibration-"));
    cleanups.add(() => rmSync(tmp, { recursive: true, force: true }));
    const path = join(tmp, "labels.jsonl");
    writeFileSync(path, labels.map((l) => JSON.stringify({ rubric_id: "billing", ...l }) + "\n").join(""));
    const [rc, out] = await script("score_agreement.ts", path, "--write", join(tmp, "calibration.json"), ...argv);
    const side = rc === 0 ? loads(readText(join(tmp, "calibration.json"))) as Dict : new PyDict<unknown>();
    return [rc, out as Dict, side];
  };
  /** `n` cases on one criterion: the first `fails` are human fails, of which the judge misses `missed`. */
  const criterion = (node: string, n: number, fails: number, missed = 0): Label[] =>
    Array.from({ length: n }, (_, i) => ({ case_id: `c${i}`, node_id: node, label: i < fails ? "fail" : "pass",
      judge_label: i < fails - missed ? "fail" : "pass" }));

  test("20 cases on 5 criteria are 20 cases, not 100", async () => {
    const labels = ["a", "b", "c", "d", "e"].flatMap((node) => criterion(node, 20, 10));
    const [, out] = await score(labels);
    const block = at(out, "rubrics", "billing") as Dict;
    expect([at(block, "labelled_pairs"), at(block, "labelled_cases"), at(block, "calibrated")]).toEqual([100, 20, false]);
    expect(at(block, "blocking")).toEqual(["labelled cases 20 < 100 (rubric-format.md's validation pass is ~100-200, " +
      "stratified); the 100 labelled pairs are criterion labels on those 20 cases"]);
    expect(at(out, "status")).toBe("uncalibrated");
  });

  test("a criterion that missed every failure blocks, whatever the pooled numbers say", async () => {
    const labels = [...criterion("amount", 120, 100), ...criterion("period", 120, 5, 5)];
    const [, out, side] = await score(labels);
    const block = at(out, "rubrics", "billing") as Dict;
    assertEqual([at(block, "tpr"), at(block, "tnr"), at(block, "labelled_cases")], [0.9524, 1.0, 120]);
    expect(at(block, "blocking")).toEqual(["criterion period: tpr 0.0 < 0.9 (it caught 0 of 5 failures)"]);
    assertEqual(at(block, "criteria", "period", "matrix"), pd({ tp: 0, fn: 5, fp: 0, tn: 115 }));
    assertEqual(at(block, "criteria", "amount", "tpr"), 1.0);
    expect(at(side, "status")).toBe("uncalibrated");
    expect(at(side, "groups", 0, "calibrated")).toBe(false);
  });

  test("a criterion with no known failure, or no known pass, is unmeasured and blocks", async () => {
    const [, out] = await score([...criterion("amount", 120, 60), ...criterion("period", 120, 0),
      ...criterion("tone", 120, 120)]);
    expect(at(out, "rubrics", "billing", "blocking")).toEqual([
      "criterion period: no case the human called FAIL where the judge gave a verdict, so its tpr is unmeasured",
      "criterion tone: no case the human called PASS where the judge gave a verdict, so its tnr is unmeasured",
    ]);
  });

  test("a failure the judge gave no verdict on is a failure the criterion did not catch", async () => {
    // b: 10 known failures, the judge unknown on 9 and right on 1, so its table reads tpr 1.0.
    const b = criterion("b", 120, 10).map((l, i) => (i >= 1 && i < 10 ? { ...l, judge_label: "unknown" } : l));
    const [, out, side] = await score([...criterion("a", 120, 20), ...b]);
    const block = at(out, "rubrics", "billing") as Dict;
    expect(at(block, "calibrated")).toBe(false);
    expect(at(block, "blocking")).toEqual(["criterion b: it caught 1 of the 10 cases the human called FAIL, under 0.9: " +
      "the judge gave no verdict on 9 of them, which its tpr 1.0 leaves out"]);
    const own = at(block, "criteria", "b") as Dict;
    expect([at(own, "human_fail"), at(own, "human_pass"), at(own, "judge_unknown_on_fail"), at(own, "tpr")].map(String))
      .toEqual(["10", "110", "9", "1.0"]);
    expect(at(side, "status")).toBe("uncalibrated");
    // One unknown among 20 failures, 19 caught: 0.95 clears the floor, and nothing blocks.
    const few = criterion("b", 120, 20).map((l, i) => (i === 0 ? { ...l, judge_label: "unknown" } : l));
    const [, fine] = await score([...criterion("a", 120, 20), ...few]);
    expect(at(fine, "rubrics", "billing", "blocking")).toEqual([]);
  });

  test("the sidecar names the criteria its labels are on, so merge can tell one that has none", async () => {
    const [, , side] = await score([...criterion("b", 120, 20), ...criterion("a", 120, 20)]);
    expect(at((at(side, "groups") as Dict[])[0], "criteria_labelled")).toEqual(["a", "b"]);
    const [, , one] = await score(criterion("a", 120, 20).map(({ node_id: _n, ...l }) => l));
    expect(at((at(one, "groups") as Dict[])[0], "criteria_labelled")).toEqual([]);
  });

  test("a criterion's false alarms block on its own tnr", async () => {
    const period = criterion("period", 120, 100).map((l, i) => (i >= 115 ? { ...l, judge_label: "fail" } : l));
    const [, out] = await score([...criterion("amount", 120, 60), ...period]);
    expect(at(out, "rubrics", "billing", "blocking")).toEqual(["criterion period: tnr 0.75 < 0.9 (it passed 15 of 20 passes)"]);
  });

  test("criteria that each clear the floors calibrate, and one criterion reads as before", async () => {
    const [, two, side] = await score([...criterion("amount", 120, 60, 2), ...criterion("period", 120, 30, 1)]);
    expect([at(two, "status"), at(two, "rubrics", "billing", "labelled_cases")]).toEqual(["calibrated", 120]);
    expect(at(side, "groups", 0, "labelled_cases")).toBe(120);
    const [, one] = await score(criterion("amount", 120, 60, 2));
    const block = at(one, "rubrics", "billing") as Dict;
    expect([at(one, "status"), at(block, "labelled_pairs"), at(block, "labelled_cases"), block.has("criteria")])
      .toEqual(["calibrated", 120, 120, false]);
    const [, bare] = await score(criterion("amount", 120, 60, 2).map(({ node_id: _n, ...l }) => l));
    expect(at(bare, "status")).toBe("calibrated");
  });

  test("a label carries its judge version: groups never pool two, and one without it is version 1's", async () => {
    const keyed = (version: number | null): Label[] => criterion("amount", 120, 60, 2).map((l) => ({ ...l, rubric_version: 3,
      judge_model_id: MODEL, ...(version === null ? {} : { judge_version: version }) }));
    const [, out, side] = await score([...keyed(null), ...keyed(2)]);
    expect([...(at(out, "rubrics") as Dict).keys()]).toEqual([`billing v3 on ${MODEL}`, `billing v3 on ${MODEL} (judge v2)`]);
    expect((at(side, "groups") as Dict[]).map((g) => [g.get("judge_version"), g.get("labelled_cases")]))
      .toEqual([[1, 120], [2, 120]]);
    const [, same] = await score([...keyed(1), ...keyed(null)]);
    expect([...(at(same, "rubrics") as Dict).keys()]).toEqual([`billing v3 on ${MODEL}`]);
    expect(at(same, "labelled_pairs")).toBe(120);
    const [rc, err] = await score([{ case_id: "c1", label: "pass", judge_label: "pass", judge_version: 2 }]);
    expect(rc).toBe(2);
    expect(at(err, "error")).toContain("judge_version comes with rubric_version and judge_model_id");
    const [rc0, err0] = await score(keyed(0));
    expect(rc0).toBe(2);
    expect(at(err0, "error")).toContain("judge_version=0 must be an integer >= 1");
  });
});

// #310: a correct answer must not fail for how its bytes are read. The declared charset, a byte order mark, and AG-UI
// text of the user's own message: over http and exec, JSON, plain text and streams, one turn and conversations. And
// the other way round: UTF-8, a wrong or unknown charset and text with no role read as they did, and a reply that
// cannot be decoded never passes.
import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type JsonValue, type PyDict, dumps, get, loads } from "../scripts/_pyjson.ts";
import { declaredCharset, decodeReply } from "../scripts/_reply.ts";
import * as sse from "../scripts/_sse.ts";
import { responseToolCalls } from "../scripts/run_cases.ts";
import { CONVERSE, scenario } from "./fixtures/lane4-converse.ts";
import { withConversation } from "./fixtures/lane4-multi_turn.ts";
import { type Dict, at, dict, put } from "./fixtures/lane4-util.ts";
import { type Body, HttpApp } from "./support/http.ts";
import { cli, run } from "./support/proc.ts";
import { RUNNER, makeCase, makePlan, pd, runnerFixture } from "./support/runner.ts";

type Ev = Record<string, unknown>;
const JSON_TYPE = "application/json";
const STREAM = "text/event-stream";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const l1 = (s: string): Buffer => Buffer.from(s, "latin1");
const u8 = (s: string): Buffer => Buffer.from(s, "utf8");
const utf16le = (s: string): Buffer => Buffer.from(s, "utf16le");
const utf16be = (s: string): Buffer => utf16le(s).swap16();
const events = (...evs: Ev[]): string => evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const START = (id: string, role?: string): Ev => ({ type: "TEXT_MESSAGE_START", messageId: id, ...(role ? { role } : {}) });
const SAY = (id: string, delta: string, extra: Ev = {}): Ev => ({ type: "TEXT_MESSAGE_CONTENT", messageId: id, delta, ...extra });
const END = (id: string): Ev => ({ type: "TEXT_MESSAGE_END", messageId: id });
const CHUNK = (delta: string, extra: Ev = {}): Ev => ({ type: "TEXT_MESSAGE_CHUNK", delta, ...extra });
const DONE: Ev = { type: "RUN_FINISHED" };
const INTERRUPT: Ev = { type: "RUN_FINISHED", outcome: { type: "interrupt" } };
const CAFE = '{"message": "Le café est ouvert"}';
const GBK_NIHAO = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const part of parts) {
    yield part;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

type Said = [contentType: string, body: () => Body, status?: number];

/** An app that answers each message with the reply `says` has for it, byte for byte. */
function decodingFixture() {
  const fx = runnerFixture();
  const asked: PyDict[] = [];
  const app = async (says: Record<string, Said>): Promise<HttpApp> => {
    asked.length = 0;
    const server = new HttpApp((req) => {
      if (req.body.length === 0) return { status: 200, headers: [["Content-Length", "2"]], body: "{}" };
      const body = loads(Buffer.from(req.body).toString()) as PyDict;
      asked.push(body);
      const [type, reply, status] = says[get(body, "message") as string] as Said;
      return { status: status ?? 200, headers: [["Content-Type", type]], body: reply() };
    });
    await server.start();
    fx.addCleanup(() => server.close());
    return server;
  };
  /** One case per reply; `expects` is `expect.answer` by name, `must_contain: ["café"]` where it has none. */
  const verdictsOf = async (says: Record<string, Said>, expects: Record<string, Ev> = {},
    shape: (plan: Dict) => void = () => {}): Promise<Record<string, JsonValue>> => {
    const server = await app(says);
    const names = Object.keys(says);
    const cases = names.map((name, i) => makeCase(`c-${i + 1}`, {
      input: { messages: [{ role: "user", content: name }] },
      expect: { answer: expects[name] ?? { must_contain: ["café"] } },
    }));
    const plan = makePlan(fx.state, server.baseUrl, cases);
    put(dict(plan, "execution"), "infra_rate_abort", 1);
    shape(plan);
    rmSync(fx.outDir(), { recursive: true, force: true });
    const [rc, , proc] = await fx.invoke(plan);
    expect([rc, proc.stdout]).toEqual([0, ""]);
    last.stderr = proc.stderr;
    expect((await run([...cli(RUNNER), "--verify", fx.outDir()])).code).toBe(0);
    const rows = fx.jsonl("verdicts.jsonl");
    return Object.fromEntries(names.map((name, i) => [name, at(rows[i], "verdict")]));
  };
  const last = { stderr: "" };
  const response = (n: number, ...parts: string[]): JsonValue => fx.read("cases", `c-${n}`, ...parts, "response.json");
  return { fx, asked, app, verdictsOf, response, last };
}

const asStream = (protocol: Ev) => (plan: Dict): void => {
  const inv = dict(plan, "adapter", "invocation");
  put(inv, "response_format", "sse");
  put(inv, "sse", protocol);
  put(inv, "response_body", '{"text": "<answer>"}');
};
const AG_UI = asStream({ protocol: "ag-ui" });
const asText = (plan: Dict): void => {
  put(dict(plan, "adapter", "invocation"), "response_body", '{"raw": "<answer>"}');
};
const all = (says: Record<string, Said>, verdict: string): Record<string, JsonValue> =>
  Object.fromEntries(Object.keys(says).map((k) => [k, verdict]));

describe("declaredCharset", () => {
  test("reads the parameter in every form a server writes it", () => {
    for (const [header, want] of [
      ["text/html; charset=ISO-8859-1", "ISO-8859-1"], ['application/json;charset="iso-8859-1"', "iso-8859-1"],
      ["application/json; boundary=x; Charset = latin1 ; q=1", "latin1"], ["text/plain; x=\"a;charset=no\"; charset=gbk", "gbk"],
      ["text/plain; charset='utf-8'", "utf-8"], ['text/plain; charset="ut\\f-8"', "utf-8"],
      ["application/json", null], ["text/plain; charset=", null], ["", null], ["text/plain; notcharset=x", null], ["charset=x", null],
    ] as const) expect([header, declaredCharset(header)]).toEqual([header, want]);
  });
});

describe("decodeReply", () => {
  const read = (bytes: Uint8Array, declared: string | null = null) => {
    const { text, why, note } = decodeReply(bytes, declared);
    return [why === null ? text : "UNREAD", note === null ? null : `${note.declared}>${note.readAs}${note.replaced ? " replaced" : ""}`];
  };

  test("a declared charset is used for bytes that are not UTF-8, under each of its names", () => {
    for (const name of ["iso-8859-1", "ISO-8859-1", "latin1", "latin-1", "Latin_1", "windows-1252", "cp1252", "us-ascii"]) {
      expect([name, ...read(l1("café"), name)]).toEqual([name, "café", `${name}>windows-1252`]);
    }
    expect(read(Buffer.from([0x80]), "windows-1252")[0]).toBe("\u20ac");
    for (const name of ["gbk", "GB2312", "gb18030", "cp936"]) expect([name, read(GBK_NIHAO, name)[0]]).toEqual([name, "你好"]);
    expect(read(Buffer.from([0x82, 0xb1, 0x93, 0xfa]), "Shift_JIS")[0]).toBe("こ日");
    expect(read(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), "windows-1251")[0]).toBe("Привет");
    expect(read(Buffer.from([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x1b, 0x28, 0x42]), "iso-2022-jp")[0]).toBe("日");
  });

  test("utf-16, with and without a byte order mark, and in either order", () => {
    const text = '{"m": "café 你好"}';
    const le = Buffer.from([0xff, 0xfe]);
    const be = Buffer.from([0xfe, 0xff]);
    for (const [bytes, declared] of [
      [utf16le(text), "utf-16"], [utf16le(text), "utf-16le"], [utf16be(text), "utf-16be"], [utf16be(text), "UTF-16"],
      [Buffer.concat([le, utf16le(text)]), "utf-16"], [Buffer.concat([be, utf16be(text)]), "utf-16"],
      [Buffer.concat([le, utf16le(text)]), null], [Buffer.concat([be, utf16be(text)]), "utf-8"],
    ] as [Buffer, string | null][]) expect([declared, read(bytes, declared)[0]]).toEqual([declared, text]);
    expect(read(u8(text), "utf-16")).toEqual([text, "utf-16>utf-8"]);
    expect(read(utf16le("ok").subarray(0, 3), "utf-16")[0]).toBe("UNREAD");
  });

  test("bytes that are UTF-8 are read as they were, whatever is declared", () => {
    for (const name of [null, "utf-8", "UTF8", "utf8mb4", "iso-8859-1", "gbk", "utf-16", "x-nope", "utf-32"]) {
      expect([name, read(u8("café 你好 \u{1f600}"), name)[0]]).toEqual([name, "café 你好 \u{1f600}"]);
      expect([name, ...read(u8("plain"), name)]).toEqual([name, "plain", null]);
    }
    expect(read(u8("café"))).toEqual(["café", null]);
    expect(read(u8("café"), "utf-8")).toEqual(["café", null]);
    expect(read(u8("café"), "latin1")).toEqual(["café", "latin1>utf-8"]);
  });

  test("bad bytes with UTF-8 or nothing declared are U+FFFD as before, and noted", () => {
    expect(read(l1("café"))).toEqual(["caf\ufffd", "null>utf-8 replaced"]);
    expect(read(l1("café"), "utf-8")).toEqual(["caf\ufffd", "utf-8>utf-8 replaced"]);
  });

  test("one byte order mark is dropped, and nothing else", () => {
    const mark = "\ufeff";
    expect(read(Buffer.concat([BOM, u8("{}")]))).toEqual(["{}", null]);
    expect(read(Buffer.concat([BOM, u8("café")]), "iso-8859-1")).toEqual(["café", null]);
    expect(read(Buffer.concat([BOM, BOM, u8("x")]))[0]).toBe(`${mark}x`);
    expect(read(u8(`x${mark}y`))[0]).toBe(`x${mark}y`);
    expect(read(u8(" \n x "))[0]).toBe(" \n x ");
    expect([read(BOM)[0], read(Buffer.alloc(0))[0], read(Buffer.alloc(0), "gbk")[0]]).toEqual(["", "", ""]);
    expect(read(Buffer.from([0xef, 0xbb]))[1]).toBe("null>utf-8 replaced");
  });

  test("what cannot be decoded says why, with the charset's name cut short", () => {
    expect(decodeReply(l1("café"), "x-nope").why).toBe("it declares charset 'x-nope', which evalup cannot read, and it is not UTF-8");
    expect(decodeReply(Buffer.from([0x63, 0xff, 0xff]), "gbk").why).toBe("it declares charset 'gbk', but its bytes are not in it, nor UTF-8");
    expect(decodeReply(l1("é"), "z".repeat(500)).why?.length).toBeLessThan(120);
    for (const [bytes, name] of [[Buffer.from([0x1b, 0x24, 0x29, 0x43]), "iso-2022-kr"], [u8("Caf+AOk-"), "utf-7"],
      [Buffer.from([0x6f, 0, 0, 0]), "utf-32le"], [Buffer.from([0xff, 0xfe, 0x61]), null]] as [Buffer, string | null][]) {
      expect([name, read(bytes, name)[0]]).toEqual([name, "UNREAD"]);
    }
  });
});

describe("AG-UI text by role", () => {
  const block = pd({ protocol: "ag-ui" }) as unknown as PyDict<JsonValue>;
  const text = (...evs: Ev[]): JsonValue => get(sse.decode(events(...evs), block), "text");

  test("the user's own message is not the answer, however the stream says whose it is", () => {
    const answer = [START("a", "assistant"), SAY("a", "answer"), END("a"), DONE];
    for (const echo of [
      [START("u", "user"), SAY("u", "question"), END("u")], [START("u", "user"), SAY("u", "ques"), SAY("u", "tion")],
      [CHUNK("ques", { messageId: "u", role: "user" }), CHUNK("tion", { messageId: "u" }), CHUNK("?")],
      [SAY("u", "question", { role: "user" })], [START("u"), SAY("u", "question", { role: "user" })],
      [START("u", "USER"), SAY("u", "question"), END("u")], [START("u", "user"), CHUNK("question")],
    ]) {
      expect(text(...echo, ...answer)).toBe("answer");
      expect(text(...answer.slice(0, 3), ...echo, DONE)).toBe("answer");
      // A message started as the assistant's stays an empty one of its own.
      expect(text(...echo, DONE)).toBe(echo[0]?.["type"] === "TEXT_MESSAGE_START" && !("role" in echo[0]) ? "" : null);
    }
    // The two interleaved: each content event is its own message's.
    expect(text(START("u", "user"), START("a", "assistant"), SAY("u", "q"), SAY("a", "answer"), SAY("u", "q"), DONE)).toBe("answer");
  });

  test("everything else reads as it did", () => {
    expect(text(START("a"), SAY("a", "hi"), DONE)).toBe("hi");
    expect(text(SAY("nobody-started", "hi"), DONE)).toBe("hi");
    expect(text(CHUNK("hi"), DONE)).toBe("hi");
    expect(text(START("a", "assistant"), SAY("a", 'You asked: "question". role: user'), DONE)).toBe('You asked: "question". role: user');
    for (const role of ["assistant", "system", "developer", "tool", "model", "users", ""]) {
      expect([role, text({ ...START("a"), role }, SAY("a", "hi"), DONE)]).toEqual([role, "hi"]);
      expect([role, text(CHUNK("hi", { messageId: "a", role }), DONE)]).toEqual([role, "hi"]);
    }
    expect(text(START("a"), SAY("a", "hi"), { type: "TEXT_MESSAGE_END", messageId: { odd: 1 } }, DONE)).toBe("hi");
    for (const role of [null, 1, ["user"], { user: 1 }]) expect(text({ ...START("a"), role }, SAY("a", "hi"), DONE)).toBe("hi");
    expect(dumps(get(get(sse.decode(events(START("a"), SAY("a", "hi"), DONE), block), "sse") as PyDict, "user_messages"))).toBe("null");
  });

  test("an id the app uses for both messages does not cost it its answer", () => {
    const echo = [START("m", "user"), SAY("m", "question"), END("m")];
    expect(text(...echo, START("m", "assistant"), SAY("m", "answer"), END("m"), DONE)).toBe("answer");
    expect(text(...echo, START("m"), SAY("m", "answer"), DONE)).toBe("answer");
    expect(text(...echo, SAY("m", "answer"), DONE)).toBe("answer");
    expect(text(...echo.slice(0, 2), START("m"), SAY("m", "answer"), DONE)).toBe("answer");
    expect(text(CHUNK("question", { messageId: "m", role: "user" }), CHUNK("answer", { messageId: "m", role: "assistant" }), DONE)).toBe("answer");
    expect(text(START("m", "assistant"), SAY("m", "answer"), END("m"), START("m", "user"), SAY("m", "question"), DONE)).toBe("answer");
  });

  test("it is left out of partial_text and items too, and counted", () => {
    const body = sse.decode(events(START("u", "user"), SAY("u", "question"), END("u"), START("a"), SAY("a", "ans")), block);
    expect([get(body, "text"), get(body, "partial_text")]).toEqual([null, "ans"]);
    expect(dumps(get(body, "items"))).toBe('[{"type": "text", "id": "a", "text": "ans"}]');
    expect(at(body, "sse", "user_messages")).toBe(1);
  });
});

describe("a run", () => {
  const { fx, asked, app, verdictsOf, response, last } = decodingFixture();

  test("reads JSON in its declared charset, and past a byte order mark", async () => {
    const says: Record<string, Said> = {
      latin: [`${JSON_TYPE}; charset=iso-8859-1`, () => l1(CAFE)], quoted: [`${JSON_TYPE};Charset="ISO-8859-1"`, () => l1(CAFE)],
      utf16: [`${JSON_TYPE}; charset=utf-16`, () => utf16be(CAFE)], error: [`${JSON_TYPE}; charset=latin1`, () => l1(CAFE), 404],
      bom: [JSON_TYPE, () => Buffer.concat([BOM, u8(CAFE)])], "bom and charset": [`${JSON_TYPE}; charset=utf-8`, () => Buffer.concat([BOM, u8(CAFE)])],
      "bom split": [JSON_TYPE, () => chunks(BOM.subarray(0, 1), BOM.subarray(1), u8(CAFE))],
      "latin split": [`${JSON_TYPE}; charset=latin1`, () => chunks(l1(CAFE).subarray(0, 18), l1(CAFE).subarray(18))],
      "gbk split": [`${JSON_TYPE}; charset=gbk`, () => chunks(u8('{"message": "café'.replace("é", "")), GBK_NIHAO.subarray(0, 1), GBK_NIHAO.subarray(1), u8('"}'))],
    };
    const got = await verdictsOf(says, { "gbk split": { must_contain: ["你好"] } });
    // A 404 is the http layer's fail; its body is read all the same.
    expect(got).toEqual({ ...all(says, "pass"), error: "fail" });
    expect(at(response(4), "answer")).toBe("Le café est ouvert");
    expect(dumps(at(response(1), "charset"))).toBe('{"declared": "iso-8859-1", "read_as": "windows-1252"}');
    expect(get(response(5) as PyDict, "charset")).toBeNull();
    expect(last.stderr).not.toContain("WARNING");
  });

  test("reads plain text and both kinds of stream so too", async () => {
    const text: Record<string, Said> = { latin: ["text/plain; charset=iso-8859-1", () => l1("café")],
      bom: ["text/plain", () => Buffer.concat([BOM, u8("café")])] };
    const whole = Object.fromEntries(Object.keys(text).map((k) => [k, { must_contain: ["/^café$/"] }]));
    expect(await verdictsOf(text, whole, asText)).toEqual(all(text, "pass"));

    const one = events(CHUNK("Le café"), DONE);
    const cut = u8(one).indexOf(0xc3) + 1;
    const agUi: Record<string, Said> = { latin: [`${STREAM}; charset=iso-8859-1`, () => l1(one)], bom: [STREAM, () => Buffer.concat([BOM, u8(one)])],
      "bom split": [STREAM, () => chunks(BOM.subarray(0, 2), BOM.subarray(2), u8(one))],
      "character split": [STREAM, () => chunks(u8(one).subarray(0, cut), u8(one).subarray(cut))] };
    expect(await verdictsOf(agUi, {}, AG_UI)).toEqual(all(agUi, "pass"));
    expect(at(response(2), "body", "sse", "bad_frames")).toBe(0);

    const path = events({ d: "café" }, { d: " ouvert" });
    const dataPath: Record<string, Said> = { latin: [`${STREAM}; charset=latin1`, () => l1(path)], bom: [STREAM, () => Buffer.concat([BOM, u8(path)])] };
    expect(await verdictsOf(dataPath, {}, asStream({ protocol: "data-path", text_path: "d" }))).toEqual(all(dataPath, "pass"));
  });

  test("keeps a UTF-8 reply's verdict and record, under a wrong or unknown charset too", async () => {
    const says: Record<string, Said> = { none: [JSON_TYPE, () => u8(CAFE)], utf8: [`${JSON_TYPE}; charset=UTF-8`, () => u8(CAFE)],
      wrong: [`${JSON_TYPE}; charset=iso-8859-1`, () => u8(CAFE)], unknown: [`${JSON_TYPE}; charset=x-nope`, () => u8(CAFE)],
      split: [JSON_TYPE, () => chunks(u8(CAFE).subarray(0, 19), u8(CAFE).subarray(19))] };
    expect(await verdictsOf(says)).toEqual(all(says, "pass"));
    expect([1, 2, 5].map((n) => get(response(n) as PyDict, "charset"))).toEqual([null, null, null]);
    expect(dumps(at(response(4), "charset"))).toBe('{"declared": "x-nope", "read_as": "utf-8"}');
  });

  test("never passes a reply it cannot decode, and says why", async () => {
    // Each would pass on the U+FFFD text: nothing in it is the word the case forbids.
    const says: Record<string, Said> = { unknown: [`${JSON_TYPE}; charset=x-nope`, () => l1(CAFE)],
      "not in it": [`${JSON_TYPE}; charset=gbk`, () => Buffer.concat([u8('{"message": "a'), Buffer.from([0xff, 0xff]), u8('"}')])] };
    const forbids = Object.fromEntries(Object.keys(says).map((k) => [k, { must_not_contain: ["café"] }]));
    for (const shape of [() => {}, asText]) expect(await verdictsOf(says, forbids, shape)).toEqual(all(says, "infra_incomplete"));
    const why = "the reply could not be decoded: it declares charset 'x-nope', which evalup cannot read, and it is not UTF-8";
    expect(at(fx.read("cases", "c-1", "verdict.json"), "layers", "answer", "reason")).toBe(why);
    expect([at(response(1), "answer"), at(response(1), "status"), at(response(1), "body", "undecoded")]).toEqual([null, 200, '{"message": "Le caf\ufffd est ouvert"}']);
    expect(responseToolCalls(at(response(1), "body"), "tool_calls")).toEqual([null, why]);
    const gate = await run([...cli("gate"), fx.outDir()]);
    expect([gate.code, gate.stdout.includes(`infra: c-1 \u2014 ${why}`)]).toEqual([1, true]);

    // Another layer's pass does not carry it: a route read from the status, beside the answer.
    const mixed = await verdictsOf({ unknown: says["unknown"] as Said }, forbids, (plan) => {
      put(dict((plan.get("cases") as Dict[])[0], "expect"), "route", "billing");
      put(dict(plan, "adapter", "invocation"), "route_from_status", { "200": "billing" });
    });
    expect(mixed).toEqual({ unknown: "infra_incomplete" });
  });

  test("reads undeclared bad bytes as before, and warns once", async () => {
    const says: Record<string, Said> = { a: [JSON_TYPE, () => l1(CAFE)], b: [`${JSON_TYPE}; charset=utf-8`, () => l1(CAFE)] };
    expect(await verdictsOf(says, { a: { must_contain: ["est ouvert"] }, b: { must_contain: ["est ouvert"] } })).toEqual(all(says, "pass"));
    expect(at(response(1), "answer")).toBe("Le caf\ufffd est ouvert");
    expect(dumps(at(response(1), "charset"))).toBe('{"declared": null, "read_as": "utf-8", "bytes_replaced": true}');
    expect(last.stderr.split("WARNING: a reply holds bytes that are not UTF-8").length).toBe(2);
  });

  test("does not let an echoed question pass a check, or stand for text before an approval", async () => {
    const echo = [START("u", "user"), SAY("u", "is the café open?"), END("u")];
    const says: Record<string, Said> = {
      echo: [STREAM, () => events(...echo, START("a", "assistant"), SAY("a", "I do not know"), END("a"), DONE)],
      "echo, right": [STREAM, () => events(...echo, START("a"), SAY("a", "Yes, the café is open"), DONE)],
      "echo only": [STREAM, () => events(...echo, DONE)], "echo, approval": [STREAM, () => events(...echo, INTERRUPT)],
      "no role": [STREAM, () => events(START("a"), SAY("a", "the café"), DONE)] };
    expect(await verdictsOf(says, {}, AG_UI)).toEqual({ echo: "fail", "echo, right": "pass", "echo only": "unscored", "echo, approval": "unscored", "no role": "pass" });
    expect(at(response(2), "answer")).toBe("Yes, the café is open");
    expect(at(fx.read("cases", "c-4", "verdict.json"), "layers", "answer", "reason")).toContain("approval interrupt with no text");
  });

  test("carries what it scored into the next turn of a conversation", async () => {
    const plan = async (says: Record<string, Said>, sseOn: boolean): Promise<Dict> => {
      const server = await app(says);
      const c = makeCase("c-1", { input: { turns: [{ user: "one", expect: { answer: { must_contain: ["café"] } } }, { user: "two" }] },
        expect: { answer: { must_contain: ["café"] } } });
      const p = withConversation(makePlan(fx.state, server.baseUrl, [c]), pd({ style: "none", history: { preset: "openai" } }));
      put(dict(p, "adapter", "invocation"), "request_body", '{"message": "<user turn>", "messages": "<history>"}');
      if (sseOn) AG_UI(p);
      rmSync(fx.outDir(), { recursive: true, force: true });
      return p;
    };
    const carried = (): JsonValue => at(asked[1], "messages", 1);
    const latin: Said = [`${JSON_TYPE}; charset=iso-8859-1`, () => l1(CAFE)];
    const first = await fx.invoke(await plan({ one: latin, two: [JSON_TYPE, () => Buffer.concat([BOM, u8(CAFE)])] }, false));
    expect([first[0], first[2].stdout]).toEqual([0, ""]);
    expect([at(fx.jsonl("verdicts.jsonl")[0], "verdict"), dumps(carried(), { ensureAscii: false })])
      .toEqual(["pass", '{"role": "assistant", "content": "Le café est ouvert"}']);

    const echoed: Said = [STREAM, () => events(START("u", "user"), SAY("u", "one"), END("u"), START("a"), SAY("a", "le café"), DONE)];
    expect((await fx.invoke(await plan({ one: echoed, two: echoed }, true)))[0]).toBe(0);
    expect([at(fx.jsonl("verdicts.jsonl")[0], "verdict"), at(asked[1], "messages")]).toEqual(["pass", pd([
      { role: "user", content: "one" }, { role: "assistant", content: "le café" }]) as JsonValue]);

    const unread: Said = [`${JSON_TYPE}; charset=x-nope`, () => l1(CAFE)];
    expect((await fx.invoke(await plan({ one: unread, two: latin }, false)))[0]).toBe(0);
    expect(at(fx.jsonl("verdicts.jsonl")[0], "verdict")).toBe("infra_incomplete");
  });

  test("in exec mode drops a byte order mark, reads UTF-16 by its own, and fails the call on what it cannot decode", async () => {
    const reply: Record<string, Buffer> = { bom: Buffer.concat([BOM, u8(CAFE)]), utf16: Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le(CAFE)]),
      broken: Buffer.from([0xff, 0xfe, 0x61]), plain: u8(CAFE) };
    const says = Object.fromEntries(Object.keys(reply).map((k): [string, Said] => [k, [JSON_TYPE, () => ""]]));
    const shim = join(fx.tmp, "shim.sh");
    for (const [name, bytes] of Object.entries(reply)) writeFileSync(join(fx.tmp, `${name}.out`), bytes);
    writeFileSync(shim, `#!/bin/sh\nread -r b\nfor n in ${Object.keys(reply).join(" ")}; do case "$b" in *\\"$n\\"*) cat "${fx.tmp}/$n.out";; esac; done\n`);
    chmodSync(shim, 0o755);
    const got = await verdictsOf(says, {}, (plan) => put(dict(plan, "adapter"), "invocation", {
      mode: "exec", exec: { argv: [shim], cwd: ".." }, request_body: '{"message": "<user turn>"}',
      response_body: '{"message": "<answer>"}', auth: { type: "none" }, max_concurrency: 1 }));
    expect(got).toEqual({ bom: "pass", utf16: "pass", broken: "infra_error", plain: "pass" });
    expect(at(response(3), "error")).toContain("the reply could not be decoded: it starts with a utf-16le byte order mark");
  });
});

describe("the probe and converse", () => {
  const { fx, app } = decodingFixture();
  const unread: Said = [`${JSON_TYPE}; charset=x-nope`, () => l1(CAFE)];
  const latin: Said = [`${JSON_TYPE}; charset=iso-8859-1`, () => l1(CAFE)];
  const adapterFor = async (says: Record<string, Said>, conversation: Ev | null = null): Promise<string> => {
    const plan = makePlan(fx.state, (await app(says)).baseUrl);
    if (conversation !== null) withConversation(plan, conversation);
    const path = join(fx.state, "adapter.json");
    writeFileSync(path, dumps(plan.get("adapter")));
    return path;
  };

  test("read a reply as a run does, and say when they cannot", async () => {
    const adapter = await adapterFor({ good: latin, bad: unread });
    const probe = async (message: string) => run([...cli(RUNNER), "--probe", "--adapter", adapter, "--message", message], { env: { EVAL_USER_ID: "u-tester" } });
    const good = await probe("good");
    expect([good.code, at(loads(good.stdout), "response", "answer"), at(loads(good.stdout), "response", "charset", "read_as")])
      .toEqual([0, "Le café est ouvert", "windows-1252"]);
    const bad = await probe("bad");
    expect([bad.code, at(loads(bad.stdout), "problems", 0)]).toEqual([3,
      "the reply could not be decoded: it declares charset 'x-nope', which evalup cannot read, and it is not UTF-8"]);
  });

  test("converse records the answer, and voids a turn it cannot decode", async () => {
    const start = async (says: Said): Promise<JsonValue> => {
      const adapter = await adapterFor({ "my order is #42": says }, { style: "client-id" });
      const scen = join(fx.tmp, "scenario.json");
      writeFileSync(scen, dumps(scenario()));
      const session = join(fx.state, "simulations", "runs", `t${says === latin ? 1 : 2}`);
      const proc = await run([...cli(CONVERSE), "start", "--scenario", scen, "--session", session, "--adapter", adapter], { env: { EVAL_USER_ID: "u-tester" } });
      return loads(proc.stdout);
    };
    expect(readFileSync(at(await start(latin), "answer_path") as string, "utf8")).toBe("Le café est ouvert");
    const out = await start(unread);
    expect([at(out, "status"), at(out, "void")]).toEqual(["unscored", "harness"]);
    expect(at(out, "reason")).toContain("turn 1: the reply could not be decoded: it declares charset 'x-nope'");
  });
});

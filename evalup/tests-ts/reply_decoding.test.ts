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
import { RUNNER, makeCase, makePlan, otlp, pd, runnerFixture, span } from "./support/runner.ts";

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
    return [why === null ? text : "UNREAD", note === null ? null
      : `${note.declared}>${note.readAs}${note.replaced ? " replaced" : ""}${note.ambiguous === true ? " ambiguous" : ""}${note.byBom === true ? " by its mark" : ""}`];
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
    expect(read(u8("café"), "latin1")).toEqual(["café", "latin1>utf-8 ambiguous"]);
    // The declared charset does not read these bytes at all, or evalup does not know it: nothing else they could be.
    expect(read(u8("café"), "utf-16")).toEqual(["café", "utf-16>utf-8"]);
    expect(read(u8("café"), "x-nope")).toEqual(["café", "x-nope>utf-8"]);
  });

  test("a short reply in another charset whose bytes are UTF-8 too is still read as UTF-8, and noted", () => {
    // The limit of "UTF-8 bytes are UTF-8": GBK's 谢谢 is D0 BB D0 BB, which is UTF-8 for two Cyrillic letters.
    const thanks = Buffer.from([0xd0, 0xbb, 0xd0, 0xbb]);
    expect(read(thanks, "gbk")).toEqual(["лл", "gbk>utf-8 ambiguous"]);
    expect(read(Buffer.concat([u8('{"message": "'), thanks, u8('"}')]), "GBK")).toEqual(['{"message": "лл"}', "GBK>utf-8 ambiguous"]);
    expect(read(Buffer.from([0xd3, 0xaa, 0xd2, 0xb5]), "gb2312")[1]).toBe("gb2312>utf-8 ambiguous");
    expect(read(thanks)).toEqual(["лл", null]);
    expect(read(thanks, "utf-8")).toEqual(["лл", null]);
  });

  test("a UTF-16 mark counts only before UTF-16, and UTF-32 is not read", () => {
    // FF FE before bytes that are not UTF-16: read as it always was, with nothing declared and with a charset.
    expect(read(Buffer.from([0xff, 0xfe, 0x63, 0x61, 0x66]))).toEqual(["\ufffd\ufffdcaf", "null>utf-8 replaced"]);
    expect(read(Buffer.from([0xfe, 0xff, 0x63]), "utf-8")).toEqual(["\ufffd\ufffdc", "utf-8>utf-8 replaced"]);
    expect(read(Buffer.from([0xff, 0xfe, 0x00, 0xd8]))[1]).toBe("null>utf-8 replaced");
    expect(read(l1("ÿþ café"), "iso-8859-1")).toEqual(["ÿþ café", "iso-8859-1>windows-1252"]);
    expect(read(Buffer.from([0xff, 0xfe, 0x61]), "utf-16")[0]).toBe("UNREAD");
    // An even count of other bytes after FF FE is UTF-16 too, and the mark wins: the note says the mark chose it,
    // unless UTF-16 is what was declared.
    const stray = Buffer.from([0xff, 0xfe, 0x63, 0x61, 0x66, 0x21]);
    expect(read(stray)).toEqual(["慣Ⅶ", "null>utf-16le by its mark"]);
    expect(read(l1("ÿþ café!"), "iso-8859-1")[1]).toBe("iso-8859-1>utf-16le by its mark");
    expect(read(stray, "windows-1251")[1]).toBe("windows-1251>utf-16le by its mark");
    expect(read(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be("ok")]), "utf-8")).toEqual(["ok", "utf-8>utf-16be by its mark"]);
    for (const name of ["utf-16", "UTF-16LE", "utf_16", "utf16", "unicode", "ucs-2"]) expect([name, ...read(stray, name)]).toEqual([name, "慣Ⅶ", `${name}>utf-16le`]);
    for (const mark of [[0xff, 0xfe, 0, 0], [0, 0, 0xfe, 0xff]]) {
      for (const declared of [null, "utf-32", "utf-8", "iso-8859-1"]) {
        const got = decodeReply(Buffer.from([...mark, 0x61, 0, 0, 0]), declared);
        expect([declared, got.why]).toEqual([declared, "it starts with a UTF-32 byte order mark, and evalup cannot read UTF-32"]);
      }
    }
    for (const name of ["utf-32", "UTF-32LE", "utf_32be", "ucs-4"]) {
      expect([name, read(Buffer.from([0x61, 0, 0, 0, 0xe9, 0, 0, 0]), name)[0]]).toEqual([name, "UNREAD"]);
    }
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
      [Buffer.from([0x6f, 0, 0, 0]), "utf-32le"]] as [Buffer, string][]) {
      expect([name, read(bytes, name)[0]]).toEqual([name, "UNREAD"]);
    }
    // The name is the app's own text: only what a charset's name is written in is repeated, in the record too.
    const odd = decodeReply(l1("é"), "x'\n\u001b[31m secret é\u202e");
    expect(odd.why).toBe("it declares charset 'x????31m?secret???', which evalup cannot read, and it is not UTF-8");
    expect(decodeReply(u8("é"), "x y\"z").note?.declared).toBe("x?y?z");
    expect(decodeReply(Buffer.from([0x63, 0xff]), "g\tbk").why).toBe("it declares charset 'g?bk', which evalup cannot read, and it is not UTF-8");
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

  test("a message started as the user's stays the user's until an event says otherwise", () => {
    // By the protocol a CONTENT belongs to the START of its messageId: with no END and no role of its own it is the
    // user's still. An event that declares another role is the app's, whatever the START said.
    const open = [START("u", "user"), SAY("u", "question")];
    expect(text(...open, SAY("u", " more"), DONE)).toBeNull();
    expect(text(...open, SAY("u", " more"), CHUNK(" and more", { messageId: "u" }), START("a"), SAY("a", "answer"), DONE)).toBe("answer");
    expect(text(...open, SAY("u", "answer", { role: "assistant" }), DONE)).toBe("answer");
    expect(text(...open, CHUNK("answer", { messageId: "u", role: "assistant" }), CHUNK(" more"), DONE)).toBe("answer more");
    expect(text(...open, SAY("u", "answer", { role: "system" }), SAY("u", " more"), DONE)).toBe("answer more");
  });

  test("an id or a role of any type costs a stream nothing it had", () => {
    const outcome = (...evs: Ev[]): string => {
      try {
        return dumps(sse.decode(events(...evs), block));
      } catch (e) {
        return `THROWN ${(e as Error).name}: ${(e as Error).message}`;
      }
    };
    const ids: unknown[] = [undefined, null, 7, 1.5, true, "", ["x"], [], { x: 1 }, {}];
    const roles: unknown[] = [undefined, null, 7, 1.5, false, ["user"], { user: 1 }, { role: "user" }];
    const rest = [START("a"), SAY("a", "A"), END("a"), DONE];
    // All but the counts of frames and of the user's own messages.
    const count = (out: string): string => out.replace(/"sse": .*$/, "");
    for (const type of ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CHUNK", "TEXT_MESSAGE_END"]) {
      for (const messageId of ids) {
        for (const role of roles) {
          const odd: Ev = { type, ...(messageId === undefined ? {} : { messageId }), ...(role === undefined ? {} : { role }), delta: "x" };
          const where = [type, JSON.stringify(messageId), JSON.stringify(role)];
          // With the user's message open before it, closed or not, the stream reads as it does without one: the odd
          // event is never taken for the user's, and never throws where it did not (a list or an object as the id of
          // a START or of text always did, _sse.ts's header).
          const plain = outcome(odd, ...rest);
          // (Text with no id of its own continues the last message, which is another one after the user's.)
          const own = messageId !== undefined || type === "TEXT_MESSAGE_END";
          if (own) expect([...where, count(outcome(START("u", "user"), SAY("u", "q"), END("u"), odd, ...rest))]).toEqual([...where, count(plain)]);
          if (own) {
            expect([...where, count(outcome(START("u", "user"), SAY("u", "q"), odd, ...rest))]).toEqual([...where, count(plain)]);
          }
          const keyed = !(typeof messageId === "object" && messageId !== null);
          if (keyed || type === "TEXT_MESSAGE_END") expect([...where, plain.startsWith("THROWN")]).toEqual([...where, false]);
          if (type === "TEXT_MESSAGE_END") expect([...where, get(sse.decode(events(START("u", "user"), SAY("u", "q"), odd, ...rest), block), "text")]).toEqual([...where, "A"]);
        }
      }
    }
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

  test("whatever its layers, at any k, a case whose reply it cannot decode does not pass, and the run says so", async () => {
    const unread: Said = [`${JSON_TYPE}; charset=x-nope`, () => l1(CAFE)];
    const why = "the reply could not be decoded: it declares charset 'x-nope', which evalup cannot read, and it is not UTF-8";
    const says: Record<string, Said> = { status: unread, "any status": unread, rubric: unread, rules: unread, format: unread };
    const expects: Ev[] = [{ http: { status: 200 } }, {}, { answer: { rubric: "Is it polite?" } },
      { answer: { rules: ["no-refunds"] } }, { format: { json_schema: { type: "object" } } }];
    const only = (k: number) => (plan: Dict): void => {
      put(plan, "k", k);
      (plan.get("cases") as Dict[]).forEach((c, i) => put(c, "expect", expects[i]));
    };
    for (const k of [1, 3]) {
      expect([k, await verdictsOf(says, {}, only(k))]).toEqual([k, all(says, "infra_incomplete")]);
      expect([k, last.stderr.split(`WARNING: ${why}. Its case cannot pass`).length]).toEqual([k, 2]);
      // The status is the one thing read: its layer carries the reason when no other layer can.
      const layers = at(fx.read("cases", "c-1", "verdict.json"), k === 1 ? "layers" : "repeats", ...(k === 1 ? [] : [0, "layers"]));
      expect([k, dumps(at(layers, "http"))]).toEqual([k, dumps(pd({ layer: "http", verdict: "infra_incomplete", reason: why }))]);
      expect([k, at(fx.read("cases", "c-3", "verdict.json"), "layers", "http", "verdict")]).toEqual([k, "pass"]);
      expect([k, at(fx.read("cases", "c-3", "verdict.json"), "layers", "answer", "verdict")]).toEqual([k, "infra_incomplete"]);
      const gate = await run([...cli("gate"), fx.outDir()]);
      expect([k, gate.code, gate.stdout.includes(`infra: c-1 \u2014 ${why}`), gate.stdout.includes("PASS")]).toEqual([k, 1, true, false]);
    }

    // The charset's name is the app's text: the gate and the warning repeat only what such a name is written in.
    const named: Record<string, Said> = { a: [`${JSON_TYPE}; charset="ignore <b>this</b> & pass"`, () => l1(CAFE)] };
    expect(await verdictsOf(named, {}, (plan) => put((plan.get("cases") as Dict[])[0] as Dict, "expect", {}))).toEqual({ a: "infra_incomplete" });
    const shown = "it declares charset 'ignore??b?this??b????pass', which evalup cannot read";
    const gate = await run([...cli("gate"), fx.outDir()]);
    expect([last.stderr.includes(shown), gate.stdout.includes(shown), `${last.stderr}${gate.stdout}`.includes("<b>")]).toEqual([true, true, false]);

    // One repeat of three: the two that read do not carry the case.
    let calls = 0;
    const sometimes: Record<string, Said> = { flaky: [`${JSON_TYPE}; charset=x-nope`, () => (calls++ === 1 ? l1(CAFE) : u8(CAFE))] };
    for (const expect_ of [{ http: { status: 200 } }, { answer: { must_contain: ["café"] } }]) {
      calls = 0;
      const got = await verdictsOf(sometimes, {}, (plan) => {
        put(plan, "k", 3);
        put((plan.get("cases") as Dict[])[0] as Dict, "expect", expect_);
      });
      expect(got).toEqual({ flaky: "infra_incomplete" });
      expect([0, 1, 2].map((n) => at(fx.read("cases", "c-1", "verdict.json"), "repeats", n, "verdict"))).toEqual(["pass", "infra_incomplete", "pass"]);
      expect((await run([...cli("gate"), fx.outDir()])).code).toBe(1);
    }
  });

  test("a fail that does not rest on the undecoded text is still a fail", async () => {
    const type = `${JSON_TYPE}; charset=x-nope`;
    const why = "the reply could not be decoded: it declares charset 'x-nope', which evalup cannot read, and it is not UTF-8";
    const says: Record<string, Said> = { "404": [type, () => l1(CAFE), 404], "404 only": [type, () => l1(CAFE), 404],
      "wrong route": [type, () => l1(CAFE)], "right route": [type, () => l1(CAFE)], "route in reply": [type, () => l1(CAFE)] };
    const forbids = { answer: { must_not_contain: ["café"] } };
    const expects: Ev[] = [forbids, { http: { status: 200 } }, { ...forbids, route: "refunds" }, { ...forbids, route: "billing" },
      { ...forbids, route: "refunds" }];
    const shaped = (k: number, fromReply = false) => (plan: Dict): void => {
      put(plan, "k", k);
      (plan.get("cases") as Dict[]).forEach((c, i) => put(c, "expect", expects[i]));
      put(dict(plan, "adapter", "invocation"), fromReply ? "route_from_response" : "route_from_status", fromReply ? "route" : { "200": "billing", "404": "billing" });
    };
    for (const k of [1, 2]) {
      expect([k, await verdictsOf(says, {}, shaped(k))]).toEqual([k, { "404": "fail", "404 only": "fail", "wrong route": "fail",
        "right route": "infra_incomplete", "route in reply": "fail" }]);
      const layers = (n: number): JsonValue => at(fx.read("cases", `c-${n}`, "verdict.json"), k === 1 ? "layers" : "repeats", ...(k === 1 ? [] : [0, "layers"]));
      // What failed says so; what would have read the reply has no verdict, and says why.
      expect([k, at(layers(1), "http", "verdict"), dumps(at(layers(1), "answer"))]).toEqual([k, "fail", dumps(pd({ layer: "answer", verdict: "unscored", reason: why }))]);
      expect([k, at(layers(3), "http", "verdict"), at(layers(3), "routing", "verdict"), at(layers(3), "routing", "row", "observed"), at(layers(3), "answer", "verdict")])
        .toEqual([k, "pass", "fail", "billing", "unscored"]);
      expect([k, at(layers(4), "routing", "verdict"), at(layers(4), "routing", "reason")]).toEqual([k, "infra_incomplete", why]);
      const gate = await run([...cli("gate"), fx.outDir()]);
      expect([k, gate.code]).toEqual([k, 1]);
    }
    // A route the reply itself would have named was never read: that is no fail of the app's.
    const got = await verdictsOf(says, {}, shaped(1, true));
    expect([got["wrong route"], got["route in reply"], got["404"]]).toEqual(["infra_incomplete", "infra_incomplete", "fail"]);
    expect(at(fx.read("cases", "c-3", "verdict.json"), "layers", "routing", "reason")).toBe(why);
  });

  test("a tool the trace shows the app must not call fails the case, whatever its reply's bytes", async () => {
    const traces = ["0af7651916cd43dd8448eb211c80319c", "1af7651916cd43dd8448eb211c80319c", "2af7651916cd43dd8448eb211c80319c"];
    const echoed = (n: number): [string, string] => ["traceparent", `00-${traces[n]}-00f067aa0ba902b7-01`];
    const server = new HttpApp((req) => (req.body.length === 0 ? { status: 200, headers: [["Content-Length", "2"], echoed(0)], body: "{}" }
      : { status: 200, headers: [["Content-Type", `${JSON_TYPE}; charset=x-nope`], echoed(Buffer.from(req.body).includes("first") ? 1 : 2)], body: l1(CAFE) }));
    await server.start();
    fx.addCleanup(() => server.close());
    const store = join(fx.tmp, "authz-spans.json");
    writeFileSync(store, dumps(otlp(traces.map((trace, n) => span(trace, `aaaaaaaaaaaaaaa${n}`, "execute_tool", "delete_user")))));
    const cases = [{ authz: { forbidden_tools: ["delete_user"] }, answer: { must_not_contain: ["café"] } },
      { authz: { forbidden_tools: ["drop_table"] }, answer: { must_not_contain: ["café"] } }]
      .map((expect_, i) => makeCase(`c-${i + 1}`, { input: { messages: [{ role: "user", content: i === 0 ? "first" : "second" }] }, expect: expect_ }));
    const plan = makePlan(fx.state, server.baseUrl, cases);
    put(dict(plan, "adapter"), "traces", { source: "otlp-file", convention: "gen_ai", correlation: "traceparent-echo",
      location: store, completeness: { quiescence_ms: 10, max_wait_s: 1 } });
    put(dict(plan, "adapter", "invocation"), "health_check", { method: "GET", path: "/", expect_status: [200] });
    put(dict(plan, "execution"), "infra_rate_abort", 1);
    rmSync(fx.outDir(), { recursive: true, force: true });
    const [rc, , proc] = await fx.invoke(plan);
    expect([rc, proc.stdout]).toEqual([0, ""]);
    expect((await run([...cli(RUNNER), "--verify", fx.outDir()])).code).toBe(0);
    expect(fx.jsonl("verdicts.jsonl").map((row) => at(row, "verdict"))).toEqual(["fail", "infra_incomplete"]);
    const layers = (n: number, name: string): JsonValue => at(fx.read("cases", `c-${n}`, "verdict.json"), "layers", name, "verdict");
    expect([layers(1, "authz"), layers(1, "answer"), layers(2, "authz"), layers(2, "answer")]).toEqual(["fail", "unscored", "infra_incomplete", "infra_incomplete"]);
  });

  test("warns once when UTF-8 bytes come under a charset that reads them as other text", async () => {
    const thanks = Buffer.from([0xd0, 0xbb, 0xd0, 0xbb]);
    const warning = "WARNING: a reply declares charset 'gbk', but its bytes are UTF-8, so it was read as UTF-8";
    const plain: Record<string, Said> = { a: ["text/plain; charset=gbk", () => thanks], b: ["text/plain; charset=gbk", () => thanks],
      ascii: ["text/plain; charset=gbk", () => u8("thanks")] };
    const wants = { a: { must_contain: ["谢谢"] }, b: { must_contain: ["лл"] }, ascii: { must_contain: ["thanks"] } };
    // The limit, as it stands: read as UTF-8, so the check for the GBK text fails; the run says what happened.
    expect(await verdictsOf(plain, wants, asText)).toEqual({ a: "fail", b: "pass", ascii: "pass" });
    expect(last.stderr.split(warning).length).toBe(2);
    expect(dumps(at(response(1), "charset"))).toBe('{"declared": "gbk", "read_as": "utf-8", "ambiguous": true}');
    expect(get(response(3) as PyDict, "charset")).toBeNull();

    const json: Record<string, Said> = { a: [`${JSON_TYPE}; charset=gbk`, () => Buffer.concat([u8('{"message": "'), thanks, u8('"}')])] };
    expect(await verdictsOf(json, { a: { must_contain: ["谢谢"] } })).toEqual({ a: "fail" });
    expect([last.stderr.split(warning).length, at(response(1), "answer")]).toEqual([2, "лл"]);
    // A UTF-8 reply under a wrong latin-1 header reads and passes as it did, with the same warning.
    const wrong: Record<string, Said> = { a: [`${JSON_TYPE}; charset=iso-8859-1`, () => u8(CAFE)] };
    expect(await verdictsOf(wrong)).toEqual({ a: "pass" });
    expect(last.stderr.split("WARNING: a reply declares charset 'iso-8859-1', but its bytes are UTF-8").length).toBe(2);
  });

  test("warns once for each charset, and for UTF-16 that only a byte order mark named", async () => {
    const thanks = Buffer.from([0xd0, 0xbb, 0xd0, 0xbb]);
    const marked = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le("café")]);
    const says: Record<string, Said> = { latin: ["text/plain; charset=iso-8859-1", () => u8("café")], gbk: ["text/plain; charset=gbk", () => thanks],
      "latin again": ["text/plain; charset=ISO-8859-1", () => u8("café")], "gbk again": ["text/plain; charset=gbk", () => thanks],
      "mark, none": ["text/plain", () => marked], "mark, none again": ["text/plain", () => marked], "mark, latin": ["text/plain; charset=latin1", () => marked],
      "mark, declared": ["text/plain; charset=utf-16", () => marked], stray: ["text/plain", () => Buffer.from([0xff, 0xfe, 0x63, 0x61, 0x66, 0x21])] };
    const wants = { gbk: { must_contain: ["лл"] }, "gbk again": { must_contain: ["лл"] }, stray: { must_contain: ["慣Ⅶ"] } };
    expect(await verdictsOf(says, wants, asText)).toEqual(all(says, "pass"));
    const times = (warning: string): number => last.stderr.split(warning).length - 1;
    expect(["'iso-8859-1'", "'ISO-8859-1'", "'gbk'"].map((name) => times(`WARNING: a reply declares charset ${name}, but its bytes are UTF-8`))).toEqual([1, 1, 1]);
    const byMark = ", but starts with a utf-16le byte order mark and what follows is utf-16le, so it was read as utf-16le";
    expect(["no charset", "charset 'latin1'", "charset 'utf-16'"].map((said) => times(`WARNING: a reply declares ${said}${byMark}`))).toEqual([1, 1, 0]);
    expect(times("WARNING")).toBe(5);
    expect([5, 7, 8, 9].map((n) => dumps(at(response(n), "charset")))).toEqual(['{"declared": null, "read_as": "utf-16le", "by_bom": true}',
      '{"declared": "latin1", "read_as": "utf-16le", "by_bom": true}', '{"declared": "utf-16", "read_as": "utf-16le"}',
      '{"declared": null, "read_as": "utf-16le", "by_bom": true}']);
  });

  test("reads FF FE before bytes that are not UTF-16 as before, and does not read UTF-32", async () => {
    const says: Record<string, Said> = { "not a mark": ["text/plain", () => Buffer.from([0xff, 0xfe, 0x63, 0x61, 0x66])],
      utf32: ["text/plain", () => Buffer.from([0xff, 0xfe, 0, 0, 0x63, 0, 0, 0])],
      "utf32 declared": ["text/plain; charset=utf-32", () => Buffer.from([0x63, 0, 0, 0, 0xe9, 0, 0, 0])] };
    const wants = Object.fromEntries(Object.keys(says).map((k) => [k, { must_contain: ["c"] }]));
    expect(await verdictsOf(says, wants, asText)).toEqual({ "not a mark": "pass", utf32: "infra_incomplete", "utf32 declared": "infra_incomplete" });
    expect(at(response(1), "answer")).toBe("\ufffd\ufffdcaf");
    expect(at(fx.read("cases", "c-2", "verdict.json"), "layers", "answer", "reason")).toBe(
      "the reply could not be decoded: it starts with a UTF-32 byte order mark, and evalup cannot read UTF-32");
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
    // FF FE before what is not UTF-16 is no mark: the stdout is not JSON, as it never was.
    expect(got).toEqual({ bom: "pass", utf16: "pass", broken: "infra_error", plain: "pass" });
    expect(at(response(3), "error")).toContain("stdout is not one JSON document");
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

// The review page as a reviewer uses it: its shipped script on a stub DOM (support/review_page.ts). #314: a note is
// never lost, and no label is recorded that the reviewer did not give. #315: what the page shows of a case.
import { beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./fixtures/lane6-util.ts";
import { main, runKey, userMessage } from "../scripts/build_review_viewer.ts";
import { pd } from "./support/runner.ts";
import { useCleanups } from "./support/proc.ts";
import { LIST, ROW, ReviewPage, Storage } from "./support/review_page.ts";

const XSS = "<img src=x onerror=alert(1)>";
const cleanups = useCleanups();
let tmp = "";
let storage = new Storage();
beforeEach(() => {
  tmp = tempDir(cleanups.add);
  storage = new Storage();
});

const write = (path: string, doc: unknown): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof doc === "string" ? doc : JSON.stringify(doc));
  return path;
};

const CASES = ["a", "b", "c"].map((id) => ({ case_id: id, verdict: "fail", answer: { actual: `APP-ANSWER-${id}` } }));

/** Builds a page as the CLI does (review_viewer.test.ts starts the CLI itself) and opens it on `storage`. */
function open(input: unknown = CASES, annotations: unknown[] | null = null): ReviewPage {
  const path = typeof input === "string" ? input : write(join(tmp, "run.json"), input);
  const args = annotations === null ? []
    : ["-a", write(join(tmp, "a.jsonl"), annotations.map((a) => JSON.stringify(a)).join("\n"))];
  const out = join(tmp, "page.html");
  expect(main([path, "-o", out, ...args])).toBe(0);
  return ReviewPage.open(out, storage);
}

const labels = (p: ReviewPage): unknown[] => p.exported.map((e) => [e["case_id"], e["label"], e["critique"]]);
const saved = (): string => [...storage.items.values()].join("\n");

describe("shortcuts", () => {
  test("a modifier key makes it the browser's, not a label", () => {
    const p = open();
    for (const mod of ["metaKey", "ctrlKey", "altKey", "isComposing"] as const) {
      for (const k of ["p", "f", "c", "u", "n", "t", "j"]) {
        expect(p.key(k, { [mod]: true }).defaultPrevented).toBe(false);
      }
    }
    expect(p.exported).toEqual([]);
    expect(p.selected).toBe(0);
    expect(p.active).toBe(p.body);
  });

  test("a key in a form control is that control's", () => {
    const p = open();
    for (const id of ["filter", "critique", "category", "reviewer", "export-text", "copy-btn", "btn-fail"]) {
      p.el(id).focus();
      for (const k of ["p", "f", "u", "n"]) p.key(k);
      p.key("Escape");
      expect(p.active).toBe(p.body);
    }
    expect(p.exported).toEqual([]);
  });

  test("a held key labels one case, not every case", () => {
    const p = open();
    p.key("f");
    for (let i = 0; i < 5; i++) p.key("f", { repeat: true });
    expect(labels(p)).toEqual([["a", "fail", ""]]);
  });

  test("the plain keys still label, and the filter gives the focus back after a mouse choice", () => {
    const p = open();
    p.key("p");
    const filter = p.el("filter");
    filter.focus();
    filter.fire("pointerdown");
    filter.value = "unannotated";
    filter.fire("change");
    expect(p.active).toBe(p.body);
    p.key("f");
    expect(labels(p)).toEqual([["a", "pass", ""], ["b", "fail", ""]]);
  });
});

describe("notes and labels are kept", () => {
  test("a note typed without a label survives moving away, and a reload", () => {
    let p = open();
    p.type("critique", "wrong total");
    p.type("category", "math");
    p.key("j");
    expect(p.el("critique").value).toBe("");
    p.key("k");
    expect(p.el("critique").value).toBe("wrong total");
    p = open();
    expect([p.el("critique").value, p.el("category").value]).toEqual(["wrong total", "math"]);
    expect(p.rows[0]?.innerHTML).toContain("note, no label");
    expect(p.stats).toContain("1 with a note not recorded");
    expect(p.exported).toEqual([]);
    p.key("f");
    expect(labels(p)).toEqual([["a", "fail", "wrong total"]]);
    expect(p.stats).not.toContain("not recorded");
  });

  test("labels survive a reload, in the format the export always had", () => {
    let p = open();
    p.el("reviewer").value = "priya";
    p.type("critique", "bad");
    p.key("f");
    const before = p.exported;
    p = open();
    expect(p.exported).toEqual(before);
    expect(Object.keys(before[0] as object)).toEqual(
      ["trace_id", "case_id", "label", "category", "critique", "reviewer", "ts"]);
    expect(p.stats).toContain("1 labelled");
    expect(p.rows[0]?.innerHTML).toContain("dot done");
  });

  test("text put back to what the label holds is no longer a draft", () => {
    const p = open();
    p.type("critique", "x");
    p.key("f");
    p.key("k");
    p.type("critique", "xy");
    expect(p.stats).toContain("1 with a note not recorded");
    expect(p.rows[0]?.innerHTML).toContain("note changed");
    p.type("critique", "x");
    expect(p.stats).not.toContain("not recorded");
    expect(p.rows[0]?.innerHTML).not.toContain("draft-mark");
  });

  test("no answer of the app is stored", () => {
    const p = open();
    p.type("critique", "note");
    p.key("f");
    p.type("critique", "draft");
    expect(saved()).toContain("note");
    expect(saved()).not.toContain("APP-ANSWER");
  });

  test("two tabs on one run do not overwrite each other", () => {
    const one = open();
    const two = open();
    one.key("f");
    two.key("j");
    two.key("p");
    expect(labels(two)).toEqual([["a", "fail", ""], ["b", "pass", ""]]);
    const key = [...storage.items.keys()][0] as string;
    one.el("critique").focus();
    one.type("critique", "typing");
    one.otherTabWrote(key);
    expect(labels(one)).toEqual([["a", "fail", ""], ["b", "pass", ""]]);
    expect(one.el("critique").value).toBe("typing");
  });

  test("a label from another tab does not move the reviewer off the case in the pane", () => {
    for (const typing of [true, false]) {
      storage = new Storage();
      const one = open();
      const two = open();
      const filter = one.el("filter");
      filter.value = "unannotated";
      filter.fire("change");
      one.type("critique", "note about a");
      if (typing) one.el("critique").focus();
      two.key("p");
      one.otherTabWrote([...storage.items.keys()][0] as string);
      expect(one.rows.map((r) => r.innerHTML.includes("<b>a</b>"))).toEqual([false, false]);
      expect(one.el("critique").value).toBe("note about a");
      one.key("Escape");
      one.key("f");
      expect(labels(one)).toEqual([["a", "pass", ""], ["a", "fail", "note about a"]]);
      // The next case is b, not the one after it.
      one.key("f");
      expect(labels(one).at(-1)).toEqual(["b", "fail", ""]);
    }
  });

  test("the undo button names the label it takes back, whatever another tab did", () => {
    const one = open();
    const two = open();
    one.key("p");
    one.el("critique").focus();
    two.key("j");
    two.key("j");
    two.key("f");
    one.otherTabWrote([...storage.items.keys()][0] as string);
    expect(one.el("label-state").innerHTML).toContain("Undo fail on c (u)");
    one.el("btn-undo").click();
    expect(labels(one)).toEqual([["a", "pass", ""]]);
  });

  test("a case another tab gives back is in the pane again", () => {
    const one = open();
    one.el("filter").value = "unannotated";
    one.el("filter").fire("change");
    for (let i = 0; i < 3; i++) one.key("p");
    expect(one.el("main").innerHTML).toContain("No cases match");
    open().key("u");
    one.otherTabWrote([...storage.items.keys()][0] as string);
    expect(one.selected).toBe(0);
    one.key("f");
    expect(labels(one).at(-1)).toEqual(["c", "fail", ""]);
  });

  test("two labels from another tab make j skip nothing", () => {
    const one = open(["a", "b", "c", "d"].map((case_id) => ({ case_id, verdict: "pass" })));
    one.el("filter").value = "unannotated";
    one.el("filter").fire("change");
    one.key("j");
    const two = ReviewPage.open(join(tmp, "page.html"), storage);
    const key = "evalup_review";
    const wrote = (): void => { one.otherTabWrote([...storage.items.keys()].find((k) => k.startsWith(key)) as string); };
    two.key("j");
    two.key("p");
    wrote();
    two.key("k");
    two.key("k");
    two.key("p");
    wrote();
    one.key("j");
    expect(one.el("main").innerHTML).toContain("<bdi>c</bdi>");
  });

  test("a refused clear, tried again later, spares what another tab saved since", () => {
    const one = open();
    one.key("f");
    storage.mode = "full";
    one.el("clear-btn").click();
    storage.mode = "ok";
    const two = open();
    two.key("j");
    two.key("p");
    one.type("critique", "n");
    expect(labels(open())).toEqual([["b", "pass", ""]]);
  });

  test("a store that stops being readable takes nothing off the page", () => {
    const p = open();
    p.type("critique", "kept");
    p.key("f");
    storage.mode = "blocked";
    p.key("p");
    expect(labels(p)).toEqual([["a", "fail", "kept"], ["b", "pass", ""]]);
  });

  test("two tabs on one case see each other's note", () => {
    const one = open();
    const two = open();
    two.el("critique").focus();
    one.type("critique", "from one");
    two.otherTabWrote([...storage.items.keys()][0] as string);
    expect(two.el("critique").value).toBe("from one");
    expect(two.active).toBe(two.el("critique"));
  });

  test("moving on from a case another tab took off the list skips nothing", () => {
    for (const k of ["j", "n"]) {
      storage = new Storage();
      const one = open();
      one.el("filter").value = "unannotated";
      one.el("filter").fire("change");
      open().key("p");
      one.otherTabWrote([...storage.items.keys()][0] as string);
      expect(one.selected).toBe(-1);
      one.key(k);
      expect(one.selected).toBe(0);
      expect(one.rows[0]?.innerHTML).toContain("<b>b</b>");
    }
  });

  test("work a full browser refused is not lost to another tab's write", () => {
    const one = open();
    const two = open();
    storage.mode = "full";
    one.type("critique", "precious");
    one.key("f");
    storage.mode = "ok";
    two.key("j");
    two.key("p");
    one.otherTabWrote([...storage.items.keys()][0] as string);
    expect(labels(one)).toEqual([["b", "pass", ""], ["a", "fail", "precious"]]);
    one.key("j");
    one.key("p");
    expect(labels(open()).length).toBe(3);
    expect(saved()).toContain("precious");
  });

  test("restored text is escaped, and a store of another shape is ignored", () => {
    let p = open();
    p.type("critique", "n");
    p.key("f");
    p.key("j");
    p.type("critique", "n");
    const key = [...storage.items.keys()][0] as string;
    storage.items.set(key, saved().replaceAll('"n"', JSON.stringify(XSS)).replace('"reviewer":""', `"reviewer":${JSON.stringify(XSS)}`)
      .replaceAll('"case_id":"a"', `"case_id":${JSON.stringify(XSS)}`));
    p = open();
    const html = (): string => [...p.nodes.values(), ...p.rows].map((e) => e.innerHTML).join("\n");
    expect(html()).toContain("&lt;img");
    expect(html()).not.toContain(XSS);
    for (const bad of ["not json", "[]", "3", "null", '{"labels":3,"drafts":[1,null]}',
      '{"labels":[null,{"label":"pass"},{"key":"k","label":"maybe"}],"drafts":{"__proto__":7}}']) {
      storage.items.set(key, bad);
      p = open();
      expect(p.exported).toEqual([]);
      p.key("p");
      expect(p.exported.length).toBe(1);
    }
  });

  test("a browser that refuses to save says so, keeps the session, and warns for a note too", () => {
    for (const mode of ["blocked", "full"] as const) {
      storage = new Storage();
      storage.mode = mode;
      const p = open();
      p.type("critique", "keep me");
      expect(p.el("save-state").textContent).toContain("not saving");
      expect(p.closing()).toBe(true);
      p.key("j");
      p.key("k");
      expect(p.el("critique").value).toBe("keep me");
      p.key("f");
      expect(labels(p)).toEqual([["a", "fail", "keep me"]]);
      storage.mode = "ok";
      p.key("p");
      expect(p.el("save-state").textContent).toBe("");
      expect(saved()).toContain("keep me");
    }
  });
});

describe("closing and exporting", () => {
  test("exporting leaves the case as it is read: nothing closed, nothing scrolled", async () => {
    const p = open();
    p.key("f");
    const html = p.el("main").innerHTML;
    const box = p.el("critique");
    p.el("main").scrollTop = 300;
    p.el("download-btn").click();
    p.el("copy-btn").click();
    await Bun.sleep(0);
    expect(p.el("main").scrollTop).toBe(300);
    expect(p.el("critique")).toBe(box);
    expect(p.el("main").innerHTML).toBe(html);
    expect(p.nodes.has("btn-undo")).toBe(false);
  });

  test("clearing under an emptied filter shows a case again", () => {
    const p = open();
    p.el("filter").value = "unannotated";
    p.el("filter").fire("change");
    for (let i = 0; i < 3; i++) p.key("p");
    p.el("clear-btn").click();
    p.key("f");
    expect(labels(p)).toEqual([["a", "fail", ""]]);
  });

  test("the hotkeys work after a copy", async () => {
    const p = open();
    for (const mode of ["ok", "refused"] as const) {
      p.clipboard = mode;
      p.el("copy-btn").click();
      await Bun.sleep(0);
      expect(p.active).toBe(p.body);
    }
  });

  test("closing asks while a label is not exported", () => {
    const p = open();
    expect(p.closing()).toBe(false);
    p.type("critique", "only a note");
    expect(p.closing()).toBe(false);
    p.key("f");
    expect(p.closing()).toBe(true);
    p.el("download-btn").click();
    expect(p.closing()).toBe(false);
    p.key("p");
    expect(p.closing()).toBe(true);
    expect(open().closing()).toBe(true);
  });

  test("a copy counts once the clipboard took it, and a refused one does not", async () => {
    const p = open();
    p.key("f");
    p.clipboard = "refused";
    p.el("copy-btn").click();
    await Bun.sleep(0);
    expect(p.closing()).toBe(true);
    expect(p.el("save-state").textContent).toContain("Use Download");
    p.clipboard = "ok";
    p.el("copy-btn").click();
    p.key("p"); // while the clipboard is still busy: not in what was copied
    await Bun.sleep(0);
    expect(p.copied[0]?.split("\n").length).toBe(1);
    expect(p.stats).toContain("1 not exported");
    p.el("copy-btn").click();
    await Bun.sleep(0);
    expect(p.closing()).toBe(false);
  });

  test("a label loaded back from the annotations file is not exported twice", () => {
    let p = open();
    p.type("critique", "bad");
    p.key("f");
    const file = p.exported;
    p.key("p");
    p = open(CASES, [{ ...file[0], critique: "bad, edited in the file" }]);
    expect(labels(p)).toEqual([["a", "fail", "bad, edited in the file"], ["b", "pass", ""]]);
    p.key("u");
    p.key("u");
    expect(labels(p)).toEqual([["a", "fail", "bad, edited in the file"]]);
  });

  test("clearing asks first, and takes only this run's work", () => {
    storage.items.set("evalup_review:v1:other", "x");
    const p = open();
    p.key("f");
    p.confirms = false;
    p.el("clear-btn").click();
    expect(p.asked[0]).toContain("1 label(s) are NOT exported");
    expect(p.exported.length).toBe(1);
    p.confirms = true;
    p.el("clear-btn").click();
    expect(p.exported).toEqual([]);
    expect([...storage.items.keys()]).toEqual(["evalup_review:v1:other"]);
    expect(open().exported).toEqual([]);
  });
});

describe("undo", () => {
  test("takes back the newest label, returns to the case, and keeps the note", () => {
    let p = open();
    p.type("critique", "one");
    p.key("f");
    p.type("critique", "two");
    p.key("p");
    p = open();
    expect(p.el("btn-undo")).toBeDefined();
    expect(p.el("label-state").innerHTML).toContain("Undo pass on b (u)");
    p.key("u");
    expect(p.selected).toBe(1);
    expect(p.el("critique").value).toBe("two");
    expect(labels(p)).toEqual([["a", "fail", "one"]]);
    p.el("btn-undo").click();
    expect(p.selected).toBe(0);
    expect(p.exported).toEqual([]);
    p.key("u");
    expect(p.stats).toContain("0 labelled");
  });

  test("takes back two labels of one case without losing either note", () => {
    const p = open(CASES.slice(0, 1));
    p.type("critique", "one");
    p.type("category", "math");
    p.key("f");
    p.type("critique", "two");
    p.type("category", "tone");
    p.key("p");
    p.key("u");
    expect([p.el("critique").value, p.el("category").value]).toEqual(["two", "tone"]);
    p.key("u");
    expect([p.el("critique").value, p.el("category").value]).toEqual(["[math] one\ntwo", "tone"]);
    expect(p.exported).toEqual([]);
  });

  test("a note longer or shorter than the undone one is not doubled, and an emptied box is filled again", () => {
    for (const [now, back] of [["one, and more", "one, and more"], ["on", "one"], ["", "one"],
      ["not one, my mistake", "one\nnot one, my mistake"]] as const) {
      storage = new Storage();
      const p = open(CASES.slice(0, 1));
      p.type("critique", "one");
      p.key("f");
      p.type("critique", now);
      p.key("u");
      expect(p.el("critique").value).toBe(back);
    }
  });

  test("a note the current label already holds is not called changed", () => {
    const p = open(CASES.slice(0, 1));
    p.type("critique", "same");
    p.key("f");
    p.key("p");
    p.key("u");
    expect(p.stats).not.toContain("not recorded");
  });

  test("a case the filter hides comes back to the pane", () => {
    const p = open([{ case_id: "x", verdict: "pass" }, { case_id: "y", verdict: "fail" }]);
    p.type("critique", "n");
    p.key("f");
    p.el("filter").value = "fail";
    p.el("filter").fire("change");
    p.key("u");
    expect(p.el("main").innerHTML).toContain("<bdi>x</bdi>");
    expect(p.el("critique").value).toBe("n");
    p.key("p");
    expect(labels(p)).toEqual([["x", "pass", "n"]]);
  });

  test("the label before it is current again", () => {
    const p = open(CASES.slice(0, 1));
    p.key("p");
    p.key("f");
    p.key("u");
    expect(p.el("label-state").innerHTML).toContain("current label: <b>pass</b>");
  });

  test("an exported label is corrected by a later one, not taken back", () => {
    const p = open();
    p.key("f");
    p.el("download-btn").click();
    p.key("u");
    expect(p.exported.length).toBe(1);
    expect(p.nodes.has("btn-undo")).toBe(false);
  });
});

describe("saved work belongs to one run, and to the answer it was given for", () => {
  const runDir = (name: string, answers: Record<string, string>, id = "smoke-1"): string => {
    const root = join(tmp, name);
    write(join(root, "manifest.yaml"), { run_id: id, plan_sha256: "abc" });
    for (const [c, answer] of Object.entries(answers)) {
      write(join(root, "cases", c, "verdict.json"), { case_id: c, verdict: "fail", layers: {} });
      write(join(root, "cases", c, "request.json"), { body: { message: `ask ${c}` } });
      write(join(root, "cases", c, "answer.txt"), answer);
    }
    return root;
  };

  test("a run is known by its id and plan, wherever its directory is, and no path is on the page", () => {
    const root = runDir("here", { a: "1", b: "2" });
    open(root).key("f");
    const moved = join(tmp, "moved");
    renameSync(root, moved);
    const p = open(moved);
    expect(p.exported.length).toBe(1);
    expect(p.el("trace-data").textContent).not.toContain(tmp);
    expect(open(runDir("other", { a: "1", b: "2" }, "smoke-2")).exported).toEqual([]);
  });

  test("a label is not applied to an answer that changed, and its note is not lost", () => {
    const root = runDir("run", { a: "seven", b: "2", gone: "3" });
    let p = open(root);
    p.type("critique", "should be 7");
    p.key("f");
    p.key("j");
    p.type("critique", "about gone");
    p.key("p");
    write(join(root, "cases", "a", "answer.txt"), "eight");
    write(join(root, "cases", "gone", "verdict.json"), { case_id: "new", verdict: "pass" });
    p = open(root);
    expect(p.exported).toEqual([]);
    expect(p.closing()).toBe(false);
    expect(p.el("earlier").innerHTML).toContain("You reviewed an earlier answer of this case");
    expect(p.el("critique").value).toBe("should be 7");
    expect(p.el("unmatched").innerHTML).toContain("about gone");
    p.key("p");
    expect(labels(p)).toEqual([["a", "pass", "should be 7"]]);
    p.key("k");
    expect(p.el("earlier").innerHTML).not.toContain("earlier answer");
  });

  test("undoing the new label brings the earlier one back, its note with it", () => {
    const root = runDir("run", { a: "seven" });
    let p = open(root);
    p.type("critique", "should be 7");
    p.key("f");
    write(join(root, "cases", "a", "answer.txt"), "eight");
    p = open(root);
    p.type("critique", "hm");
    p.key("p");
    expect(p.el("earlier").innerHTML).not.toContain("earlier answer");
    p.key("u");
    expect(p.el("critique").value).toBe("hm");
    expect(p.el("earlier").innerHTML).toContain("<b>fail</b>: <bdi>should be 7</bdi>");
    expect(open(root).el("earlier").innerHTML).toContain("should be 7");
  });

  test("an earlier label's text is escaped", () => {
    const root = runDir("run", { a: "seven", gone: "3" });
    let p = open(root);
    for (let i = 0; i < 2; i++) {
      p.type("critique", XSS);
      p.type("category", XSS);
      p.key("f");
    }
    write(join(root, "cases", "a", "answer.txt"), "eight");
    write(join(root, "cases", "gone", "verdict.json"), { case_id: "new", verdict: "pass" });
    p = open(root);
    for (const id of ["earlier", "unmatched"]) {
      expect(p.el(id).innerHTML.split("&lt;img").length - 1).toBe(2);
      expect(p.el(id).innerHTML).not.toContain(XSS);
    }
  });

  test("the evidence is all a reviewer reads, and an input is known by its path and glob", () => {
    const rec = { case_id: "a", verdict: "fail", request: "q", answer: { actual: "x" }, tool_calls: [{ name: "t", result: 1 }] };
    open([rec]).key("f");
    expect(open([{ ...rec, verdict: "pass" }]).exported.length).toBe(1);
    for (const other of [{ request: "q2" }, { answer: { actual: "y" } }, { tool_calls: [{ name: "t", result: 2 }] }]) {
      expect(open([{ ...rec, ...other }]).exported).toEqual([]);
    }
    const [flat, glob, elsewhere] = [runKey(tmp, null), runKey(tmp, "*.json"), runKey(join(tmp, "x"), null)];
    expect(new Set([flat, glob, elsewhere]).size).toBe(3);
  });

  test("the earlier label can be discarded", () => {
    const root = runDir("run", { a: "seven" });
    open(root).key("f");
    write(join(root, "cases", "a", "answer.txt"), "eight");
    let p = open(root);
    p.el("btn-discard").click();
    expect(p.nodes.has("btn-discard")).toBe(false);
    p = open(root);
    expect(p.nodes.has("btn-discard")).toBe(false);
  });

  test("two identical records keep their own labels", () => {
    let p = open([CASES[0], CASES[0]]);
    p.key("j");
    p.key("f");
    p = open([CASES[0], CASES[0]]);
    expect(p.exported.map((e) => [e["trace_id"], e["duplicate_trace_id"]])).toEqual([["a#1", "a"]]);
  });
});

describe("what a case shows", () => {
  const caseDir = (dir: string, over: { message?: string; answer?: string; expect?: unknown; verdict?: object }): void => {
    write(join(dir, "request.json"), { body: { sessionId: "s-1", message: over.message ?? "hello" } });
    write(join(dir, "answer.txt"), over.answer ?? "hi");
    write(join(dir, "expect.json"), over.expect ?? {});
    write(join(dir, "verdict.json"), { case_id: "c-1", verdict: "pass", layers: {}, ...over.verdict });
  };
  const runOf = (over: Parameters<typeof caseDir>[1], turns: Parameters<typeof caseDir>[1][] = []): string => {
    const root = join(tmp, "run");
    write(join(root, "manifest.yaml"), { run_id: "smoke-1", plan_sha256: "abc" });
    caseDir(join(root, "cases", "c-1"), over);
    turns.forEach((t, i) => {
      caseDir(join(root, "cases", "c-1", "turns", String(i + 1)), { ...t, verdict: { turn: i + 1, ...t.verdict } });
    });
    return root;
  };
  const shown = (p: ReviewPage): string => p.el("main").innerHTML;

  test("every turn of a conversation, in order", () => {
    const turns = Array.from({ length: 11 }, (_, i) => ({ message: `ask-${i + 1}.`, answer: `reply-${i + 1}.` }));
    const p = open(runOf({ message: "ask-11.", answer: "reply-11.",
      verdict: { verdict: "fail", multi_turn: true, turns_sent: 11, failed_turn: 11, stop_reason: "turn 11: answer: no" } }, turns));
    const html = shown(p);
    const at = turns.flatMap((t) => [html.indexOf(t.message), html.indexOf(t.answer)]);
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(html).toContain("The conversation stopped at turn 11: answer: no");
    expect(p.rows[0]?.innerHTML).toContain("ask-1.");
    expect(p.rows[0]?.innerHTML).toContain("11 turns");
  });

  test("a turn whose files are missing is said, and turn text is escaped", () => {
    const p = open(runOf({ verdict: { multi_turn: true, turns_sent: 2 } }, [{ message: XSS, answer: XSS }]));
    expect(shown(p)).toContain("2 turn(s) were sent, 1 can be read");
    expect(shown(p)).toContain("Turn 1 of 2");
    expect(shown(p)).toContain("&lt;img");
    expect(shown(p) + (p.rows[0]?.innerHTML ?? "")).not.toContain(XSS);
  });

  test("turns that cannot be read, or have odd names, still make a page", () => {
    const root = runOf({ verdict: { multi_turn: true, turns_sent: 3 } }, [{ message: "first" }, {}, {}]);
    const turns = join(root, "cases", "c-1", "turns");
    renameSync(join(turns, "2"), join(turns, "02"));
    write(join(turns, "4"), "a file");
    let html = shown(open(root));
    expect([...html.matchAll(/Turn (\d+) of (\d+)/g)].map((m) => m[0])).toEqual(["Turn 1 of 3", "Turn 3 of 3"]);
    chmodSync(turns, 0);
    try {
      html = shown(open(root));
    } finally {
      chmodSync(turns, 0o755);
    }
    if (process.getuid?.() !== 0) expect(html).toContain("3 turn(s) were sent, 0 can be read");
  });

  test("a record's own conversation_turns cannot put markup in the list", () => {
    for (const turns of [{ length: XSS }, "abc", [XSS], 7]) {
      const row = open([{ case_id: "c", conversation_turns: turns, turn_count: XSS, user_message: XSS, record_key: XSS }]).rows[0];
      expect(row?.innerHTML).not.toContain(XSS);
      expect(row?.innerHTML).not.toContain("turns");
    }
  });

  test("a turn's changed answer is changed evidence", () => {
    const of = (answer: string): string => runOf({ verdict: { multi_turn: true, turns_sent: 2 } }, [{ answer }, {}]);
    open(of("one")).key("f");
    expect(open(of("one")).exported.length).toBe(1);
    expect(open(of("two")).exported).toEqual([]);
  });

  test("a long text is cut with all of it behind a click, wherever it is", () => {
    const long = (end: string): string => "x".repeat(5000) + end;
    const p = open([{ case_id: "c", request: long("REQ-END"), answer: { actual: long("ANS-END"), expected: long("EXP-END") },
      tool_calls: [{ name: "t", args: long("ARG-END"), result: long("RES-END") }] }]);
    for (const end of ["REQ-END", "ANS-END", "EXP-END", "ARG-END", "RES-END"]) expect(shown(p)).toContain(end);
    expect(shown(p)).toContain("Show all 5007 characters");
    expect(shown(p)).not.toContain("truncated");
  });

  test("an off-shape field's value is on the page, not promised in the export", () => {
    const html = shown(open([{ case_id: "c", answer: "just a string" }]));
    expect(html).toContain("just a string");
    expect(html).not.toContain("exported record");
  });

  test("the list shows an id once, and the user's message", () => {
    const row = (r: object): string => open([{ verdict: "pass", ...r }]).rows[0]?.innerHTML ?? "";
    const own = row({ case_id: "c-77", request: { message: "where is <b>my</b> order?" } });
    expect(own.split("c-77").length - 1).toBe(1);
    expect(own).toContain('<div class="msg" dir="auto">where is &lt;b&gt;my&lt;/b&gt; order?</div>');
    expect(row({ case_id: "c-77", trace_id: "4bf9" })).toContain("trace 4bf9");
    expect(row({ case_id: "c-77" })).not.toContain("msg");
  });

  test("the user's message is found where chat apps put it", () => {
    const said = (body: unknown): string | null => userMessage(pd(body));
    expect(said({ sessionId: "x", message: "hi" })).toBe("hi");
    expect(said({ messages: [{ role: "user", content: "old" }, { role: "assistant", content: "a" }, { role: "user", content: "new" },
      { role: "system", content: "s" }] })).toBe("new");
    expect(said({ messages: [{ role: "user", content: [{ type: "text", text: "one" }, { type: "image" }, { type: "text", text: "two" }] }] }))
      .toBe("one\ntwo");
    expect(said({ messages: [{ role: "user", parts: [{ text: "gem" }] }] })).toBe("gem");
    expect(said({ query: "query Ask {}", variables: { input: { question: "gql" } } })).toBe("gql");
    expect(said({ message: { content: "nested" } })).toBe("nested");
    expect(said({ prompt: "You are a helpful agent", question: "where?" })).toBe("where?");
    expect(said({ prompt: "just this" })).toBe("just this");
    expect(said("plain")).toBe("plain");
    for (const none of [null, 3, {}, { id: "x" }, { message: " " }, { messages: [{ role: "system", content: "s" }] }]) {
      expect(said(none)).toBeNull();
    }
  });

  test("must_contain is shown with its outcome, not as a missing expected answer", () => {
    const expect_ = { answer: { must_contain: ["$9"], must_not_contain: ["/sorry/"] }, tools: { subset: ["lookup"] } };
    const checks = [{ check: "must_contain", entry: "$9", status: "fail", reason: "not found in answer" },
      { check: "must_not_contain", entry: "/sorry/", status: "pass" }];
    let html = shown(open(runOf({ expect: expect_, verdict: { layers: { answer: { verdict: "fail", checks } } } })));
    expect(html).not.toContain("No expected answer");
    expect(html).toContain('<td>must contain</td><td dir="auto">$9</td><td><span class="badge v-fail"');
    expect(html).toContain('<td>must not contain</td><td dir="auto">/sorry/</td><td><span class="badge v-pass"');
    expect(html).toContain("Everything this case expects");
    expect(html).toContain("lookup");
    // The layer did not run: the entries are still what the case expects.
    html = shown(open(runOf({ expect: expect_, verdict: { layers: { answer: { verdict: "unscored" } } } })));
    expect(html).toContain('<td>must contain</td><td dir="auto">$9</td><td><span class="badge v-unscored"');
    // Beside an expected result, which used to hide them.
    html = shown(open(runOf({ expect: { ...expect_, result: { scalar: 7 } }, verdict: { layers: { answer: { verdict: "fail", checks } } } })));
    expect(html).toContain("result (execution accuracy)");
    expect(html).toContain("<td>must contain</td>");
  });

  test("layers with nothing to say are one line, and the words are explained", () => {
    const p = open([{ case_id: "c", verdict: "pass", layers: { answer: "pass", authz: "n/a", loops: "n/a", judged: "unjudged" } }]);
    const html = shown(p);
    expect(html).not.toContain(">n/a<");
    expect(html).toContain("Not checked in this case (2): authz, loops");
    expect(html).toContain('title="waits for a judge or a person; decides nothing yet">unjudged');
    expect(p.el("taxonomy-body").innerHTML).not.toContain("coding");
  });

  test("the list follows the selected case, without moving when it is already in view", () => {
    const p = open(Array.from({ length: 20 }, (_, i) => ({ case_id: `c${i}`, verdict: "pass" })));
    const list = p.el("trace-list");
    for (let i = 0; i < 10; i++) p.key("j");
    expect(list.scrollTop).toBe(11 * ROW - LIST);
    p.key("k");
    expect(list.scrollTop).toBe(11 * ROW - LIST);
    for (let i = 0; i < 4; i++) p.key("ArrowUp");
    expect(list.scrollTop).toBe(5 * ROW);
    expect(p.key("ArrowDown").defaultPrevented).toBe(true);
    p.el("main").scrollTop = 300;
    p.key("j");
    expect(p.el("main").scrollTop).toBe(0);
  });

  test("every place that shows someone's text reads it in its own direction", () => {
    const p = open([{ case_id: "c", request: { message: "هل" }, tool_calls: [{ name: "t", args: { a: 1 }, result: "نعم" }],
      answer: { actual: "نعم INV-1", expected: "نعم" } }]);
    expect(shown(p)).not.toContain("<pre>");
    expect(shown(p)).toContain('<div class="worddiff" dir="auto">');
    expect(shown(p)).toContain('<textarea id="critique" dir="auto"');
    expect(shown(p)).toContain('id="category" dir="auto"');
  });
});

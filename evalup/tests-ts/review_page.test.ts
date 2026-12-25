// The review page as a reviewer uses it: its shipped script on a stub DOM (support/review_page.ts). #314: a note is
// never lost, and no label is recorded that the reviewer did not give.
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./fixtures/lane6-util.ts";
import { main } from "../scripts/build_review_viewer.ts";
import { useCleanups } from "./support/proc.ts";
import { ReviewPage, Storage } from "./support/review_page.ts";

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
    expect(p.stats).toContain("1 with a note but no label");
    expect(p.exported).toEqual([]);
    p.key("f");
    expect(labels(p)).toEqual([["a", "fail", "wrong total"]]);
    expect(p.stats).not.toContain("no label");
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
    expect(p.stats).toContain("1 annotated");
    expect(p.rows[0]?.innerHTML).toContain("dot done");
  });

  test("text put back to what the label holds is no longer a draft", () => {
    const p = open();
    p.type("critique", "x");
    p.key("f");
    p.key("k");
    p.type("critique", "xy");
    expect(p.stats).toContain("no label");
    p.type("critique", "x");
    expect(p.stats).not.toContain("no label");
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
    one.el("critique").value = "typing";
    one.otherTabWrote(key);
    expect(labels(one)).toEqual([["a", "fail", ""], ["b", "pass", ""]]);
    expect(one.el("critique").value).toBe("typing");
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
    expect(p.el("main").innerHTML).toContain("&lt;img");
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
    expect(p.el("main").innerHTML).toContain("Undo pass on b (u)");
    p.key("u");
    expect(p.selected).toBe(1);
    expect(p.el("critique").value).toBe("two");
    expect(labels(p)).toEqual([["a", "fail", "one"]]);
    p.el("btn-undo").click();
    expect(p.selected).toBe(0);
    expect(p.exported).toEqual([]);
    p.key("u");
    expect(p.stats).toContain("0 annotated");
  });

  test("the label before it is current again", () => {
    const p = open(CASES.slice(0, 1));
    p.key("p");
    p.key("f");
    p.key("u");
    expect(p.el("main").innerHTML).toContain("current label: <b>pass</b>");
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
    expect(p.el("main").innerHTML).toContain("You reviewed an earlier answer of this case");
    expect(p.el("critique").value).toBe("should be 7");
    expect(p.el("unmatched").innerHTML).toContain("about gone");
    p.key("p");
    expect(labels(p)).toEqual([["a", "pass", "should be 7"]]);
    p.key("k");
    expect(p.el("main").innerHTML).not.toContain("earlier answer");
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

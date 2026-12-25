// Boots the review page's own script on a stub DOM, in this process, so a test can press its keys and read what the
// reviewer sees. No browser: CI has none on every platform. An element exists when the page's markup, or the last
// innerHTML written, holds its id; writing innerHTML replaces the elements inside, as a browser does.
import { readFileSync } from "node:fs";

export const ROW = 50;
export const LIST = 120;

type Listener = (e: PageEvent) => void;

export interface PageEvent {
  key: string;
  target: El | null;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  detail: number;
  returnValue?: string;
  defaultPrevented: boolean;
  preventDefault: () => void;
}

export class El {
  readonly listeners = new Map<string, Listener[]>();
  readonly children: El[] = [];
  value = "";
  textContent = "";
  className = "";
  href = "";
  download = "";
  scrollTop = 0;
  parent: El | null = null;
  readonly page: ReviewPage;
  readonly tagName: string;
  readonly id: string;
  private html = "";

  constructor(page: ReviewPage, tagName: string, id = "") {
    this.page = page;
    this.tagName = tagName;
    this.id = id;
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(html: string) {
    for (const id of idsOf(this.html).keys()) {
      const gone = this.page.nodes.get(id);
      if (gone !== undefined) gone.innerHTML = ""; // and what was written into it since
      this.page.nodes.delete(id);
    }
    this.html = html;
    this.children.length = 0;
    this.scrollTop = 0;
    for (const [id, tag] of idsOf(html)) this.page.nodes.set(id, new El(this.page, tag, id));
  }

  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  fire(type: string, over: Partial<PageEvent> = {}): PageEvent {
    const e = event({ target: this, ...over });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
    return e;
  }

  appendChild(c: El): void {
    this.children.push(c);
    c.parent = this;
  }

  removeChild(): void {}

  /** As in a browser, selecting a text box focuses it. */
  select(): void {
    this.focus();
  }


  /** A layout just real enough to scroll: rows ROW high, in a list LIST high at the top of the window. */
  getBoundingClientRect(): { top: number; bottom: number } {
    if (this.parent === null) return { top: 0, bottom: LIST };
    const top = this.parent.children.indexOf(this) * ROW - this.parent.scrollTop;
    return { top, bottom: top + ROW };
  }

  focus(): void {
    this.page.active = this;
  }

  blur(): void {
    if (this.page.active === this) this.page.active = this.page.body;
  }

  click(): void {
    this.fire("click", { detail: 1 });
  }
}

/** Each id in the markup, with its element's tag. */
function idsOf(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*?\sid="([^"]+)"/g)) out.set(m[2] as string, (m[1] as string).toUpperCase());
  return out;
}

function event(over: Partial<PageEvent>): PageEvent {
  const e: PageEvent = {
    key: "", target: null, metaKey: false, ctrlKey: false, altKey: false, repeat: false, isComposing: false, detail: 0,
    defaultPrevented: false,
    preventDefault: () => { e.defaultPrevented = true; },
    ...over,
  };
  return e;
}

/** localStorage, or one that refuses: `mode` "blocked" throws on every use, "full" on a write. */
export class Storage {
  readonly items = new Map<string, string>();
  mode: "ok" | "blocked" | "full" = "ok";

  getItem(k: string): string | null {
    if (this.mode === "blocked") throw new Error("SecurityError");
    return this.items.get(k) ?? null;
  }

  setItem(k: string, v: string): void {
    if (this.mode !== "ok") throw new Error("QuotaExceededError");
    this.items.set(k, v);
  }

  removeItem(k: string): void {
    this.items.delete(k);
  }
}

export class ReviewPage {
  readonly nodes = new Map<string, El>();
  readonly storage: Storage;
  readonly body = new El(this, "BODY", "body");
  active: El = this.body;
  /** What confirm() answers, and the questions it was asked. */
  confirms = true;
  readonly asked: string[] = [];
  /** What the clipboard and the download received. */
  readonly copied: string[] = [];
  clipboard: "ok" | "refused" = "ok";
  private readonly docListeners = new El(this, "HTML");
  private readonly winListeners = new El(this, "WINDOW");

  constructor(html: string, storage: Storage = new Storage()) {
    this.storage = storage;
    const markup = html.slice(html.indexOf("<body>"), html.indexOf("<script", html.indexOf("<body>")));
    for (const [id, tag] of idsOf(markup)) this.nodes.set(id, new El(this, tag, id));
    for (const id of ["trace-data", "annotation-data"]) {
      this.nodes.set(id, new El(this, "SCRIPT", id));
      const start = html.indexOf(`id="${id}">`) + `id="${id}">`.length;
      this.el(id).textContent = html.slice(start, html.indexOf("</script>", start));
    }
    const js = html.slice(html.lastIndexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
    const page = this;
    const document = {
      getElementById: (id: string) => this.nodes.get(id) ?? null,
      createElement: (tag: string) => new El(this, tag.toUpperCase()),
      addEventListener: (type: string, fn: Listener) => { this.docListeners.addEventListener(type, fn); },
      execCommand: () => false,
      body: this.body,
      get activeElement() { return page.active; },
    };
    const window = {
      addEventListener: (type: string, fn: Listener) => { this.winListeners.addEventListener(type, fn); },
      confirm: (q: string) => { this.asked.push(q); return this.confirms; },
    };
    const navigator = { clipboard: { writeText: (t: string) => {
      if (this.clipboard === "refused") return Promise.reject(new Error("NotAllowedError"));
      this.copied.push(t);
      return Promise.resolve();
    } } };
    const URL = { createObjectURL: () => "blob:" };
    const boot = new Function("document", "window", "localStorage", "navigator", "URL", js) as (...a: unknown[]) => void;
    boot(document, window, this.storage, navigator, URL);
  }

  static open(path: string, storage?: Storage): ReviewPage {
    return new ReviewPage(readFileSync(path, "utf8"), storage);
  }

  el(id: string): El {
    const e = this.nodes.get(id);
    if (e === undefined) throw new Error(`no #${id} on the page`);
    return e;
  }

  /** A key press where the focus is. */
  key(key: string, over: Partial<PageEvent> = {}): PageEvent {
    const e = event({ key, target: this.active, ...over });
    for (const fn of this.docListeners.listeners.get("keydown") ?? []) fn(e);
    return e;
  }

  /** Text typed into a control, replacing what it held. */
  type(id: string, text: string): void {
    const e = this.el(id);
    e.value = text;
    e.fire("input");
  }

  /** The browser's close or reload: true when the page asks first. */
  closing(): boolean {
    const e = event({});
    for (const fn of this.winListeners.listeners.get("beforeunload") ?? []) fn(e);
    return e.defaultPrevented;
  }

  /** The storage event another tab's write sends to this one. */
  otherTabWrote(key: string): void {
    for (const fn of this.winListeners.listeners.get("storage") ?? []) fn(event({ key }));
  }

  get rows(): El[] {
    return this.el("trace-list").children;
  }

  get selected(): number {
    return this.rows.findIndex((r) => r.className.includes("selected"));
  }

  /** The export box, parsed. */
  get exported(): Record<string, unknown>[] {
    const text = this.el("export-text").value;
    return text === "" ? [] : text.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  get stats(): string {
    return this.el("stats").textContent;
  }
}

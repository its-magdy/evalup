// No native RegExp in scripts/ (docs/ts-port-handoff.md §2, "No native RegExp on a user pattern").
//
// The rule. A user-supplied pattern is compiled and matched by scripts/_pyre.ts, never by `new RegExp`: Bun's
// engine returns a silent wrong "no match" on a runaway pattern, cannot be interrupted, and differs from Python
// on `$`, `\Z`, `\w \d \s \b`, captures in loops and unset backreferences. evalup's own patterns go through
// _pyre too, copied verbatim from the Python.
//
// The exception. A native regex literal is allowed only for an evalup-authored pattern with explicit ASCII
// classes, no `i` flag, none of `. $ \w \d \s \b`, no nested quantifier, and never on a decision a verdict
// depends on. Each one is listed in ALLOWED below, by file and by the literal's exact source text, with the
// reason; a porter who adds one adds the line in the same PR, and the reviewer reads it.
//
// What this test cannot see: `text.match("...")`, `text.search("...")` and `text.matchAll("...")` with a
// STRING argument compile a RegExp implicitly, and look the same as `_pyre`'s `pattern.match(text)`. Those are on
// the review checklist (§9.3), not here.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

interface Allowed {
  /** Path relative to evalup/, with forward slashes. */
  file: string;
  /** The literal as written, slashes and flags included, or the whole `new RegExp(...)` call's first line. */
  source: string;
  why: string;
}

// Stage 0b's character tests. The `\p{…}` ones are the only way to reach ICU's Unicode tables; each is
// anchored, single-character, flag `u` only, and its answer is then masked to CPython 3.11's Unicode 14 tables
// (tests-ts/golden/pystr.jsonl.gz checks every code point). They classify characters; no user pattern reaches
// them. Reviewed in #221.
const ALLOWED: Allowed[] = [
  {
    file: "scripts/_pyjson.ts",
    source: String.raw`/[^\x20-\x21\x23-\x5b\x5d-\x7e]/`,
    why: "json.dumps(ensure_ascii=True)'s escape test: explicit ASCII ranges, no flags",
  },
  {
    file: "scripts/_pyjson.ts",
    source: String.raw`/[\x00-\x1f\x22\x5c]/`,
    why: "json.dumps(ensure_ascii=False)'s escape test: explicit ASCII ranges, no flags",
  },
  {
    file: "scripts/_pynum.ts",
    source: String.raw`/^\p{Nd}/u`,
    why: "one code point's Unicode decimal digit category for int()/float(), masked to CPython's tables",
  },
  {
    file: "scripts/_pynum.ts",
    source: String.raw`/^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u`,
    why: "str.isprintable()'s category test for repr(), masked to CPython's tables",
  },
  {
    file: "scripts/_pystr.ts",
    source: String.raw`/^\p{L}/u`,
    why: "str.isalpha() for one code point, masked to CPython's tables",
  },
  {
    file: "scripts/_pystr.ts",
    source: String.raw`/^\p{N}/u`,
    why: "str.isnumeric()-family test for one code point, masked to CPython's tables",
  },
  {
    file: "scripts/_cookiejar.ts",
    source: String.raw`/[^\t\x20-\x7e\x80-\xff]/`,
    why: "what no header may hold: one explicit class over an app's Set-Cookie",
  },
  {
    file: "scripts/_cookiejar.ts",
    source: String.raw`/[?#]/`,
    why: "the end of a URL's path: one explicit class",
  },
  {
    file: "scripts/_cookiejar.ts",
    source: String.raw`/[\t\x20-\x2f\x3b-\x40\x5b-\x60\x7b-\x7e]+/`,
    why: "RFC 6265 §5.1.1's date delimiters, as the RFC lists them",
  },
  {
    file: "scripts/_cookiejar.ts",
    source: String.raw`/\r?\n[ \t]+/g`,
    why: "a folded header line: explicit characters, one quantifier each",
  },
];

const ROOT = join(import.meta.dir, "..");

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out.sort();
}

interface Finding {
  line: number;
  source: string;
}

const IDENT = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$";
// After one of these words a `/` starts a regex literal, not a division.
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield",
  "await",
]);

/** Every regex literal and every use of the RegExp constructor in TypeScript source. A small scanner: it skips
 *  comments, strings and template text (but scans `${...}`), and decides `/` by what precedes it. */
export function findNativeRegex(source: string): Finding[] {
  const found: Finding[] = [];
  let line = 1;
  let i = 0;
  let lastToken = ""; // the last significant token: a word, a number, or one punctuation character
  const templateDepth: number[] = []; // brace depth at which each open `${` closes
  let braces = 0;
  const n = source.length;

  const skipString = (quote: string): void => {
    i += 1;
    while (i < n && source[i] !== quote) {
      if (source[i] === "\\") i += 1;
      if (source[i] === "\n") line += 1;
      i += 1;
    }
    i += 1;
  };
  const skipTemplateText = (): void => {
    // from just after a backtick or a closing `}` of an interpolation, to the next `${` or closing backtick
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\n") line += 1;
      if (ch === "`") {
        i += 1;
        lastToken = ")";
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        braces += 1;
        templateDepth.push(braces);
        lastToken = "{";
        return;
      }
      i += 1;
    }
  };

  while (i < n) {
    const ch = source[i] as string;
    if (ch === "\n") {
      line += 1;
      i += 1;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
    } else if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i += 1;
    } else if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (source[k] === "\n") line += 1;
      i = stop;
    } else if (ch === '"' || ch === "'") {
      skipString(ch);
      lastToken = ")";
    } else if (ch === "`") {
      i += 1;
      skipTemplateText();
    } else if (ch === "/") {
      const divides =
        lastToken === ")" || lastToken === "]" || lastToken === "}" ||
        (lastToken !== "" && IDENT.includes(lastToken[0] as string) && !REGEX_AFTER_WORD.has(lastToken));
      if (divides) {
        i += 1;
        lastToken = "/";
        continue;
      }
      // a regex literal: to the closing slash, honouring classes and escapes, then the flags
      const start = i;
      let inClass = false;
      i += 1;
      while (i < n && source[i] !== "\n") {
        const c = source[i];
        if (c === "\\") i += 1;
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
        i += 1;
      }
      i += 1;
      while (i < n && IDENT.includes(source[i] as string)) i += 1;
      found.push({ line, source: source.slice(start, i) });
      lastToken = ")";
    } else if (IDENT.includes(ch)) {
      const start = i;
      while (i < n && IDENT.includes(source[i] as string)) i += 1;
      const word = source.slice(start, i);
      if (word === "RegExp" && lastToken !== ".") {
        const eol = source.indexOf("\n", start);
        const lineStart = source.lastIndexOf("\n", start) + 1;
        found.push({ line, source: source.slice(lineStart, eol < 0 ? n : eol).trim() });
      }
      lastToken = word;
    } else {
      if (ch === "{") braces += 1;
      if (ch === "}") {
        if (templateDepth[templateDepth.length - 1] === braces) {
          templateDepth.pop();
          braces -= 1;
          i += 1;
          skipTemplateText();
          continue;
        }
        braces -= 1;
      }
      lastToken = ch;
      i += 1;
    }
  }
  return found;
}

test("the scanner finds regex literals and RegExp, and nothing in comments, strings or divisions", () => {
  const sample = [
    "const a = /ab+c/g; // a comment with /not a regex/",
    "const b = x / y / z;",
    'const c = "a string with /slashes/ in it";',
    "const d = `template /text/ ${p.replace(/[0-9]+/, '')} more /text/`;",
    "/* block /comment/ */ const e = new RegExp('x');",
    "const f = (n + 1) / 2; const g = arr[0] / 3;",
    "if (/^[a-z]+$/.test(s)) return /x\\/y[/]z/u;",
    "const h = obj.RegExp; const i = RegExp('y');",
    "const j = a ? b / c : /q/;",
  ].join("\n");
  expect(findNativeRegex(sample).map((f) => `${f.line}:${f.source}`)).toEqual([
    "1:/ab+c/g",
    "4:/[0-9]+/",
    "5:/* block /comment/ */ const e = new RegExp('x');",
    "7:/^[a-z]+$/",
    "7:/x\\/y[/]z/u",
    "8:const h = obj.RegExp; const i = RegExp('y');",
    "9:/q/",
  ]);
});

test("no native RegExp in scripts/ outside the allowlist", () => {
  const files = tsFiles(join(ROOT, "scripts"));
  // _pyre.ts and its tables at the least: an empty walk would pass for the wrong reason
  expect(files.length).toBeGreaterThanOrEqual(2);
  const unlisted: string[] = [];
  const used = new Set<Allowed>();
  for (const path of files) {
    const file = relative(ROOT, path).split("\\").join("/");
    for (const finding of findNativeRegex(readFileSync(path, "utf8"))) {
      const entry = ALLOWED.find((a) => a.file === file && a.source === finding.source);
      if (entry === undefined) unlisted.push(`${file}:${finding.line}: ${finding.source}`);
      else used.add(entry);
    }
  }
  expect(unlisted).toEqual([]);
  // a stale entry is an open door: remove it with the code it excused
  expect(ALLOWED.filter((a) => !used.has(a)).map((a) => `${a.file}: ${a.source}`)).toEqual([]);
  for (const entry of ALLOWED) expect(entry.why.length).toBeGreaterThan(0);
});

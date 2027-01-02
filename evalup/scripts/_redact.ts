// A login value too short to search for. A longer one is replaced wherever it occurs (run_cases.scrub); one of a few
// characters also occurs inside words, hosts and ports that have nothing to do with it, so it is replaced only where it
// stands as a value. No Python twin.
import { IGNORECASE, compile, escape } from "./_pyre.ts";
import { unquote } from "./_pyhttp.ts";

/** (value, NAME) pairs, longest value first. */
type Pairs = readonly (readonly [string, string])[];

/** A value shorter than this is a short one. */
export const SHORT_BELOW = 4;

const REF = String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*\}`;
const URL_TEXT = String.raw`[A-Za-z][A-Za-z0-9+.-]*://[^\s"'<>\\]+`;
// No letter or digit beside it.
const [OPEN, CLOSE] = [String.raw`(?<![^\W_])`, String.raw`(?![^\W_])`];
// An address or a version. One that is not the value itself is left whole: a part of it is not there as the login.
const DOTTED = String.raw`[0-9]+(?:\.[0-9]+)+` + CLOSE;
const URL_RE = compile(String.raw`([A-Za-z][A-Za-z0-9+.-]*://)([^/?#]*)([\s\S]*)`);
const PIECE_RE = compile("[^/?#&=;]+");

const oneOf = (pairs: Pairs): string => `(?:${pairs.map(([value]) => escape(value)).join("|")})`;
const nameOf = (value: string, pairs: Pairs): string => `\${${pairs.find(([v]) => v === value)?.[1] ?? ""}}`;

/** What `maskIn` looks at. With `fromApp`, a value of two characters or more counts wherever it occurs; one of a single
 * character only alone, since a mask on every `a` gives the value away. */
const inText = (pairs: Pairs, fromApp: boolean): string => [REF, DOTTED, ...pairs.map(([value]) =>
  (fromApp && [...value].length > 1 ? escape(value) : OPEN + escape(value) + CLOSE))].join("|");

const masked = (found: string, pairs: Pairs): string => (pairs.some(([value]) => value === found) ? nameOf(found, pairs) : found);

function maskIn(text: string, pairs: Pairs, fromApp: boolean): string {
  return compile(inText(pairs, fromApp)).sub((m) => masked(m.group(0) as string, pairs), text);
}

/** `url` with the values masked in its login part, path, query and fragment, percent-encoded or not. The scheme, host
 * and port stay: a value spelled like a part of them is not there as the login. */
export function maskUrl(url: string, pairs: Pairs, fromApp = false): string {
  const parts = pairs.length === 0 ? null : URL_RE.fullmatch(url);
  if (parts === null) return url;
  const clean = (text: string): string => PIECE_RE.sub((m) => {
    const [piece, plain] = [m.group(0) as string, unquote(m.group(0) as string)];
    const clear = maskIn(plain, pairs, fromApp);
    return clear === plain ? piece : clear;
  }, maskIn(text, pairs, fromApp));
  const [scheme, host, rest] = [1, 2, 3].map((n) => parts.group(n) as string) as [string, string, string];
  const at = host.lastIndexOf("@");
  return scheme + clean(host.slice(0, at + 1)) + host.slice(at + 1) + clean(rest);
}

/** Where a message of evalup's quotes the app, after the words that lead in to it and up to evalup's next: a stream's
 * error, a status line that is none, a trace store's error, a charset's name. */
const QUOTE_RE = compile(String.raw`(a run error \(|BadStatusLine: |query service error: |it declares charset )([\s\S]*?)` +
  String.raw`(\)(?:, so its tool-call list may be incomplete[\s\S]*)?$|, which evalup cannot read|, but its bytes are not in it|$)`);

/** `text` with the values masked where one stands as a value: the whole text, quoted or in brackets, after a
 * credential's name, or in a URL. With `fromApp`, as inText has it: the app's own words, where it can say the login in any
 * place, and a word lost costs less than a login shown; what a message of evalup's quotes of them (QUOTE_RE) too. */
export function maskShort(text: string, pairs: Pairs, fromApp = false): string {
  if (pairs.length === 0) return text;
  if (pairs.some(([value]) => value === text)) return nameOf(text, pairs);
  if (fromApp) {
    return compile(`(${URL_TEXT})|${inText(pairs, true)}`).sub((m) =>
      (m.group(1) !== null ? maskUrl(m.group(1) as string, pairs, true) : masked(m.group(0) as string, pairs)), text);
  }
  const quote = QUOTE_RE.search(text);
  if (quote !== null) {
    const [lead, said, rest] = [1, 2, 3].map((n) => quote.group(n) as string) as [string, string, string];
    const at = text.indexOf(lead);
    return maskShort(text.slice(0, at), pairs) + lead + maskShort(said, pairs, true) + maskShort(rest + text.slice(at + (lead + said + rest).length), pairs);
  }
  const v = oneOf(pairs);
  const places = String.raw`(?<=["'])(${v})(?=\\?["'])|(?<=\()(${v})(?=\))|` +
    String.raw`((?:token|secret|key|auth|session|password|cookie|login)[\w-]*\\?["']?\s*[:=]\s*(?:bearer +|basic +)?|\b(?:bearer|basic) +)` +
    `(${v})${CLOSE}`;
  return compile(`(${URL_TEXT})|${REF}|${places}`, IGNORECASE).sub((m) => {
    const whole = m.group(0) as string;
    if (m.group(1) !== null) return maskUrl(whole, pairs);
    const found = m.groups().slice(1).findLast((g) => g !== null && pairs.some(([value]) => value === g)) as string | undefined;
    return found === undefined ? whole : whole.slice(0, whole.length - found.length) + nameOf(found, pairs);
  }, text);
}

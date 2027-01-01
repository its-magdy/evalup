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
// A number in a dotted one (an address, a version) is a part of it. A full stop after a number ends a sentence.
const DOTTED_RE = compile("[0-9.]+");
const aloneIn = (value: string): string => (DOTTED_RE.fullmatch(value) !== null ? String.raw`(?<![0-9]\.)${escape(value)}(?!\.[0-9])` : escape(value));
const URL_RE = compile(String.raw`([A-Za-z][A-Za-z0-9+.-]*://)([^/?#]*)([\s\S]*)`);
const PIECE_RE = compile("[^/?#&=;]+");

const oneOf = (pairs: Pairs, form = escape): string => `(?:${pairs.map(([value]) => form(value)).join("|")})`;
const nameOf = (value: string, pairs: Pairs): string => `\${${pairs.find(([v]) => v === value)?.[1] ?? ""}}`;

/** Each of `pairs` that stands alone in `text`, put back as its ${NAME}. For text the app sent. */
function maskAlone(text: string, pairs: Pairs): string {
  return compile(`${REF}|${OPEN}${oneOf(pairs, aloneIn)}${CLOSE}`).sub((m) => {
    const found = m.group(0) as string;
    return pairs.some(([value]) => value === found) ? nameOf(found, pairs) : found;
  }, text);
}

/** `url` with the values masked in its login part, path, query and fragment, percent-encoded or not. The scheme, host
 * and port stay: a value spelled like a part of them is not there as the login. */
export function maskUrl(url: string, pairs: Pairs): string {
  const parts = pairs.length === 0 ? null : URL_RE.fullmatch(url);
  if (parts === null) return url;
  const clean = (text: string): string => PIECE_RE.sub((m) => {
    const [piece, plain] = [m.group(0) as string, unquote(m.group(0) as string)];
    const masked = maskAlone(plain, pairs);
    return masked === plain ? piece : masked;
  }, maskAlone(text, pairs));
  const [scheme, host, rest] = [1, 2, 3].map((n) => parts.group(n) as string) as [string, string, string];
  const at = host.lastIndexOf("@");
  return scheme + clean(host.slice(0, at + 1)) + host.slice(at + 1) + clean(rest);
}

/** `text` with the values masked where one stands as a value: the whole text, quoted or in brackets, after a
 * credential's name, or in a URL. With `fromApp`, wherever one stands alone: the app's own words, where it can say the
 * login in any place, and a word lost costs less than a login shown; but not inside a dotted number. */
export function maskShort(text: string, pairs: Pairs, fromApp = false): string {
  if (pairs.length === 0) return text;
  if (pairs.some(([value]) => value === text)) return nameOf(text, pairs);
  const v = oneOf(pairs);
  const places = fromApp ? `${OPEN}(${oneOf(pairs, aloneIn)})${CLOSE}`
    : String.raw`(?<=["'])(${v})(?=\\?["'])|(?<=\()(${v})(?=\))|` +
      String.raw`((?:token|secret|key|auth|session|password|cookie|login)[\w-]*\\?["']?\s*[:=]\s*(?:bearer +|basic +)?|\b(?:bearer|basic) +)` +
      `(${v})${CLOSE}`;
  return compile(`(${URL_TEXT})|${REF}|${places}`, fromApp ? 0 : IGNORECASE).sub((m) => {
    const whole = m.group(0) as string;
    if (m.group(1) !== null) return maskUrl(whole, pairs);
    const found = m.groups().slice(1).findLast((g) => g !== null && pairs.some(([value]) => value === g)) as string | undefined;
    return found === undefined ? whole : whole.slice(0, whole.length - found.length) + nameOf(found, pairs);
  }, text);
}

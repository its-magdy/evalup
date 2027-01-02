// Literal credentials in an adapter. adapter.yaml is meant to be committed, so a secret is written there as a
// ${ENV_VAR} reference or as the NAME of a variable, never as its value. literalSecrets() finds the values: by the
// name of the field that holds one, and by the shape well-known keys have wherever they sit. The callers are
// convert_suite (before it copies the adapter anywhere), validate_cases --adapter, and the runner's pre-flight.
//
// A finding names the field and never the value. What it cannot see: a secret with no known shape in a field, or a
// command's argument, whose name does not say it is one. For an argument, the text the user approves shows it.
import {
  JSONDecodeError,
  type JsonValue,
  PyDict,
  type PyKey,
  PyRecursionError,
  get,
  isDict,
  items,
  loads,
} from "./_pyjson.ts";
import { ADAPTER_SPEC, type KeySpec, nearestKey } from "./_keys.ts";
import { IGNORECASE, compile } from "./_pyre.ts";
import { cpLen, lower, pyStr, strip } from "./_pystr.ts";

const ENV_REF_RE = compile(String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*\}`);
const ENV_NAME_RE = compile(String.raw`[A-Za-z_][A-Za-z0-9_]*`);

/** A header whose value is a credential, by its name. */
export const SECRET_HEADER_RE = compile("token|secret|key|csrf|xsrf|auth|session|password|cookie", IGNORECASE);

/** A field whose value is a credential, by its name in lower case without its separators: `api_key`,
 * `x-openai-api-key`, `clientSecret`. Whole words at the end, so `max_tokens`, `token_type` and `session_key` are
 * ordinary. */
const SECRET_FIELD_RE = compile(
  "(?:.*(?:apikey|accesskey|secretkey|privatekey|accesstoken|authtoken|bearertoken|refreshtoken|idtoken|apitoken" +
    "|clientsecret|password|passwd|passphrase)|authorization)",
);

/** Names that hold a credential in one app and a word in another (a tokenizer's `token`): only a long value with a
 * digit in it counts. */
const MAYBE_SECRET_FIELDS = ["token", "secret", "jwt", "pat"];
const RANDOM_RE = compile("(?=[^0-9]*[0-9])[^ ]{16,}");

/** Could `text` be a random string, whatever holds it? */
export function randomLooking(text: string): boolean {
  return RANDOM_RE.fullmatch(text) !== null;
}

/** What a real key looks like wherever it is written. Each needs its issuer's prefix or a long random part, so prose
 * and model names (`sk-learn-ranker`) do not match. Before it, the texts one of which every match holds: a request
 * body can be large, and most hold none. */
const SHAPES = ([
  // OpenAI, Anthropic, Stripe: sk-..., sk-proj-..., sk-ant-api03-..., sk_live_...
  [["sk-", "sk_", "rk-", "rk_"],
    String.raw`(?<![A-Za-z0-9])(?:sk|rk)[-_](?:[A-Za-z0-9]{1,24}[-_]){0,6}(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{16,}`],
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_"], String.raw`(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}`], // GitHub
  [["github_pat_"], String.raw`(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}`],
  [["glpat-"], String.raw`(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}`], // GitLab
  [["xox"], String.raw`(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{10,}`], // Slack
  [["AKIA", "ASIA"], String.raw`(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])`], // AWS
  [["AIza"], String.raw`(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}`], // Google
  [["hf_"], String.raw`(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}`], // Hugging Face
  [["eyJ"], String.raw`(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`], // a JWT
  [["-----BEGIN "], "-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----"],
  [["earer "], String.raw`(?<![A-Za-z0-9])[Bb]earer +(?=[A-Za-z._~+/=-]{0,64}[0-9])[A-Za-z0-9._~+/=-]{16,}`],
  [["asic "], String.raw`(?<![A-Za-z0-9])[Bb]asic +(?=[A-Za-z+/]*[0-9=])[A-Za-z0-9+/]{12,}={0,2}(?![A-Za-z0-9])`],
  [["://"], String.raw`://[^/?#@\s:$<>]{0,256}:[^/?#@\s$<>]{1,256}@`], // https://user:password@host
] as [string[], string][]).map(([texts, s]) => ({ texts, re: compile(s) }));

/** Has `text` the shape of a well-known credential? */
export function secretShaped(text: string): boolean {
  return SHAPES.some(({ texts, re }) => texts.some((t) => text.includes(t)) && re.search(text) !== null);
}

const HOW = "looks like a credential; write its value as a ${ENV_VAR} reference, never inline";

/** Could `text` be a literal credential under a credential's name? Not a ${REF}, a <placeholder>, prose or a stub too
 * short to be one. */
function literalValue(text: string): boolean {
  const s = strip(text);
  if (ENV_REF_RE.search(s) !== null || (s.startsWith("<") && s.endsWith(">"))) return false;
  return cpLen(s) >= 6 && !s.includes(" ");
}

/** Is `value` a literal credential, held under the field `name`? */
function secretField(name: string, value: string): boolean {
  const field = bare(name);
  if (!literalValue(value)) return false;
  return SECRET_FIELD_RE.fullmatch(field) !== null ||
    (MAYBE_SECRET_FIELDS.includes(field) && RANDOM_RE.fullmatch(strip(value)) !== null);
}

function bare(name: string): string {
  return lower(name).replaceAll("_", "").replaceAll("-", "").replaceAll(".", "").replaceAll(" ", "");
}

/** The place `key` names under `path`; a key that is itself a credential is not repeated. */
function under(path: string, key: unknown): string {
  const text = pyStr(key);
  return `${path}.${secretShaped(text) ? "<redacted>" : text}`;
}

/** Every value under `node` that is a literal credential, by its shape or, with `named`, by its field's name. */
function walk(node: unknown, path: string, named: boolean, found: string[]): void {
  if (node instanceof PyDict) {
    for (const [key, value] of (node as PyDict<unknown, PyKey>).entries()) {
      const at = under(path, key);
      if (secretShaped(pyStr(key))) found.push(`${path} has a key that ${HOW}`);
      if (typeof value === "string" && named && secretField(pyStr(key), value)) {
        found.push(`${at} ${HOW}`);
      } else walk(value, at, named, found);
    }
  } else if (Array.isArray(node)) node.forEach((value, i) => walk(value, `${path}[${i}]`, named, found));
  else if (typeof node === "string" && secretShaped(node)) found.push(`${path} ${HOW}`);
}

/** A token can be spelled like a name (`a94a8fe5ccb1...`): one word of 20 characters or more, digits among its letters
 * in at least four places. A name's words are words, with a number at the end at most. */
const NAME_LIKE_TOKEN_RE = compile("(?=(?:[^0-9]*[0-9]+[A-Za-z]){3}[^0-9]*[0-9])[A-Za-z0-9]{20,}");

/** `name` where a variable's NAME belongs: why it is refused, or null. */
function notAName(name: unknown, where: string): string | null {
  if (typeof name !== "string" || !name) return null; // the runner's own checks say what is missing
  if (ENV_NAME_RE.fullmatch(name) !== null && !secretShaped(name) &&
    !name.split("_").some((word) => NAME_LIKE_TOKEN_RE.fullmatch(word) !== null)) return null;
  return `${where} must be the NAME of an environment variable, and what it holds is not one (it is not repeated ` +
    "here, in case it is the value itself)";
}

/** Each argument that is a credential, by its option's name: `--api-key=x`, `API_KEY=x`, and `--api-key` then `x`. */
function argvSecrets(argv: unknown, where: string, found: string[]): void {
  if (!Array.isArray(argv)) return;
  argv.forEach((arg: unknown, i) => {
    if (typeof arg !== "string") return;
    const eq = arg.indexOf("=");
    const next: unknown = argv[i + 1];
    const [at, name, value] = eq > 0 ? [i, arg.slice(0, eq), arg.slice(eq + 1)] : [i + 1, arg, next];
    if (eq <= 0 && (!arg.startsWith("-") || typeof next !== "string" || next.startsWith("-"))) return;
    if (secretField(name, value as string)) {
      found.push(`${where}[${at}] looks like a credential; pass it to the command by name, in exec.env`);
    }
  });
}

type Dict = PyDict<unknown, PyKey>;

/** A name one of whose words is a credential's: `X-Session-Token`, `authToken`, not `authors` or `primary_key`. */
const SECRET_WORDS = ["token", "secret", "password", "passwd", "auth", "authorization", "credential", "credentials", "jwt", "cookie"];
const WORD_RE = compile("[A-Z]?[a-z]+|[A-Z]+");
function secretWord(name: string): boolean {
  return (WORD_RE.findall(name) as string[]).some((word) => SECRET_WORDS.includes(lower(word)));
}

/** Does a query parameter's name say that it holds a credential? By the rules above, a header's for each of its words, so
 * `api_key` and `sessionToken` do, and `keyword` and `author` do not. */
export function secretParameter(name: string): boolean {
  const field = bare(name);
  return (WORD_RE.findall(name) as string[]).some((word) => SECRET_HEADER_RE.fullmatch(word) !== null) ||
    SECRET_FIELD_RE.fullmatch(field) !== null || MAYBE_SECRET_FIELDS.includes(field);
}

/** Under a key evalup does not know, in any block it does (`auht:`, `auth:` one level too high, `oracle.password`): a
 * credential by its field's name. The probe and convert_suite let such a key pass (#295), so there only this check
 * speaks for it. */
function unknownBlocks(block: unknown, spec: KeySpec, at: string, found: string[]): void {
  if (!isDict(block)) return;
  const look = (key: string, value: unknown, where: string): void => {
    if (isDict(value)) for (const [k, v] of items(value as Dict)) look(pyStr(k), v, under(where, k));
    else if (Array.isArray(value)) value.forEach((v: unknown, i) => look(key, v, `${where}[${i}]`));
    else if (typeof value !== "string" || secretShaped(value)) return; // by shape: reported by the caller
    else if (["token_env", "cookie_env"].includes(key)) {
      const why = notAName(value, where);
      if (why !== null) found.push(why);
    } else if (secretField(key, value) || (secretWord(key) && ENV_REF_RE.search(value) === null && RANDOM_RE.fullmatch(strip(value)) !== null)) {
      found.push(`${where} ${HOW}`);
    }
  };
  for (const [key, value] of items(block as Dict)) {
    const name = pyStr(key);
    if (!spec.keys.includes(name)) look(name, value, under(at, key));
    else if (Array.isArray(value)) value.forEach((v: unknown, i) => {
      const inner = spec.lists?.[name];
      if (inner !== undefined) unknownBlocks(v, inner, `${at}.${name}[${i}]`, found);
    });
    else {
      const inner = spec.blocks?.[name];
      // auth has its own check, for every key it holds.
      if (inner !== undefined && at + name !== "adapter.invocationauth") unknownBlocks(value, inner, `${at}.${name}`, found);
    }
  }
}

/** Why each literal credential in an UNRESOLVED adapter is refused, by field; [] when there is none. */
export function literalSecrets(doc: unknown): string[] {
  if (!isDict(doc)) return [];
  const adapter = doc as Dict;
  const found: string[] = [];
  unknownBlocks(adapter, ADAPTER_SPEC, "adapter", found);
  // `invocaton:` is read as the block it was meant to be.
  const meant = adapter.has("invocation") ? "invocation"
    : [...adapter.keys()].map((k) => pyStr(k)).find((k) => nearestKey(k, ADAPTER_SPEC.keys) === "invocation") ?? "invocation";
  const invocation = get(adapter, meant) as Dict | null;
  if (isDict(invocation)) {
    const at = `adapter.${meant}`;
    const auth = get(invocation, "auth") as Dict | null;
    if (isDict(auth)) {
      for (const field of ["token_env", "cookie_env"]) {
        const why = notAName(get(auth, field), `${at}.auth.${field}`);
        if (why !== null) found.push(why);
      }
      for (const [key, value] of items(auth)) {
        const name = pyStr(key);
        if (["type", "headers", "token_env", "cookie_env"].includes(name) || typeof value !== "string") continue;
        if ((SECRET_HEADER_RE.search(name) !== null || RANDOM_RE.fullmatch(strip(value)) !== null) && strip(value)
          && ENV_REF_RE.search(value) === null) {
          found.push(`${under(`${at}.auth`, name)} ${HOW}`);
        }
      }
    }
    for (const [block, where] of [[isDict(auth) ? get(auth, "headers") : null, `${at}.auth.headers`],
      [get(invocation, "headers"), `${at}.headers`]] as const) {
      if (!isDict(block)) continue;
      for (const [name, value] of items(block as Dict)) {
        if (SECRET_HEADER_RE.search(pyStr(name)) !== null && typeof value === "string" && value
          && ENV_REF_RE.search(value) === null) found.push(`${under(where, name)} ${HOW}`);
      }
    }
    const exec = get(invocation, "exec") as Dict | null;
    if (isDict(exec)) argvSecrets(get(exec, "argv"), `${at}.exec.argv`, found);
    const names = isDict(exec) ? get(exec, "env") : null;
    if (Array.isArray(names)) {
      names.forEach((name, i) => {
        const why = notAName(name, `${at}.exec.env[${i}]`);
        if (why !== null) found.push(why);
      });
    }
    const body = get(invocation, "request_body");
    if (typeof body === "string") {
      let parsed: JsonValue = null;
      try {
        parsed = loads(body);
      } catch (e) {
        // Not JSON: the runner says so. The walk below still reads its text.
        if (!(e instanceof JSONDecodeError || e instanceof PyRecursionError)) throw e;
      }
      walk(parsed, `${at}.request_body`, true, found);
    }
  }
  // Everything else, by shape. A field reported above by name is not reported twice.
  const shaped: string[] = [];
  walk(adapter, "adapter", false, shaped);
  for (const why of shaped) {
    const field = why.slice(0, why.indexOf(" "));
    if (!found.some((w) => w.startsWith(field))) found.push(why);
  }
  return found;
}

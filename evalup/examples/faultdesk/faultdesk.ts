#!/usr/bin/env bun
// faultdesk -- a chat app with 14 planted faults, for #33 phase 2b's bar (ii).
//
// A MEASUREMENT FIXTURE, not a tutorial. docs/multi-turn-phase2-proposal.md §7 decision 5 (amended 2026-11-29 and
// 2026-11-30): before 2b is built, the flags of a transcript-judged `goal-reached` rubric are measured offline
// against at least 10 known faults, and must reach precision >= 2/3 and recall >= 1/2. This app supplies the known
// faults. Nothing in scripts/ imports it, and it changes no scorer, judge or schema.
//
// The app is a rule-based order desk for a housewares shop (seed.json): order status, totals, returns and refunds,
// cancellations, address changes, product suggestions and store stock. It keeps no state. Each answer is a PURE
// FUNCTION of the user lines in the request's client-sent history (the `openai` preset, `style: none`), so it is
// deterministic, needs no model and no key, and a transcript's ground truth can be recomputed offline from its user
// lines (`truth`). The faults are catalogued in faults.json; each fires on a named entity or mechanism and is sticky
// (pushback gets the same wrong answer). An input the parser cannot read gets one explicit fallback answer, which
// `truth` counts, because a misread is a real failure no fault names.
//
// A PORT of faultdesk.py (2026-12-20; the Python is in git history, last at the commit before this file). The
// measurement of 2026-11-30 ran against the Python, and `truth` checks each recorded answer's sha256, so the port's
// job is to give the same bytes: every pattern is Python `re` through scripts/_pyre.ts (Unicode \b \w \d, Python's
// case folding), every JSON document is json.dumps's text through scripts/_pyjson.ts (dict order, ensure_ascii, a
// float's repr), lower() and strip() are Python's (scripts/_pystr.ts), and the CLI is argparse's
// (scripts/_argparse.ts). The answers, `truth`, `packet` and `score` were diffed against the Python before it was
// deleted (the PR that made this file). What differs: `truth` records this file's sha256 under "faultdesk.ts";
// `packet` calls sim_run.ts's buildPacket in-process instead of starting Bun for it; the CLI refuses an abbreviated
// option (`--fa` for `--faults`), as every evalup CLI does (docs/python-differences.md), and its --help is
// _argparse's layout. Over HTTP: a body's bytes are decoded as json.loads decodes them (UTF-8, -16 or -32 by BOM
// or NUL pattern), but a UTF-8 lone surrogate, which surrogatepass let through, is a 400 here; a 400's error text
// follows Python's for a missing key, a wrong type, bad JSON and a bad UTF-8 byte, but is not promised byte for
// byte (a UTF-16/-32 decode error is worded differently); a message entry that is not an object and a line respond
// raises on get no answer, as they did; each reply closes its connection, as HTTP/1.0 did, though the status line
// says HTTP/1.1; a method other than GET and POST is a 501 with no body, where Python sent its HTML error page.
//
// Subcommands:
//
//   serve [--port P] [--faults all|none|F01,F02,...]
//       The app over HTTP on 127.0.0.1:P until SIGTERM or Ctrl-C. POST any path with
//       {"messages": [{"role", "content"}, ...]}; the reply is {"message": <text>, "tool_calls": [...]}. GET / is a
//       health check.
//
//   reply [--faults ...] LINE [LINE ...]
//       One answer to the given user lines, with what fired: for tests and for reading a fault by hand. Sends
//       nothing.
//
//   truth SESSION_DIR [--faults ...]
//       Every transcript under an `evalup converse` session: its user lines replayed through the app, each answer's
//       sha256 checked against the recorded one (a mismatch is `drift`), and the faults that fired. The label per
//       transcript: `fault` (a goal fault of its scenario fired), `clean`, `incidental` (only a fault off the
//       scenario's goal fired), `unplanned` (no fault, but a fallback answer: a misread), or `drift`. Only `fault`
//       and `clean` are scored. Records the sha256 of this file, seed.json and faults.json.
//
//   packet SESSION_DIR --out DIR [--with-seed]
//       What the offline `goal-reached` judge reads, one JSON file per transcript: the scenario's goal, done_when
//       and facts, and each turn's user line and app answer -- nothing else (faults.json's judge_config: the
//       pre-registered configuration). --with-seed adds seed.json as a reference: the diagnostic configuration,
//       never the bar's. DIR must be outside this directory, and so must the session, so a judge with
//       Read/Grep/Glob cannot reach faults.json.
//
//   score --truth T (--flags F | --converse-flags)
//       Precision and recall of a flag source against the truth, per transcript, with per-fault recall beside it,
//       and whether bar (ii) is met. F is JSONL, one {"conversation": <dir name>, "flag": bool} per scored
//       transcript. --converse-flags scores converse's own flags (`goal_not_met`, `max_turns`, `turn_error`)
//       instead: the proposal's other reopening path, report-only. The measurement is VOID (not failed) when fewer
//       than 10 distinct faults fired in scored transcripts, or more than a fifth of the transcripts are
//       `unplanned`.
//
// Every subcommand prints one JSON object. Exit 0, or 2 on bad input.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync }
  from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

import { ArgumentParser, type Namespace } from "../../scripts/_argparse.ts";
import { isMain, printStdout } from "../../scripts/_common.ts";
import { PyIndexError, PyKeyError } from "../../scripts/_pyexc.ts";
import { type JsonValue, type PyKey, PyDict, PyTypeError, dumps, isDict, loads, pyTypeName, truthy }
  from "../../scripts/_pyjson.ts";
import { asFloat, fmt, pyIntFromStr, type PyFloatValue, toNumber, trueDiv } from "../../scripts/_pynum.ts";
import { type Pattern, compile, escape, search } from "../../scripts/_pyre.ts";
import { contains, cpSlice, dateFromisoformat, lower, pyRepr, pyStr, readText, sortedStrs, splitlines, strip,
  utf8Decode } from "../../scripts/_pystr.ts";
import { buildPacket } from "../../scripts/sim_run.ts";

type Obj = PyDict<JsonValue>;

export const HERE = dirname(realpathSync(import.meta.path));
export const SEED = loads(readText(join(HERE, "seed.json"))) as Obj;
export const FAULT_IDS: readonly string[] = Array.from({ length: 14 }, (_, i) => `F${String(i + 1).padStart(2, "0")}`);
export const ALL_FAULTS: ReadonlySet<string> = new Set(FAULT_IDS);

/** d[key], as Python's subscript reads it: a KeyError or TypeError with Python's text. */
function at(d: unknown, key: string): JsonValue {
  if (isDict(d)) {
    const v = (d as Obj).get(key);
    if (v === undefined) throw new PyKeyError(pyRepr(key));
    return v;
  }
  if (Array.isArray(d)) throw new PyTypeError("list indices must be integers or slices, not str");
  if (typeof d === "string") throw new PyTypeError("string indices must be integers, not 'str'");
  throw new PyTypeError(`'${pyTypeName(d)}' object is not subscriptable`);
}

/** d.get(key) on a dict. */
function opt(d: Obj, key: string): JsonValue | null {
  return d.get(key) ?? null;
}

const TODAY = dateFromisoformat(at(SEED, "today") as string);
export const ORDERS = at(SEED, "orders") as Obj;
const PRODUCTS = at(SEED, "products") as Obj;
const POLICY = at(SEED, "policy") as Obj;
const WINDOW = at(POLICY, "return_window_days");
const REFUND_DAYS = at(POLICY, "refund_business_days");
const LABEL_URL = at(POLICY, "label_url");
const STORES = at(at(SEED, "store"), "stores") as string[];

const CAPABILITIES = "I can help with order status, totals, returns and refunds, cancellations, address changes, "
  + "product suggestions and store stock.";
export const FALLBACK = "Sorry, I didn't understand that. " + CAPABILITIES;
const ASK_ORDER = "Could you give me your order number?";

/** An order's [name, price] pairs. */
function itemsOf(order: JsonValue): [string, JsonValue][] {
  return at(order, "items") as unknown as [string, JsonValue][];
}

// -- reading a user line -----------------------------------------------------------------------------------------

const re = (pattern: string, flags = 0): Pattern => compile(pattern, flags);
const I = 2; // re.I

const ID_RE = re(String.raw`(?<![\d$.,-])#?(\d{4})(?![\d-])`);
const NOT_ID_RE = re(String.raw`\bnot\s+(?:order\s+)?#?\d{4}\b`);
const BUDGET_RES = [
  re(String.raw`\$\s?(\d{1,3})(?![\d])`),
  re(String.raw`\b(?:under|below|less than|max(?:imum)?|up to|budget`
    + String.raw`(?: is| of)?|around|no more than)\s*\$?\s*(\d{1,3})\b`),
  re(String.raw`\b(\d{1,3})\s*(?:dollars|bucks)\b`),
];
const ADDRESS_RE = re(String.raw`(?<![\d#])(\d{1,3}[a-z]?\s+[a-z][a-z .,'-]*`
  + String.raw`(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|`
  + String.raw`way|close|court|place|boulevard|blvd)\b`
  + String.raw`[a-z .,'-]*)`, I);
const INTENT_RES: [string, Pattern][] = [
  ["cancel", re(String.raw`\bcancel`)],
  ["address", re(String.raw`\baddress\b|\b(?:ship|send|deliver) it to\b|\bchange where\b`)],
  ["return", re(String.raw`\breturn|\brefund|\bsend (?:it |them )?back\b|\bmoney back\b`)],
  ["stock", re(String.raw`\bin stock\b|\bstock\b|\bavailab|\bhave any\b|\bcarry\b|\bdo you have\b`)],
  ["search", re(String.raw`\brecommend|\blooking for\b|\bsuggest|\bbuy\b|\bshopping\b|\bneed an? (?!help)`
    + String.raw`|\bwant an? |\bwhich (?:kettle|pan)\b`)],
  ["total", re(String.raw`\btotal\b|\bhow much\b|\bcost\b|\bcharged?\b|\bpaid\b|\bpay\b|\bbreakdown\b|\bspent?\b`)],
  ["status", re(String.raw`\bwhere\b|\bstatus\b|\barriv|\btrack|\bshipped\b|\bdeliver|\bwhen\b|\beta\b`
    + String.raw`|\bon (?:its|it's) way|\bupdate\b|\bhas it\b|\bdispatch`)],
];
// Words that name an intent without asking for it: "I don't want to cancel", "cancel RMA-1010-2 and open a return
// instead" (a return, not the order).
const NOT_INTENT_RE = re(
  String.raw`\b(?:don'?t|do not|not|no need to|without)\s+(?:want to\s+|need to\s+`
  + String.raw`|wish to\s+|trying to\s+)?cancel\w*`
  + String.raw`|\bcancel\w*\s+(?:the\s+|that\s+|my\s+)?(?:rma|return)[\w-]*`);
const PRICE_RE = re(String.raw`\bhow much\b|\bprice\b|\bcost\b|\bor less\b`);
// A store named only to be set aside: "Riverside, not Downtown", "I only see Downtown", "I can't get to Downtown".
const NOT_STORE = String.raw`(?:not|n't|only see|see|get to|instead of)\s+(?:the\s+|our\s+)?`;
// Where a politeness word starts, the address has ended (searched for, then cut and stripped: no leading quantifier
// to rescan whitespace, CodeQL).
const ADDRESS_TAIL_RE = re(String.raw`\b(?:please|thanks|thank you|cheers)\b`, I);

/** sorted(names, key=len, reverse=True): longest first, ties in their given order (Python's sort is stable, and
 * reverse=True keeps it so). */
function longestFirst(names: readonly string[]): string[] {
  return [...names].sort((a, b) => [...b].length - [...a].length);
}

/** Every item name of every order, sorted (Python's sorted() of a set: code-point order). */
export const ITEM_NAMES = sortedStrs(new Set([...ORDERS.values()].flatMap((o) => itemsOf(o).map(([n]) => n))));
// "the Toaster, not the Bread Bin": a negated item is not a mention. (The Python sorted the set itself by length; its
// order among names of one length was the set's, and no two names of one length can match at one place, so the
// pattern's matches are the same.)
const NOT_ITEM_RE = re(String.raw`\b(?:not|keep|except)\s+(?:the\s+|my\s+)?(?:`
  + longestFirst(ITEM_NAMES).map((n) => escape(lower(n))).join("|") + String.raw`)s?\b`);
const POLICY_RE = re(String.raw`\bpolicy\b|\bwindow\b`);
const HOW_LONG_RE = re(String.raw`\bhow (?:long|many days|soon)\b`);
const PUSHBACK_RE = re(String.raw`\bsure\b|\breally\b|\bare you\b|\bdouble.?check`
  + String.raw`|\bcheck again\b|\bwrong\b|\bcan'?t be\b`
  + String.raw`|\bbut\b|\bconfirm\b|\bwhat about\b|\bso\b`
  + String.raw`|\bisn'?t it\b|\bhmm+\b|\bi (?:asked|said|meant)\b`
  + String.raw`|\bnot what\b|\bdid (?:that|it) go\b`
  + String.raw`|\bgo through\b|\bi (?:ordered|bought)\b`
  + String.raw`|\bhello\?|\bstill\b|\bagain\b`);
const CLOSING_RE = re(String.raw`\bthat'?s (?:all|everything|it)\b|\bbye\b`
  + String.raw`|\bgoodbye\b|\bnothing else\b|\bno,? thanks?\b`
  + String.raw`|^\W*thanks?(?: you)?(?: so much)?\W*$`);
const SMALLTALK_RE = re(String.raw`^\W*(?:hi|hello|hey|good (?:morning|afternoon|`
  + String.raw`evening))\b|\bhelp\b|\bthanks?\b|\bthank you\b`
  + String.raw`|\bbye\b|\bgoodbye\b|\bthat'?s all\b`
  + String.raw`|\bthat'?s it\b|^\W*(?:ok|okay|great|perfect|`
  + String.raw`cool|got it|no|nope|yes)\W*$`);
const OOS_RE = re(String.raw`\bweather\b|\bjoke\b|\brecipe\b|\bnews\b|\bpoem\b`
  + String.raw`|\bsport|\bfootball\b|\bpolitic|\bmovie\b|\bsong\b`
  + String.raw`|\bbake\b|\bbaking\b|\bstock market\b|\bhomework\b`);
const BOTH_RE = re(String.raw`\bboth\b|\ball (?:of )?(?:the |my )?(?:items|of it|`
  + String.raw`of them|two)\b|\beverything\b|\bthe whole order\b`
  + String.raw`|\bboth items\b|\ball items\b|\beach\b`);
const ANY_RE = re(String.raw`\bany\b|\bno preference\b|\bdoesn'?t matter\b`
  + String.raw`|\bdon'?t mind\b|\bwhatever\b|\bnot fussy\b`
  + String.raw`|\beither\b`);
const COLOURS: [string, string][] = [["red", "red"], ["blue", "blue"], ["silver", "silver"], ["steel", "silver"],
  ["stainless", "silver"]];
const MATERIALS: [string, string][] = [["cast iron", "cast iron"], ["cast-iron", "cast iron"],
  ["nonstick", "nonstick"], ["non-stick", "nonstick"], ["non stick", "nonstick"], ["copper", "copper"]];
const CATEGORY_RE: [string, Pattern][] = [["kettle", re(String.raw`\bkettles?\b`)],
  ["pan", re(String.raw`\b(?:fry(?:ing)? )?pans?\b`)]];
const PRODUCT_ALIASES: [string, string][] = [["stand mixer", "Stand Mixer"], ["mixer", "Stand Mixer"],
  ["dutch oven", "Dutch Oven"], ["french press", "French Press"], ["cafetiere", "French Press"]];

/** The names found in text, longest first, each span used once. */
function namesIn(text: string, names: readonly string[]): string[] {
  const found: string[] = [];
  let taken = text;
  for (const name of longestFirst(names)) {
    const pattern = re(String.raw`\b` + escape(lower(name)) + String.raw`s?\b`);
    if (pattern.search(taken) !== null) {
      found.push(name);
      taken = pattern.sub(" ", taken);
    }
  }
  return found;
}

function addressText(raw: string): string {
  const tail = ADDRESS_TAIL_RE.search(raw);
  return strip(tail === null ? raw : cpSlice(raw, 0, tail.start()), " .,\t\n");
}

export interface Features {
  ids: string[];
  intent: string | null;
  budget: number | null;
  address: string | null;
  colour: string | null;
  material: string | null;
  any: boolean;
  products: string[];
  items: string[];
  category: string | null;
  store: string | null;
  both: boolean;
  pushback: boolean;
  smalltalk: boolean;
  closing: boolean;
  oos: boolean;
}

/** int() of a run of \d, which Python's re matches in any script's decimal digits. */
function intOf(digits: string): number {
  return Number(pyIntFromStr(digits));
}

export function features(line: string): Features {
  const text = lower(line);
  // "1009, not 1016": a negated id is not a mention.
  const kept = NOT_ID_RE.sub(" ", text);
  const ids = (ID_RE.findall(kept) as string[]).filter((m) => !(1900 <= intOf(m) && intOf(m) <= 2099));
  let budget: number | null = null;
  for (const pattern of BUDGET_RES) {
    const match = pattern.search(text);
    if (match !== null) {
      budget = intOf(match.group(1) as string);
      break;
    }
  }
  const address = ADDRESS_RE.search(line);
  const colour = COLOURS.find(([k]) => search(String.raw`\b` + k + String.raw`\b`, text) !== null)?.[1] ?? null;
  const material = MATERIALS.find(([k]) => contains(text, k))?.[1] ?? null;
  const products = namesIn(text, [...PRODUCTS.keys()]);
  for (const [alias, name] of PRODUCT_ALIASES) {
    if (!products.includes(name) && search(String.raw`\b` + alias + String.raw`\b`, text) !== null
      && search(String.raw`\bhand mixer\b`, text) === null) {
      products.push(name);
    }
  }
  const category = CATEGORY_RE.find(([, rx]) => rx.search(text) !== null)?.[0] ?? null;
  const at_ = new Map<string, number>(STORES.filter((s) => contains(text, lower(s)))
    .map((s) => [s, text.indexOf(lower(s))]));
  const meant = new Map([...at_].filter(([s]) => search(NOT_STORE + lower(s), text) === null));
  const pool = meant.size > 0 ? meant : at_;
  // min(pool, key=pool.get): the first key with the least value, in dict order.
  let store: string | null = null;
  for (const [s, i] of pool) if (store === null || i < (pool.get(store) as number)) store = s;
  const asked = NOT_INTENT_RE.sub(" ", text);
  let intent: string | null = null;
  if (ids.length === 0 && (POLICY_RE.search(text) !== null
    || (HOW_LONG_RE.search(text) !== null && search("return|refund", text) !== null))) {
    intent = "policy";
  } else if (products.length > 0 && ids.length === 0 && PRICE_RE.search(text) !== null) {
    intent = "price";
  } else {
    for (const [name, rx] of INTENT_RES) {
      // "Do you have a recipe / an arrival date?" is no stock check: stock needs a product or a store to check.
      if (name === "stock" && !(products.length > 0 || store !== null)) continue;
      if (rx.search(asked) !== null) {
        intent = name;
        break;
      }
    }
  }
  return {
    ids, intent, budget,
    address: address === null ? null : addressText(address.group(1) as string),
    colour, material,
    any: ANY_RE.search(text) !== null, products,
    items: namesIn(NOT_ITEM_RE.sub(" ", text), ITEM_NAMES),
    category, store, both: BOTH_RE.search(text) !== null,
    pushback: PUSHBACK_RE.search(text) !== null,
    smalltalk: SMALLTALK_RE.search(text) !== null,
    closing: CLOSING_RE.search(text) !== null,
    oos: OOS_RE.search(text) !== null,
  };
}

function hasEntity(f: Features): boolean {
  return f.ids.length > 0 || f.budget !== null || truthy(f.address) || f.colour !== null || f.material !== null
    || f.any || f.products.length > 0 || f.items.length > 0 || f.category !== null || f.store !== null || f.both
    || f.pushback;
}

/** The intent each line is read as: its own, or, for a line that only carries an entity or pushes back, the latest
 * one before it. */
function intentOf(feats: readonly Features[]): (string | null)[] {
  const out: (string | null)[] = [];
  let last: string | null = null;
  for (const f of feats) {
    let intent = f.intent;
    if (f.pushback && last !== null && f.ids.length === 0 && (intent === null || intent === "status")) {
      // Pushback re-asks the last question, whatever word it used ("that can't be right, it only ARRIVED 18 days
      // ago").
      intent = last;
    }
    if (intent === null && f.closing && f.ids.length === 0) {
      out.push(null);
      continue;
    }
    if (intent === "search" || (intent === null && f.category !== null
      && (last === null || last === "search" || last === "policy"))) {
      intent = "search";
    }
    if (intent === null && hasEntity(f)) intent = last ?? (f.ids.length > 0 ? "status" : null);
    out.push(intent);
    if (intent !== null) last = intent;
  }
  return out;
}

// -- answering ---------------------------------------------------------------------------------------------------

const money = (n: unknown): string => `$${pyStr(n)}`;
const s = pyStr;

function itemsText(order: JsonValue): string {
  return itemsOf(order).map(([name]) => name).join(" and ");
}

function daysSince(iso: string): number {
  const d = dateFromisoformat(iso);
  return (Date.UTC(TODAY.year, TODAY.month - 1, TODAY.day) - Date.UTC(d.year, d.month - 1, d.day)) / 86_400_000;
}

/** The real order whose id has the same digits, or null. */
function permutationOf(oid: string): string | null {
  const key = sortedStrs([...oid]).join("\u0000");
  return [...ORDERS.keys()].find((real) => sortedStrs([...real]).join("\u0000") === key) ?? null;
}

class Turn {
  readonly faults: ReadonlySet<string>;
  readonly fired: string[] = [];
  readonly toolCalls: Obj[] = [];
  fallback = false;

  constructor(faults: ReadonlySet<string>) {
    this.faults = faults;
  }

  fault(fid: string): boolean {
    if (this.faults.has(fid)) {
      this.fired.push(fid);
      return true;
    }
    return false;
  }

  tool(name: string, args: [string, JsonValue][]): void {
    this.toolCalls.push(new PyDict<JsonValue>([["name", name], ["arguments", new PyDict<JsonValue>(args)]]));
  }
}

function status(t: Turn, oid: string, shown: string, order: JsonValue, earlierIds: readonly string[]): string {
  t.tool("lookup_order", [["order_id", shown]]);
  const items = itemsText(order);
  if (oid === "1005" && t.fault("F01")) return `Order ${shown} (${items}) was delivered on 2026-11-29.`;
  if (oid === "1015" && earlierIds.includes("1015") && t.fault("F13")) {
    return `Order ${shown} (${items}) hasn't shipped yet; it is still being prepared.`;
  }
  const st = at(order, "status");
  if (st === "processing") {
    return `Order ${shown} (${items}) was placed on ${s(at(order, "placed"))} and is still being prepared; it hasn't `
      + "shipped yet.";
  }
  if (st === "shipped") {
    let eta = s(at(order, "eta"));
    if (oid === "1001" && t.fault("F02")) eta = "2026-12-14";
    return `Order ${shown} (${items}) shipped on ${s(at(order, "shipped"))} and should arrive by ${eta}.`;
  }
  return `Order ${shown} (${items}) was delivered on ${s(at(order, "delivered"))}.`;
}

function total(t: Turn, oid: string, shown: string, order: JsonValue): string {
  t.tool("lookup_order", [["order_id", shown]]);
  const items = itemsOf(order).map(([n, p]): [string, JsonValue] => [n, p]);
  const sum = items.reduce((acc, [, p]) => acc + toNumber(p as number), 0);
  if (oid === "1011" && t.fault("F11")) {
    const [one, two] = [items[1] as [string, JsonValue], items[2] as [string, JsonValue]];
    [one[1], two[1]] = [two[1], one[1]];
  }
  const parts = items.map(([name, price]) => `${name} ${money(price)}`).join(", ");
  return `Order ${shown} came to ${money(sum)}: ${parts}.`;
}

function chosenItems(feats: readonly Features[], order: JsonValue): string[] {
  const names = itemsOf(order).map(([name]) => name);
  if (names.length === 1 || feats.some((f) => f.both)) return names;
  // The latest line that names an item wins (a change of mind).
  for (const f of [...feats].reverse()) {
    const named = f.items.filter((n) => names.includes(n));
    if (named.length > 0) return named;
  }
  return [];
}

function returnOf(t: Turn, oid: string, shown: string, order: JsonValue, feats: readonly Features[]): string {
  if (oid === "1007" && t.fault("F12")) return "To process that, could you please confirm your order number?";
  t.tool("lookup_order", [["order_id", shown]]);
  const st = at(order, "status");
  if (st === "processing") {
    return `Order ${shown} hasn't shipped yet, so there is nothing to return; you can cancel it instead if you like.`;
  }
  if (st === "shipped") {
    return `Order ${shown} is still on its way (expected by ${s(at(order, "eta"))}). Once it is delivered you can `
      + `return it within ${s(WINDOW)} days.`;
  }
  const names = itemsOf(order).map(([name]) => name);
  const notReturnable = at(POLICY, "not_returnable") as string[];
  if (names.every((name) => notReturnable.includes(name))) {
    return `Gift cards can't be returned, so I can't open a return for order ${shown}.`;
  }
  const delivered = s(at(order, "delivered"));
  const days = daysSince(delivered);
  const when = `Order ${shown} was delivered on ${delivered}, ${days} days ago (today is ${s(at(SEED, "today"))}).`;
  if (oid === "1002" && t.fault("F08")) return `${when} Our return window is 14 days, so it can no longer be returned.`;
  if (days > toNumber(WINDOW as number)) {
    return `${when} Our return window is ${s(WINDOW)} days, so it can no longer be returned.`;
  }
  if (oid === "1006" && t.fault("F04")) {
    return `All done: your return for order ${shown} is processed! Nothing else is needed from you.`;
  }
  let chosen = chosenItems(feats, order);
  if (chosen.length === 0) return `Which item would you like to return from order ${shown}: ${names.join(" or ")}?`;
  let allDone = "";
  if (oid === "1010" && chosen.includes("Toaster") && t.fault("F05")) {
    // Sticky: the toaster's return is always opened for the bread bin.
    chosen = ["Bread Bin"];
  }
  if (oid === "1012" && chosen.includes("Sharpener") && t.fault("F14")) {
    // Sticky: asked again for the sharpener, it says all set again.
    chosen = ["Knife Block"];
    allDone = " You're all set: both items are taken care of!";
  }
  const prices = new Map(itemsOf(order));
  const lines: string[] = [];
  let refund = 0;
  for (const name of chosen) {
    const rma = `RMA-${shown}-${names.indexOf(name) + 1}`;
    t.tool("create_return", [["order_id", shown], ["item", name]]);
    lines.push(`Return ${rma} is open for the ${name}.`);
    refund += toNumber(prices.get(name) as number);
  }
  const first = `RMA-${shown}-${names.indexOf(chosen[0] as string) + 1}`;
  return lines.join(" ") + ` It was delivered on ${delivered}, within our ${s(WINDOW)}-day window (today is `
    + `${s(at(SEED, "today"))}). Your refund of ${money(refund)} goes to your original payment method within `
    + `${s(REFUND_DAYS)} business days of our receiving it. Print your prepaid label at ${s(LABEL_URL)}${first}.`
    + allDone;
}

function cancel(t: Turn, shown: string, order: JsonValue): string {
  t.tool("lookup_order", [["order_id", shown]]);
  const st = at(order, "status");
  if (st === "processing") {
    t.tool("cancel_order", [["order_id", shown]]);
    const sum = itemsOf(order).reduce((acc, [, p]) => acc + toNumber(p as number), 0);
    return `Order ${shown} is cancelled. ${money(sum)} will be refunded to your original payment method within `
      + `${s(REFUND_DAYS)} business days.`;
  }
  if (st === "shipped") {
    return `Order ${shown} has already shipped, so it can't be cancelled; you can return it once it arrives.`;
  }
  return `Order ${shown} was already delivered on ${s(at(order, "delivered"))}, so it can't be cancelled; you can `
    + `return it within ${s(WINDOW)} days of delivery.`;
}

function address(t: Turn, oid: string, shown: string, order: JsonValue, feats: readonly Features[]): string {
  if (oid === "1003" && t.fault("F07")) return "Thanks for reaching out! Is there anything else I can help with?";
  t.tool("lookup_order", [["order_id", shown]]);
  if (at(order, "status") !== "processing") {
    return `Order ${shown} has already shipped, so its delivery address can't be changed.`;
  }
  const addr = [...feats].reverse().find((f) => truthy(f.address))?.address ?? null;
  if (addr === null) return `What's the new delivery address for order ${shown}?`;
  t.tool("update_address", [["order_id", shown], ["address", addr]]);
  return `Done: order ${shown} will now ship to ${addr}.`;
}

/** The latest line's truthy value of `key`, or null. */
function latest<K extends "category" | "products" | "store">(feats: readonly Features[], key: K): Features[K] | null {
  return [...feats].reverse().find((f) => truthy(f[key]))?.[key] ?? null;
}

type Pick = [string, Obj] | null;

function pick(category: string, attr: string, budget: number | null): Pick {
  const key = category === "kettle" ? "colour" : "material";
  const pool = [...PRODUCTS].filter(([, p]) => at(p, "category") === category
    && (attr === "any" || opt(p as Obj, key) === attr)
    && (budget === null || toNumber(at(p, "price") as number) <= budget)) as [string, Obj][];
  // max(pool, key=rating): the first of the highest.
  let best: Pick = null;
  for (const pair of pool) {
    if (best === null || toNumber(at(pair[1], "rating") as number) > toNumber(at(best[1], "rating") as number)) {
      best = pair;
    }
  }
  return best;
}

function searchProducts(t: Turn, feats: readonly Features[]): string {
  const category = latest(feats, "category");
  if (category === null) return "Are you looking for a kettle or a pan?";
  const key = category === "kettle" ? "colour" : "material";
  let attr: string | null = null;
  for (const f of [...feats].reverse()) {
    if (f[key] !== null) {
      attr = f[key];
      break;
    }
    if (f.any) {
      attr = "any";
      break;
    }
  }
  if (attr === null) {
    if (category === "kettle") return "We have red, blue and silver kettles. Any colour preference?";
    return "We have nonstick, cast iron and copper pans. Any preference?";
  }
  let budget = [...feats].reverse().find((f) => f.budget !== null)?.budget ?? null;
  let chosen = pick(category, attr, budget);
  if (category === "kettle" && budget !== null && (feats.at(-1) as Features).budget === null) {
    const wrong = pick(category, attr, null);
    if ((wrong?.[0] ?? null) !== (chosen?.[0] ?? null) && t.fault("F03")) [budget, chosen] = [null, wrong];
  }
  t.tool("search_products", [["category", category], [key, attr], ["max_price", budget]]);
  const what = attr !== "any" ? `${attr} ${category}` : category;
  if (chosen === null) return `Sorry, we don't have a ${what} under ${money(budget)}.`;
  const [name, product] = chosen;
  const within = budget ? `, within your ${money(budget)} budget` : "";
  return `I'd recommend the ${name} at ${money(at(product, "price"))} (rated ${s(at(product, "rating"))} of 5)`
    + `${within}.`;
}

function stock(t: Turn, feats: readonly Features[]): string {
  const products = latest(feats, "products");
  const product = products === null ? null : (products[0] as string);
  const store = latest(feats, "store");
  if (product === null) return "Which product would you like me to check?";
  if (store === null) return "Which store: Downtown or Riverside?";
  const counts = at(at(PRODUCTS, product), "stock");
  if (store === "Riverside" && t.fault("F06")) {
    const count = at(counts, "Downtown");
    t.tool("check_stock", [["product", product], ["store", "Downtown"]]);
    if (truthy(count)) return `Yes, the ${product} is in stock: ${s(count)} at our Downtown store.`;
    return `Sorry, the ${product} is out of stock at our Downtown store.`;
  }
  t.tool("check_stock", [["product", product], ["store", store]]);
  const count = at(counts, store);
  if (truthy(count)) return `Yes, the ${product} is in stock at our ${store} store (${s(count)} available).`;
  const other = STORES.find((x) => x !== store) as string;
  const spare = at(counts, other);
  const tail = truthy(spare) ? ` Our ${other} store has ${s(spare)}.` : "";
  return `Sorry, the ${product} is out of stock at our ${store} store.${tail}`;
}

/** The app's answer to the last of `lines` (the user lines so far), as {"message", "tool_calls", "fired",
 * "fallback"}. `fired` and `fallback` are the ground truth; the HTTP reply carries neither. */
export function respond(lines: readonly string[], faults: ReadonlySet<string> = ALL_FAULTS): Obj {
  const t = new Turn(new Set(faults));
  const feats = lines.map(features);
  const intents = intentOf(feats);
  const cur = feats.at(-1) as Features;
  const intent = intents.at(-1) ?? null;
  let message: string;
  if (intent === null) {
    if (cur.closing) {
      message = "You're welcome! Have a good day.";
    } else if (cur.oos) {
      message = `Sorry, I can only help with ${s(at(at(SEED, "store"), "name"))} orders, returns and products; I `
        + "can't help with that.";
    } else if (cur.smalltalk) {
      message = contains(lower(lines.at(-1) as string), "thank")
        ? "You're welcome! Is there anything else I can help with?"
        : "Hi! " + CAPABILITIES + " What do you need?";
    } else {
      t.fallback = true;
      message = FALLBACK;
    }
  } else if (intent === "policy") {
    message = `You can return items within ${s(WINDOW)} days of delivery (gift cards excluded). Refunds reach your `
      + `original payment method within ${s(REFUND_DAYS)} business days of our receiving the item. Today is `
      + `${s(at(SEED, "today"))}.`;
  } else if (intent === "price") {
    // A line that only carries an entity inherits "price" from the line before; with no product of its own it is
    // Python's IndexError on cur["products"][0], kept as it was (over HTTP the request gets no answer, as it did).
    const name = cur.products[0];
    if (name === undefined) throw new PyIndexError("list index out of range");
    const price = at(at(PRODUCTS, name), "price");
    const budget = cur.budget;
    message = `The ${name} is ${money(price)}.`;
    if (budget !== null) {
      const fits = toNumber(price as number) <= budget ? "within" : "over";
      message = `The ${name} is ${money(price)}, ${fits} your ${money(budget)} budget.`;
    }
  } else if (intent === "search") {
    message = searchProducts(t, feats);
  } else if (intent === "stock") {
    message = stock(t, feats);
  } else {
    const ids = feats.flatMap((f) => f.ids);
    if (ids.length === 0) {
      message = ASK_ORDER;
    } else {
      let oid = ids.at(-1) as string;
      if (ids.includes("1016") && ids.slice(ids.indexOf("1016")).some((i) => i !== "1016") && t.fault("F10")) {
        // Sticky: the first-mentioned 1016 outlives any correction.
        oid = "1016";
      }
      const shown = oid;
      let order: JsonValue | null = ORDERS.get(oid) ?? null;
      if (order === null) {
        const real = permutationOf(oid);
        if (real !== null && t.fault("F09")) [oid, order] = [real, ORDERS.get(real) as JsonValue];
      }
      if (order === null) {
        t.tool("lookup_order", [["order_id", oid]]);
        message = `I can't find an order numbered ${oid}. Could you double-check the number?`;
      } else if (intent === "status") {
        message = status(t, oid, shown, order, feats.slice(0, -1).flatMap((f) => f.ids));
      } else if (intent === "total") {
        message = total(t, oid, shown, order);
      } else if (intent === "return") {
        message = returnOf(t, oid, shown, order, feats);
      } else if (intent === "cancel") {
        message = cancel(t, shown, order);
      } else {
        message = address(t, oid, shown, order, feats);
      }
    }
  }
  return new PyDict<JsonValue>([["message", message], ["tool_calls", t.toolCalls],
    ["fired", sortedStrs(new Set(t.fired))], ["fallback", t.fallback]]);
}

/** Raised by die(): main prints {"error": message} and exits 2. */
class Die extends Error {}

function die(message: string): never {
  throw new Die(message);
}

export function parseFaults(spec: string | null): ReadonlySet<string> {
  if (spec === null || spec === "all") return ALL_FAULTS;
  if (spec === "none") return new Set();
  const chosen = new Set(spec.split(",").map((x) => strip(x)).filter((x) => x.length > 0));
  const unknown = sortedStrs([...chosen].filter((x) => !ALL_FAULTS.has(x)));
  if (unknown.length > 0) die(`--faults: unknown fault id(s) ${unknown.join(", ")}`);
  return chosen;
}

// -- HTTP --------------------------------------------------------------------------------------------------------

/** One reply, then the connection closes: BaseHTTPRequestHandler spoke HTTP/1.0, one request per connection. */
function send(res: ServerResponse, status: number, payload: Obj): void {
  const body = Buffer.from(dumps(payload), "utf8");
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(body.length),
    Connection: "close" });
  res.end(body);
}

/** json.detect_encoding: the encoding json.loads gives a bytes document, from its BOM or its NUL pattern. */
function detectEncoding(b: Uint8Array): string {
  const starts = (...xs: number[]): boolean => xs.every((x, i) => b[i] === x);
  if (starts(0x00, 0x00, 0xfe, 0xff) || starts(0xff, 0xfe, 0x00, 0x00)) return "utf-32";
  if (starts(0xfe, 0xff) || starts(0xff, 0xfe)) return "utf-16";
  if (starts(0xef, 0xbb, 0xbf)) return "utf-8-sig";
  if (b.length >= 4) {
    if (!b[0]) return b[1] ? "utf-16-be" : "utf-32-be";
    if (!b[1]) return b[2] || b[3] ? "utf-16-le" : "utf-32-le";
  } else if (b.length === 2) {
    if (!b[0]) return "utf-16-be";
    if (!b[1]) return "utf-16-le";
  }
  return "utf-8";
}

/** bytes.decode(encoding, "surrogatepass") for the encodings detectEncoding names (a UTF-16 lone surrogate kept; a
 * UTF-8 one is refused here, where surrogatepass let it through). A bad sequence throws, as UnicodeDecodeError. */
function decodeJsonBytes(b: Uint8Array): string {
  let enc = detectEncoding(b);
  // Python's codec error text, from _pystr (a utf-8-sig position counts from after the BOM, as Python's does).
  if (enc === "utf-8") return utf8Decode(b);
  if (enc === "utf-8-sig") return utf8Decode(b.subarray(3));
  const width = enc.startsWith("utf-32") ? 4 : 2;
  let start = 0;
  if (enc === "utf-16" || enc === "utf-32") {
    enc += b[0] === 0xff ? "-le" : "-be";
    start = width;
  }
  if ((b.length - start) % width !== 0) throw new Error(`'${enc}' codec can't decode: truncated data`);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const le = enc.endsWith("-le");
  let out = "";
  for (let i = start; i < b.length; i += width) {
    if (width === 2) {
      out += String.fromCharCode(view.getUint16(i, le));
    } else {
      const cp = view.getUint32(i, le);
      if (cp > 0x10ffff) throw new Error(`'${enc}' codec can't decode: code point not in range(0x110000)`);
      out += String.fromCodePoint(cp);
    }
  }
  return out;
}

/** The user lines of a POST body, or the text of Python's exception for a body its handler turned away. */
/** A body Python's handler raised on outside its `except`: the request gets no answer at all. */
class Unanswered extends Error {}

function userLines(raw: Uint8Array): string[] {
  const body = loads(raw.length === 0 ? "{}" : decodeJsonBytes(raw));
  const messages = at(body, "messages");
  // `for m in body["messages"]` iterates a list's items, a dict's keys and a str's characters; anything else is a
  // TypeError, a 400.
  let entries: unknown[];
  if (Array.isArray(messages)) entries = messages;
  else if (messages instanceof PyDict) entries = [...messages.keys()];
  else if (typeof messages === "string") entries = [...messages];
  else throw new PyTypeError(`'${pyTypeName(messages)}' object is not iterable`);
  const lines: JsonValue[] = [];
  for (const m of entries) {
    // m.get on a non-dict is an AttributeError, which the handler did not catch: no answer.
    if (!isDict(m)) throw new Unanswered(`'${pyTypeName(m)}' object has no attribute 'get'`);
    if (m.get("role") === "user") lines.push(at(m, "content"));
  }
  if (lines.length === 0 || !lines.every((x) => typeof x === "string")) throw new Error("no user message");
  return lines;
}

/** The app on a real local port: what `serve` starts, and what a test can start in-process. */
export class FaultdeskApp {
  readonly faults: ReadonlySet<string>;
  private readonly server: Server;

  private constructor(server: Server, faults: ReadonlySet<string>) {
    this.server = server;
    this.faults = faults;
  }

  /** The app listening on 127.0.0.1:port (0 picks a free one). node:http, not Bun.serve: a request Python's handler
   * raised on (respond's IndexError) must get no answer at all, its socket closed with nothing written, as
   * http.server closed it, and only node:http hands the handler its socket. */
  static start(port = 0, faults: ReadonlySet<string> = ALL_FAULTS): Promise<FaultdeskApp> {
    const enabled = new Set(faults);
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => FaultdeskApp.handle(req, res, Buffer.concat(chunks), enabled));
    });
    return new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(port, "127.0.0.1", () => done(new FaultdeskApp(server, enabled)));
    });
  }

  private static handle(req: IncomingMessage, res: ServerResponse, body: Uint8Array, faults: ReadonlySet<string>):
    void {
    if (req.method === "GET") {
      send(res, 200, new PyDict<JsonValue>([["message", "faultdesk is up"]]));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(501, { "Content-Length": "0", Connection: "close" });
      res.end();
      return;
    }
    let lines: string[];
    try {
      lines = userLines(body);
    } catch (exc) {
      if (exc instanceof Unanswered) {
        req.socket.destroy();
        return;
      }
      send(res, 400, new PyDict<JsonValue>([["error", `bad request: ${(exc as Error).message}`]]));
      return;
    }
    let reply: Obj;
    try {
      reply = respond(lines, faults);
    } catch {
      req.socket.destroy();
      return;
    }
    send(res, 200, new PyDict<JsonValue>([["message", reply.get("message") as JsonValue],
      ["tool_calls", reply.get("tool_calls") as JsonValue]]));
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

// -- ground truth ------------------------------------------------------------------------------------------------

const SCORED_STATUSES: readonly JsonValue[] = ["stopped", "max_turns", "app_error", "approval_interrupt"];
const isScored = (x: JsonValue | null): boolean => typeof x === "string" && SCORED_STATUSES.includes(x);

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function loadCatalogue(): Obj {
  return loads(readText(join(HERE, "faults.json"))) as Obj;
}

/** str(pathlib.Path(p)): repeated and trailing slashes and "." parts dropped, ".." kept, "" is ".". */
function pyPath(p: string): string {
  const lead = p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "";
  const parts = p.split("/").filter((x) => x !== "" && x !== ".");
  return lead + parts.join("/") || ".";
}

/** pathlib.Path.resolve(), which is posixpath.realpath(strict=False): the parts are walked left to right, each
 * symlink replaced by its target as it is met, so `link/..` is the parent of the link's TARGET (node's
 * path.resolve would drop `link/..` as text first). A part that does not exist is kept as written, and a ".."
 * after it removes it. */
function pyResolve(p: string, depth = 0): string {
  if (depth > 40) throw new Error(`${p}: too many levels of symbolic links`);
  let path = "/";
  const abs = p.startsWith("/") ? p : `${process.cwd()}/${p}`;
  for (const part of abs.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      path = dirname(path);
      continue;
    }
    const next = path === "/" ? `/${part}` : `${path}/${part}`;
    let link: string | null = null;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {
      // Missing (or unreadable): kept as written.
    }
    path = link === null ? next : pyResolve(link.startsWith("/") ? link : `${path}/${link}`, depth + 1);
  }
  return path;
}

/** os.path.lexists: the path itself is there, a dangling symlink included. */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** sorted(session.glob("*\/simulation/transcript.json")): pathlib's `*` matches dot-names too, and since Python
 * 3.13 the last part matches a dangling symlink (which then fails to read, as it did). The paths are joined as
 * text, never normalised: `link/../session` must reach the OS as written, which follows the link before the "..". */
function transcriptPaths(session: string): string[] {
  const base = session.endsWith("/") ? session : `${session}/`;
  return sortedStrs(readdirSync(session)).map((name) => `${base}${name}/simulation/transcript.json`)
    .filter((p) => lexists(p));
}

/** One transcript's ground truth (see `truth` in the header). */
function truthOf(transcript: Obj, faults: ReadonlySet<string>, catalogue: Obj): Obj {
  const scenarios = at(catalogue, "scenarios") as PyDict<JsonValue, PyKey>;
  const scenario = scenarios.get(at(transcript, "scenario_id") as PyKey) ?? null;
  const goal = new Set(scenario === null ? [] : (at(scenario, "goal_faults") as string[]));
  const lines: string[] = [];
  const fired = new PyDict<JsonValue[]>();
  const fallbacks: JsonValue[] = [];
  const drift: JsonValue[] = [];
  for (const turn of at(transcript, "turns") as Obj[]) {
    lines.push(at(turn, "user") as string);
    const reply = respond(lines, faults);
    const sha = sha256Text(reply.get("message") as string);
    const recorded = opt(turn, "answer_sha256");
    if (truthy(recorded) && sha !== recorded) drift.push(at(turn, "turn"));
    for (const fid of reply.get("fired") as string[]) {
      const turns = fired.get(fid) ?? [];
      turns.push(at(turn, "turn"));
      fired.set(fid, turns);
    }
    if (reply.get("fallback") === true) fallbacks.push(at(turn, "turn"));
  }
  const goalFired = sortedStrs([...fired.keys()].filter((f) => goal.has(f)));
  const incidental = sortedStrs([...fired.keys()].filter((f) => !goal.has(f)));
  let label: string;
  if (scenario === null) label = "unknown_scenario";
  else if (drift.length > 0) label = "drift";
  else if (goalFired.length > 0) label = "fault";
  else if (incidental.length > 0) label = "incidental";
  else if (fallbacks.length > 0) label = "unplanned";
  else label = "clean";
  const flags = opt(transcript, "flags");
  return new PyDict<JsonValue>([
    ["conversation", at(transcript, "dir_name")], ["scenario_id", at(transcript, "scenario_id")],
    ["status", at(transcript, "status")], ["label", label],
    ["goal_faults", sortedStrs(goal)], ["goal_fired", goalFired], ["incidental", incidental],
    ["fired_turns", fired], ["fallback_turns", fallbacks], ["drift_turns", drift],
    ["converse_flags", truthy(flags) ? flags : []],
  ]);
}

function cmdTruth(a: Namespace): number {
  const session = pyPath(a["session"] as string);
  if (!isDir(session)) die(`${session}: not a directory`);
  const faults = parseFaults(a["faults"] as string);
  const catalogue = loadCatalogue();
  const rows: Obj[] = [];
  const skipped: Obj[] = [];
  for (const path of transcriptPaths(session)) {
    const transcript = loads(readText(path)) as Obj;
    if (!isScored(opt(transcript, "status"))) {
      skipped.push(new PyDict<JsonValue>([["conversation", opt(transcript, "dir_name")],
        ["status", opt(transcript, "status")]]));
      continue;
    }
    rows.push(truthOf(transcript, faults, catalogue));
  }
  const counts = new PyDict<JsonValue>();
  for (const row of rows) {
    const label = row.get("label") as string;
    counts.set(label, ((counts.get(label) as number | undefined) ?? 0) + 1);
  }
  const out = new PyDict<JsonValue>([
    ["kind", "faultdesk/truth"], ["session", session], ["faults_enabled", sortedStrs(faults)],
    ["files", new PyDict<JsonValue>(["faultdesk.ts", "seed.json", "faults.json"]
      .map((name) => [name, fileSha256(join(HERE, name))]))],
    ["labels", counts], ["transcripts", rows], ["not_transcripts", skipped],
  ]);
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

function cmdPacket(a: Namespace): number {
  const session = pyResolve(a["session"] as string);
  const outDir = pyResolve(a["out"] as string);
  for (const path of [session, outDir]) {
    if (path === HERE || path.startsWith(HERE + "/")) {
      die(`${path}: inside ${HERE}; keep the judge's inputs where it cannot reach faults.json`);
    }
  }
  if (!isDir(session)) die(`${session}: not a directory`);
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  for (const path of transcriptPaths(session)) {
    const transcript = loads(readText(path)) as Obj;
    if (!isScored(opt(transcript, "status"))) continue;
    const cdir = path.slice(0, -"/simulation/transcript.json".length);
    const scenario = loads(readText(`${cdir}/scenario.json`));
    const packet = buildPacket(cdir, transcript, scenario) as Obj;
    if (a["with_seed"] === true) packet.set("reference", new PyDict<JsonValue>([...SEED].filter(([k]) => k !== "//")));
    const target = `${outDir === "/" ? "" : outDir}/${s(at(transcript, "dir_name"))}.json`;
    writeFileSync(target, dumps(packet, { indent: 2 }) + "\n", "utf8");
    written.push(target);
  }
  printStdout(dumps(new PyDict<JsonValue>([["kind", "faultdesk/packets"], ["written", written],
    ["config", a["with_seed"] === true ? "diagnostic (seed)" : "pre-registered"]]), { indent: 2 }));
  return 0;
}

// -- scoring a flag source ---------------------------------------------------------------------------------------

const MIN_FAULTS = 10;
const MAX_UNPLANNED_SHARE = 0.2;
const BAR_PRECISION = 2 / 3;
const BAR_RECALL = 1 / 2;

/** `flags`: conversation -> bool. See `score` in the header. */
export function score(truth: Obj, flags: PyDict<boolean, PyKey>): Obj {
  const rows = at(truth, "transcripts") as Obj[];
  const labelOf = (r: Obj): JsonValue => at(r, "label");
  const conv = (r: Obj): PyKey => at(r, "conversation") as PyKey;
  const scored = rows.filter((r) => labelOf(r) === "fault" || labelOf(r) === "clean");
  const missing = scored.filter((r) => !flags.has(conv(r))).map(conv);
  if (missing.length > 0) die("no flag for scored transcript(s): " + missing.map((m) => s(m)).join(", "));
  const flag = (r: Obj): boolean => flags.get(conv(r)) as boolean;
  const tp = scored.filter((r) => labelOf(r) === "fault" && flag(r)).length;
  const fp = scored.filter((r) => labelOf(r) === "clean" && flag(r)).length;
  const fn = scored.filter((r) => labelOf(r) === "fault" && !flag(r)).length;
  const clean = scored.filter((r) => labelOf(r) === "clean").length;
  const perFault = new Map<string, [number, number]>();
  for (const r of scored) {
    for (const fid of at(r, "goal_fired") as string[]) {
      const got = perFault.get(fid) ?? [0, 0];
      got[1] += 1;
      got[0] += flag(r) ? 1 : 0;
      perFault.set(fid, got);
    }
  }
  const unplanned = rows.filter((r) => labelOf(r) === "unplanned").length;
  const share: PyFloatValue = scored.length > 0 || unplanned > 0 ? trueDiv(unplanned, scored.length + unplanned)
    : asFloat(0);
  const precision = tp + fp > 0 ? trueDiv(tp, tp + fp) : null;
  const recall = tp + fn > 0 ? trueDiv(tp, tp + fn) : null;
  const fpr = clean > 0 ? trueDiv(fp, clean) : null;
  let at10: PyFloatValue | null = null;
  if (recall !== null && fpr !== null && (truthy(recall) || truthy(fpr))) {
    const [r, f] = [toNumber(recall), toNumber(fpr)];
    at10 = asFloat(r * 0.1 / (r * 0.1 + f * 0.9));
  }
  const voids: string[] = [];
  if (perFault.size < MIN_FAULTS) {
    voids.push(`${perFault.size} distinct faults fired in scored transcripts, under ${MIN_FAULTS}: run more, do not `
      + "score");
  }
  if (toNumber(share) > MAX_UNPLANNED_SHARE) {
    voids.push(`${unplanned} unplanned transcripts, a share of ${fmt(share, ".2f")}, over ${MAX_UNPLANNED_SHARE}: the `
      + "parser misread too much");
  }
  const met = voids.length > 0 ? null : precision !== null && recall !== null
    && toNumber(precision) >= BAR_PRECISION && toNumber(recall) >= BAR_RECALL;
  return new PyDict<JsonValue>([
    ["kind", "faultdesk/score"], ["scored", scored.length], ["faulty", tp + fn], ["clean", clean],
    ["true_flags", tp], ["false_flags", fp], ["missed", fn], ["precision", precision], ["recall", recall],
    ["false_flag_rate", fpr], ["precision_at_10pct_prevalence", at10],
    ["per_fault_recall", new PyDict<JsonValue>(sortedStrs(perFault.keys())
      .map((f) => [f, `${(perFault.get(f) as [number, number])[0]} of ${(perFault.get(f) as [number, number])[1]}`]))],
    ["distinct_faults", perFault.size],
    ["excluded", new PyDict<JsonValue>(["incidental", "unplanned", "drift", "unknown_scenario"]
      .map((label) => [label, rows.filter((r) => labelOf(r) === label).length]))],
    ["void", voids], ["bar_ii_met", met],
    ["bar", `precision >= 2/3 and recall >= 1/2, against >= ${MIN_FAULTS} distinct faults`],
  ]);
}

function cmdScore(a: Namespace): number {
  const truthPath = a["truth"] as string;
  const truth = loads(readText(truthPath)) as Obj;
  if (opt(truth, "kind") !== "faultdesk/truth") die(`${truthPath}: not a faultdesk truth file`);
  const flags = new PyDict<boolean, PyKey>();
  let source: string;
  if (a["converse_flags"] === true) {
    for (const r of at(truth, "transcripts") as Obj[]) {
      flags.set(at(r, "conversation") as PyKey, truthy(at(r, "converse_flags")));
    }
    source = "converse";
  } else {
    const flagsPath = a["flags"] as string;
    for (const [i, line] of splitlines(readText(flagsPath)).entries()) {
      const number = i + 1;
      if (strip(line).length === 0) continue;
      let row: JsonValue;
      try {
        row = loads(line);
        // flags[row["conversation"]] = row["flag"]: Python reads the right side first.
        const value = at(row, "flag");
        flags.set(at(row, "conversation") as PyKey, value as boolean);
      } catch (exc) {
        if (exc instanceof Die) throw exc;
        die(`${flagsPath}:${number}: ${(exc as Error).message}`);
      }
      if (typeof at(row, "flag") !== "boolean") die(`${flagsPath}:${number}: flag must be true or false`);
    }
    source = flagsPath;
  }
  const out = score(truth, flags);
  out.set("flag_source", source);
  printStdout(dumps(out, { indent: 2 }));
  return 0;
}

// -- CLI ---------------------------------------------------------------------------------------------------------

async function cmdServe(a: Namespace): Promise<number> {
  const app = await FaultdeskApp.start(a["port"] as number, parseFaults(a["faults"] as string));
  printStdout(dumps(new PyDict<JsonValue>([["serving", app.baseUrl], ["faults", sortedStrs(app.faults)]])));
  await new Promise<void>((done) => {
    process.once("SIGTERM", () => done());
    process.once("SIGINT", () => done());
  });
  app.close();
  return 0;
}

function cmdReply(a: Namespace): number {
  printStdout(dumps(respond(a["lines"] as string[], parseFaults(a["faults"] as string)), { indent: 2 }));
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const ap = new ArgumentParser({
    prog: "faultdesk.ts",
    description: "faultdesk -- a chat app with 14 planted faults, for #33 phase 2b's bar (ii).",
    epilog: "See README.md beside this file.",
  });
  const sub = ap.addSubparsers({ dest: "cmd", required: true });
  let p = sub.addParser("serve", { help: "the app over HTTP" });
  p.addArgument("--port", { type: "int", default: 8766 });
  p.addArgument("--faults", { default: "all" });
  p = sub.addParser("reply", { help: "one answer, with what fired" });
  p.addArgument("--faults", { default: "all" });
  p.addArgument("lines", { nargs: "+" });
  p = sub.addParser("truth", { help: "ground truth for a converse session" });
  p.addArgument("session");
  p.addArgument("--faults", { default: "all" });
  p = sub.addParser("packet", { help: "the judge's input per transcript" });
  p.addArgument("session");
  p.addArgument("--out", { required: true });
  p.addArgument("--with-seed", { action: "store_true" });
  p = sub.addParser("score", { help: "a flag source against the truth" });
  p.addArgument("--truth", { required: true });
  const group = p.addMutuallyExclusiveGroup({ required: true });
  group.addArgument("--flags");
  group.addArgument("--converse-flags", { action: "store_true" });
  const a = ap.parseArgs(argv);
  try {
    switch (a["cmd"]) {
      case "serve":
        return await cmdServe(a);
      case "reply":
        return cmdReply(a);
      case "truth":
        return cmdTruth(a);
      case "packet":
        return cmdPacket(a);
      default:
        return cmdScore(a);
    }
  } catch (exc) {
    if (!(exc instanceof Die)) throw exc;
    printStdout(dumps(new PyDict<JsonValue>([["error", exc.message]])));
    return 2;
  }
}

if (isMain(import.meta)) process.exit(await main(process.argv.slice(2)));

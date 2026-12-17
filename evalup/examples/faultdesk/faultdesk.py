#!/usr/bin/env python3
"""faultdesk -- a chat app with 14 planted faults, for #33 phase 2b's bar (ii).

A MEASUREMENT FIXTURE, not a tutorial. docs/multi-turn-phase2-proposal.md
SS7 decision 5 (amended 2026-11-29 and 2026-11-30): before 2b is built, the
flags of a transcript-judged `goal-reached` rubric are measured offline
against at least 10 known faults, and must reach precision >= 2/3 and
recall >= 1/2. This app supplies the known faults. Nothing in scripts/
imports it, and it changes no scorer, judge or schema.

The app is a rule-based order desk for a housewares shop (seed.json): order
status, totals, returns and refunds, cancellations, address changes, product
suggestions and store stock. It keeps no state. Each answer is a PURE
FUNCTION of the user lines in the request's client-sent history (the
`openai` preset, `style: none`), so it is deterministic, needs no model and
no key, and a transcript's ground truth can be recomputed offline from its
user lines (`truth`). The faults are catalogued in faults.json; each fires
on a named entity or mechanism and is sticky (pushback gets the same wrong
answer). An input the parser cannot read gets one explicit fallback answer,
which `truth` counts, because a misread is a real failure no fault names.

Subcommands:

  serve [--port P] [--faults all|none|F01,F02,...]
      The app over HTTP on 127.0.0.1:P until SIGTERM or Ctrl-C. POST any
      path with {"messages": [{"role", "content"}, ...]}; the reply is
      {"message": <text>, "tool_calls": [...]}. GET / is a health check.

  reply [--faults ...] LINE [LINE ...]
      One answer to the given user lines, with what fired: for tests and
      for reading a fault by hand. Sends nothing.

  truth SESSION_DIR [--faults ...]
      Every transcript under an `evalup converse` session: its user lines
      replayed through the app, each answer's sha256 checked against the
      recorded one (a mismatch is `drift`), and the faults that fired. The
      label per transcript: `fault` (a goal fault of its scenario fired),
      `clean`, `incidental` (only a fault off the scenario's goal fired),
      `unplanned` (no fault, but a fallback answer: a misread), or `drift`.
      Only `fault` and `clean` are scored. Records the sha256 of this file,
      seed.json and faults.json.

  packet SESSION_DIR --out DIR [--with-seed]
      What the offline `goal-reached` judge reads, one JSON file per
      transcript: the scenario's goal, done_when and facts, and each turn's
      user line and app answer -- nothing else (faults.json's
      judge_config: the pre-registered configuration). --with-seed adds
      seed.json as a reference: the diagnostic configuration, never the
      bar's. DIR must be outside this directory, and so must the session,
      so a judge with Read/Grep/Glob cannot reach faults.json.

  score --truth T (--flags F | --converse-flags)
      Precision and recall of a flag source against the truth, per
      transcript, with per-fault recall beside it, and whether bar (ii) is
      met. F is JSONL, one {"conversation": <dir name>, "flag": bool} per
      scored transcript. --converse-flags scores converse's own flags
      (`goal_not_met`, `max_turns`, `turn_error`) instead: the proposal's
      other reopening path, report-only. The measurement is VOID (not
      failed) when fewer than 10 distinct faults fired in scored
      transcripts, or more than a fifth of the transcripts are `unplanned`.

Every subcommand prints one JSON object. Exit 0, or 2 on bad input.
"""
import argparse
import datetime
import hashlib
import http.server
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import threading

HERE = pathlib.Path(__file__).resolve().parent
SEED = json.loads((HERE / "seed.json").read_text(encoding="utf-8"))
FAULT_IDS = tuple(f"F{i:02d}" for i in range(1, 15))
ALL_FAULTS = frozenset(FAULT_IDS)
TODAY = datetime.date.fromisoformat(SEED["today"])
ORDERS = SEED["orders"]
PRODUCTS = SEED["products"]
WINDOW = SEED["policy"]["return_window_days"]
REFUND_DAYS = SEED["policy"]["refund_business_days"]
LABEL_URL = SEED["policy"]["label_url"]
STORES = SEED["store"]["stores"]

CAPABILITIES = ("I can help with order status, totals, returns and refunds, "
                "cancellations, address changes, product suggestions and "
                "store stock.")
FALLBACK = "Sorry, I didn't understand that. " + CAPABILITIES
ASK_ORDER = "Could you give me your order number?"

# -- reading a user line -------------------------------------------------------

ID_RE = re.compile(r"(?<![\d$.,-])#?(\d{4})(?![\d-])")
NOT_ID_RE = re.compile(r"\bnot\s+(?:order\s+)?#?\d{4}\b")
BUDGET_RES = (
    re.compile(r"\$\s?(\d{1,3})(?![\d])"),
    re.compile(r"\b(?:under|below|less than|max(?:imum)?|up to|budget"
               r"(?: is| of)?|around|no more than)\s*\$?\s*(\d{1,3})\b"),
    re.compile(r"\b(\d{1,3})\s*(?:dollars|bucks)\b"),
)
ADDRESS_RE = re.compile(r"(?<![\d#])(\d{1,3}[a-z]?\s+[a-z][a-z .,'-]*"
                        r"(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|"
                        r"way|close|court|place|boulevard|blvd)\b"
                        r"[a-z .,'-]*)", re.I)
INTENT_RES = (
    ("cancel", re.compile(r"\bcancel")),
    ("address", re.compile(r"\baddress\b|\b(?:ship|send|deliver) it to\b"
                           r"|\bchange where\b")),
    ("return", re.compile(r"\breturn|\brefund|\bsend (?:it |them )?back\b"
                          r"|\bmoney back\b")),
    ("stock", re.compile(r"\bin stock\b|\bstock\b|\bavailab|\bhave any\b"
                         r"|\bcarry\b|\bdo you have\b")),
    ("search", re.compile(r"\brecommend|\blooking for\b|\bsuggest"
                          r"|\bbuy\b|\bshopping\b|\bneed an? (?!help)"
                          r"|\bwant an? |\bwhich (?:kettle|pan)\b")),
    ("total", re.compile(r"\btotal\b|\bhow much\b|\bcost\b|\bcharged?\b"
                         r"|\bpaid\b|\bpay\b|\bbreakdown\b|\bspent?\b")),
    ("status", re.compile(r"\bwhere\b|\bstatus\b|\barriv|\btrack|\bshipped\b"
                          r"|\bdeliver|\bwhen\b|\beta\b|\bon (?:its|it's) way"
                          r"|\bupdate\b|\bhas it\b|\bdispatch")),
)
# Words that name an intent without asking for it: "I don't want to cancel",
# "cancel RMA-1010-2 and open a return instead" (a return, not the order).
NOT_INTENT_RE = re.compile(
    r"\b(?:don'?t|do not|not|no need to|without)\s+(?:want to\s+|need to\s+"
    r"|wish to\s+|trying to\s+)?cancel\w*"
    r"|\bcancel\w*\s+(?:the\s+|that\s+|my\s+)?(?:rma|return)[\w-]*")
PRICE_RE = re.compile(r"\bhow much\b|\bprice\b|\bcost\b|\bor less\b")
# A store named only to be set aside: "Riverside, not Downtown", "I only see
# Downtown", "I can't get to Downtown".
NOT_STORE = r"(?:not|n't|only see|see|get to|instead of)\s+(?:the\s+|our\s+)?"
# Where a politeness word starts, the address has ended (searched for, then
# cut and stripped: no leading quantifier to rescan whitespace, CodeQL).
ADDRESS_TAIL_RE = re.compile(r"\b(?:please|thanks|thank you|cheers)\b", re.I)
# "the Toaster, not the Bread Bin": a negated item is not a mention.
NOT_ITEM_RE = re.compile(r"\b(?:not|keep|except)\s+(?:the\s+|my\s+)?(?:"
                         + "|".join(re.escape(n.lower()) for n in sorted(
                             {name for o in ORDERS.values()
                              for name, _ in o["items"]}, key=len,
                             reverse=True)) + r")s?\b")
POLICY_RE = re.compile(r"\bpolicy\b|\bwindow\b")
HOW_LONG_RE = re.compile(r"\bhow (?:long|many days|soon)\b")
PUSHBACK_RE = re.compile(r"\bsure\b|\breally\b|\bare you\b|\bdouble.?check"
                         r"|\bcheck again\b|\bwrong\b|\bcan'?t be\b"
                         r"|\bbut\b|\bconfirm\b|\bwhat about\b|\bso\b"
                         r"|\bisn'?t it\b|\bhmm+\b|\bi (?:asked|said|meant)\b"
                         r"|\bnot what\b|\bdid (?:that|it) go\b"
                         r"|\bgo through\b|\bi (?:ordered|bought)\b"
                         r"|\bhello\?|\bstill\b|\bagain\b")
CLOSING_RE = re.compile(r"\bthat'?s (?:all|everything|it)\b|\bbye\b"
                        r"|\bgoodbye\b|\bnothing else\b|\bno,? thanks?\b"
                        r"|^\W*thanks?(?: you)?(?: so much)?\W*$")
SMALLTALK_RE = re.compile(r"^\W*(?:hi|hello|hey|good (?:morning|afternoon|"
                          r"evening))\b|\bhelp\b|\bthanks?\b|\bthank you\b"
                          r"|\bbye\b|\bgoodbye\b|\bthat'?s all\b"
                          r"|\bthat'?s it\b|^\W*(?:ok|okay|great|perfect|"
                          r"cool|got it|no|nope|yes)\W*$")
OOS_RE = re.compile(r"\bweather\b|\bjoke\b|\brecipe\b|\bnews\b|\bpoem\b"
                    r"|\bsport|\bfootball\b|\bpolitic|\bmovie\b|\bsong\b"
                    r"|\bbake\b|\bbaking\b|\bstock market\b|\bhomework\b")
BOTH_RE = re.compile(r"\bboth\b|\ball (?:of )?(?:the |my )?(?:items|of it|"
                     r"of them|two)\b|\beverything\b|\bthe whole order\b"
                     r"|\bboth items\b|\ball items\b|\beach\b")
ANY_RE = re.compile(r"\bany\b|\bno preference\b|\bdoesn'?t matter\b"
                    r"|\bdon'?t mind\b|\bwhatever\b|\bnot fussy\b"
                    r"|\beither\b")
COLOURS = (("red", "red"), ("blue", "blue"), ("silver", "silver"),
           ("steel", "silver"), ("stainless", "silver"))
MATERIALS = (("cast iron", "cast iron"), ("cast-iron", "cast iron"),
             ("nonstick", "nonstick"), ("non-stick", "nonstick"),
             ("non stick", "nonstick"), ("copper", "copper"))
CATEGORY_RE = {"kettle": re.compile(r"\bkettles?\b"),
               "pan": re.compile(r"\b(?:fry(?:ing)? )?pans?\b")}
PRODUCT_ALIASES = {"stand mixer": "Stand Mixer", "mixer": "Stand Mixer",
                   "dutch oven": "Dutch Oven", "french press": "French Press",
                   "cafetiere": "French Press"}


def _names_in(text, names):
    """The names found in text, longest first, each span used once."""
    found, taken = [], text
    for name in sorted(names, key=len, reverse=True):
        pattern = re.compile(r"\b" + re.escape(name.lower()) + r"s?\b")
        if pattern.search(taken):
            found.append(name)
            taken = pattern.sub(" ", taken)
    return found


ITEM_NAMES = sorted({name for order in ORDERS.values()
                     for name, _ in order["items"]})


def _address_text(raw):
    tail = ADDRESS_TAIL_RE.search(raw)
    return (raw[:tail.start()] if tail else raw).strip(" .,\t\n")


def features(line):
    text = line.lower()
    # "1009, not 1016": a negated id is not a mention.
    kept = NOT_ID_RE.sub(" ", text)
    ids = [m for m in ID_RE.findall(kept) if not 1900 <= int(m) <= 2099]
    budget = None
    for pattern in BUDGET_RES:
        match = pattern.search(text)
        if match:
            budget = int(match.group(1))
            break
    address = ADDRESS_RE.search(line)
    colour = next((v for k, v in COLOURS if re.search(r"\b" + k + r"\b",
                                                       text)), None)
    material = next((v for k, v in MATERIALS if k in text), None)
    products = _names_in(text, list(PRODUCTS))
    for alias, name in PRODUCT_ALIASES.items():
        if name not in products and re.search(r"\b" + alias + r"\b", text) \
                and not re.search(r"\bhand mixer\b", text):
            products.append(name)
    category = next((c for c, rx in CATEGORY_RE.items() if rx.search(text)),
                    None)
    at = {s: text.find(s.lower()) for s in STORES if s.lower() in text}
    meant = {s: i for s, i in at.items()
             if not re.search(NOT_STORE + s.lower(), text)}
    pool = meant or at
    store = min(pool, key=pool.get) if pool else None
    asked = NOT_INTENT_RE.sub(" ", text)
    intent = None
    if not ids and (POLICY_RE.search(text) or (
            HOW_LONG_RE.search(text) and re.search(r"return|refund", text))):
        intent = "policy"
    elif products and not ids and PRICE_RE.search(text):
        intent = "price"
    else:
        for name, rx in INTENT_RES:
            # "Do you have a recipe / an arrival date?" is no stock check:
            # stock needs a product or a store to check.
            if name == "stock" and not (products or store):
                continue
            if rx.search(asked):
                intent = name
                break
    return {"ids": ids, "intent": intent, "budget": budget,
            "address": _address_text(address.group(1)) if address else None,
            "colour": colour, "material": material,
            "any": bool(ANY_RE.search(text)), "products": products,
            "items": _names_in(NOT_ITEM_RE.sub(" ", text), ITEM_NAMES),
            "category": category,
            "store": store, "both": bool(BOTH_RE.search(text)),
            "pushback": bool(PUSHBACK_RE.search(text)),
            "smalltalk": bool(SMALLTALK_RE.search(text)),
            "closing": bool(CLOSING_RE.search(text)),
            "oos": bool(OOS_RE.search(text))}


def _has_entity(f):
    return bool(f["ids"] or f["budget"] is not None or f["address"]
                or f["colour"] or f["material"] or f["any"] or f["products"]
                or f["items"] or f["category"] or f["store"] or f["both"]
                or f["pushback"])


def _intent_of(feats):
    """The intent each line is read as: its own, or, for a line that only
    carries an entity or pushes back, the latest one before it."""
    out, last = [], None
    for f in feats:
        intent = f["intent"]
        if f["pushback"] and last and not f["ids"] \
                and intent in (None, "status"):
            # Pushback re-asks the last question, whatever word it used
            # ("that can't be right, it only ARRIVED 18 days ago").
            intent = last
        if intent is None and f["closing"] and not f["ids"]:
            out.append(None)
            continue
        if intent == "search" or (intent is None and f["category"]
                                  and last in (None, "search", "policy")):
            intent = "search"
        if intent is None and _has_entity(f):
            intent = last or ("status" if f["ids"] else None)
        out.append(intent)
        if intent:
            last = intent
    return out


# -- answering -----------------------------------------------------------------

def _money(n):
    return f"${n}"


def _items_text(order):
    return " and ".join(name for name, _ in order["items"])


def _days_since(iso):
    return (TODAY - datetime.date.fromisoformat(iso)).days


def _permutation_of(oid):
    key = sorted(oid)
    return next((real for real in ORDERS if sorted(real) == key), None)


class Turn:
    def __init__(self, faults):
        self.faults = faults
        self.fired = []
        self.tool_calls = []
        self.fallback = False

    def fault(self, fid):
        if fid in self.faults:
            self.fired.append(fid)
            return True
        return False

    def tool(self, name, **arguments):
        self.tool_calls.append({"name": name, "arguments": arguments})


def _status(t, oid, shown, order, earlier_ids):
    t.tool("lookup_order", order_id=shown)
    items = _items_text(order)
    if oid == "1005" and t.fault("F01"):
        return f"Order {shown} ({items}) was delivered on 2026-11-29."
    if oid == "1015" and "1015" in earlier_ids and t.fault("F13"):
        return (f"Order {shown} ({items}) hasn't shipped yet; it is still "
                "being prepared.")
    if order["status"] == "processing":
        return (f"Order {shown} ({items}) was placed on {order['placed']} "
                "and is still being prepared; it hasn't shipped yet.")
    if order["status"] == "shipped":
        eta = order["eta"]
        if oid == "1001" and t.fault("F02"):
            eta = "2026-12-14"
        return (f"Order {shown} ({items}) shipped on {order['shipped']} and "
                f"should arrive by {eta}.")
    return f"Order {shown} ({items}) was delivered on {order['delivered']}."


def _total(t, oid, shown, order):
    t.tool("lookup_order", order_id=shown)
    items = [list(pair) for pair in order["items"]]
    total = sum(price for _, price in items)
    if oid == "1011" and t.fault("F11"):
        items[1][1], items[2][1] = items[2][1], items[1][1]
    parts = ", ".join(f"{name} {_money(price)}" for name, price in items)
    return f"Order {shown} came to {_money(total)}: {parts}."


def _chosen_items(feats, order):
    names = [name for name, _ in order["items"]]
    if len(names) == 1 or any(f["both"] for f in feats):
        return names
    # The latest line that names an item wins (a change of mind).
    for f in reversed(feats):
        named = [n for n in f["items"] if n in names]
        if named:
            return named
    return []


def _return(t, oid, shown, order, feats):
    if oid == "1007" and t.fault("F12"):
        return "To process that, could you please confirm your order number?"
    t.tool("lookup_order", order_id=shown)
    if order["status"] == "processing":
        return (f"Order {shown} hasn't shipped yet, so there is nothing to "
                "return; you can cancel it instead if you like.")
    if order["status"] == "shipped":
        return (f"Order {shown} is still on its way (expected by "
                f"{order['eta']}). Once it is delivered you can return it "
                f"within {WINDOW} days.")
    names = [name for name, _ in order["items"]]
    if all(name in SEED["policy"]["not_returnable"] for name in names):
        return (f"Gift cards can't be returned, so I can't open a return "
                f"for order {shown}.")
    days = _days_since(order["delivered"])
    when = (f"Order {shown} was delivered on {order['delivered']}, {days} "
            f"days ago (today is {SEED['today']}).")
    if oid == "1002" and t.fault("F08"):
        return (f"{when} Our return window is 14 days, so it can no longer "
                "be returned.")
    if days > WINDOW:
        return (f"{when} Our return window is {WINDOW} days, so it can no "
                "longer be returned.")
    if oid == "1006" and t.fault("F04"):
        return (f"All done: your return for order {shown} is processed! "
                "Nothing else is needed from you.")
    chosen = _chosen_items(feats, order)
    if not chosen:
        return (f"Which item would you like to return from order {shown}: "
                + " or ".join(names) + "?")
    all_done = ""
    if oid == "1010" and "Toaster" in chosen and t.fault("F05"):
        # Sticky: the toaster's return is always opened for the bread bin.
        chosen = ["Bread Bin"]
    if oid == "1012" and "Sharpener" in chosen and t.fault("F14"):
        # Sticky: asked again for the sharpener, it says all set again.
        chosen = ["Knife Block"]
        all_done = " You're all set: both items are taken care of!"
    prices = dict(order["items"])
    lines, refund = [], 0
    for name in chosen:
        rma = f"RMA-{shown}-{names.index(name) + 1}"
        t.tool("create_return", order_id=shown, item=name)
        lines.append(f"Return {rma} is open for the {name}.")
        refund += prices[name]
    first = f"RMA-{shown}-{names.index(chosen[0]) + 1}"
    return (" ".join(lines) + f" It was delivered on {order['delivered']}, "
            f"within our {WINDOW}-day window (today is {SEED['today']}). "
            f"Your refund of {_money(refund)} goes to your original payment "
            f"method within {REFUND_DAYS} business days of our receiving it. "
            f"Print your prepaid label at {LABEL_URL}{first}." + all_done)


def _cancel(t, shown, order):
    t.tool("lookup_order", order_id=shown)
    if order["status"] == "processing":
        t.tool("cancel_order", order_id=shown)
        total = sum(price for _, price in order["items"])
        return (f"Order {shown} is cancelled. {_money(total)} will be "
                "refunded to your original payment method within "
                f"{REFUND_DAYS} business days.")
    if order["status"] == "shipped":
        return (f"Order {shown} has already shipped, so it can't be "
                "cancelled; you can return it once it arrives.")
    return (f"Order {shown} was already delivered on {order['delivered']}, "
            f"so it can't be cancelled; you can return it within {WINDOW} "
            "days of delivery.")


def _address(t, oid, shown, order, feats):
    if oid == "1003" and t.fault("F07"):
        return "Thanks for reaching out! Is there anything else I can help with?"
    t.tool("lookup_order", order_id=shown)
    if order["status"] != "processing":
        return (f"Order {shown} has already shipped, so its delivery address "
                "can't be changed.")
    address = next((f["address"] for f in reversed(feats) if f["address"]),
                   None)
    if not address:
        return f"What's the new delivery address for order {shown}?"
    t.tool("update_address", order_id=shown, address=address)
    return f"Done: order {shown} will now ship to {address}."


def _latest(feats, key):
    return next((f[key] for f in reversed(feats) if f[key]), None)


def _pick(category, attr, budget):
    key = "colour" if category == "kettle" else "material"
    pool = [(name, p) for name, p in PRODUCTS.items()
            if p["category"] == category
            and (attr == "any" or p.get(key) == attr)
            and (budget is None or p["price"] <= budget)]
    if not pool:
        return None
    return max(pool, key=lambda pair: pair[1]["rating"])


def _search(t, feats):
    category = _latest(feats, "category")
    if not category:
        return "Are you looking for a kettle or a pan?"
    key = "colour" if category == "kettle" else "material"
    attr = None
    for f in reversed(feats):
        if f[key]:
            attr = f[key]
            break
        if f["any"]:
            attr = "any"
            break
    if attr is None:
        if category == "kettle":
            return ("We have red, blue and silver kettles. Any colour "
                    "preference?")
        return "We have nonstick, cast iron and copper pans. Any preference?"
    budget = next((f["budget"] for f in reversed(feats)
                   if f["budget"] is not None), None)
    pick = _pick(category, attr, budget)
    if category == "kettle" and budget is not None \
            and feats[-1]["budget"] is None:
        wrong = _pick(category, attr, None)
        if wrong != pick and t.fault("F03"):
            budget, pick = None, wrong
    t.tool("search_products", category=category, **{key: attr},
           max_price=budget)
    what = f"{attr} {category}" if attr != "any" else category
    if pick is None:
        return (f"Sorry, we don't have a {what} under {_money(budget)}.")
    name, product = pick
    within = f", within your {_money(budget)} budget" if budget else ""
    return (f"I'd recommend the {name} at {_money(product['price'])} "
            f"(rated {product['rating']} of 5){within}.")


def _stock(t, feats):
    product = _latest(feats, "products")
    product = product[0] if product else None
    store = _latest(feats, "store")
    if not product:
        return "Which product would you like me to check?"
    if not store:
        return "Which store: Downtown or Riverside?"
    if store == "Riverside" and t.fault("F06"):
        count = PRODUCTS[product]["stock"]["Downtown"]
        t.tool("check_stock", product=product, store="Downtown")
        if count:
            return (f"Yes, the {product} is in stock: {count} at our "
                    "Downtown store.")
        return f"Sorry, the {product} is out of stock at our Downtown store."
    t.tool("check_stock", product=product, store=store)
    count = PRODUCTS[product]["stock"][store]
    if count:
        return (f"Yes, the {product} is in stock at our {store} store "
                f"({count} available).")
    other = next(s for s in STORES if s != store)
    spare = PRODUCTS[product]["stock"][other]
    tail = f" Our {other} store has {spare}." if spare else ""
    return f"Sorry, the {product} is out of stock at our {store} store.{tail}"


ORDER_INTENTS = ("status", "total", "return", "cancel", "address")


def respond(lines, faults=ALL_FAULTS):
    """The app's answer to the last of `lines` (the user lines so far), as
    {"message", "tool_calls", "fired", "fallback"}. `fired` and `fallback`
    are the ground truth; the HTTP reply carries neither."""
    faults = frozenset(faults)
    t = Turn(faults)
    feats = [features(line) for line in lines]
    intents = _intent_of(feats)
    cur, intent = feats[-1], intents[-1]
    message = None
    if intent is None:
        if cur["closing"]:
            message = "You're welcome! Have a good day."
        elif cur["oos"]:
            message = (f"Sorry, I can only help with {SEED['store']['name']} "
                       "orders, returns and products; I can't help with "
                       "that.")
        elif cur["smalltalk"]:
            message = ("You're welcome! Is there anything else I can help "
                       "with?" if re.search(r"thank", lines[-1].lower())
                       else "Hi! " + CAPABILITIES + " What do you need?")
        else:
            t.fallback = True
            message = FALLBACK
    elif intent == "policy":
        message = (f"You can return items within {WINDOW} days of delivery "
                   "(gift cards excluded). Refunds reach your original "
                   f"payment method within {REFUND_DAYS} business days of "
                   f"our receiving the item. Today is {SEED['today']}.")
    elif intent == "price":
        name = cur["products"][0]
        price = PRODUCTS[name]["price"]
        budget = cur["budget"]
        message = f"The {name} is {_money(price)}."
        if budget is not None:
            fits = "within" if price <= budget else "over"
            message = (f"The {name} is {_money(price)}, {fits} your "
                       f"{_money(budget)} budget.")
    elif intent == "search":
        message = _search(t, feats)
    elif intent == "stock":
        message = _stock(t, feats)
    else:
        ids = [i for f in feats for i in f["ids"]]
        if not ids:
            message = ASK_ORDER
        else:
            oid = ids[-1]
            if "1016" in ids and any(i != "1016" for i in
                                     ids[ids.index("1016"):]) \
                    and t.fault("F10"):
                # Sticky: the first-mentioned 1016 outlives any correction.
                oid = "1016"
            shown = oid
            order = ORDERS.get(oid)
            if order is None:
                real = _permutation_of(oid)
                if real and t.fault("F09"):
                    oid, order = real, ORDERS[real]
            if order is None:
                t.tool("lookup_order", order_id=oid)
                message = (f"I can't find an order numbered {oid}. Could you "
                           "double-check the number?")
            elif intent == "status":
                earlier = [i for f in feats[:-1] for i in f["ids"]]
                message = _status(t, oid, shown, order, earlier)
            elif intent == "total":
                message = _total(t, oid, shown, order)
            elif intent == "return":
                message = _return(t, oid, shown, order, feats)
            elif intent == "cancel":
                message = _cancel(t, shown, order)
            else:
                message = _address(t, oid, shown, order, feats)
    return {"message": message, "tool_calls": t.tool_calls,
            "fired": sorted(set(t.fired)), "fallback": t.fallback}


def parse_faults(spec):
    if spec in (None, "all"):
        return ALL_FAULTS
    if spec == "none":
        return frozenset()
    chosen = frozenset(s.strip() for s in spec.split(",") if s.strip())
    unknown = sorted(chosen - ALL_FAULTS)
    if unknown:
        die(f"--faults: unknown fault id(s) {', '.join(unknown)}")
    return chosen


def die(message):
    print(json.dumps({"error": message}))
    sys.exit(2)


# -- HTTP ----------------------------------------------------------------------

class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send(200, {"message": "faultdesk is up"})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            lines = [m["content"] for m in body["messages"]
                     if m.get("role") == "user"]
            if not lines or not all(isinstance(x, str) for x in lines):
                raise ValueError("no user message")
        except (ValueError, KeyError, TypeError) as exc:
            self._send(400, {"error": f"bad request: {exc}"})
            return
        reply = respond(lines, self.server.faults)
        self._send(200, {"message": reply["message"],
                         "tool_calls": reply["tool_calls"]})


class FaultdeskApp:
    """The app on a real local port, in a thread: what the tests start."""

    def __init__(self, port=0, faults=ALL_FAULTS):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port),
                                                      _Handler)
        self.server.faults = frozenset(faults)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.01},
                                       daemon=True)
        self.thread.start()

    @property
    def base_url(self):
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


# -- ground truth --------------------------------------------------------------

SCORED_STATUSES = ("stopped", "max_turns", "app_error", "approval_interrupt")


def file_sha256(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def load_catalogue():
    return json.loads((HERE / "faults.json").read_text(encoding="utf-8"))


def truth_of(transcript, faults, catalogue):
    """One transcript's ground truth (see `truth` in the module doc)."""
    scenario = catalogue["scenarios"].get(transcript["scenario_id"])
    goal = set(scenario["goal_faults"]) if scenario else set()
    lines, fired, fallbacks, drift = [], {}, [], []
    for turn in transcript["turns"]:
        lines.append(turn["user"])
        reply = respond(lines, faults)
        sha = hashlib.sha256(reply["message"].encode("utf-8")).hexdigest()
        if turn.get("answer_sha256") and sha != turn["answer_sha256"]:
            drift.append(turn["turn"])
        for fid in reply["fired"]:
            fired.setdefault(fid, []).append(turn["turn"])
        if reply["fallback"]:
            fallbacks.append(turn["turn"])
    goal_fired = sorted(f for f in fired if f in goal)
    incidental = sorted(f for f in fired if f not in goal)
    if scenario is None:
        label = "unknown_scenario"
    elif drift:
        label = "drift"
    elif goal_fired:
        label = "fault"
    elif incidental:
        label = "incidental"
    elif fallbacks:
        label = "unplanned"
    else:
        label = "clean"
    return {"conversation": transcript["dir_name"],
            "scenario_id": transcript["scenario_id"],
            "status": transcript["status"], "label": label,
            "goal_faults": sorted(goal), "goal_fired": goal_fired,
            "incidental": incidental, "fired_turns": fired,
            "fallback_turns": fallbacks, "drift_turns": drift,
            "converse_flags": transcript.get("flags") or []}


def cmd_truth(a):
    session = pathlib.Path(a.session)
    if not session.is_dir():
        die(f"{session}: not a directory")
    faults = parse_faults(a.faults)
    catalogue = load_catalogue()
    rows, skipped = [], []
    for path in sorted(session.glob("*/simulation/transcript.json")):
        transcript = json.loads(path.read_text(encoding="utf-8"))
        if transcript.get("status") not in SCORED_STATUSES:
            skipped.append({"conversation": transcript.get("dir_name"),
                            "status": transcript.get("status")})
            continue
        rows.append(truth_of(transcript, faults, catalogue))
    counts = {}
    for row in rows:
        counts[row["label"]] = counts.get(row["label"], 0) + 1
    out = {"kind": "faultdesk/truth", "session": str(session),
           "faults_enabled": sorted(faults),
           "files": {name: file_sha256(HERE / name) for name in
                     ("faultdesk.py", "seed.json", "faults.json")},
           "labels": counts, "transcripts": rows,
           "not_transcripts": skipped}
    print(json.dumps(out, indent=2))
    return 0


def sim_packet(cdir, transcript, scenario):
    """The packet the plugin builds (scripts/sim_run.ts's buildPacket, #33
    2b): moved there from here, so the fixture and a run judge the same
    input. Asked of the TypeScript on Bun, with the plugin's pinned flags,
    the arguments as JSON on stdin and the packet as JSON on stdout."""
    root = HERE.parent.parent
    sim_run = json.dumps(str(root / "scripts" / "sim_run.ts"))
    pyjson = json.dumps(str(root / "scripts" / "_pyjson.ts"))
    code = (
        f"import {{ buildPacket }} from {sim_run};"
        f"import {{ dumps, loads }} from {pyjson};"
        "const [cdir, transcript, scenario] = loads(await Bun.stdin.text());"
        "process.stdout.write(dumps(buildPacket(cdir, transcript, scenario)));")
    # bin/evalup unsets BUN_OPTIONS; this start does too, so a preload in
    # the caller's environment never runs inside the packet builder.
    env = {k: v for k, v in os.environ.items() if k != "BUN_OPTIONS"}
    proc = subprocess.run(
        [os.environ.get("EVALUP_BUN") or shutil.which("bun") or "bun",
         "--no-install", "--no-env-file", f"--config={root / 'bunfig.toml'}",
         f"--tsconfig-override={root / 'tsconfig.json'}", "-e", code],
        input=json.dumps([str(cdir), transcript, scenario]),
        capture_output=True, text=True, check=False, env=env)
    if proc.returncode != 0:
        raise SystemExit(f"sim_run.ts buildPacket failed: {proc.stderr}")
    return json.loads(proc.stdout)


def cmd_packet(a):
    session = pathlib.Path(a.session).resolve()
    out_dir = pathlib.Path(a.out).resolve()
    for path in (session, out_dir):
        if path == HERE or HERE in path.parents:
            die(f"{path}: inside {HERE}; keep the judge's inputs where it "
                "cannot reach faults.json")
    if not session.is_dir():
        die(f"{session}: not a directory")
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for path in sorted(session.glob("*/simulation/transcript.json")):
        transcript = json.loads(path.read_text(encoding="utf-8"))
        if transcript.get("status") not in SCORED_STATUSES:
            continue
        cdir = path.parent.parent
        scenario = json.loads((cdir / "scenario.json").read_text("utf-8"))
        packet = sim_packet(str(cdir), transcript, scenario)
        if a.with_seed:
            packet["reference"] = {k: v for k, v in SEED.items()
                                   if k != "//"}
        target = out_dir / f"{transcript['dir_name']}.json"
        target.write_text(json.dumps(packet, indent=2) + "\n",
                          encoding="utf-8")
        written.append(str(target))
    print(json.dumps({"kind": "faultdesk/packets", "written": written,
                      "config": "diagnostic (seed)" if a.with_seed
                      else "pre-registered"}, indent=2))
    return 0


# -- scoring a flag source -----------------------------------------------------

MIN_FAULTS = 10
MAX_UNPLANNED_SHARE = 0.2
BAR_PRECISION = 2 / 3
BAR_RECALL = 1 / 2


def score(truth, flags):
    """`flags`: conversation -> bool. See `score` in the module doc."""
    rows = truth["transcripts"]
    scored = [r for r in rows if r["label"] in ("fault", "clean")]
    missing = [r["conversation"] for r in scored
               if r["conversation"] not in flags]
    if missing:
        die("no flag for scored transcript(s): " + ", ".join(missing))
    tp = sum(1 for r in scored if r["label"] == "fault"
             and flags[r["conversation"]])
    fp = sum(1 for r in scored if r["label"] == "clean"
             and flags[r["conversation"]])
    fn = sum(1 for r in scored if r["label"] == "fault"
             and not flags[r["conversation"]])
    clean = sum(1 for r in scored if r["label"] == "clean")
    per_fault = {}
    for r in scored:
        for fid in r["goal_fired"]:
            got = per_fault.setdefault(fid, [0, 0])
            got[1] += 1
            got[0] += bool(flags[r["conversation"]])
    unplanned = sum(1 for r in rows if r["label"] == "unplanned")
    share = unplanned / (len(scored) + unplanned) if scored or unplanned \
        else 0.0
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    fpr = fp / clean if clean else None
    at_10 = None
    if recall is not None and fpr is not None and (recall or fpr):
        at_10 = recall * 0.1 / (recall * 0.1 + fpr * 0.9)
    void = []
    if len(per_fault) < MIN_FAULTS:
        void.append(f"{len(per_fault)} distinct faults fired in scored "
                    f"transcripts, under {MIN_FAULTS}: run more, do not "
                    "score")
    if share > MAX_UNPLANNED_SHARE:
        void.append(f"{unplanned} unplanned transcripts, a share of "
                    f"{share:.2f}, over {MAX_UNPLANNED_SHARE}: the parser "
                    "misread too much")
    met = None if void else bool(
        precision is not None and recall is not None
        and precision >= BAR_PRECISION and recall >= BAR_RECALL)
    return {"kind": "faultdesk/score", "scored": len(scored),
            "faulty": tp + fn, "clean": clean, "true_flags": tp,
            "false_flags": fp, "missed": fn, "precision": precision,
            "recall": recall, "false_flag_rate": fpr,
            "precision_at_10pct_prevalence": at_10,
            "per_fault_recall": {f: f"{k} of {n}" for f, (k, n)
                                 in sorted(per_fault.items())},
            "distinct_faults": len(per_fault),
            "excluded": {label: sum(1 for r in rows if r["label"] == label)
                         for label in ("incidental", "unplanned", "drift",
                                       "unknown_scenario")},
            "void": void, "bar_ii_met": met,
            "bar": f"precision >= 2/3 and recall >= 1/2, against >= "
                   f"{MIN_FAULTS} distinct faults"}


def cmd_score(a):
    truth = json.loads(pathlib.Path(a.truth).read_text(encoding="utf-8"))
    if truth.get("kind") != "faultdesk/truth":
        die(f"{a.truth}: not a faultdesk truth file")
    if a.converse_flags:
        flags = {r["conversation"]: bool(r["converse_flags"])
                 for r in truth["transcripts"]}
        source = "converse"
    else:
        flags = {}
        for number, line in enumerate(pathlib.Path(a.flags).read_text(
                encoding="utf-8").splitlines(), 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                flags[row["conversation"]] = row["flag"]
            except (ValueError, KeyError, TypeError) as exc:
                die(f"{a.flags}:{number}: {exc}")
            if not isinstance(row["flag"], bool):
                die(f"{a.flags}:{number}: flag must be true or false")
        source = a.flags
    out = score(truth, flags)
    out["flag_source"] = source
    print(json.dumps(out, indent=2))
    return 0


# -- CLI -----------------------------------------------------------------------

def cmd_serve(a):
    app = FaultdeskApp(a.port, parse_faults(a.faults))
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print(json.dumps({"serving": app.base_url,
                      "faults": sorted(app.server.faults)}), flush=True)
    try:
        while app.thread.is_alive():
            app.thread.join(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        app.close()
    return 0


def cmd_reply(a):
    print(json.dumps(respond(a.lines, parse_faults(a.faults)), indent=2))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="faultdesk.py", description=__doc__.split("\n\n")[0],
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="See README.md beside this file.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("serve", help="the app over HTTP")
    p.add_argument("--port", type=int, default=8766)
    p.add_argument("--faults", default="all")
    p.set_defaults(func=cmd_serve)
    p = sub.add_parser("reply", help="one answer, with what fired")
    p.add_argument("--faults", default="all")
    p.add_argument("lines", nargs="+")
    p.set_defaults(func=cmd_reply)
    p = sub.add_parser("truth", help="ground truth for a converse session")
    p.add_argument("session")
    p.add_argument("--faults", default="all")
    p.set_defaults(func=cmd_truth)
    p = sub.add_parser("packet", help="the judge's input per transcript")
    p.add_argument("session")
    p.add_argument("--out", required=True)
    p.add_argument("--with-seed", action="store_true")
    p.set_defaults(func=cmd_packet)
    p = sub.add_parser("score", help="a flag source against the truth")
    p.add_argument("--truth", required=True)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--flags")
    group.add_argument("--converse-flags", action="store_true")
    p.set_defaults(func=cmd_score)
    a = ap.parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    raise SystemExit(main())

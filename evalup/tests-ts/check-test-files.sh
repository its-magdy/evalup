#!/bin/sh
# Usage, from evalup/: sh tests-ts/check-test-files.sh <junit.xml>
#
# A test file renamed, moved (out of tests-ts/, into a hidden directory) or otherwise left where bun test does not
# collect it must be a CI failure, not a test that silently never runs. Runs as its own CI step, outside test
# discovery, so nothing a test file does can switch it off (Sol's review of #255).
#
# It reads names and imports, not code, because no pattern can tell every way of declaring a test (a namespace
# import, an alias, a test() mid-line). Two lists say what every file is: tests-ts/test-files.txt (the test files)
# and tests-ts/test-helpers.txt (the rest of tests-ts/'s code). Then:
#   1. the files bun test ran (its JUnit report, `--reporter=junit`) are exactly test-files.txt;
#   2. every tracked code file in the repository that sits under evalup/tests-ts/, imports a test runner Bun runs
#      in any form (a quoted specifier ending in :test, as "bun:test", "node:test" or "bun:node:test" do, or
#      "@jest/globals" or "vitest": Bun runs all of them as its own), or has a name bun test collects is in one of
#      the two lists, and every
#      listed file is tracked and present in the working tree (a local deletion not yet staged fails here too);
#   3. a file whose name bun test collects is in test-files.txt, and the two lists do not overlap;
#   4. a helper takes from bun:test only named imports that cannot register a test (expect, the hooks, spies and
#      mocks), imported or re-exported by name: no describe/test/it, and no namespace, default, require, dynamic
#      import or `export *`, which could. A helper no suite imports would otherwise hold tests that never run
#      (#267). A bare global test() in a helper is a type error, so every helper must be in the program
#      `bun run typecheck` checks (tsc --listFilesOnly; it needs bun install), and not a .d.ts, and Bun's test
#      globals (bun-types/test-globals.d.ts) must stay out of that program. A helper takes
#      nothing from node:test, bun:node:test, @jest/globals, vitest or any other :test specifier.
# It guards against accidents, not evasion: a specifier built at run time (`"bun:" + "test"`) is not seen.
# Names are compared as bytes, extensions and suffixes without regard to case (Bun collects x.TEST.TS), and read
# NUL-delimited, so a name Git would quote (non-ASCII, a tab) is seen as it is. A tracked name with a newline in
# it fails outright: the lists are one name per line.
set -eu
junit=${1:?usage: check-test-files.sh <junit.xml>}
[ -s "$junit" ] || { printf 'check-test-files: %s is missing or empty\n' "$junit" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export LC_ALL=C
CODE='\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$'
COLLECTED='(\.test|_test|\.spec|_spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$'
CR=$(printf '\r')

list() { grep -v '^#' "$1" | sed "s/$CR\$//" | sed '/^$/d' | sort -u; } # a CRLF file's CR only
list tests-ts/test-files.txt > "$tmp/tests"
list tests-ts/test-helpers.txt > "$tmp/helpers"
sort -u "$tmp/tests" "$tmp/helpers" > "$tmp/listed"

# What bun test ran: each file's suite carries file="tests-ts/x.test.ts", XML-escaped (& is &amp;, a tab &#9;;
# other bytes, UTF-8 included, as they are). Decoded left to right, so &amp;#9; stays the text &#9;.
{ grep -oE '[[:space:]]file="[^"]*"' "$junit" || true; } | sed -E 's/^[[:space:]]file="(.*)"$/\1/' | awk '
  function utf8(c) { # c as UTF-8 bytes (LC_ALL=C: printf "%c" writes one byte)
    if (c < 128) return sprintf("%c", c)
    if (c < 2048) return sprintf("%c%c", 192 + int(c / 64), 128 + c % 64)
    if (c < 65536) return sprintf("%c%c%c", 224 + int(c / 4096), 128 + int(c / 64) % 64, 128 + c % 64)
    return sprintf("%c%c%c%c", 240 + int(c / 262144), 128 + int(c / 4096) % 64, 128 + int(c / 64) % 64, 128 + c % 64)
  }
  function hexval(h,   i, v) {
    v = 0
    for (i = 1; i <= length(h); i++) v = v * 16 + index("0123456789abcdef", tolower(substr(h, i, 1))) - 1
    return v
  }
  {
    out = ""; s = $0
    while ((i = index(s, "&")) > 0) {
      out = out substr(s, 1, i - 1); s = substr(s, i)
      if (match(s, /^&(amp|lt|gt|quot|apos);/)) {
        e = substr(s, 2, RLENGTH - 2)
        out = out (e == "amp" ? "&" : e == "lt" ? "<" : e == "gt" ? ">" : e == "quot" ? "\"" : "\047")
      } else if (match(s, /^&#[0-9]+;/)) {
        out = out utf8(substr(s, 3, RLENGTH - 3) + 0)
      } else if (match(s, /^&#[xX][0-9A-Fa-f]+;/)) {
        out = out utf8(hexval(substr(s, 4, RLENGTH - 4)))
      } else {
        RLENGTH = 1; out = out "&"
      }
      s = substr(s, RLENGTH + 1)
    }
    print out s
  }' | sort -u > "$tmp/ran"

# Every tracked file, NUL-delimited. A name with a newline in it is found in Git's own quoted listing, where it is
# the only way to get an unescaped \n (a backslash is \\ there), and fails; in the NUL-delimited one it splits into
# pieces, which can only add failures.
top=$(git rev-parse --show-toplevel)
git -C "$top" -c core.quotePath=true ls-files | { grep -E '^"([^\\"]|\\[^n])*\\n' || true; } > "$tmp/x0"
git -C "$top" ls-files -z | tr '\000' '\n' > "$tmp/all"
# Every tracked code file, as a path relative to evalup/ (one outside it starts with ../).
{ grep -iE "$CODE" "$tmp/all" || true; } | while IFS= read -r f; do
  case $f in
    evalup/*) printf '%s\n' "${f#evalup/}" ;;
    *) printf '../%s\n' "$f" ;;
  esac
done | sort -u > "$tmp/tracked"
# The ones that must be listed: under tests-ts/, named as bun test collects, or importing bun:test.
while IFS= read -r rel; do
  case $rel in
    tests-ts/*) printf '%s\n' "$rel"; continue ;;
    ../*) full=${rel#../} ;;
    *) full=evalup/$rel ;;
  esac
  if printf '%s\n' "$rel" | grep -qiE "$COLLECTED" || { [ -f "$top/$full" ] && grep -qE "[\"'\`]([A-Za-z0-9_:-]*:test|@jest/globals|vitest)[\"'\`]" "$top/$full"; }; then
    printf '%s\n' "$rel"
  fi
done < "$tmp/tracked" | sort -u > "$tmp/must"

# A helper's bun:test imports: every quoted "bun:test" in it must be the specifier of `import {...} from` or
# `export {...} from` whose names are all in the allowlist below (a type-only Capitalized name, `type Mock` or
# `import type { Mock }`, is erased, so it is allowed too), with no comment anywhere in the clause and no brace
# inside it (a { from a comment cannot open it).
# Each such clause explains its own specifier and no other, so a clean clause quoted in a comment passes (it
# imports nothing) but can never cover another reference. Any other quoted "bun:test" fails, on purpose, even
# in a comment: so does `const m = "bun:test"; await import(m)`. Write it unquoted in prose. Read from the
# working tree; a helper missing there is reported below.
: > "$tmp/x7"
while IFS= read -r h; do
  [ -f "$h" ] || continue
  tr '\n\r\t' '   ' < "$h" | awk -v file="$h" '
    BEGIN {
      split("expect expectTypeOf beforeAll beforeEach afterAll afterEach onTestFinished spyOn mock " \
        "setSystemTime setDefaultTimeout", a, " ")
      for (k in a) ok[a[k]] = 1
    }
    {
      s = $0; refs = 0; good = 0; bad = ""; comment = 0
      # the other runners Bun maps to bun:test have no allowlist: a helper takes nothing from them. Any :test
      # specifier but bun:test itself counts, since Bun 1.4.3 also runs bun:node:test and bun:bun:test.
      t = s; other = ""
      while (match(t, /["\047`]([A-Za-z0-9_:-]*:test|@jest\/globals|vitest)["\047`]/)) {
        spec = substr(t, RSTART + 1, RLENGTH - 2); t = substr(t, RSTART + RLENGTH)
        if (spec != "bun:test") { other = spec; break }
      }
      if (other != "") {
        print file ": takes " other ", which Bun runs as bun:test; a helper uses bun:test"
        next
      }
      t = s
      while (match(t, /["\047`]bun:test["\047`]/)) { refs++; t = substr(t, RSTART + RLENGTH) }
      t = s
      while (match(t, /(^|[^A-Za-z0-9_$.])(import|export)[ ]*(type[ ]*)?\{[^{}]*\}[ ]*from[ ]*["\047]bun:test["\047]/)) {
        stmt = substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH)
        typeonly = stmt ~ /^[^A-Za-z0-9_$.]?(import|export)[ ]*type[ ]*\{/
        body = stmt; sub(/^[^{]*\{/, "", body); sub(/\}.*$/, "", body)
        # Nothing in the clause is parsed: a comment in it is refused (where one ends, a // in a URL inside /* */,
        # a lone CR, U+2028, is for Bun to decide, and every guess so far hid a name), and so is one between its
        # tokens (the regex above allows none). Splitting on every comma, string aliases included, can only cut an
        # entry into more pieces, so each real entry still starts a piece and its imported name is checked
        # (Sol, re-checking #271 three times).
        if (body ~ /\/\/|\/\*/) { comment = 1; good_skip = 1 } else good_skip = 0
        n = good_skip ? 0 : split(body, names, ",")
        clean = !good_skip
        for (j = 1; j <= n; j++) {
          name = names[j]; gsub(/^ +| +$/, "", name)
          if (name == "") continue
          # `type` (the clause or the entry) exempts only a Capitalized name: every value bun:test exports, and so
          # every one that registers a test, is lowercase, so a `type` taken from a comment exempts nothing that
          # matters (Sol, re-checking #271 a fourth time)
          if (name ~ /^type [A-Z]/ || (typeonly && name ~ /^[A-Z]/)) continue
          sub(/ .*$/, "", name)
          if (!(name in ok)) { clean = 0; bad = bad " " name }
        }
        if (clean) good++
      }
      if (refs != good) {
        if (bad != "") print file ": imports" bad " from bun:test"
        else if (comment) print file ": a comment inside the braces of a bun:test import or export; move it out"
        else print file ": takes bun:test other than by named imports (namespace, default, require, dynamic import, export *, a comment between the clause words, or quoted in a comment)"
      }
    }' >> "$tmp/x7"
done < "$tmp/helpers"

status=0
report() { # report <title> <file>: print the file's lines under the title, if any, and fail
  if [ -s "$2" ]; then
    printf '%s\n' "check-test-files: $1:" >&2
    sed 's/^/  /' "$2" >&2
    status=1
  fi
}
report "tracked with a newline in the name (as Git quotes it); rename them" "$tmp/x0"
comm -23 "$tmp/tests" "$tmp/ran" > "$tmp/x1"; report "listed in test-files.txt but bun test did not run them" "$tmp/x1"
comm -13 "$tmp/tests" "$tmp/ran" > "$tmp/x2"; report "bun test ran them but test-files.txt does not list them" "$tmp/x2"
comm -23 "$tmp/must" "$tmp/listed" > "$tmp/x3"
report "under tests-ts/, quoting a test-runner specifier (\"bun:test\", any \"...:test\", \"@jest/globals\", \"vitest\") or named as a test, but in neither test-files.txt nor test-helpers.txt" "$tmp/x3"
comm -23 "$tmp/listed" "$tmp/tracked" > "$tmp/x4"; report "listed but not a tracked code file" "$tmp/x4"
while IFS= read -r f; do [ -f "$f" ] || printf '%s\n' "$f"; done < "$tmp/listed" > "$tmp/x8"
report "listed but missing from the working tree" "$tmp/x8"
grep -iE "$COLLECTED" "$tmp/helpers" > "$tmp/x5" || true
report "named as bun test collects, so they belong in test-files.txt, not test-helpers.txt" "$tmp/x5"
# Every helper must be a file tsc checks, where a bare global test() is a type error (TS2593): not .js, not
# outside tsconfig.json's include unless a checked file imports it, and not a declaration file (.d.ts, .d.mts,
# .d.cts, or .d.<anything>.ts, as TypeScript reads them), which is
# in the program but skipLibCheck leaves unchecked. tsc is started as bun run typecheck starts it, so Bun is its
# node (bunfig.toml), and no Node is needed. tsc prints the path as it was reached, which
# may be the logical one (/tmp/x) or the physical one (/private/tmp/x), so either is accepted.
here=$(pwd -P); logical=$(pwd -L)
if bun run --silent typecheck --listFilesOnly > "$tmp/tsc" 2> "$tmp/tsc.err"; then
  while IFS= read -r h; do
    [ -f "$h" ] || continue
    if printf '%s\n' "$h" | grep -qiE '\.d\.([^/]*\.)?[cm]?ts$'; then printf '%s\n' "$h"; continue; fi
    grep -qxF -e "$here/$h" -e "$logical/$h" "$tmp/tsc" || printf '%s\n' "$h"
  done < "$tmp/helpers" > "$tmp/x9"
  # and the type error must stay one. tests-ts/support/no-test-globals.ts fails typecheck if any declaration
  # (Bun's test globals, @types/jest, ...) makes test/it/describe a global; Bun's own file is also named here
  # (bun-types/test-globals.d.ts, the Jest migration's /// <reference>), for a clearer message
  { grep -iE '(^|/)test-globals\.d\.ts$' "$tmp/tsc" || true; } | sed 's/^/bun test globals in the typecheck program: /' >> "$tmp/x9"
else
  { echo "bun run typecheck --listFilesOnly failed (run bun install first):"; cat "$tmp/tsc.err"; } > "$tmp/x9"
fi
report "helpers bun run typecheck does not check, or a program that types a global test(), so one in a helper would not be refused" "$tmp/x9"
comm -12 "$tmp/tests" "$tmp/helpers" > "$tmp/x6"; report "in both lists" "$tmp/x6"
report "helpers that could register tests, which run only if a suite imports them; move them to a test file" "$tmp/x7"
[ "$status" -ne 0 ] ||
  echo "check-test-files: $(wc -l < "$tmp/tests" | tr -d ' ') test files, all run and all listed; $(wc -l < "$tmp/helpers" | tr -d ' ') helpers"
exit "$status"

#!/bin/sh
# Usage, from evalup/: sh tests-ts/check-test-files.sh <junit.xml>
#
# A test file renamed, moved (out of tests-ts/, into a hidden directory) or otherwise left where bun test does not
# collect it must be a CI failure, not a test that silently never runs. Runs as its own CI step, outside test
# discovery, so nothing a test file does can switch it off (Sol's review of #255).
#
# It reads no code, only names and imports, because no pattern can tell every way of declaring a test (a namespace
# import, an alias, a test() mid-line). Two lists say what every file is: tests-ts/test-files.txt (the test files)
# and tests-ts/test-helpers.txt (the rest of tests-ts/'s code). Then:
#   1. the files bun test ran (its JUnit report, `--reporter=junit`) are exactly test-files.txt;
#   2. every tracked code file in the repository that sits under evalup/tests-ts/, imports bun:test in any form
#      (a quoted "bun:test" specifier), or has a name bun test collects is in one of the two lists, and every
#      listed file exists;
#   3. a file whose name bun test collects is in test-files.txt, and the two lists do not overlap.
set -eu
junit=${1:?usage: check-test-files.sh <junit.xml>}
[ -s "$junit" ] || { echo "check-test-files: $junit is missing or empty" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export LC_ALL=C
CODE='\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$'
COLLECTED='(\.test|_test|\.spec|_spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$'

list() { grep -v '^#' "$1" | tr -d '\r' | sed '/^$/d' | sort -u; }
list tests-ts/test-files.txt > "$tmp/tests"
list tests-ts/test-helpers.txt > "$tmp/helpers"
sort -u "$tmp/tests" "$tmp/helpers" > "$tmp/listed"

# What bun test ran: each file's suite carries file="tests-ts/x.test.ts".
{ grep -oE 'file="[^"]+"' "$junit" || true; } | sed -E 's/^file="(.*)"$/\1/' | sort -u > "$tmp/ran"

# Every tracked code file, as a path relative to evalup/ (one outside it starts with ../).
top=$(git rev-parse --show-toplevel)
git -C "$top" ls-files | { grep -E "$CODE" || true; } | while IFS= read -r f; do
  case $f in
    evalup/*) printf '%s\t%s\n' "${f#evalup/}" "$f" ;;
    *) printf '../%s\t%s\n' "$f" "$f" ;;
  esac
done > "$tmp/code"
# The ones that must be listed: under tests-ts/, named as bun test collects, or importing bun:test.
while IFS="$(printf '\t')" read -r rel full; do
  case $rel in
    tests-ts/*) echo "$rel"; continue ;;
  esac
  if printf '%s\n' "$rel" | grep -qE "$COLLECTED" || grep -qE "[\"'\`]bun:test[\"'\`]" "$top/$full"; then
    echo "$rel"
  fi
done < "$tmp/code" | sort -u > "$tmp/must"
cut -f1 "$tmp/code" | sort -u > "$tmp/tracked"

status=0
report() { # report <title> <file>: print the file's lines under the title, if any, and fail
  if [ -s "$2" ]; then
    echo "check-test-files: $1:" >&2
    sed 's/^/  /' "$2" >&2
    status=1
  fi
}
comm -23 "$tmp/tests" "$tmp/ran" > "$tmp/x1"; report "listed in test-files.txt but bun test did not run them" "$tmp/x1"
comm -13 "$tmp/tests" "$tmp/ran" > "$tmp/x2"; report "bun test ran them but test-files.txt does not list them" "$tmp/x2"
comm -23 "$tmp/must" "$tmp/listed" > "$tmp/x3"
report "under tests-ts/, importing bun:test or named as a test, but in neither test-files.txt nor test-helpers.txt" "$tmp/x3"
comm -23 "$tmp/listed" "$tmp/tracked" > "$tmp/x4"; report "listed but not a tracked file" "$tmp/x4"
grep -E "$COLLECTED" "$tmp/helpers" > "$tmp/x5" || true
report "named as bun test collects, so they belong in test-files.txt, not test-helpers.txt" "$tmp/x5"
comm -12 "$tmp/tests" "$tmp/helpers" > "$tmp/x6"; report "in both lists" "$tmp/x6"
[ "$status" -ne 0 ] ||
  echo "check-test-files: $(wc -l < "$tmp/tests" | tr -d ' ') test files, all run and all listed; $(wc -l < "$tmp/helpers" | tr -d ' ') helpers"
exit "$status"

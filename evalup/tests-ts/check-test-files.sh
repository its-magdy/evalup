#!/bin/sh
# Usage, from evalup/: sh tests-ts/check-test-files.sh <junit.xml>
#
# The test files bun test ran (its JUnit report, `--reporter=junit`), tests-ts/test-files.txt, and every tracked
# file in the repository that imports bun:test and declares tests must be the same list. A test file renamed, moved
# (out of tests-ts/, into a hidden directory) or otherwise left where bun test does not collect it is then a CI
# failure, not a test that silently never runs. This runs as its own CI step, outside test discovery, so nothing a
# test file does can switch it off (Sol's review of #255).
set -eu
junit=${1:?usage: check-test-files.sh <junit.xml>}
[ -s "$junit" ] || { echo "check-test-files: $junit is missing or empty" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export LC_ALL=C

# What bun test ran: each file's suite carries file="tests-ts/x.test.ts".
grep -oE 'file="[^"]+"' "$junit" | sed -E 's/^file="(.*)"$/\1/' | sort -u > "$tmp/ran"
# What the repository says.
grep -v '^#' tests-ts/test-files.txt | sed '/^$/d' | sort -u > "$tmp/listed"
# Every tracked file that is a bun:test file, wherever it is: it imports bun:test and declares a test at the start
# of a line. Paths are made relative to evalup/ (a file outside it starts with ../).
top=$(git rev-parse --show-toplevel)
git -C "$top" ls-files -z -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' '*.cjs' |
  xargs -0 sh -c 'cd "$0" && grep -lE "from [\"'"'"']bun:test[\"'"'"']" "$@" 2>/dev/null || true' "$top" |
  while IFS= read -r f; do
    if grep -qE '^[[:space:]]*(describe|test|it)(\.[A-Za-z]+)*[[:space:]]*\(' "$top/$f"; then
      case $f in
        evalup/*) printf '%s\n' "${f#evalup/}" ;;
        *) printf '../%s\n' "$f" ;;
      esac
    fi
  done | sort -u > "$tmp/declared"

status=0
if ! cmp -s "$tmp/ran" "$tmp/listed"; then
  echo "check-test-files: the files bun test ran (<) differ from tests-ts/test-files.txt (>):" >&2
  diff "$tmp/ran" "$tmp/listed" | grep -E '^[<>]' >&2 || true
  status=1
fi
if ! cmp -s "$tmp/declared" "$tmp/listed"; then
  echo "check-test-files: the tracked files that declare bun:test tests (<) differ from tests-ts/test-files.txt (>):" >&2
  diff "$tmp/declared" "$tmp/listed" | grep -E '^[<>]' >&2 || true
  status=1
fi
[ "$status" -ne 0 ] || echo "check-test-files: $(wc -l < "$tmp/listed" | tr -d ' ') files, all run and all listed"
exit "$status"

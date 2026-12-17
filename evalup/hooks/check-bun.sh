#!/bin/sh
# SessionStart hook: evalup's commands run on Bun >= 1.4.3 (bin/evalup refuses
# to start without it). When Bun is missing or older, say so once, plainly, at
# the start of a session, instead of at the first evalup command. Never blocks:
# always exit 0, and print nothing when Bun is fine. One `bun --version` at
# most, so it is fast.
#
# The warning goes to the user (systemMessage) and to Claude (additionalContext),
# as JSON on stdout, the form a SessionStart hook's output is read in.

need=1.4.3

warn() {
  # $1 has no `"` or `\`: fixed text, and a version reduced to [0-9A-Za-z.+-].
  printf '{"systemMessage": "%s", "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "%s"}}\n' "$1" "$1"
  exit 0
}

if ! command -v bun >/dev/null 2>&1; then
  warn "evalup needs Bun $need or newer, and bun is not on PATH, so evalup's commands will not run. Install it from https://bun.sh, then restart Claude Code."
fi
have=$(bun --version 2>/dev/null | head -n 1 | tr -cd '0-9A-Za-z.+-')
old=$(printf '%s\n' "$have" | awk -F. -v need="$need" '
  { split(need, n, "."); split($0, h, ".")
    for (i = 1; i <= 3; i++) { h[i] += 0; if (h[i] != n[i]) { print (h[i] < n[i]) ? 1 : 0; exit } }
    print 0 }')
if [ "$old" != 0 ]; then
  warn "evalup needs Bun $need or newer, and bun --version says ${have:-nothing}, so evalup's commands will not run. Upgrade it with bun upgrade, then restart Claude Code."
fi
exit 0

#!/bin/sh
# PreToolUse hook on Bash: a command that would approve an adapter, or skip the
# approval, is the user's to allow, so this answers "ask" for it.
# Prints nothing for any other command. Always exit 0.
case $(cat) in
  *evalup-trust*|*EVALUP_TRUST_ADAPTER*|*trusted-adapters*|*_trust_cli*)
    printf '%s\n' '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": "This lets evalup run the command, or call the URLs, named here, with those environment variables, and treat as never-live only the tools named here. Allow it only if you expect exactly that."}}'
    ;;
esac
exit 0

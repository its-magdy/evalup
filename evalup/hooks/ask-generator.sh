#!/bin/sh
# PreToolUse hook on Bash: the test-generator agent has a shell for two commands,
# `evalup convert-suite ...` and `evalup validate-cases ...`, and it reads the
# app's files, which are untrusted. Anything else it tries is the user's to
# allow, so this answers "ask" for it. Silent for the main session and for every
# other agent. Always exit 0.
#
# Claude Code names the subagent in the input's `agent_type`. In the raw JSON a
# quote inside a string is \", so no command can look like that key. Only plain
# characters may follow the command's name, quotes round a path among them: what
# a shell would read as anything more, and what this cannot read, is asked about.
input=$(cat)
case $input in
  *'"agent_type"'*test-generator*) ;;
  *) exit 0 ;;
esac
verdict=$(printf '%s\n' "$input" | LC_ALL=C awk '
  { text = text $0 "\n" }
  END {
    if (text !~ /"agent_type"[ \t\n]*:[ \t\n]*"(evalup:)?test-generator"/) { print "other"; exit }
    if (!match(text, /"command"[ \t\n]*:[ \t\n]*"([^"\\]|\\.)*"/)) { print "ask"; exit }
    command = substr(text, RSTART, RLENGTH)
    # Two of them: which one the shell gets is not for this to guess.
    if (substr(text, RSTART + RLENGTH) ~ /"command"[ \t\n]*:/) { print "ask"; exit }
    sub(/^"command"[ \t\n]*:[ \t\n]*"/, "", command)
    sub(/"$/, "", command)
    if (command !~ /^evalup (convert-suite|validate-cases)( |$)/) { print "ask"; exit }
    gsub(/\\"/, "", command)
    gsub(/[A-Za-z0-9 _.\/:@%+=,~\047\200-\377-]/, "", command)
    print (command == "") ? "plain" : "ask"
  }')
case $verdict in
  other|plain) exit 0 ;;
esac
printf '%s\n' '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": "The evalup test-generator agent needs a shell only for one plain evalup convert-suite or evalup validate-cases call, and this is something else. It reads files of the app, which may have asked for it: allow it only if you expect exactly this command."}}'
exit 0

# Adapter Contract (`adapter.yaml`, in the state location)

The only thing the harness knows about an app. A key that is not listed here or
in a page it links is refused. **No secrets: every credential is an env-var
reference**; a literal one is refused before it is copied or sent. Paths are
relative to this file's directory, except `prompts[].path` (the app root).

```yaml
schema_version: 1
app:
  name: my-chat-app
  repo: ..                     # the app root, relative to this file; omit for endpoint-only
  repo_access: read-write      # | read-only: no patches, and optimize only recommends
  git_pinned: true             # the run manifest records the app's git SHA
state_location: .evalup/       # default, inside the app; any external path works
access_level: white            # | gray | black

invocation:
  mode: http                   # | exec, a command per call: adapters/exec.md
  base_url: ${APP_BASE_URL}    # self-signed local https: make-plan's --insecure-tls, never here
  auth: { type: bearer, token_env: APP_TEST_TOKEN }
  # | { type: headers, headers: { X-User-Id: "${TEST_USER}" } }
  # | { type: cookie, cookie_env: APP_TEST_COOKIE } | { type: none }
  headers: { Origin: "${APP_ORIGIN}" }   # optional, sent on every request: the Origin
                               # (scheme://host[:port], no path) or CSRF header a guard checks
  endpoint: "POST /api/chat/ask"         # <METHOD> /<path>
  request_body: '{"sessionId": "<uuid>", "message": "<user turn>"}'
  response_body: '{"message": "<answer>"}'
  response_format: json        # | sse: an event stream is read as {text, tool_calls, error,
                               # finished, usage}, so mark '{"text": "<answer>"}' and add
  # sse: { protocol: ag-ui }   # | { protocol: data-path, text_path: a.b, done: "[DONE]" }
  timeout_s: 60                # the whole call, stream included
  # rate_limit: { requests: 20, window_s: 600 }   # and/or min_interval_s; paces every call
  health_check: { method: GET, path: /healthz, expect_status: [200] }
                               # optional; undeclared: GET base_url, any reply counts as up

  # What the runner may observe. It never hunts for a field: undeclared = unscored.
  route_from_response: "route"           # dotted path. Declared, it alone is read, from a 4xx body
                               # too; its out-of-scope value goes in the profile's `oos_handling`.
                               # Otherwise a trace's first invoke_agent span, which names a
                               # dispatching parent agent, not the one it chose; then:
  route_from_status: { 200: "<answered>", 400: "__oos__", 403: "denied" }
                               # trace-less apps only. Literal labels; 2xx/4xx, never a 5xx.
                               # `__oos__` is the out-of-scope label
  clarify_from_response: "needs_clarification"   # boolean field; expect.clarify_ok needs it
  identity_map: { permissions: X-User-Permissions, role: X-Role-Id }
                               # a case's `identity` -> headers; without it authz cases are skipped

  conversation:                # only when the app keeps one; input.turns cases need it
    style: client-id           # the client invents the id: the body carries <uuid>
    # style: server-id         # the app returns it on turn 1: the body carries <session>, and
    # session_from: { body: "conversationId" }   # | { header: "X-Conversation-Id" }
    # style: cookie            # one jar per conversation; base_url is the final https URL
    # style: none              # the client posts the history: docs/client-history.md §2
    turn_delay_s: 0            # > 0 when history or memory is written after the reply
    memory: session            # | user: a user-keyed store, so cases can see each other's turns

traces:
  source: none                 # | response: tool calls read off the reply (an sse body's, or the
                               #   JSON list at tool_calls_path, default tool_calls)
                               # | otlp-file | jaeger, a store: adapter-traces.md
                               # | view-only: a store the runner cannot read (Tempo, a dashboard)

tools:                         # every tool, with its side-effect class
  - { name: search_docs,   side_effects: safe-live }    # read-only
  - { name: update_ticket, side_effects: needs-mock }   # changes shared state: the app's own wrapper must
                               #   mock it, unless the run owns a disposable seeded fixture
  - { name: send_email,    side_effects: never-live }   # external effect (email, payment, ticket): the
                               #   wrapper must refuse it, unless it goes to a sandboxed double.
                               # evalup neither provides nor sees that wrapper: tell the app's team

environment:
  kind: live-readonly          # | seeded-staging | mocked | live-<something>; unknown: live-readonly
  safe_to_attack: false        # the owner's call; attack cases are skipped unless true

prompts:                       # the surfaces optimize may edit (white-box)
  - { id: router_system, path: prompts/router.md }
  - { id: tools_schemas, path: app/tools.py, kind: tool-descriptions }

data:
  may_contain_pii: true        # git-ignores run output; redaction before a trace becomes a case
  judge_may_see_production_data: false   # the owner's call; false: no judge on live-* answers
```

`result_from_*` (for `expect.result`) and the `oracle:` block: [oracle.md](oracle.md).
Another stack's mechanics: [adapters/dotnet.md](adapters/dotnet.md) for .NET.

**Templates.** Request placeholders: `<user turn>`, `<uuid>` (fresh per repeat,
kept for a whole conversation), `<persona>`, `<case id>`, `<session>`,
`<request id>` (fresh per request), `<history>`. A value that *is* a placeholder
becomes the typed value; an unset `<session>` drops its key. They are filled in
only in the body's values and refused elsewhere; the body needs `<user turn>`,
`<history>` or `<case id>`. The response
template marks `<answer>` (required) and optionally `<trace id>`, by exact,
case-sensitive key. An error envelope that spells the field differently leaves
`answer` unscored on that path, as a failed stream does: a refusal case asserts `expect.http.status`, not
its wording.

## Hard rules the runner enforces

1. No heuristic trace correlation: a declared trace id, or no trajectory layers.
2. A `never-live` tool needs `environment.kind`. Under `live-*`, a case naming
   one in `expect`'s tool fields (`forbidden` too) or `available_tools` is
   skipped. **The skip reads labels and blocks no app call**: a case that names
   none is sent, and may trigger one.
3. A conversation (`input.turns`) runs only through `invocation.conversation`;
   without it the case is skipped, and a legacy `session:` block turns nothing on.
   `input.messages` holds exactly one user
   message, or the case is skipped.
4. An unset env var stops the run before any spend.
5. `traces.convention` other than `gen_ai` turns the trajectory layers off.
6. One adapter per environment. `kind`, `side_effects` and a tool's `name` are
   written out, never a `${REF}`; the two owner flags are an unquoted `true` or
   `false`.

An absent capability is declared (`traces.source: none`, `tools: []`,
`prompts: []`), never left for the reader to infer.

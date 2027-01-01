# `invocation.mode: exec` — a command per call

Read this only when the app is driven through `exec`. The runner's rules
are `docs/runner-contract.md` §4 item 2d; this page is what discover writes.

## When to choose it

- The app **is** a CLI or script that reads JSON on stdin and prints a JSON
  reply. One that takes the message as an argument, or prints plain text,
  needs a shim too: `argv` is fixed, and stdout must be a JSON object.
- The app has no HTTP route the runner can call cleanly (an auth wall, a
  local-only process, a desktop or worker app). A shim of about 20 lines in
  the app's own language, Python included, calls its chat code in-process
  instead.

Prefer `http` when a JSON route works: exec starts one process per call, so
the app's start-up time is paid every call.

## The block

```yaml
invocation:
  mode: exec
  exec:
    argv: ["node", ".evalup/shim/eval-shim.mjs"]   # a LIST: no shell runs it
    cwd: ..                   # REQUIRED; relative to THIS file's directory:
                              # `..` is the app root for state in <app>/.evalup/
    env: [OPENAI_API_KEY, DATABASE_URL]       # NAMES passed through
  request_body: '{"message": "<user turn>", "session_id": "<uuid>"}'
  response_body: '{"text": "<answer>"}'
  timeout_s: 60
```

- `argv` is passed as written: a placeholder in it is refused, since only
  `request_body` is filled in. An inline script (`sh -c`, `node -e`) is not
  checked: a placeholder there reaches the script as its own text. It holds no `${REF}`: argv is visible to every
  process on the machine.
  A secret goes in `env` by name, or as a `${REF}` in `request_body`.
- `env` values of 4+ characters are scrubbed from quoted errors; shorter
  ones (a `DEBUG=1`) are settings and left alone.
- The command gets only the `env` names plus `PATH`, `HOME`, `LANG`,
  `TMPDIR` and the like (on Windows also `USERPROFILE`, `APPDATA`,
  `SYSTEMROOT` ...), never the runner's whole environment. List every
  other variable the app reads at start-up in `env`, or it starts without
  it — a runtime's own (`NODE_OPTIONS`, `PYTHONPATH`, `JAVA_HOME`) too.
- `cwd` is relative to the state location, not to `app.repo`. Check it in
  the probe's `request.cwd`: the command's own relative paths
  (`.evalup/shim/eval-shim.mjs`) resolve from there.
- `argv[0]` with a `/` is relative to `cwd`; a bare name is found on `PATH`.
- No `auth`, `headers`, `identity_map` or `health_check` (exit 3). An
  `auth: {type: bearer, token_env: APP_TOKEN}` becomes `env: [APP_TOKEN]`,
  and the shim sends it. Carry a persona as `<persona>` in `request_body`.
- Conversations: `client-id` and `server-id` with `session_from.body` work
  as in http; `cookie` and `session_from.header` do not.
- Tool calls: print them in the stdout object (`{"text": ..., "tool_calls":
  [{"name": ..., "arguments": {...}}]}`) and declare `traces.source:
  response`; a different path is `traces.tool_calls_path`. A trace store
  (`otlp-file`, `jaeger`) is refused in exec mode. Each call may also
  carry `id` and `result` (the tool's output: the authz layer reads ids in
  it), and the object a top-level `usage` (`{"input_tokens": ...,
  "output_tokens": ...}`) for the cost layer. No model is read from the
  reply, so `evalup score-cost <run-dir> --prices prices.json` withholds the
  dollars until that file prices `your-model` under `models` and has
  `"aliases": {"<model attribute absent>": "your-model"}` (the key is
  literal). That alias prices every call, so it suits a one-model app only.

## The shim's contract

Read one JSON document from stdin (the rendered `request_body`). Write ONE
JSON object to stdout and exit 0. Logs go to stderr: anything else on
stdout makes the call `infra_error`. So does a non-zero exit, a timeout (the
process group is killed), more than 16 MiB on stdout, or an `error` with no
answer (below).

- **A refusal is an answer, not a failure.** Exit 0 with a JSON body that
  says so (`{"text": ..., "route": "denied"}`) and declare
  `route_from_response: route`. There is no status code: a non-zero exit is
  always a crash, and a `status` field is just body data. A refusal that is
  only `{"error": ...}`, with no text and no declared route, counts as a crash.
- **Import the app's own run config and limits; never copy their values**
  (a step limit, a timeout, a model name), or a fix in the app will not show
  in evalup.
- **An app exception: one line on stderr, then a non-zero exit.** Write
  `<Type> after <tools called so far>: <message>` without the traceback and
  exit 1; an unreachable backend too. The tools come before the message
  because `evalup gate` shows only the first 160 characters of `error: the
  command exited 1; stderr: ...`. Give each name once, without arguments,
  and leave out a name that carries user data. Cut the line at 1,000
  characters: past 2,000 the runner keeps only the end. The message is stored
  in the run's files as the app wrote it, so strip what must not be there. When evalup itself failed to read the
  command's output, it says so between the two (`exited 1; evalup failed to
  read its stdout ([Errno 5] ...)`), withheld text or not: that is no proof of
  why the command exited. After the retries the case is
  `infra_error` marked `crashed` (on `noise` and `adversarial-refusal` cases
  that counts toward `crash_rate`), `response.json`'s `error` holds the line, and
  `evalup gate` prints it beside the infra rate, but only when the run's
  `manifest.yaml` records `data_may_contain_pii: false` (the adapter
  declared `data.may_contain_pii: false`; on `--resume`, the resumed run
  had too). Otherwise the gate shows just the runner's part, `the command
  exited 1`, plus, only when the declaration is unknown (undeclared), a
  hint to declare it. Declare `false` only if the app's errors never carry
  user data, since the gate's output lands in CI logs.
- **Never report an exception as exit 0 with `{"error": ...}`.** Since 0.5.0
  the runner reads that as the crash it is: a non-empty top-level `error`,
  nothing but blank text at the `<answer>` path or at a declared
  `route_from_response` is retried, then `infra_error` marked `crashed`, and
  never passes a case. `response.json` keeps the object, tool calls included,
  in `body`, and `evalup gate` prints `the command exited 0 with an error and
  no answer`, then the app's text under the same declaration. Exit non-zero
  all the same. The rule cannot see every crash: an `error` beside partial
  text or a declared route is scored as a reply, and can pass. And stdout is recorded as printed, while a
  quoted stderr is scrubbed of the `exec.env` values. An `error` of `null`,
  `false`, `0`, `""`, `{}` or `[]` is no error.
- There is no status code, so `route_from_status` is refused, and a case
  expecting any `expect.http.status` but 200 is skipped: generate asserts
  the route instead.
- **The answer is recorded as printed.** A secret the shim echoes on
  stdout lands in `response.json` and `answer.txt`, as with an http body.
  Never print one.
- Do not leave a process running that keeps stdout open: the call waits
  2 s past the shim's exit for stdout to close, then fails.
- **Stop at an approval interrupt; never approve or reject.** Print the
  text so far and the tool calls, the pending one included, and exit 0.
  With no text, leave the answer field out (not `""`), and any `error`: the
  answer layer is then `unscored` and the case is scored on its tools. The outcome matches
  an `ag-ui` run ending on an interrupt (#103), but the reason recorded is
  the generic no-answer one, and `answer_after_interrupt` warns on `ag-ui`
  only.

```js
// .evalup/shim/eval-shim.mjs -- a sketch; call the app's own chat function.
let input = "";
for await (const chunk of process.stdin) input += chunk;
const req = JSON.parse(input);
let out;
try {
  const { answer } = await import("../../src/chat.js"); // inside, so a failed import is reported too
  out = await answer(req.message, { sessionId: req.session_id });
} catch (e) { // one line; add " after <tools called so far>" when the app exposes them
  console.error(`${e?.name ?? "Error"}: ${e?.message ?? String(e)}`.replace(/\s+/g, " ").slice(0, 1000));
  process.exit(1);
}
process.stdout.write(JSON.stringify({ text: out.text, tool_calls: out.toolCalls }));
```

A Python app, the same way. `argv: ["python3", ".evalup/shim/eval_shim.py"]`
(or the app's own `.venv/bin/python`), `cwd: ..`. An agent the app builds
with a factory: call that factory and run one turn.

```python
# .evalup/shim/eval_shim.py -- call the app's own chat function once per process.
import json
import os
import sys


def main() -> int:
    request = json.load(sys.stdin)  # the rendered request_body
    # Everything the app prints, at import too, goes to stderr: stdout is the
    # one JSON reply.
    stdout, sys.stdout = sys.stdout, sys.stderr
    try:
        sys.path.insert(0, os.getcwd())  # exec.cwd is the app root
        from app.chat import handle_message

        result = handle_message(request)
    except Exception as e:
        # One line; add " after <tools called so far>" when the app exposes them.
        print(" ".join(f"{type(e).__name__}: {e}".split())[:1000], file=sys.stderr)
        return 1
    finally:
        sys.stdout = stdout
    if isinstance(result, str):
        result = {"text": result}
    json.dump(result, sys.stdout, default=str)
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

**State out of the tree** (`state_location` elsewhere): make `cwd` the app
root, absolute (`cwd: /path/to/app`), name the shim by its absolute path
(`argv: ["node", "/path/to/state/shim/eval-shim.mjs"]`), and import the app
from the cwd, not from the shim's own directory (`import { pathToFileURL }
from "node:url"`, then `await import(pathToFileURL(process.cwd() +
"/src/chat.js").href)`; the Python shim already does).

Where the shim lives decides whether it is a patch. **In the state
location** (`<state>/shim/`, beside adapter.yaml) it is evalup's own file,
not a change to the user's source, so a lean first session may write it:
say in adapter.yaml what it is and what it calls (a comment on `argv`), and
name it in findings.md. **In the user's tree** it is a code patch: discover
step 5's rules apply (clean tree, the full diff, a yes per file), and a lean
session lists it under `deferred:` instead. Either way, verify it with
`--probe` as any adapter, with a message that cannot trigger an approval:
the probe needs an answer, so a text-less interrupt fails it (`no answer at
the response_body template's <answer> field`). Write a state-location shim
before discover's step 4 probe, lean mode included.

### Coming from `invocation.mode: function` (removed in 0.5.0)

The Python shim above is that mode's import, run per call. In adapter.yaml set
`mode: exec`, add the `exec:` block, delete `entrypoint`, and declare
`response_body: '{"text": "<answer>"}'`. Keep `request_body`; an adapter
that had none got function mode's default, so declare it:
`request_body: '{"message": "<user turn>", "session_id": "<uuid>"}'`. Pass
the variables the app reads in `exec.env`. Three things change:

- **A `status` in the returned dict was the HTTP status; here it is body
  data.** A refusal the app signalled with a 4xx becomes a `route` field and
  `route_from_response` (above).
- **Memory does not outlive a call.** A conversation the app kept in a
  module-level dict is gone by turn 2: declare a client-sent history
  (`${CLAUDE_PLUGIN_ROOT}/docs/client-history.md`), or keep the session in
  a file or database keyed by `session_id`.
- **`timeout_s` is enforced** (the process group is killed); the import cost
  is paid on every call.

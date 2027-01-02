# The hypothesis: the answer stayed in hidden reasoning

For the trace-analyzer agent. A model can write its answer in reasoning the user
never sees, then reply as if it had been shown. Raise this only when both hold:

- *The reply's own defect, first.* It refers to content it does not contain, or
  leaves out facts the user asked for and its tools returned.
- *Room for hidden text.* A model call's output tokens far exceed what it visibly
  wrote, or, for a reply that refers to missing content, the record shows reasoning.
  Check every call, not only the last. Visible is its text plus its tool-call
  arguments (about 4 characters a token in English, fewer in JSON and many other
  scripts), plus a few dozen tokens per tool call: 400 tokens for one call with 40
  characters of arguments is a surplus, 60 is not.

**Where the counts are.** Quote what is there, and name what is missing instead of
estimating it:
- An `ag-ui` stream's `response.json` body: `run_usage` (one entry per run end that
  reported usage, often one per model call), `items` (stream order, with text),
  `tool_calls` (arguments and results), `sse.types` (event counts, reasoning types
  among them; their text is not kept). No entry names its call. Group the text and
  tool-call `items` (not results) by message id (a text's `id`, a tool call's
  `parent_message_id`): if each has an id and there are as many groups as entries,
  match them in order, and say the match is inferred. Otherwise the entries may cover
  only part of the run: a sum far above everything visible is a surplus, a smaller
  sum shows nothing either way.
- `trajectory.json`: `trajectory.llm_calls[].usage.output_tokens` (0 can mean
  unreported) and `trajectory.tool_calls[]`. It holds no model text and no reasoning
  count; the raw spans in `trace.json` may (read only this case's trace id).
- A `data-path` stream's body keeps no usage, tool calls or event types. Any other
  body has only what the app put in it. A collected trace may still have the counts.
- The app's reasoning setting (on or off, shown or hidden): quote it if an assigned
  file records it, otherwise name it as the first thing for the owner to check.

**How much it shows.** A single total cannot say which call. Reasoning events
without a surplus show that the model reasoned, not what it wrote: they are enough
only when the reply refers to content it does not contain, never for left-out facts
alone. Both signs also appear on replies that passed: they show room, not cause.
Nothing recorded → do not raise it, and say the counts were missing.

**Ruled out** when the missing content itself reached the user (an earlier text item
or turn, a tool that displays those facts), when the reply was cut off or errored,
or, for left-out facts alone, when no tool returned them. A tool that displayed
related records without those facts does not rule it out. A prompt that invites the
short reply is a rival cause, not a rule-out: name both.

**Report it** on its own line, beside the attributed surface and never instead of it:
`hypothesis: answer left in hidden reasoning (that text was not read)`, the evidence,
and one cheap test: repeat the failing case a few times, with and without one change.
Finding the missing answer in the reasoning text settles it; a summary or partial
capture without it does not. Turning reasoning off, or telling the model that the
user sees only the final text so the whole answer belongs there, can only support it
(the missing content appears) or weaken it (nothing changes). It is a test, not a fix.

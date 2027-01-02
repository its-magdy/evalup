# `--transcripts <path>`: real conversations, before any dataset exists

No profile, no cases and no run needed.

1. **The agent reads the raw conversations, not you.** Launch
   `evalup:trace-analyzer` (no such type: the stand-in in
   `${CLAUDE_PLUGIN_ROOT}/skills/run/references/judge-pass.md` step 2) per batch
   of ~10 files, several in one message, each file named by absolute path. Say
   that no case or expectation exists. When the app has traces, join them by
   conversation id or time, name those files too, and say which you did.
2. **Redact first** when the data may hold PII, and show the redacted form.
3. **Write one record per conversation** to a JSON file under
   `<state-dir>/work/`: `{"case_id": "t-0001", "trace_id": ..., "answer":
   {"actual": <the app's reply>}, "tool_calls": [...]}` plus the user message. No
   field is required.
4. **Review.** Build the viewer on that file and run
   [annotation-ux.md](annotation-ux.md)'s open → axial pass with the user: ~20–50
   conversations, critique first, categories only once they repeat. No reviewer,
   or called from start's first session (which must not stop here): the agent's
   critiques are the open codes. Group them yourself without asking, record the
   reviewer as `trace-analyzer` (not a human), and call the taxonomy provisional.
5. **End** with the failure taxonomy by count, and offer to promote the clearest
   failures into cases: origin `real-trace:<id>`, expectation = what SHOULD have
   happened, `review.status: pending`, `gating: false` until a human accepts it.
   Promoting bumps `dataset_version`: say that the pinned baseline then covers
   only the unchanged cases, and re-pin after (`evalup pin-baseline`).

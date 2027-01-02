# Topology detection: the pattern catalogue

Set `architecture.kind` from three signals. Each is wrong in its own way: code
misses what is registered at runtime, a prompt says what the team *meant*, spans
show only the paths sampled. So cross-check them.

| `kind` | In the code | Spans |
|---|---|---|
| `single_llm` | one model call, no tools, no loop | one `chat` |
| `tool_agent` | one system prompt and a tool set in a loop: call model → run `tool_calls` → feed back until stop | one `invoke_agent` with looping `execute_tool`/`chat` children |
| `router_executor` | an upfront classify step, then `if`/dict dispatch to N fixed handlers | shape varies with the input: classify, then dispatch |
| `multi_agent` | several agents with their own prompts and tools, plus handoffs (`transfer_to_X`, `Crew.kickoff`, `GroupChatManager`, `handoff`) | siblings with distinct `gen_ai.agent.name` |
| `workflow` | a graph fixed at design time, even with LLM-conditional edges (`StateGraph.add_node`/`add_edge`) | the same shape across many inputs |

Prompt language: "delegate to" / "available agents:" is an orchestrator;
"classify into one of the following" is a router; a narrow single-role prompt is
a sub-agent inside something larger, not a `tool_agent`.

Grep for LangGraph, CrewAI, AutoGen and OpenAI Agents SDK imports first and
record the hit (or `none`) in `architecture.framework`. It says which pattern to
expect and never sets `kind`: a hand-rolled router is still `router_executor`.

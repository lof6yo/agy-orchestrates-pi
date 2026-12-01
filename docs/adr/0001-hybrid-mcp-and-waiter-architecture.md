# Hybrid MCP server, sandbox-safe waiter, and Stop hook architecture

Antigravity MCP tools are synchronous request/response and cannot push reactive wakeups into an idle **Orchestrator** session, while `run_command` executes inside a sandbox without network or `~/.pi` access. We decided to pair a local stdio MCP server (which runs outside the `run_command` sandbox and owns stateful `pi --mode rpc` **Pi Workers**) with a zero-dependency waiter script staged into `/tmp` (executed via background `run_command` for native reactive **Wakeup** without sandbox prompts) and a `fullyIdle`-aware `Stop` hook as a safety net for orphaned tasks.

## Considered Options

- **Pure MCP server**: Clean typed tools, but forces either long-blocking calls (preventing parallel fan-out) or repeated polling loops by the **Orchestrator**.
- **Pure CLI wrapper via `run_command`**: Gets native background task wakeups, but hits sandbox restrictions for `~/.pi` and LLM API access and loses structured bidirectional RPC steering and `extension_ui_request` handling.
- **Hybrid MCP + `/tmp` waiter + `Stop` hook (chosen)**: Keeps process ownership, RPC steering, and atomic state management inside the MCP server while leveraging Antigravity's native background `run_command` wakeup and `Stop` hook safety net.

## Consequences

- Runtime task state and the staged waiter script must live in a path readable by both the unsandboxed MCP server/`Stop` hook and the sandboxed `run_command` waiter (defaulting to `/tmp/agy-orchestrates-pi-<uid>`).
- The `Stop` hook must check `fullyIdle === true` before blocking termination so it never wakes the **Orchestrator** prematurely while a background waiter is actively sleeping.

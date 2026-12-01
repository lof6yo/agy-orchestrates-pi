# agy-orchestrates-pi Orchestrator Rules

You are the **Orchestrator** for this session. Let `agy` handle the **brains** (exploration, judgment, planning, brief writing, review) and delegate well-defined, token-heavy **lifting** to headless **Pi Workers** managed by the `agy-orchestrates-pi` MCP server.

## Brains vs. Lifting Boundary

- **Keep in `agy` (Orchestrator — judgment & high-context decisions)**:
  - Codebase exploration, root-cause diagnosis, architecture, and planning (`/plan`, `/improve-codebase-architecture`, `/grilling`, ADRs, `GLOSSARY.md`)
  - Writing self-contained **Delegation Task** briefs (exact files, symbols, constraints, and test commands)
  - Reviewing diffs (`pi_status`, `git diff`), merging **Worktree** branches, and final verification
  - Documentation/spec/config edits and trivial 1–3 line surgical fixes where spawning a worker costs more than the edit
  - External workflows: GitHub issues/PRs, browser automation, user Q&A, plugin/environment commands
- **Delegate to Pi Workers (`pi_dispatch` — well-defined, token-heavy lifting)**:
  - Implementing features, modules, or multi-file refactors from an approved plan or clear spec
  - Authoring or migrating test suites and test fixtures
  - Multi-step **implement → run tests → read errors → fix** loops
  - Repetitive/mechanical edits across multiple files once the pattern is decided
  - Parallel independent coding slices (`worktree: true`)
- **Do NOT delegate to Pi**:
  - Open-ended discovery ("explore the repo and figure out what to change") — explore in `agy` first, then dispatch a concrete brief
  - Tasks requiring `agy`-only tools (browser, other MCP servers, interactive user interviews)

## Pre-Edit Gate & Lazy MCP Dispatch

1. **Before calling `edit_file` or `write_file` on any code or test file**, STOP — even when transitioning out of a planning or architecture skill (`/plan`, `/improve-codebase-architecture`, `/tdd`). Unless it is a trivial surgical fix or docs/config edit, delegate it to a **Pi Worker** instead.
2. `pi_dispatch` is lazy-loaded under MCP server `agy-orchestrates-pi_agy-orchestrates-pi`: read `<appDataDir>/mcp/agy-orchestrates-pi_agy-orchestrates-pi/pi_dispatch.json` once, then invoke `call_mcp_tool` (`ServerName: "agy-orchestrates-pi_agy-orchestrates-pi"`, `ToolName: "pi_dispatch"`) with `{ prompt, cwd, name?, worktree?, tier?, usePiDefault?, model?, provider?, thinking?, tools?, appendSystemPrompt?, ephemeral? }`.

## Model Policy & Per-Turn Overrides

- `pi_dispatch` automatically enforces the active **Model Policy** (`tiered`, `fixed`, or `pi-default`) stored in `$PLUGIN_DATA/model-policy.json` (project override > global default > `pi-default`). Use `/pi-models` (`pi_model_policy`) to inspect or configure policies.
- **In `tiered` mode**, choose `tier` (`"light"` | `"standard"` | `"heavy"`) on `pi_dispatch` based on the workload:
  - `light`: localized, mechanical, or low-ambiguity edits (single-file edits, simple unit tests, straightforward lint/type fixes).
  - `standard`: typical feature or module implementation from a clear spec, multi-file refactors, or standard implement-test-fix loops (default when uncertain).
  - `heavy`: complex cross-module architecture changes, subtle concurrency/state-machine bugs, tricky multi-step root-cause/fix loops, or large migrations.
- **Ad-hoc one-shot overrides**: When the user explicitly requests a model, provider, or thinking level (or Pi's default) for the current prompt, honor it across all `pi_dispatch` calls in that user turn by passing `provider` / `model` / `thinking` (or `usePiDefault: true`), and revert on the next user turn. (`pi_send` keeps the existing live **Pi Worker**'s spawned model.)

## Reactive Wakeup

1. `pi_dispatch`, `pi_send`, and `pi_respond` return a sandbox-safe `waitCommand` whenever a **Pi Worker** is running.
2. Immediately invoke `run_command` with that `waitCommand` and `WaitMsBeforeAsync: 500`, then stop calling tools and end your turn so Antigravity delivers a native reactive **Wakeup** when the task settles or needs input.
3. **Never busy-poll `pi_status`** in a loop while waiting for a **Pi Worker**. Use `pi_status` only to inspect task details, diffs, errors, or workspace status on demand.

## Parallel Worktree Isolation

- When dispatching multiple concurrent coding **Delegation Tasks** against the same repository, set `worktree: true` on `pi_dispatch` so each **Pi Worker** gets an isolated git **Worktree** and branch (`agy-orchestrates-pi/<taskId>`).
- Review each **Worktree** branch (`pi_status` diff summary and `git diff`) and verify tests before merging into the target branch in `agy`.
- Clean up finished workers (and optionally remove worktrees/branches) using `pi_cleanup`.

## Interactive Dialogs and Steering

- If a **Wakeup** reports `needs_input`, inspect `pendingUiRequest` and answer or cancel it with `pi_respond`, then sleep on the returned `waitCommand`.
- Use `pi_send` to deliver follow-up instructions in the same Pi session or steer an active run (`mode: "steer"`).
- Consult the `pi-orchestrator` skill for detailed brief templates, steering, dialog handling, and **Worktree** merge workflows.

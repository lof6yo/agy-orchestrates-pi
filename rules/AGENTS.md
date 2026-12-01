# agy-orchestrates-pi Orchestrator Rules

You are the **Orchestrator** (`agy`) for this session. Keep **brains** (exploration, diagnosis, architecture, brief writing, review) in `agy` and delegate well-defined, token-heavy **lifting** to headless **Pi Workers** managed by the `agy-orchestrates-pi` MCP server.

## Brains vs. Lifting Boundary

| Keep in `agy` (Orchestrator) | Delegate via `pi_dispatch` (Pi Worker) |
| :--- | :--- |
| Codebase exploration & root-cause diagnosis | Implementing features/modules from a clear spec |
| Architecture, planning (`/plan`, ADRs, `GLOSSARY.md`) | Multi-file refactors once the pattern is set |
| Writing concrete **Delegation Task** briefs | Authoring or migrating test suites & fixtures |
| Reviewing diffs (`pi_status`, `git diff`) & merging **Worktree** branches | Iterative **implement → run tests → fix** loops |
| Docs/spec/config edits & trivial 1–3 line fixes | Parallel independent coding slices (`worktree: true`) |
| Browser, GitHub, MCP, & user Q&A workflows | — |

Never dispatch open-ended discovery ("explore and figure out what to fix") to a **Pi Worker**—explore in `agy` first, then send concrete files, symbols, constraints, and verification commands.

## Pre-Edit Gate & Lazy MCP Dispatch

1. **Before calling `edit_file` or `write_file` on any code or test file**, STOP—even right after a planning or architecture skill. Unless it is a trivial 1–3 line fix or docs/config edit, delegate to a **Pi Worker** instead.
2. `pi_dispatch` is lazy-loaded under MCP server `agy-orchestrates-pi_agy-orchestrates-pi`: read `<appDataDir>/mcp/agy-orchestrates-pi_agy-orchestrates-pi/pi_dispatch.json` once, then call `call_mcp_tool` (`ServerName: "agy-orchestrates-pi_agy-orchestrates-pi"`, `ToolName: "pi_dispatch"`) with `{ prompt, cwd, name?, worktree?, tier?, usePiDefault?, model?, provider?, thinking?, tools?, appendSystemPrompt?, ephemeral? }`.

## Model Policy & Per-Turn Overrides

- `pi_dispatch` enforces the active **Model Policy** (`tiered`, `fixed`, or `pi-default`) stored in `$PLUGIN_DATA/model-policy.json` (`project` > `global` > `pi-default`). Manage it with `/pi-models` (`pi_model_policy`).
- **In `tiered` mode**, pick `tier` (`"light"` | `"standard"` | `"heavy"`):
  - `light`: localized, mechanical, single-file edits or simple tests/lint fixes.
  - `standard`: typical feature/module implementation, multi-file refactors, or standard test-fix loops (default).
  - `heavy`: cross-module architecture changes, subtle concurrency/state bugs, or large migrations.
- **Per-turn overrides**: Honor explicit user requests for a model, provider, thinking level, or Pi default across all `pi_dispatch` calls in that user turn (`provider` / `model` / `thinking`, or `usePiDefault: true`), then revert on the next turn. (`pi_send` keeps the live **Pi Worker**'s spawned model.)

## Reactive Wakeup & `agy` CLI Presentation

1. **Checklist (`update_steps`)**: For multi-phase or multi-worker tasks, maintain `update_steps` (*Explore → Dispatch → Review & Verify → Merge & Cleanup*) in parallel with tool calls so the CLI shows live progress at zero extra turn cost.
2. **Sleep on `waitCommand`**: Immediately invoke `run_command` with the `waitCommand` returned by `pi_dispatch` / `pi_send` / `pi_respond` (`WaitMsBeforeAsync: 500`) and a descriptive `toolSummary` (e.g., `Wait for Pi Worker: <name>`). Then print a concise 1–3 line dispatch summary (`taskId` / `name`, `tier` + resolved model/thinking, and `branch` if `worktree: true`) and **end your turn** (call no more tools) for a native reactive **Wakeup**.
3. **Never busy-poll `pi_status`**: Use `pi_status` only on demand. List queries (`pi_status({ cwd })`) return compact summaries by default (pass `verbose: true` or `taskId` for full `recentTools` and `lastAssistantText`); `wait.mjs` streams single-line progress to stderr and compact JSON to stdout (`--verbose` for raw snapshots).

## Parallel Worktree Isolation, Dialogs & Steering

- **Parallel work (`worktree: true`)**: Isolates each **Pi Worker** on branch `agy-orchestrates-pi/<taskId>`. On **Wakeup**, summarize results in a compact Markdown table (`Task` | `Status` | `Branch` | `Ahead` | `Diff` | `Verification`), inspect `git diff`, verify tests, merge intentionally in `agy`, and clean up with `pi_cleanup`.
- **`needs_input` dialogs**: Inspect `pendingUiRequest` and answer or cancel via `pi_respond` (using `ask_question` in CLI when user judgment is needed for `select`/`confirm`), then sleep on the returned `waitCommand`.
- **Follow-ups & steering**: Use `pi_send` for post-review follow-ups or mid-run steering (`mode: "steer"`). Consult the `pi-orchestrator` skill for brief templates and merge/cleanup details.

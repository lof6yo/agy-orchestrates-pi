---
name: pi-orchestrator
description: >-
  Runbook for orchestrating headless Pi Workers via agy-orchestrates-pi MCP tools.
  Use when delegating coding, debugging, refactoring, or test-fix loops,
  steering active Pi Workers, answering needs_input dialogs, or reviewing
  and cleaning up parallel git Worktrees.
---

# Pi Orchestrator Runbook

Use this workflow whenever coordinating **Pi Workers** through `agy-orchestrates-pi`.

## 0. When to Delegate vs. Keep in `agy` ("Brains vs. Lifting")

- **Keep the brains in `agy`**: explore unfamiliar code, diagnose root causes, agree on architecture/plans, decide file boundaries, review diffs, merge **Worktree** branches, handle docs/configs or trivial 1–3 line fixes, and run browser/GitHub/user-interview workflows.
- **Delegate the lifting to Pi Workers**: implement approved specs, refactor across files, author/migrate tests, run iterative test-fix loops, or fan out parallel workstreams (`worktree: true`).
- **Avoid hit-or-miss prompts**: never dispatch open-ended discovery ("explore and decide what to fix") to Pi. Explore in `agy` first so the **Delegation Task** brief gives concrete files, invariants, and verification commands.

## 1. Writing High-Signal Delegation Briefs

Before calling `pi_dispatch`, gather relevant context in `agy` so the **Pi Worker** starts with concrete facts rather than broad guesswork:

- **Goal & scope**: State the exact behavior change or bug fix expected.
- **File paths & symbols**: Name the files, modules, and tests to inspect or modify.
- **Constraints**: Mention coding conventions, invariants, or boundaries not to cross.
- **Verification**: Specify the exact test or build command the worker should run before finishing.
- **Working directory**: Always pass `cwd` pointing at the target repository or directory.

Example `pi_dispatch` call:

```json
{
  "name": "implement-auth-middleware",
  "cwd": "/path/to/repo",
  "prompt": "Implement JWT middleware in src/auth.ts and integration tests in tests/auth.test.ts. Run npm test and fix any failures."
}
```

## 2. Reactive Wakeup & `agy` CLI Presentation

1. `pi_dispatch` returns `{ taskId, status, disposition, waitCommand, modelPolicy, ... }`.
   - If `disposition === "handled"`, the command settled immediately and no wait is required.
2. Otherwise, launch the returned `waitCommand` via `run_command` with `WaitMsBeforeAsync: 500` and a clear `toolSummary` (e.g., `"Wait for Pi Worker: implement-auth-middleware"` or `"Wait for 2 Pi Workers"`).
3. If multiple **Delegation Tasks** were fanned out concurrently, pass comma-separated IDs to the waiter (`--task id1,id2`) or `--cwd "<workspace>"` to wake as soon as any matching task settles or enters `needs_input`.
4. Before ending your turn to sleep, print a concise 1–3 line dispatch note (`taskId` / `name`, resolved `tier` + `model`/`thinking`, and `branch` if `worktree: true`), and keep `update_steps` updated for multi-phase tasks.
5. Never loop on `pi_status` to check progress:
   - `wait.mjs` streams single-line progress updates to stderr while sleeping and emits compact JSON on stdout by default (`--verbose` for full snapshots).
   - `pi_status({ cwd })` returns compact summaries (`durationMs`, `toolCount`, `lastTool`, worktree stats) by default; pass `taskId` or `verbose: true` when you need full `recentTools` and `lastAssistantText`.

## 3. Stateful Follow-Ups and Mid-Run Steering (`pi_send`)

By default (`ephemeral` omitted or `false`), **Pi Workers** remain alive across turns and retain full session context:

- **Post-review follow-up**: After reviewing changes, call `pi_send({ taskId, message })`. When the worker is idle, completed, or aborted, `pi_send` automatically delivers a new `prompt`.
- **Mid-run steering**: While a worker is actively running, call `pi_send({ taskId, message, mode: "steer" })` to course-correct immediately, or `mode: "follow_up"` (default) to queue after the current run.
- Always sleep on the `waitCommand` returned by `pi_send`.

## 4. Handling `needs_input` Dialogs (`pi_respond`)

When a Pi extension emits a blocking dialog (`select`, `confirm`, `input`, or `editor`), the **Delegation Task** transitions to `needs_input` and triggers **Wakeup**:

1. Read `pendingUiRequest` from the waiter JSON output or `pi_status({ taskId })`.
2. In `agy` CLI, if the user needs to choose (`select` / `confirm`), ask via `ask_question` rather than referring to desktop UI panels; for `input` / `editor`, ask concisely in plain text if user input is needed.
3. Call `pi_respond`:
   - `select` / `input` / `editor`: pass `{ taskId, requestId, value: "..." }`
   - `confirm`: pass `{ taskId, requestId, confirmed: true | false }`
   - Dismiss/cancel any dialog: pass `{ taskId, requestId, cancelled: true }`
4. Run the fresh `waitCommand` returned by `pi_respond` with `WaitMsBeforeAsync: 500`.

Fire-and-forget UI events (`notify`, status, widgets, title, editor text) do not pause execution.

## 5. Parallel Git Worktrees (`worktree: true`)

For concurrent coding tasks in the same git repository:

1. Dispatch each task with `worktree: true`. `agy-orchestrates-pi` allocates branch `agy-orchestrates-pi/<taskId>` and an isolated **Worktree** outside the main working tree.
2. Wait for tasks to settle, then inspect each task via `pi_status({ taskId })` (or `pi_status({ cwd })` for the compact list) to review `worktreePath`, `branch`, `gitStatus`, `commitsAhead`, and `diffStat`.
3. Present a clean CLI review table before merging:

| Task | Status | Branch | Ahead | Diff Stat | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `task-a1b2` (`auth`) | `completed` | `agy-orchestrates-pi/task-a1b2` | `2` | `2 files, +84/-12` | `npm test` passed |

4. Inspect the actual diff (`git -C <repoRoot> diff <base>..<branch>`) and run verification in `agy`.
5. Merge approved branches intentionally in `agy` (never expect auto-merge).
6. Clean up workers and worktrees with `pi_cleanup`:
   - Safe cleanup: `pi_cleanup({ taskId, removeWorktree: true, deleteBranch: true })`
   - Discard unmerged/dirty changes: add `force: true`.

## 6. Model Policy, Per-Task Overrides, Abort, and Cleanup

- **Model Policy (`/pi-models` / `pi_model_policy`)**:
  - `pi_dispatch` resolves the effective **Model Policy** (`project` > `global` > `pi-default` baseline) automatically at spawn time and returns the resolved `modelPolicy` metadata (`scope`, `mode`, `tier`, `provider`, `model`, `thinking`, `overridden`) on both `pi_dispatch` and `pi_status`.
  - Use `pi_model_policy` (`action: "get" | "set" | "clear"`, `scope: "project" | "global"`, `cwd`, `policy`, `includeAvailableModels`) to inspect or update policies.
  - **Workload tiers (`tiered` mode)**: pass `tier` on `pi_dispatch` (defaults to `"standard"` when omitted):
    - `"light"`: localized, mechanical, or low-ambiguity edits (single-file changes, simple unit tests, straightforward lint/type fixes).
    - `"standard"`: typical feature/module implementation from a clear spec, multi-file refactors, standard implement-test-fix loops.
    - `"heavy"`: complex cross-module architecture changes, subtle concurrency/state-machine bugs, tricky root-cause/fix loops, or large migrations.
- **Ad-hoc per-turn overrides on `pi_dispatch`**:
  - Explicit `provider`, `model`, or `thinking` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`) apply across all `pi_dispatch` calls in that user turn and revert on the next turn. Overriding `thinking` alone preserves the active policy slot's `provider` and `model`; overriding `model` without `provider` clears any inherited policy `provider`.
  - `usePiDefault: true`: one-shot bypass back to Pi's own defaults even when `fixed` or `tiered` mode is active.
  - Note: spawn-time overrides cannot be changed mid-session via `pi_send` (dispatch a new **Pi Worker** if a different model is needed).
- **Other `pi_dispatch` options**:
  - `tools`: allowlist or `+name` / `-name` modifiers
  - `appendSystemPrompt`: extra instructions or prompt file path
  - `ephemeral: true`: pass `--no-session` for one-off tasks
- **Abort (`pi_abort`)**:
  - `pi_abort({ taskId })` aborts the active run while keeping the **Pi Worker** session alive for `pi_send`.
  - `pi_abort({ taskId, terminate: true })` closes/terminates the subprocess.
- **Cleanup (`pi_cleanup`)**:
  - Call `pi_cleanup({ cwd })` or `pi_cleanup({ taskId })` to gracefully shut down finished/idle workers via stdin EOF (with `SIGTERM`/`SIGKILL` escalation if needed).

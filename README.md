# agy-orchestrates-pi

An Antigravity plugin that lets an `agy` session act as the **Orchestrator** while delegating asynchronous coding, refactoring, debugging, and test-fix loops to stateful headless **Pi Workers** (`pi --mode rpc`).

See [GLOSSARY.md](./GLOSSARY.md) for canonical terminology and [ADR-0001](./docs/adr/0001-hybrid-mcp-and-waiter-architecture.md) for the hybrid MCP + waiter + `Stop` hook architecture.

## Prerequisites

- **Node.js** `20+`
- **Pi coding agent CLI** `v1.7.0+` (with `--mode rpc` and `agent_settled` support) configured with your model provider/auth
- **Antigravity CLI (`agy`)**
- **Git** (required when using `worktree: true` isolation)

## Installation

Install directly from GitHub or from a local clone:

```bash
agy plugin install https://github.com/lof6yo/agy-orchestrates-pi
```

Or from a local checkout:

```bash
agy plugin install /path/to/agy-orchestrates-pi
```

Pre-built self-contained runtime bundles are committed in `dist/`, so no post-install build or dependency installation is required.

Validate the plugin locally at any time:

```bash
agy plugin validate --strict .
```

## How It Works

1. **MCP Server (`dist/mcp-server.js`)**: Runs outside `agy`'s `run_command` sandbox via `mcp_config.json` (`${PLUGIN_ROOT}/dist/mcp-server.js`). Owns `pi --mode rpc` subprocesses, handles JSONL framing and `extension_ui_request` dialogs, manages optional git **Worktrees**, and persists atomic task state.
2. **Sandbox-Safe Waiter (`dist/waiter.js`)**: Staged to `<stateDir>/bin/wait.mjs` on MCP startup. `pi_dispatch`, `pi_send`, and `pi_respond` return a ready-to-run `waitCommand` so `agy` can sleep via background `run_command` (`WaitMsBeforeAsync: 500`) and receive a native reactive **Wakeup** without busy-polling or sandbox bypass prompts.
3. **Stop Hook Safety Net (`hooks.json` -> `dist/stop-hook.js`)**: Blocks accidental turn termination (`decision: "continue"`) only when `fullyIdle === true` and matching workspace tasks are still `running` or `needs_input`. Allows normal sleep while a background waiter is active (`fullyIdle === false`).
4. **Always-On Rules & Skill**: `rules/AGENTS.md` establishes the **Orchestrator** / **Pi Worker** workflow automatically; `skills/pi-orchestrator/SKILL.md` provides the full runbook.

### Exposed MCP Tools

- `pi_dispatch` — Start an asynchronous **Delegation Task** (with optional `worktree: true`, `model`, `provider`, `thinking`, `tools`, `appendSystemPrompt`, `ephemeral`)
- `pi_send` — Send a follow-up prompt or mid-run `steer` / `follow_up` message in the same Pi session
- `pi_respond` — Answer or cancel a blocking `extension_ui_request` (`select`, `confirm`, `input`, `editor`) when status is `needs_input`
- `pi_status` — Inspect a single task (including git worktree diff stats) or list tasks filtered by workspace `cwd`
- `pi_abort` — Abort an active run while keeping the worker alive, or set `terminate: true` to stop the subprocess
- `pi_cleanup` — Gracefully shut down idle/finished workers and optionally remove allocated **Worktrees** and branches

## When to Delegate ("Brains vs. Lifting")

`agy` handles judgment and high-context orchestration; **Pi Workers** handle well-defined, token-heavy coding execution:

- **Keep in `agy` (Orchestrator)**: exploration, root-cause diagnosis, planning/architecture, writing task briefs, diff review, **Worktree** merges, docs/configs, trivial 1–3 line fixes, and browser/GitHub/user-Q&A workflows.
- **Delegate via `pi_dispatch` (Pi Worker)**: feature and module implementation from a clear spec, multi-file refactors, test authoring/migration, iterative implement-test-fix loops, and parallel workstreams (`worktree: true`).

## Direct-Edit Guardrail

`hooks.json` enables a `PreToolUse` guardrail (`agy-orchestrates-pi-direct-edit-guardrail`) that intercepts direct `edit_file` / `write_file` calls on source and test files (while always allowing Markdown docs, `.gemini/` files, and Antigravity artifacts).

It defaults to **`"ask"`** (prompting you to delegate via `pi_dispatch` or approve a surgical direct edit), and supports **`"ask"`**, **`"deny"`**, and **`"allow"`** (`"off"`):

- **Persistent across plugin upgrades**: write `{"mode": "deny"}` (or `"ask"` / `"allow"`) to `$PLUGIN_DATA/guardrail.json` (typically `~/.gemini/antigravity-cli/plugin_data/agy-orchestrates-pi/guardrail.json`).
- **Session override**: set `AGY_ORCHESTRATES_PI_GUARDRAIL=deny|ask|allow|off` in your environment (takes precedence over `guardrail.json`).

## Configuration

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `PI_BIN` | Explicit path or command for the `pi` executable | Auto-resolved from `PATH`, `~/.local/bin/pi`, `~/.pi/agent/bin/pi` |
| `AGY_ORCHESTRATES_PI_STATE_DIR` | Shared runtime directory for task snapshots, staged waiter script, logs, and worktrees | `/tmp/agy-orchestrates-pi-<uid>` |

### Pi Worker Provider, Model, and Thinking

- **Defaults**: When `provider`, `model`, and `thinking` are omitted from `pi_dispatch`, `agy-orchestrates-pi` spawns `pi --mode rpc` without those flags so **Pi Workers** inherit your local `pi` CLI configuration.
- **Per-task overrides**: Pass `provider` (`--provider`), `model` (`--model`), or `thinking` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`, mapped to `--thinking`) on `pi_dispatch` — for example by asking `agy` in chat (*"delegate this to pi using model X with high thinking"*) or specifying preferred defaults in your project `AGENTS.md` / `~/.gemini/config/GEMINI.md`.
- **Spawn-time scope**: Overrides apply when `pi_dispatch` spawns a worker; they cannot be changed mid-session via `pi_send` (dispatch a new worker instead).

## Development

```bash
npm ci
npm run build
npm test
npm run validate
```

## Troubleshooting

- **`pi` executable not found**: Ensure `pi` (`v1.7.0+`) is on `PATH` or `~/.local/bin/pi`, or set `PI_BIN=/absolute/path/to/pi` in the `env` block of `mcp_config.json`.
- **Waiter cannot see tasks inside `run_command` sandbox**: Leave `AGY_ORCHESTRATES_PI_STATE_DIR` at its default (`/tmp/agy-orchestrates-pi-<uid>`) or point it to a path readable inside the `run_command` sandbox.
- **Orphaned or crashed worker tasks**: Call `pi_status` to trigger stale-PID reconciliation (dead worker PIDs are marked `failed` with buffered stderr diagnostics) and run `pi_cleanup` to clean up finished entries.
- **Offline live-binary smoke test skipped**: `tests/live-pi-smoke.test.ts` runs against the binary returned by `resolvePiBinary()` when accessible and skips cleanly in restricted sandboxed environments where no local `pi` binary is exposed.

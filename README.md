# agy-orchestrates-pi

An Antigravity plugin that lets an `agy` session act as the **Orchestrator** while delegating asynchronous coding, refactoring, debugging, and test-fix loops to stateful headless **Pi Workers** (`pi --mode rpc`).

See [GLOSSARY.md](./GLOSSARY.md) for canonical terminology, [ADR-0001](./docs/adr/0001-hybrid-mcp-and-waiter-architecture.md) for the hybrid MCP + waiter + `Stop` hook architecture, and [ADR-0002](./docs/adr/0002-model-policy-storage-and-mcp-tool.md) for **Model Policy** storage and MCP tool design.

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

```mermaid
sequenceDiagram
    participant U as User (agy CLI)
    participant O as Orchestrator (agy)
    participant M as MCP Server (dist/mcp-server.js)
    participant P as Pi Worker (pi --mode rpc)
    participant W as Waiter (wait.mjs)

    U->>O: Request feature / refactor / fix
    O->>M: pi_dispatch(prompt, cwd, tier?, worktree?)
    M->>P: Spawn & send prompt (JSONL)
    M-->>O: taskId, modelPolicy, waitCommand
    O->>W: run_command(waitCommand, WaitMsBeforeAsync: 500)
    Note over O,W: Orchestrator sleeps; waiter streams progress to stderr
    P-->>M: tool_execution_* / agent_settled / extension_ui_request
    W-->>O: Reactive Wakeup (compact JSON + summary)
    O->>M: pi_status / pi_respond / pi_send / pi_cleanup
    O-->>U: Review table, verified diff & summary
```

1. **MCP Server (`dist/mcp-server.js`)**: Runs outside `agy`'s `run_command` sandbox via `mcp_config.json` (`${PLUGIN_ROOT}/dist/mcp-server.js`). Owns `pi --mode rpc` subprocesses, handles JSONL framing and `extension_ui_request` dialogs, manages optional git **Worktrees**, and persists atomic task state.
2. **Sandbox-Safe Waiter (`dist/waiter.js`)**: Staged to `<stateDir>/bin/wait.mjs` on MCP startup. `pi_dispatch`, `pi_send`, and `pi_respond` return a ready-to-run `waitCommand` so `agy` can sleep via background `run_command` (`WaitMsBeforeAsync: 500`) and receive a native reactive **Wakeup** without busy-polling or sandbox bypass prompts. While waiting, `wait.mjs` streams single-line progress updates to stderr and emits compact JSON on stdout (`--verbose` for raw snapshots).
3. **Stop Hook Safety Net (`hooks.json` -> `dist/stop-hook.js`)**: Blocks accidental turn termination (`decision: "continue"`) only when `fullyIdle === true` and matching workspace tasks are still `running` or `needs_input`. Allows normal sleep while a background waiter is active (`fullyIdle === false`).
4. **Always-On Rules & Skills**: `rules/AGENTS.md` establishes the **Orchestrator** / **Pi Worker** workflow and `agy` CLI presentation conventions (`update_steps`, concise dispatch notes, review tables); `skills/pi-orchestrator/SKILL.md` provides the full runbook, and `skills/pi-models/SKILL.md` exposes `/pi-models` for managing **Model Policy** settings.

### Exposed MCP Tools

- `pi_dispatch` — Start an asynchronous **Delegation Task** (with optional `worktree: true`, `tier`, `usePiDefault`, `model`, `provider`, `thinking`, `tools`, `appendSystemPrompt`, `ephemeral`)
- `pi_send` — Send a follow-up prompt or mid-run `steer` / `follow_up` message in the same Pi session
- `pi_respond` — Answer or cancel a blocking `extension_ui_request` (`select`, `confirm`, `input`, `editor`) when status is `needs_input`
- `pi_status` — Inspect a single task (including `durationMs`, git worktree diff stats, and resolved `modelPolicy`) or list compact task summaries filtered by workspace `cwd` (pass `verbose: true` for full `recentTools` and `lastAssistantText`)
- `pi_abort` — Abort an active run while keeping the worker alive, or set `terminate: true` to stop the subprocess
- `pi_cleanup` — Gracefully shut down idle/finished workers and optionally remove allocated **Worktrees** and branches
- `pi_model_policy` — Inspect (`get`), save (`set`), or remove (`clear`) project and global **Model Policy** settings (`tiered`, `fixed`, `pi-default`) with best-effort `pi --list-models` discovery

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
| `AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE` | Explicit path override for persisted **Model Policy** settings | `$PLUGIN_DATA/model-policy.json` (fallback `~/.gemini/antigravity-cli/plugin_data/agy-orchestrates-pi/model-policy.json`) |

### Pi Worker Provider, Model, and Thinking (`/pi-models`)

Use `/pi-models` in chat (bare for interactive inspection and configuration, or with inline arguments like `/pi-models status` or `/pi-models project pi-default`) to configure the **Model Policy** for your current project or global defaults:

- **Modes**:
  - `tiered`: Configure three workload tiers (`light`, `standard`, `heavy`), each with optional `provider`, `model`, and `thinking` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`). The **Orchestrator** passes `tier` on `pi_dispatch` based on task complexity (defaulting to `standard` when omitted).
  - `fixed`: Pin a single `provider`, `model`, and/or `thinking` slot applied to every **Pi Worker**.
  - `pi-default`: Omit `--provider`, `--model`, and `--thinking` so **Pi Workers** inherit your local `pi` CLI configuration (also the baseline before any policy is saved).
- **Scopes & persistence**: Project policies are stored in `$PLUGIN_DATA/model-policy.json` keyed by canonical main git repository root (so subdirectories and **Worktrees** share one policy without dirtying target repositories). Setting a project to `pi-default` explicitly overrides a `tiered` or `fixed` global default, while `clear` removes the project entry so it inherits the global default again. Any omitted `provider`/`model`/`thinking` inside a slot falls back to Pi's own defaults.
- **Per-turn ad-hoc overrides**: Asking `agy` in chat for a specific model, provider, or thinking level (or passing `usePiDefault: true` for a one-shot bypass) overrides the active **Model Policy** across all `pi_dispatch` calls in that user turn and reverts on the next turn. Overriding `thinking` alone keeps the active slot's `provider` and `model`; overriding `model` without `provider` clears any inherited policy `provider`.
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

---
name: pi-models
description: >-
  Inspect or configure how the Orchestrator assigns provider, model, and
  thinking to Pi Workers (tiered, fixed, or pi-default) for the current
  project or global defaults. Use when the user invokes /pi-models or asks to
  view or change Pi Worker model policy settings.
---

# Configure Pi Worker Model Policy (`/pi-models`)

Manage the **Model Policy** that controls how `pi_dispatch` assigns `provider`, `model`, and `thinking` to **Pi Workers**.

## Modes & Scopes

- **Modes**:
  - `tiered`: Three workload slots (`light`, `standard`, `heavy`). The **Orchestrator** selects `tier` per **Delegation Task** (defaulting to `standard`).
  - `fixed`: One `provider` / `model` / `thinking` slot applied to every **Pi Worker**.
  - `pi-default`: Omit `--provider`, `--model`, and `--thinking` so **Pi Workers** inherit local `pi` CLI defaults.
- **Partial slots**: Inside `fixed` or any `tiered` slot, each of `provider`, `model`, and `thinking` (`off | minimal | low | medium | high | xhigh | max`) is optional; omitted fields fall back to local `pi` defaults.
- **Scopes**:
  - `project` (keyed by canonical main git repository root, or resolved `cwd` outside git).
  - `global` (fallback across all workspaces; unconfigured baseline is `pi-default`).
  - Setting `project` to `pi-default` explicitly overrides a `tiered` or `fixed` global default; `clear` deletes the `project` override so it inherits `global` again.
- **Persistence**: Stored via the unsandboxed `pi_model_policy` MCP tool in `$PLUGIN_DATA/model-policy.json` so target repositories stay clean and `run_command` sandbox restrictions are never hit.

## Workflow

1. **Load the `pi_model_policy` tool schema** (if lazy-loaded): read `<appDataDir>/mcp/agy-orchestrates-pi_agy-orchestrates-pi/pi_model_policy.json`.
2. **Inspect current state first**:
   Call `pi_model_policy` with `{ action: "get", cwd: "<workspaceCwd>", includeAvailableModels: true }`.
3. **Present current state cleanly** (optimized for `agy` CLI):
   - Render a compact Markdown table for the effective **Model Policy**:

     | Slot / Mode | Provider | Model | Thinking | Effective Source |
     | :--- | :--- | :--- | :--- | :--- |
     | `light` (or `fixed` / `pi-default`) | `...` | `...` | `...` | `project` / `global` / `default` |

   - Follow with a concise footer line showing `projectKey`, `storagePath`, and whether a `global` fallback or `project` override is also stored.
   - If `availableModels.available` is `true`, list a brief grouped summary of available `provider` / `model` choices from `availableModels.models` as quick options; if `false`, note that local `pi --list-models` discovery was unavailable and accept any manual `provider` or `model` pattern string.
4. **Handle inline arguments or interactive updates**:
   - If the user passed `status` (e.g., `/pi-models status`), stop after displaying step 3.
   - If the user passed complete inline instructions (e.g., `/pi-models project pi-default`, `/pi-models project clear`, `/pi-models global fixed ...`, `/pi-models tiered ...`), apply them directly via `pi_model_policy`.
   - Otherwise, ask what they want to update using `ask_question` (when picking discrete options like `scope` and `mode`) and concise follow-up prompts for slot values:
     - **Scope**: `project` (current repo/workspace) vs `global` (all projects without overrides).
     - **Action / Mode**: `tiered` (`light` / `standard` / `heavy`), `fixed`, `pi-default`, or `clear` (remove project override to inherit global).
     - **Slots**: Collect optional `provider`, `model`, and `thinking` per slot (allow leaving any field blank to inherit Pi's default).
5. **Persist and confirm**:
   - Call `pi_model_policy` with `action: "set"` (passing `scope`, `cwd`, `policy`) or `action: "clear"` (passing `scope`, `cwd`).
   - Display the updated effective **Model Policy** returned by the tool and remind the user that ad-hoc one-shot overrides in any prompt still override the active policy for that turn (and `pi_send` keeps an existing **Pi Worker**'s spawned model).

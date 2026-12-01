# Store Model Policy in `$PLUGIN_DATA` and mutate via `pi_model_policy`

We store global and project-specific **Model Policy** settings in `$PLUGIN_DATA/model-policy.json` (keyed per project by canonical main git repository root) and expose a `pi_model_policy` MCP tool on the unsandboxed server rather than storing `.agents/` config files in target repos or editing `$PLUGIN_DATA` from `run_command` / `write_file`. Inside Antigravity's `run_command` sandbox, `~/.gemini/antigravity-cli` (`$PLUGIN_DATA`) is read-only and `write_file` outside the workspace hits the `PreToolUse` direct-edit guardrail, whereas the MCP server runs unsandboxed; external `$PLUGIN_DATA` storage also prevents personal provider, model, and subscription choices from dirtying shared repositories.

## Considered Options

- **Repo-local `.agents/` config files**: Team-shareable via git, but pollutes target repositories with user-specific provider/model choices and requires `.gitignore` churn in repos the user does not own.
- **Shell scripts or `write_file` from `/pi-models`**: Blocked by `run_command` read-only sandboxing on `$PLUGIN_DATA` and the `PreToolUse` direct-edit guardrail.
- **`$PLUGIN_DATA/model-policy.json` + `pi_model_policy` MCP tool (chosen)**: Keeps target repositories untouched, survives plugin upgrades, avoids sandbox/guardrail friction, and lets `pi_dispatch` enforce the resolved policy deterministically at spawn time.

## Consequences

- Project policies are user-local per machine rather than committed into repository version control; a future opt-in `.agents/` team layer can still be added below `$PLUGIN_DATA` precedence without breaking this schema.
- Every `pi_model_policy` read/write and `/pi-models` invocation depends on the `agy-orchestrates-pi` MCP server being running.

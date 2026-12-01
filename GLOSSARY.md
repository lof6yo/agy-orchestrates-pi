# agy-orchestrates-pi

An Antigravity plugin that lets an `agy` session delegate asynchronous coding work to headless Pi agents while acting as the orchestrator.

## Language

**Orchestrator**:
The Antigravity (`agy`) session that researches, plans, decomposes work, delegates coding work, reviews results, and verifies changes.
_Avoid_: Parent agent, coordinator, planner

**Pi Worker**:
A stateful headless Pi subprocess managed by `agy-orchestrates-pi` that executes delegated coding work.
_Avoid_: Coding subagent, pi subagent, child agent

**Delegation Task**:
A discrete unit of coding work assigned by the **Orchestrator** to a **Pi Worker**, tracked from dispatch through completion, failure, or cancellation, with support for pausing on input requests and reopening for follow-up turns on a live **Pi Worker**.
_Avoid_: Job, ticket, prompt

**Wakeup**:
The reactive signal and idle-check safety net that coordinates when the **Orchestrator** waits on active **Delegation Tasks** and resumes it when a **Pi Worker** finishes, fails, or needs input.
_Avoid_: Callback, poll, notification

**Worktree**:
An isolated git working tree and branch optionally allocated to a **Pi Worker** so parallel coding tasks do not collide in the active workspace.
_Avoid_: Sandbox, clone, branch copy

**Model Policy**:
The configuration rule governing how the **Orchestrator** and `pi_dispatch` assign `provider`, `model`, and `thinking` to a **Pi Worker** (`tiered` across `light`/`standard`/`heavy`, `fixed`, or `pi-default`), resolved per project with global defaults and per-turn overrides.
_Avoid_: Routing config, model preset, worker profile

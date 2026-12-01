import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isActiveTaskStatus,
  taskDurationMs,
  type TaskSnapshot,
  type TaskStatus,
} from "../core/task-lifecycle.ts";
import {
  WakeupAbortError,
  observeWakeup,
  parseWaitArgs,
  type WaiterResult,
} from "../core/wakeup.ts";

export interface WaiterCliTaskSummary {
  taskId: string;
  name?: string;
  status: TaskStatus;
  durationMs: number;
  lastTool?: string;
  error: string | null;
}

export interface WaiterCliResult {
  status: WaiterResult["status"];
  summary: string;
  triggered: Array<TaskSnapshot & { durationMs: number }>;
  tasks: WaiterCliTaskSummary[];
}

export interface WaiterCliFormatOptions {
  verbose?: boolean;
  /** Deterministic clock seam for tests. */
  now?: number;
}

const TRIGGERED_RECENT_TOOL_LIMIT = 5;

/** Human-readable duration such as `450ms`, `12s`, `3m05s`, or `1h02m`. */
export function formatElapsed(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1000) return `${safeMs}ms`;
  const totalSeconds = Math.floor(safeMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return `${totalMinutes}m${seconds.toString().padStart(2, "0")}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h${minutes.toString().padStart(2, "0")}m`;
}

function taskLabel(task: Pick<TaskSnapshot, "taskId" | "name">): string {
  return task.name ? `${task.taskId} (${task.name})` : task.taskId;
}

function summarizeTask(task: TaskSnapshot, now: number): WaiterCliTaskSummary {
  const lastTool = task.recentTools.at(-1)?.toolName;
  return {
    taskId: task.taskId,
    ...(task.name ? { name: task.name } : {}),
    status: task.status,
    durationMs: taskDurationMs(task, now),
    ...(lastTool ? { lastTool } : {}),
    error: task.error ?? null,
  };
}

function summarizeResult(result: WaiterResult, now: number): string {
  if (result.status === "empty") {
    return "No matching Delegation Tasks found.";
  }
  if (result.status === "timeout") {
    const active = result.tasks.filter((task) => isActiveTaskStatus(task.status));
    if (active.length === 0) {
      return "Wait timed out.";
    }
    const noun = active.length === 1 ? "task" : "tasks";
    return `Wait timed out; ${active.length} ${noun} still active: ${active.map(taskLabel).join(", ")}.`;
  }
  return result.triggered
    .map(
      (task) =>
        `${taskLabel(task)} ${task.status} after ${formatElapsed(taskDurationMs(task, now))}.`,
    )
    .join("\n");
}

/**
 * Shape waiter output for the Orchestrator: full JSON with `verbose`, otherwise a
 * compact summary with capped tool history and no duplicated triggered tasks.
 */
export function formatWaiterCliResult(
  result: WaiterResult,
  options: WaiterCliFormatOptions = {},
): WaiterResult | WaiterCliResult {
  if (options.verbose) {
    return result;
  }

  const now = options.now ?? Date.now();
  const triggered = result.triggered.map((task) => ({
    ...task,
    durationMs: taskDurationMs(task, now),
    recentTools: task.recentTools.slice(-TRIGGERED_RECENT_TOOL_LIMIT),
  }));
  const triggeredIds = new Set(triggered.map((task) => task.taskId));

  return {
    status: result.status,
    summary: summarizeResult(result, now),
    triggered,
    tasks: result.tasks
      .filter((task) => !triggeredIds.has(task.taskId))
      .map((task) => summarizeTask(task, now)),
  };
}

/** One concise stderr progress line for an active task. */
export function formatWaiterProgress(
  task: TaskSnapshot,
  now: number = Date.now(),
): string {
  const label = task.name ? `[${task.taskId} · ${task.name}]` : `[${task.taskId}]`;
  const elapsed = formatElapsed(taskDurationMs(task, now));
  const lastTool = task.recentTools.at(-1)?.toolName;
  if (lastTool) {
    const toolCount = task.stats?.toolCalls ?? task.recentTools.length;
    return `${label} ${task.status} — ${lastTool} (${toolCount} tools, ${elapsed})`;
  }
  return `${label} ${task.status} (${elapsed})`;
}

async function main(): Promise<void> {
  const spec = parseWaitArgs(process.argv.slice(2));
  const observer = observeWakeup({
    stateDir: spec.stateDir,
    scriptUrl: import.meta.url,
  });

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(130));
  process.once("SIGTERM", () => controller.abort(143));

  const lastProgress = new Map<string, string>();
  const onProgress = (tasks: TaskSnapshot[]): void => {
    const now = Date.now();
    for (const task of tasks) {
      const line = formatWaiterProgress(task, now);
      if (lastProgress.get(task.taskId) === line) continue;
      lastProgress.set(task.taskId, line);
      process.stderr.write(`${line}\n`);
    }
  };

  try {
    const result = await observer.wait(spec, {
      signal: controller.signal,
      onProgress,
    });
    const output = formatWaiterCliResult(result, { verbose: spec.verbose });
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exit(0);
  } catch (err) {
    if (err instanceof WakeupAbortError) {
      const exitCode = typeof err.reason === "number" ? err.reason : 130;
      process.exit(exitCode);
    }
    throw err;
  }
}

/** True only when this module is the process entrypoint (bundle or direct `.ts` run). */
function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void main();
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StateStore,
  resolveStateDir,
  type TaskSnapshot,
  type TaskStatus,
} from "../core/state-store.ts";

const ATTENTION_OR_TERMINAL: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "aborted",
  "needs_input",
]);

export interface WaiterCliOptions {
  cwd?: string;
  taskIds: string[];
  all: boolean;
  timeoutSec?: number;
  stateDir?: string;
}

export interface WaiterResult {
  status: "settled" | "timeout" | "empty";
  triggered: TaskSnapshot[];
  tasks: TaskSnapshot[];
}

export function parseWaiterArgs(argv: string[]): WaiterCliOptions {
  const options: WaiterCliOptions = {
    taskIds: [],
    all: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && i + 1 < argv.length) {
      options.cwd = argv[++i];
    } else if ((arg === "--task" || arg === "--tasks") && i + 1 < argv.length) {
      const raw = argv[++i] ?? "";
      for (const id of raw.split(",")) {
        const trimmed = id.trim();
        if (trimmed) options.taskIds.push(trimmed);
      }
    } else if (arg === "--all") {
      options.all = true;
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.timeoutSec = parsed;
      }
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      options.stateDir = argv[++i];
    }
  }

  return options;
}

function inferWaiterStateDir(explicitStateDir?: string): string {
  if (explicitStateDir?.trim()) {
    return path.resolve(explicitStateDir.trim());
  }
  if (process.env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim()) {
    return resolveStateDir();
  }

  // When staged at `<stateDir>/bin/wait.mjs`, infer `<stateDir>` so sandboxed
  // `run_command` works even when `AGY_ORCHESTRATES_PI_STATE_DIR` is not forwarded.
  try {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    if (path.basename(scriptDir) === "bin") {
      const candidate = path.resolve(scriptDir, "..");
      if (fs.existsSync(path.join(candidate, "tasks"))) {
        return candidate;
      }
    }
  } catch {
    // Ignore and fall back to default resolveStateDir()
  }

  return resolveStateDir();
}

function loadMatchingTasks(store: StateStore, options: WaiterCliOptions): TaskSnapshot[] {
  if (options.taskIds.length > 0) {
    const seen = new Set<string>();
    const tasks: TaskSnapshot[] = [];
    for (const id of options.taskIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const task = store.readTask(id, { reconcile: false });
      if (task) tasks.push(task);
    }
    return tasks;
  }

  const cwdFilter = options.all ? undefined : (options.cwd ?? process.cwd());
  return store.listTasks(cwdFilter, { reconcile: false });
}

function printResult(result: WaiterResult): void {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function evaluateTasks(store: StateStore, options: WaiterCliOptions): WaiterResult | null {
  const tasks = loadMatchingTasks(store, options);
  if (tasks.length === 0) {
    return { status: "empty", triggered: [], tasks: [] };
  }

  const triggered = tasks.filter((t) => ATTENTION_OR_TERMINAL.has(t.status));
  if (triggered.length > 0) {
    return { status: "settled", triggered, tasks };
  }

  return null;
}

export function main(): void {
  const options = parseWaiterArgs(process.argv.slice(2));
  const stateDir = inferWaiterStateDir(options.stateDir);
  const store = new StateStore(stateDir);

  const initial = evaluateTasks(store, options);
  if (initial) {
    printResult(initial);
    process.exit(0);
  }

  let finished = false;
  let watcher: fs.FSWatcher | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore watcher close errors
      }
      watcher = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const finish = (result: WaiterResult, code = 0) => {
    if (finished) return;
    finished = true;
    cleanup();
    printResult(result);
    process.exit(code);
  };

  const check = () => {
    if (finished) return;
    const outcome = evaluateTasks(store, options);
    if (outcome) {
      finish(outcome);
    }
  };

  try {
    watcher = fs.watch(store.tasksDir, () => {
      check();
    });
    watcher.on("error", () => {
      // Fallback interval continues scanning even if fs.watch errors
    });
  } catch {
    // Fallback interval handles environments where fs.watch is unavailable
  }

  pollTimer = setInterval(check, 500);

  if (options.timeoutSec !== undefined) {
    timeoutTimer = setTimeout(() => {
      const tasks = loadMatchingTasks(store, options);
      finish({ status: "timeout", triggered: [], tasks });
    }, Math.max(1, Math.round(options.timeoutSec * 1000)));
  }

  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  // Re-check after arming watchers to close any race between initial read and fs.watch
  check();
}

main();

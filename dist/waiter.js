// src/entrypoints/waiter.ts
import fs2 from "node:fs";
import path3 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/core/state-store.ts
import fs from "node:fs";
import os from "node:os";
import path2 from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// src/core/paths.ts
import path from "node:path";
function isSameOrSubpath(candidatePath, rootPath) {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// src/core/state-store.ts
function matchesTaskCwd(snapshot, cwdFilter) {
  const normalizedFilter = path2.resolve(cwdFilter);
  const candidates = [snapshot.cwd, snapshot.workspaceCwd, snapshot.repoRoot];
  return candidates.some(
    (candidate) => typeof candidate === "string" && candidate.length > 0 && isSameOrSubpath(candidate, normalizedFilter)
  );
}
function resolveStateDir(overrideDir) {
  const configured = overrideDir?.trim() || process.env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim();
  if (configured) {
    return path2.resolve(configured);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path2.join(os.tmpdir(), `agy-orchestrates-pi-${uid}`);
}
function quoteShellArg(value) {
  const escaped = value.replace(/(["\\$`])/g, "\\$1");
  return `"${escaped}"`;
}
function locateWaiterBundle() {
  const here = path2.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path2.resolve(here, "waiter.js"),
    path2.resolve(here, "../dist/waiter.js"),
    path2.resolve(here, "../../dist/waiter.js")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Bundled waiter script not found (run npm run build). Checked: ${candidates.join(", ")}`
  );
}
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err.code;
    return code === "EPERM";
  }
}
var StateStore = class {
  stateDir;
  tasksDir;
  logsDir;
  worktreesDir;
  constructor(stateDir) {
    this.stateDir = resolveStateDir(stateDir);
    this.tasksDir = path2.join(this.stateDir, "tasks");
    this.logsDir = path2.join(this.stateDir, "logs");
    this.worktreesDir = path2.join(this.stateDir, "worktrees");
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 448 });
    fs.mkdirSync(this.logsDir, { recursive: true, mode: 448 });
  }
  /** Return the path where the sandbox-safe waiter CLI is staged. */
  waiterPath() {
    return path2.join(this.stateDir, "bin", "wait.mjs");
  }
  /** Stage the zero-dependency waiter bundle atomically into `<stateDir>/bin/wait.mjs`. */
  ensureWaiterStaged() {
    const sourceBuf = fs.readFileSync(locateWaiterBundle());
    const destPath = this.waiterPath();
    try {
      if (fs.existsSync(destPath) && fs.readFileSync(destPath).equals(sourceBuf)) {
        return destPath;
      }
    } catch {
    }
    this.writeAtomic(destPath, sourceBuf, 493);
    return destPath;
  }
  /** Build the ready-to-run `run_command` waiter invocation string. */
  buildWaitCommand(cwd, taskIds) {
    const waiter = this.ensureWaiterStaged();
    const parts = ["node", quoteShellArg(waiter), "--cwd", quoteShellArg(path2.resolve(cwd))];
    if (taskIds && taskIds.length > 0) {
      parts.push("--task", quoteShellArg(taskIds.join(",")));
    }
    return parts.join(" ");
  }
  /** Persist a task snapshot atomically via temp-file + rename. */
  writeTask(snapshot) {
    this.writeAtomic(this.taskFilePath(snapshot.taskId), JSON.stringify(snapshot, null, 2));
    return snapshot;
  }
  /** Persist buffered stderr diagnostics for stale-PID recovery. */
  writeStderr(taskId, stderr) {
    if (!stderr) return;
    this.writeAtomic(this.stderrFilePath(taskId), stderr);
  }
  /** Read persisted stderr diagnostics for a task, or empty string if absent. */
  readStderr(taskId) {
    const filePath = this.stderrFilePath(taskId);
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }
  /** Read a single task snapshot by ID, optionally reconciling dead worker PIDs to `failed`. */
  readTask(taskId, options) {
    const filePath = this.taskFilePath(taskId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const snapshot = JSON.parse(raw);
    const reconcile = options?.reconcile ?? true;
    return reconcile ? this.reconcileStalePid(snapshot) : snapshot;
  }
  /** List all persisted task snapshots, optionally filtered by workspace `cwd`. */
  listTasks(cwdFilter, options) {
    if (!fs.existsSync(this.tasksDir)) {
      return [];
    }
    const reconcile = options?.reconcile ?? true;
    const normalizedFilter = cwdFilter ? path2.resolve(cwdFilter) : null;
    const entries = fs.readdirSync(this.tasksDir);
    const tasks = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const filePath = path2.join(this.tasksDir, entry);
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        const snapshot = reconcile ? this.reconcileStalePid(parsed) : parsed;
        if (normalizedFilter && !matchesTaskCwd(snapshot, normalizedFilter)) {
          continue;
        }
        tasks.push(snapshot);
      } catch {
      }
    }
    tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return tasks;
  }
  reconcileStalePid(snapshot) {
    if ((snapshot.status === "running" || snapshot.status === "needs_input") && snapshot.pid !== null && !isPidAlive(snapshot.pid)) {
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const bufferedStderr = this.readStderr(snapshot.taskId).trim();
      const baseError = `Pi Worker process (PID ${snapshot.pid}) is no longer running`;
      const reconciled = {
        ...snapshot,
        status: "failed",
        pendingUiRequest: null,
        updatedAt: now,
        seq: snapshot.seq + 1,
        error: snapshot.error ?? (bufferedStderr ? `${baseError}: ${bufferedStderr}` : baseError)
      };
      return this.writeTask(reconciled);
    }
    return snapshot;
  }
  writeAtomic(finalPath, content, mode = 384) {
    fs.mkdirSync(path2.dirname(finalPath), { recursive: true, mode: 448 });
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpPath = `${finalPath}.${process.pid}.${suffix}.tmp`;
    fs.writeFileSync(tmpPath, content, {
      ...typeof content === "string" ? { encoding: "utf8" } : {},
      mode
    });
    fs.renameSync(tmpPath, finalPath);
  }
  taskFilePath(taskId) {
    return path2.join(this.tasksDir, `${taskId}.json`);
  }
  stderrFilePath(taskId) {
    return path2.join(this.logsDir, `${taskId}.stderr`);
  }
};

// src/entrypoints/waiter.ts
var ATTENTION_OR_TERMINAL = /* @__PURE__ */ new Set([
  "completed",
  "failed",
  "aborted",
  "needs_input"
]);
function parseWaiterArgs(argv) {
  const options = {
    taskIds: [],
    all: false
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
function inferWaiterStateDir(explicitStateDir) {
  if (explicitStateDir?.trim()) {
    return path3.resolve(explicitStateDir.trim());
  }
  if (process.env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim()) {
    return resolveStateDir();
  }
  try {
    const scriptDir = path3.dirname(fileURLToPath2(import.meta.url));
    if (path3.basename(scriptDir) === "bin") {
      const candidate = path3.resolve(scriptDir, "..");
      if (fs2.existsSync(path3.join(candidate, "tasks"))) {
        return candidate;
      }
    }
  } catch {
  }
  return resolveStateDir();
}
function loadMatchingTasks(store, options) {
  if (options.taskIds.length > 0) {
    const seen = /* @__PURE__ */ new Set();
    const tasks = [];
    for (const id of options.taskIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const task = store.readTask(id, { reconcile: false });
      if (task) tasks.push(task);
    }
    return tasks;
  }
  const cwdFilter = options.all ? void 0 : options.cwd ?? process.cwd();
  return store.listTasks(cwdFilter, { reconcile: false });
}
function printResult(result) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
}
function evaluateTasks(store, options) {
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
function main() {
  const options = parseWaiterArgs(process.argv.slice(2));
  const stateDir = inferWaiterStateDir(options.stateDir);
  const store = new StateStore(stateDir);
  const initial = evaluateTasks(store, options);
  if (initial) {
    printResult(initial);
    process.exit(0);
  }
  let finished = false;
  let watcher = null;
  let pollTimer = null;
  let timeoutTimer = null;
  const cleanup = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch {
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
  const finish = (result, code = 0) => {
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
    watcher = fs2.watch(store.tasksDir, () => {
      check();
    });
    watcher.on("error", () => {
    });
  } catch {
  }
  pollTimer = setInterval(check, 500);
  if (options.timeoutSec !== void 0) {
    timeoutTimer = setTimeout(() => {
      const tasks = loadMatchingTasks(store, options);
      finish({ status: "timeout", triggered: [], tasks });
    }, Math.max(1, Math.round(options.timeoutSec * 1e3)));
  }
  process.once("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });
  check();
}
main();
export {
  main,
  parseWaiterArgs
};

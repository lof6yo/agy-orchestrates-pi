// src/entrypoints/stop-hook.ts
import path3 from "node:path";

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

// src/entrypoints/hook-utils.ts
async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// src/entrypoints/stop-hook.ts
function collectWorkspaceRoots(input) {
  const roots = /* @__PURE__ */ new Set();
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) {
        roots.add(path3.resolve(p.trim()));
      }
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    roots.add(path3.resolve(input.cwd.trim()));
  }
  return Array.from(roots);
}
function formatTaskList(tasks) {
  return tasks.map((t) => t.name ? `${t.taskId} (${t.name})` : t.taskId).join(", ");
}
function buildContinueReason(store, primaryCwd, activeTasks) {
  const needsInput = activeTasks.filter((t) => t.status === "needs_input");
  const running = activeTasks.filter((t) => t.status === "running");
  const parts = [];
  if (needsInput.length > 0) {
    parts.push(
      `Pi Worker(s) awaiting input (${formatTaskList(needsInput)}): inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`
    );
  }
  if (running.length > 0) {
    const waitCommand = store.buildWaitCommand(
      primaryCwd,
      running.map((t) => t.taskId)
    );
    parts.push(
      `Active Pi Worker(s) still running (${formatTaskList(running)}) with no background waiter: run \`${waitCommand}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`
    );
  }
  return parts.join(" ");
}
function evaluateStopHook(input, store = new StateStore()) {
  if (input.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }
  if (input.continuationActive === true) {
    return {};
  }
  if (input.fullyIdle !== true) {
    return {};
  }
  const workspaceRoots = collectWorkspaceRoots(input);
  if (workspaceRoots.length === 0) {
    return {};
  }
  const activeTasks = store.listTasks(void 0, { reconcile: false }).filter((task) => {
    if (task.status !== "running" && task.status !== "needs_input") {
      return false;
    }
    return workspaceRoots.some((root) => matchesTaskCwd(task, root));
  });
  if (activeTasks.length === 0) {
    return {};
  }
  const primaryCwd = workspaceRoots[0] ?? activeTasks[0].cwd;
  return {
    decision: "continue",
    reason: buildContinueReason(store, primaryCwd, activeTasks)
  };
}
async function main() {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  const decision = evaluateStopHook(parsed);
  process.stdout.write(`${JSON.stringify(decision)}
`);
}
main().catch(() => {
  process.stdout.write("{}\n");
});
export {
  evaluateStopHook
};

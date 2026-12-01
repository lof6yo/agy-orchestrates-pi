// src/core/wakeup.ts
import fs from "node:fs";
import os from "node:os";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/core/paths.ts
import path from "node:path";
function isSameOrSubpath(candidatePath, rootPath) {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// src/core/task-lifecycle.ts
function isActiveTaskStatus(status) {
  return status === "running" || status === "needs_input";
}
function isSettledTaskStatus(status) {
  return !isActiveTaskStatus(status);
}

// src/core/wakeup.ts
var WakeupAbortError = class extends Error {
  reason;
  constructor(reason) {
    super("Wakeup wait aborted");
    this.name = "WakeupAbortError";
    this.reason = reason;
  }
};
function isAttentionOrTerminalStatus(status) {
  return status === "needs_input" || isSettledTaskStatus(status);
}
function matchesTaskCwd(snapshot, cwdFilter) {
  const normalizedFilter = path2.resolve(cwdFilter);
  const candidates = [snapshot.cwd, snapshot.workspaceCwd, snapshot.repoRoot];
  return candidates.some(
    (candidate) => typeof candidate === "string" && candidate.length > 0 && isSameOrSubpath(candidate, normalizedFilter)
  );
}
function resolveWakeupStateDir(options) {
  const explicit = options?.stateDir?.trim();
  if (explicit) {
    return path2.resolve(explicit);
  }
  const env = options?.env ?? process.env;
  const fromEnv = env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim();
  if (fromEnv) {
    return path2.resolve(fromEnv);
  }
  if (options?.scriptUrl) {
    try {
      const scriptDir = path2.dirname(fileURLToPath(options.scriptUrl));
      if (path2.basename(scriptDir) === "bin") {
        const candidate = path2.resolve(scriptDir, "..");
        if (fs.existsSync(path2.join(candidate, "tasks"))) {
          return candidate;
        }
      }
    } catch {
    }
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path2.join(os.tmpdir(), `agy-orchestrates-pi-${uid}`);
}
function quoteShellArg(value) {
  const escaped = value.replace(/(["\\$`])/g, "\\$1");
  return `"${escaped}"`;
}
function parseWaitArgs(argv) {
  const spec = {
    taskIds: [],
    all: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && i + 1 < argv.length) {
      spec.cwd = argv[++i];
    } else if ((arg === "--task" || arg === "--tasks") && i + 1 < argv.length) {
      const raw = argv[++i] ?? "";
      for (const id of raw.split(",")) {
        const trimmed = id.trim();
        if (trimmed) spec.taskIds.push(trimmed);
      }
    } else if (arg === "--all") {
      spec.all = true;
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) {
        spec.timeoutSec = parsed;
      }
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      spec.stateDir = argv[++i];
    }
  }
  return spec;
}
function formatWaitCommand(waiterPath, cwd, taskIds) {
  const parts = ["node", quoteShellArg(waiterPath), "--cwd", quoteShellArg(path2.resolve(cwd))];
  if (taskIds && taskIds.length > 0) {
    parts.push("--task", quoteShellArg(taskIds.join(",")));
  }
  return parts.join(" ");
}
function collectWorkspaceRoots(input) {
  const roots = /* @__PURE__ */ new Set();
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) {
        roots.add(path2.resolve(p.trim()));
      }
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    roots.add(path2.resolve(input.cwd.trim()));
  }
  return Array.from(roots);
}
function formatTaskList(tasks) {
  return tasks.map((t) => t.name ? `${t.taskId} (${t.name})` : t.taskId).join(", ");
}
function createObserverForDir(stateDir) {
  const tasksDir = path2.join(stateDir, "tasks");
  const logsDir = path2.join(stateDir, "logs");
  const waiterPath = path2.join(stateDir, "bin", "wait.mjs");
  const taskFilePath = (taskId) => path2.join(tasksDir, `${taskId}.json`);
  const stderrFilePath = (taskId) => path2.join(logsDir, `${taskId}.stderr`);
  const readTask = (taskId) => {
    const filePath = taskFilePath(taskId);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  const listTasks = (cwdFilter) => {
    if (!fs.existsSync(tasksDir)) {
      return [];
    }
    const normalizedFilter = cwdFilter ? path2.resolve(cwdFilter) : null;
    let entries;
    try {
      entries = fs.readdirSync(tasksDir);
    } catch {
      return [];
    }
    const tasks = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const raw = fs.readFileSync(path2.join(tasksDir, entry), "utf8");
        const snapshot = JSON.parse(raw);
        if (normalizedFilter && !matchesTaskCwd(snapshot, normalizedFilter)) {
          continue;
        }
        tasks.push(snapshot);
      } catch {
      }
    }
    tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return tasks;
  };
  const readStderr = (taskId) => {
    try {
      return fs.readFileSync(stderrFilePath(taskId), "utf8");
    } catch {
      return "";
    }
  };
  const buildWaitCommand = (cwd, taskIds) => formatWaitCommand(waiterPath, cwd, taskIds);
  const loadMatchingTasks = (spec) => {
    if (spec.taskIds.length > 0) {
      const seen = /* @__PURE__ */ new Set();
      const tasks = [];
      for (const id of spec.taskIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const task = readTask(id);
        if (task) tasks.push(task);
      }
      return tasks;
    }
    const cwdFilter = spec.all ? void 0 : spec.cwd ?? process.cwd();
    return listTasks(cwdFilter);
  };
  const evaluateWait = (spec) => {
    const tasks = loadMatchingTasks(spec);
    if (tasks.length === 0) {
      return { status: "empty", triggered: [], tasks: [] };
    }
    const triggered = tasks.filter((t) => isAttentionOrTerminalStatus(t.status));
    if (triggered.length > 0) {
      return { status: "settled", triggered, tasks };
    }
    return null;
  };
  const wait = (spec, options) => {
    if (options?.signal?.aborted) {
      return Promise.reject(new WakeupAbortError(options.signal.reason));
    }
    const initial = evaluateWait(spec);
    if (initial) {
      return Promise.resolve(initial);
    }
    return new Promise((resolve, reject) => {
      let finished = false;
      let watcher = null;
      let pollTimer = null;
      let timeoutTimer = null;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(new WakeupAbortError(options?.signal?.reason));
      };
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
        options?.signal?.removeEventListener("abort", onAbort);
      };
      const finish = (result) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(result);
      };
      const check = () => {
        if (finished) return;
        const outcome = evaluateWait(spec);
        if (outcome) {
          finish(outcome);
        }
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        watcher = fs.watch(tasksDir, check);
        watcher.on("error", () => {
        });
      } catch {
      }
      const intervalMs = Math.max(10, options?.scanIntervalMs ?? 500);
      pollTimer = setInterval(check, intervalMs);
      if (spec.timeoutSec !== void 0) {
        timeoutTimer = setTimeout(() => {
          finish({ status: "timeout", triggered: [], tasks: loadMatchingTasks(spec) });
        }, Math.max(1, Math.round(spec.timeoutSec * 1e3)));
      }
      check();
    });
  };
  const evaluateStopHook = (input) => {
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
    const activeTasks = listTasks().filter((task) => {
      if (!isActiveTaskStatus(task.status)) {
        return false;
      }
      return workspaceRoots.some((root) => matchesTaskCwd(task, root));
    });
    if (activeTasks.length === 0) {
      return {};
    }
    const primaryCwd = workspaceRoots[0] ?? activeTasks[0].cwd;
    const needsInput = activeTasks.filter((t) => t.status === "needs_input");
    const running = activeTasks.filter((t) => t.status === "running");
    const parts = [];
    if (needsInput.length > 0) {
      parts.push(
        `Pi Worker(s) awaiting input (${formatTaskList(needsInput)}): inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`
      );
    }
    if (running.length > 0) {
      const waitCmd = buildWaitCommand(
        primaryCwd,
        running.map((t) => t.taskId)
      );
      parts.push(
        `Active Pi Worker(s) still running (${formatTaskList(running)}) with no background waiter: run \`${waitCmd}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`
      );
    }
    return {
      decision: "continue",
      reason: parts.join(" ")
    };
  };
  return {
    stateDir,
    tasksDir,
    waiterPath,
    readTask,
    listTasks,
    readStderr,
    buildWaitCommand,
    evaluateWait,
    wait,
    evaluateStopHook
  };
}
function observeWakeup(options) {
  return createObserverForDir(resolveWakeupStateDir(options));
}

// src/entrypoints/waiter.ts
async function main() {
  const spec = parseWaitArgs(process.argv.slice(2));
  const observer = observeWakeup({
    stateDir: spec.stateDir,
    scriptUrl: import.meta.url
  });
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(130));
  process.once("SIGTERM", () => controller.abort(143));
  try {
    const result = await observer.wait(spec, { signal: controller.signal });
    process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
    process.exit(0);
  } catch (err) {
    if (err instanceof WakeupAbortError) {
      const exitCode = typeof err.reason === "number" ? err.reason : 130;
      process.exit(exitCode);
    }
    throw err;
  }
}
void main();

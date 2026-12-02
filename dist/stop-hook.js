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
function normalizeConversationId(value) {
  if (typeof value !== "string") return void 0;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : void 0;
}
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
var TRANSCRIPT_FULL_FILENAME = "transcript_full.jsonl";
var IGNORED_TRANSCRIPT_ENTRY_TYPES = /* @__PURE__ */ new Set(["USER_INPUT", "PLANNER_RESPONSE"]);
var TRANSCRIPT_METADATA_LINE = /^(?:Created At:|Completed At:)/;
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function shouldInspectTranscriptLine(line) {
  return line.includes("waitCommand") || line.includes("truncated_fields");
}
function joinTranscriptTextBlocks(blocks) {
  return blocks.map(
    (block) => isPlainObject(block) && typeof block.text === "string" ? block.text : ""
  ).filter((text) => text.length > 0).join("\n");
}
function transcriptEntryText(entry) {
  if (typeof entry.content === "string") return entry.content;
  if (Array.isArray(entry.content)) return joinTranscriptTextBlocks(entry.content);
  if (typeof entry.output === "string") return entry.output;
  if (typeof entry.result === "string") return entry.result;
  return null;
}
function stripTranscriptResultMetadata(text) {
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    if (line.length === 0 || TRANSCRIPT_METADATA_LINE.test(line)) {
      index += 1;
      continue;
    }
    break;
  }
  return lines.slice(index).join("\n").trim();
}
function taskIdFromTranscriptEntry(entry) {
  const text = transcriptEntryText(entry);
  if (text === null) return null;
  const payload = stripTranscriptResultMetadata(text);
  if (!payload.startsWith("{") || !payload.endsWith("}")) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const { taskId, waitCommand } = parsed;
  if (typeof taskId !== "string" || taskId.length === 0 || typeof waitCommand !== "string" || !waitCommand.includes("--task") || !waitCommand.includes(taskId)) {
    return null;
  }
  return taskId;
}
function parseTranscriptLine(line) {
  try {
    const parsed = JSON.parse(line);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function isIgnoredTranscriptEntry(entry) {
  return typeof entry.type === "string" && IGNORED_TRANSCRIPT_ENTRY_TYPES.has(entry.type);
}
function readTranscriptLines(transcriptPath) {
  try {
    return fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
}
function readConversationOwnedTaskIds(transcriptPath) {
  const ownedTaskIds = /* @__PURE__ */ new Set();
  const targetPath = transcriptPath?.trim();
  if (!targetPath) {
    return ownedTaskIds;
  }
  const lines = readTranscriptLines(targetPath);
  if (lines === null) {
    return ownedTaskIds;
  }
  const truncatedStepIndexes = /* @__PURE__ */ new Set();
  for (const line of lines) {
    if (!line || !shouldInspectTranscriptLine(line)) continue;
    const entry = parseTranscriptLine(line);
    if (entry === null || isIgnoredTranscriptEntry(entry)) continue;
    if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content")) {
      if (typeof entry.step_index === "number") {
        truncatedStepIndexes.add(entry.step_index);
      }
      continue;
    }
    const taskId = taskIdFromTranscriptEntry(entry);
    if (taskId !== null) {
      ownedTaskIds.add(taskId);
    }
  }
  if (truncatedStepIndexes.size === 0) {
    return ownedTaskIds;
  }
  const fullTranscriptPath = path2.join(
    path2.dirname(targetPath),
    TRANSCRIPT_FULL_FILENAME
  );
  if (!fs.existsSync(fullTranscriptPath)) {
    return ownedTaskIds;
  }
  const fullLines = readTranscriptLines(fullTranscriptPath);
  if (fullLines === null) {
    return ownedTaskIds;
  }
  for (const line of fullLines) {
    if (!line || !line.includes("waitCommand")) continue;
    const entry = parseTranscriptLine(line);
    if (entry === null || typeof entry.step_index !== "number" || !truncatedStepIndexes.has(entry.step_index) || isIgnoredTranscriptEntry(entry)) {
      continue;
    }
    const taskId = taskIdFromTranscriptEntry(entry);
    if (taskId !== null) {
      ownedTaskIds.add(taskId);
    }
  }
  return ownedTaskIds;
}
function formatTaskList(tasks) {
  return tasks.map((t) => t.name ? `${t.taskId} (${t.name})` : t.taskId).join(", ");
}
function taskWatchSignature(tasks) {
  return tasks.map((task) => `${task.taskId}\0${task.status}\0${task.seq}`).sort().join("");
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
      let lastProgressSignature = null;
      const emitProgress = () => {
        const onProgress = options?.onProgress;
        if (!onProgress || finished) return;
        const tasks = loadMatchingTasks(spec);
        const signature = taskWatchSignature(tasks);
        if (signature === lastProgressSignature) return;
        lastProgressSignature = signature;
        onProgress(tasks);
      };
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
          return;
        }
        emitProgress();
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
    const candidateTasks = listTasks().filter((task) => {
      if (!isActiveTaskStatus(task.status)) {
        return false;
      }
      return workspaceRoots.some((root) => matchesTaskCwd(task, root));
    });
    if (candidateTasks.length === 0) {
      return {};
    }
    const inputConversationId = normalizeConversationId(input.conversationId);
    let ownedFromTranscript = /* @__PURE__ */ new Set();
    if (inputConversationId && candidateTasks.some((task) => !task.conversationId)) {
      ownedFromTranscript = readConversationOwnedTaskIds(input.transcriptPath);
    }
    const activeTasks = inputConversationId ? candidateTasks.filter(
      (task) => task.conversationId ? task.conversationId === inputConversationId : ownedFromTranscript.has(task.taskId)
    ) : candidateTasks.filter((task) => !task.conversationId);
    if (activeTasks.length === 0) {
      return {};
    }
    const primaryCwd = workspaceRoots[0] ?? activeTasks[0].cwd;
    const needsInput = activeTasks.filter((t) => t.status === "needs_input");
    const running = activeTasks.filter((t) => t.status === "running");
    if (needsInput.length > 0 && running.length > 0 || activeTasks.length > 1) {
      const bullets = activeTasks.map((task) => {
        const label = formatTaskList([task]);
        if (task.status === "needs_input") {
          return `\u2022 ${label} needs_input: inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`;
        }
        const waitCmd = buildWaitCommand(primaryCwd, [task.taskId]);
        return `\u2022 ${label} running: run \`${waitCmd}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`;
      });
      return {
        decision: "continue",
        reason: `Active Pi Worker(s):
${bullets.join("\n")}`
      };
    }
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

// src/entrypoints/hook-utils.ts
async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// src/entrypoints/stop-hook.ts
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
  const decision = observeWakeup().evaluateStopHook(parsed);
  process.stdout.write(`${JSON.stringify(decision)}
`);
}
main().catch(() => {
  process.stdout.write("{}\n");
});

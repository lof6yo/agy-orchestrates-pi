import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSameOrSubpath } from "./paths.ts";
import {
  isActiveTaskStatus,
  isSettledTaskStatus,
  normalizeConversationId,
  type TaskSnapshot,
  type TaskStatus,
} from "./task-lifecycle.ts";

export interface WaitSpec {
  cwd?: string;
  taskIds: string[];
  all: boolean;
  timeoutSec?: number;
  stateDir?: string;
  verbose?: boolean;
  /** Suppress stderr progress lines entirely; only stdout JSON is emitted. */
  quiet?: boolean;
  /** Idle progress heartbeat interval in seconds; `0` disables periodic heartbeats. */
  heartbeatSec?: number;
}

export interface WaiterResult {
  status: "settled" | "timeout" | "empty";
  triggered: TaskSnapshot[];
  tasks: TaskSnapshot[];
}

export interface WaitOptions {
  signal?: AbortSignal;
  scanIntervalMs?: number;
  /** Called with the watched task snapshots on the initial check and on changes. */
  onProgress?: (tasks: TaskSnapshot[]) => void;
}

export class WakeupAbortError extends Error {
  readonly reason: unknown;

  constructor(reason?: unknown) {
    super("Wakeup wait aborted");
    this.name = "WakeupAbortError";
    this.reason = reason;
  }
}

export interface StopHookInput {
  conversationId?: string;
  transcriptPath?: string;
  workspacePaths?: string[];
  cwd?: string;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export type StopHookOutput =
  | Record<string, never>
  | {
      decision: "continue";
      reason: string;
    };

export interface WakeupObserverOptions {
  stateDir?: string;
  /** Used by staged `bin/wait.mjs` to infer `<stateDir>` from sibling `../tasks`. */
  scriptUrl?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface WakeupWriterOptions {
  stateDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional deterministic PID liveness hook for tests; defaults to `isPidAlive`. */
  probePidAlive?: (pid: number) => boolean;
}

/**
 * Strictly read-only interface to Wakeup state.
 * Never creates directories, writes files, stages `wait.mjs`, or reconciles PIDs.
 */
export interface WakeupObserver {
  readonly stateDir: string;
  readonly tasksDir: string;
  readonly waiterPath: string;

  readTask(taskId: string): TaskSnapshot | null;
  listTasks(cwdFilter?: string): TaskSnapshot[];
  readStderr(taskId: string): string;
  buildWaitCommand(cwd: string, taskIds?: readonly string[]): string;
  evaluateWait(spec: WaitSpec): WaiterResult | null;
  wait(spec: WaitSpec, options?: WaitOptions): Promise<WaiterResult>;
  evaluateStopHook(input: StopHookInput): StopHookOutput;
}

/**
 * Read-write Wakeup interface used by the MCP server to persist snapshots,
 * stage `bin/wait.mjs`, and explicitly reconcile unowned stale PIDs.
 */
export interface WakeupWriter extends WakeupObserver {
  readonly logsDir: string;
  readonly worktreesDir: string;

  stageWaiter(): string;
  writeTask(snapshot: TaskSnapshot): TaskSnapshot;
  writeStderr(taskId: string, stderr: string): void;
  reconcileUnownedTask(
    taskId: string,
    ownedTaskIds: ReadonlySet<string>,
  ): TaskSnapshot | null;
  reconcileUnownedTasks(
    ownedTaskIds: ReadonlySet<string>,
    cwdFilter?: string,
  ): TaskSnapshot[];
}

/** Return true when a Delegation Task status should wake the Orchestrator. */
export function isAttentionOrTerminalStatus(status: TaskStatus): boolean {
  return status === "needs_input" || isSettledTaskStatus(status);
}

/** Return true when `snapshot` belongs to `cwdFilter` (matching worker cwd, workspaceCwd, or repoRoot, including subdirectories). */
export function matchesTaskCwd(snapshot: TaskSnapshot, cwdFilter: string): boolean {
  const normalizedFilter = path.resolve(cwdFilter);
  const candidates = [snapshot.cwd, snapshot.workspaceCwd, snapshot.repoRoot];
  return candidates.some(
    (candidate) =>
      typeof candidate === "string" &&
      candidate.length > 0 &&
      isSameOrSubpath(candidate, normalizedFilter),
  );
}

/** Resolve `<stateDir>` cleanly without touching the filesystem. */
export function resolveWakeupStateDir(options?: WakeupObserverOptions): string {
  const explicit = options?.stateDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const env = options?.env ?? process.env;
  const fromEnv = env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }

  // When staged at `<stateDir>/bin/wait.mjs`, infer `<stateDir>` so sandboxed
  // `run_command` works even when `AGY_ORCHESTRATES_PI_STATE_DIR` is not forwarded.
  if (options?.scriptUrl) {
    try {
      const scriptDir = path.dirname(fileURLToPath(options.scriptUrl));
      if (path.basename(scriptDir) === "bin") {
        const candidate = path.resolve(scriptDir, "..");
        if (fs.existsSync(path.join(candidate, "tasks"))) {
          return candidate;
        }
      }
    } catch {
      // Ignore invalid URL and fall back to default directory
    }
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `agy-orchestrates-pi-${uid}`);
}

/** Quote an argument safely for POSIX double-quoted shell invocation. */
export function quoteShellArg(value: string): string {
  const escaped = value.replace(/(["\\$`])/g, "\\$1");
  return `"${escaped}"`;
}

/** Parse CLI arguments for the sandbox-safe waiter entrypoint. */
export function parseWaitArgs(argv: readonly string[]): WaitSpec {
  const spec: WaitSpec = {
    taskIds: [],
    all: false,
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
    } else if (arg === "--quiet") {
      spec.quiet = true;
    } else if (arg === "--heartbeat" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        spec.heartbeatSec = parsed;
      }
    } else if (arg === "--verbose") {
      spec.verbose = true;
    }
  }

  return spec;
}

/** Format a ready-to-run `run_command` waiter invocation string without filesystem writes. */
export function formatWaitCommand(
  waiterPath: string,
  cwd: string,
  taskIds?: readonly string[],
): string {
  const parts = ["node", quoteShellArg(waiterPath), "--cwd", quoteShellArg(path.resolve(cwd))];
  if (taskIds && taskIds.length > 0) {
    parts.push("--task", quoteShellArg(taskIds.join(",")));
  }
  return parts.join(" ");
}

/** Check whether a process ID currently exists in the OS process table. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function locateWaiterBundle(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "waiter.js"),
    path.resolve(here, "../dist/waiter.js"),
    path.resolve(here, "../../dist/waiter.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Bundled waiter script not found (run npm run build). Checked: ${candidates.join(", ")}`,
  );
}

function writeAtomic(
  finalPath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  fs.mkdirSync(path.dirname(finalPath), { recursive: true, mode: 0o700 });
  const suffix = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${finalPath}.${process.pid}.${suffix}.tmp`;
  fs.writeFileSync(tmpPath, content, {
    ...(typeof content === "string" ? { encoding: "utf8" as const } : {}),
    mode,
  });
  fs.renameSync(tmpPath, finalPath);
}

function collectWorkspaceRoots(input: StopHookInput): string[] {
  const roots = new Set<string>();
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) {
        roots.add(path.resolve(p.trim()));
      }
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    roots.add(path.resolve(input.cwd.trim()));
  }
  return Array.from(roots);
}

const TRANSCRIPT_FULL_FILENAME = "transcript_full.jsonl";
const IGNORED_TRANSCRIPT_ENTRY_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE"]);
const TRANSCRIPT_METADATA_LINE = /^(?:Created At:|Completed At:)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fast pre-filter so unrelated transcript lines are never JSON-parsed. */
function shouldInspectTranscriptLine(line: string): boolean {
  return line.includes("waitCommand") || line.includes("truncated_fields");
}

/** Join string text blocks from an array-style tool output payload. */
function joinTranscriptTextBlocks(blocks: readonly unknown[]): string {
  return blocks
    .map((block) =>
      isPlainObject(block) && typeof block.text === "string" ? block.text : "",
    )
    .filter((text) => text.length > 0)
    .join("\n");
}

/** Return the text payload for a tool-output transcript entry, if any. */
function transcriptEntryText(entry: Record<string, unknown>): string | null {
  if (typeof entry.content === "string") return entry.content;
  if (Array.isArray(entry.content)) return joinTranscriptTextBlocks(entry.content);
  if (typeof entry.output === "string") return entry.output;
  if (typeof entry.result === "string") return entry.result;
  return null;
}

/** Strip leading `Created At:` / `Completed At:` metadata lines and blank lines. */
function stripTranscriptResultMetadata(text: string): string {
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (line.length === 0 || TRANSCRIPT_METADATA_LINE.test(line)) {
      index += 1;
      continue;
    }
    break;
  }
  return lines.slice(index).join("\n").trim();
}

/**
 * Extract the task ID claimed by a `pi_dispatch` / `pi_send` / `pi_respond`
 * tool result, returning null for unrelated outputs (status, file reads, snapshots).
 */
function taskIdFromTranscriptEntry(entry: Record<string, unknown>): string | null {
  const text = transcriptEntryText(entry);
  if (text === null) return null;

  const payload = stripTranscriptResultMetadata(text);
  if (!payload.startsWith("{") || !payload.endsWith("}")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const { taskId, waitCommand } = parsed;
  if (
    typeof taskId !== "string" ||
    taskId.length === 0 ||
    typeof waitCommand !== "string" ||
    !waitCommand.includes("--task") ||
    !waitCommand.includes(taskId)
  ) {
    return null;
  }
  return taskId;
}

/** Parse one JSONL transcript line, ignoring malformed or non-object entries. */
function parseTranscriptLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isIgnoredTranscriptEntry(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.type === "string" &&
    IGNORED_TRANSCRIPT_ENTRY_TYPES.has(entry.type)
  );
}

function readTranscriptLines(transcriptPath: string): string[] | null {
  try {
    return fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
}

/**
 * Read-only scan of an Antigravity conversation transcript for task IDs that the
 * conversation claimed through `pi_dispatch`, `pi_send`, or `pi_respond` results.
 * Fails closed to an empty set for missing, blank, unreadable, or malformed transcripts.
 */
export function readConversationOwnedTaskIds(transcriptPath?: string): Set<string> {
  const ownedTaskIds = new Set<string>();
  const targetPath = transcriptPath?.trim();
  if (!targetPath) {
    return ownedTaskIds;
  }

  const lines = readTranscriptLines(targetPath);
  if (lines === null) {
    return ownedTaskIds;
  }

  const truncatedStepIndexes = new Set<number>();

  for (const line of lines) {
    if (!line || !shouldInspectTranscriptLine(line)) continue;
    const entry = parseTranscriptLine(line);
    if (entry === null || isIgnoredTranscriptEntry(entry)) continue;

    if (
      Array.isArray(entry.truncated_fields) &&
      entry.truncated_fields.includes("content")
    ) {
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

  const fullTranscriptPath = path.join(
    path.dirname(targetPath),
    TRANSCRIPT_FULL_FILENAME,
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
    if (
      entry === null ||
      typeof entry.step_index !== "number" ||
      !truncatedStepIndexes.has(entry.step_index) ||
      isIgnoredTranscriptEntry(entry)
    ) {
      continue;
    }
    const taskId = taskIdFromTranscriptEntry(entry);
    if (taskId !== null) {
      ownedTaskIds.add(taskId);
    }
  }

  return ownedTaskIds;
}

function formatTaskList(tasks: readonly TaskSnapshot[]): string {
  return tasks.map((t) => (t.name ? `${t.taskId} (${t.name})` : t.taskId)).join(", ");
}

/** Stable identity of the watched task state used to suppress duplicate progress. */
function taskWatchSignature(tasks: readonly TaskSnapshot[]): string {
  return tasks
    .map((task) => `${task.taskId}\u0000${task.status}\u0000${task.seq}`)
    .sort()
    .join("\u0001");
}

function createObserverForDir(stateDir: string): WakeupObserver {
  const tasksDir = path.join(stateDir, "tasks");
  const logsDir = path.join(stateDir, "logs");
  const waiterPath = path.join(stateDir, "bin", "wait.mjs");

  const taskFilePath = (taskId: string) => path.join(tasksDir, `${taskId}.json`);
  const stderrFilePath = (taskId: string) => path.join(logsDir, `${taskId}.stderr`);

  const readTask = (taskId: string): TaskSnapshot | null => {
    const filePath = taskFilePath(taskId);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw) as TaskSnapshot;
    } catch {
      return null;
    }
  };

  const listTasks = (cwdFilter?: string): TaskSnapshot[] => {
    if (!fs.existsSync(tasksDir)) {
      return [];
    }
    const normalizedFilter = cwdFilter ? path.resolve(cwdFilter) : null;
    let entries: string[];
    try {
      entries = fs.readdirSync(tasksDir);
    } catch {
      return [];
    }

    const tasks: TaskSnapshot[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const raw = fs.readFileSync(path.join(tasksDir, entry), "utf8");
        const snapshot = JSON.parse(raw) as TaskSnapshot;
        if (normalizedFilter && !matchesTaskCwd(snapshot, normalizedFilter)) {
          continue;
        }
        tasks.push(snapshot);
      } catch {
        // Ignore unreadable, malformed, or partially removed files
      }
    }

    tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return tasks;
  };

  const readStderr = (taskId: string): string => {
    try {
      return fs.readFileSync(stderrFilePath(taskId), "utf8");
    } catch {
      return "";
    }
  };

  const buildWaitCommand = (cwd: string, taskIds?: readonly string[]): string =>
    formatWaitCommand(waiterPath, cwd, taskIds);

  const loadMatchingTasks = (spec: WaitSpec): TaskSnapshot[] => {
    if (spec.taskIds.length > 0) {
      const seen = new Set<string>();
      const tasks: TaskSnapshot[] = [];
      for (const id of spec.taskIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const task = readTask(id);
        if (task) tasks.push(task);
      }
      return tasks;
    }
    const cwdFilter = spec.all ? undefined : (spec.cwd ?? process.cwd());
    return listTasks(cwdFilter);
  };

  const evaluateWait = (spec: WaitSpec): WaiterResult | null => {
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

  const wait = (spec: WaitSpec, options?: WaitOptions): Promise<WaiterResult> => {
    if (options?.signal?.aborted) {
      return Promise.reject(new WakeupAbortError(options.signal.reason));
    }

    const initial = evaluateWait(spec);
    if (initial) {
      return Promise.resolve(initial);
    }

    return new Promise<WaiterResult>((resolve, reject) => {
      let finished = false;
      let watcher: fs.FSWatcher | null = null;
      let pollTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let lastProgressSignature: string | null = null;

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
        options?.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (result: WaiterResult) => {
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
          // Fallback interval continues scanning if fs.watch fails
        });
      } catch {
        // Fallback interval handles environments where fs.watch is unavailable
      }

      const intervalMs = Math.max(10, options?.scanIntervalMs ?? 500);
      pollTimer = setInterval(check, intervalMs);

      if (spec.timeoutSec !== undefined) {
        timeoutTimer = setTimeout(() => {
          finish({ status: "timeout", triggered: [], tasks: loadMatchingTasks(spec) });
        }, Math.max(1, Math.round(spec.timeoutSec * 1000)));
      }

      // Close any race between initial check and arming fs.watch.
      check();
    });
  };

  const evaluateStopHook = (input: StopHookInput): StopHookOutput => {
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
    let ownedFromTranscript: ReadonlySet<string> = new Set<string>();
    if (
      inputConversationId &&
      candidateTasks.some((task) => !task.conversationId)
    ) {
      ownedFromTranscript = readConversationOwnedTaskIds(input.transcriptPath);
    }

    const activeTasks = inputConversationId
      ? candidateTasks.filter((task) =>
          task.conversationId
            ? task.conversationId === inputConversationId
            : ownedFromTranscript.has(task.taskId),
        )
      : candidateTasks.filter((task) => !task.conversationId);

    if (activeTasks.length === 0) {
      return {};
    }

    const primaryCwd = workspaceRoots[0] ?? activeTasks[0]!.cwd;
    const needsInput = activeTasks.filter((t) => t.status === "needs_input");
    const running = activeTasks.filter((t) => t.status === "running");

    // Multiple/mixed active tasks read best as one bullet per task, with each
    // running task carrying its own targeted waiter command.
    if ((needsInput.length > 0 && running.length > 0) || activeTasks.length > 1) {
      const bullets = activeTasks.map((task) => {
        const label = formatTaskList([task]);
        if (task.status === "needs_input") {
          return `• ${label} needs_input: inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`;
        }
        const waitCmd = buildWaitCommand(primaryCwd, [task.taskId]);
        return `• ${label} running: run \`${waitCmd}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`;
      });
      return {
        decision: "continue",
        reason: `Active Pi Worker(s):\n${bullets.join("\n")}`,
      };
    }

    const parts: string[] = [];

    if (needsInput.length > 0) {
      parts.push(
        `Pi Worker(s) awaiting input (${formatTaskList(needsInput)}): inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`,
      );
    }

    if (running.length > 0) {
      const waitCmd = buildWaitCommand(
        primaryCwd,
        running.map((t) => t.taskId),
      );
      parts.push(
        `Active Pi Worker(s) still running (${formatTaskList(running)}) with no background waiter: run \`${waitCmd}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`,
      );
    }

    return {
      decision: "continue",
      reason: parts.join(" "),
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
    evaluateStopHook,
  };
}

/** Open a strictly read-only Wakeup observer (`waiter`, `Stop` hook, tests). */
export function observeWakeup(options?: WakeupObserverOptions): WakeupObserver {
  return createObserverForDir(resolveWakeupStateDir(options));
}

/** Open a read-write Wakeup writer (MCP server) owning staging, persistence, and unowned PID reconciliation. */
export function openWakeupWriter(options?: WakeupWriterOptions): WakeupWriter {
  const stateDir = resolveWakeupStateDir({
    stateDir: options?.stateDir,
    env: options?.env,
  });
  const observer = createObserverForDir(stateDir);
  const logsDir = path.join(stateDir, "logs");
  const worktreesDir = path.join(stateDir, "worktrees");
  const probePid = options?.probePidAlive ?? isPidAlive;

  fs.mkdirSync(observer.tasksDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  const taskFilePath = (taskId: string) => path.join(observer.tasksDir, `${taskId}.json`);
  const stderrFilePath = (taskId: string) => path.join(logsDir, `${taskId}.stderr`);

  const stageWaiter = (): string => {
    const sourceBuf = fs.readFileSync(locateWaiterBundle());
    const destPath = observer.waiterPath;
    try {
      if (fs.existsSync(destPath) && fs.readFileSync(destPath).equals(sourceBuf)) {
        return destPath;
      }
    } catch {
      // Rewrite if existing file cannot be read
    }
    writeAtomic(destPath, sourceBuf, 0o755);
    return destPath;
  };

  const buildWaitCommand = (cwd: string, taskIds?: readonly string[]): string => {
    const waiter = stageWaiter();
    return formatWaitCommand(waiter, cwd, taskIds);
  };

  const writeTask = (snapshot: TaskSnapshot): TaskSnapshot => {
    writeAtomic(taskFilePath(snapshot.taskId), JSON.stringify(snapshot, null, 2));
    return snapshot;
  };

  const writeStderr = (taskId: string, stderr: string): void => {
    if (!stderr) return;
    writeAtomic(stderrFilePath(taskId), stderr);
  };

  const reconcileSnapshot = (
    snapshot: TaskSnapshot,
    ownedTaskIds: ReadonlySet<string>,
  ): TaskSnapshot => {
    if (ownedTaskIds.has(snapshot.taskId)) {
      return snapshot;
    }
    if (
      isActiveTaskStatus(snapshot.status) &&
      snapshot.pid !== null &&
      !probePid(snapshot.pid)
    ) {
      const now = new Date().toISOString();
      const bufferedStderr = observer.readStderr(snapshot.taskId).trim();
      const baseError = `Pi Worker process (PID ${snapshot.pid}) is no longer running`;
      const reconciled: TaskSnapshot = {
        ...snapshot,
        status: "failed",
        pendingUiRequest: null,
        updatedAt: now,
        seq: snapshot.seq + 1,
        error:
          snapshot.error ??
          (bufferedStderr ? `${baseError}: ${bufferedStderr}` : baseError),
      };
      return writeTask(reconciled);
    }
    return snapshot;
  };

  const reconcileUnownedTask = (
    taskId: string,
    ownedTaskIds: ReadonlySet<string>,
  ): TaskSnapshot | null => {
    const snapshot = observer.readTask(taskId);
    if (!snapshot) return null;
    return reconcileSnapshot(snapshot, ownedTaskIds);
  };

  const reconcileUnownedTasks = (
    ownedTaskIds: ReadonlySet<string>,
    cwdFilter?: string,
  ): TaskSnapshot[] =>
    observer
      .listTasks(cwdFilter)
      .map((snapshot) => reconcileSnapshot(snapshot, ownedTaskIds));

  return {
    ...observer,
    logsDir,
    worktreesDir,
    stageWaiter,
    buildWaitCommand,
    writeTask,
    writeStderr,
    reconcileUnownedTask,
    reconcileUnownedTasks,
  };
}

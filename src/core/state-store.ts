import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { isSameOrSubpath } from "./paths.ts";

export interface ReadTaskOptions {
  /** Whether to reconcile dead local PIDs to `failed` on read (defaults to `true`). */
  reconcile?: boolean;
}

export type TaskStatus =
  | "running"
  | "needs_input"
  | "completed"
  | "failed"
  | "aborted";

export interface ToolActivity {
  toolCallId: string;
  toolName: string;
  argsSummary?: string;
  status: "running" | "completed" | "error";
  durationMs?: number;
}

export interface TaskStats {
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  toolResults?: number;
  totalMessages?: number;
  tokens?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost?: number;
}

export interface PendingUiRequest {
  requestId: string;
  method: "select" | "confirm" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  requestedAt: string;
}

export interface TaskSnapshot {
  taskId: string;
  name?: string;
  cwd: string;
  workspaceCwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  status: TaskStatus;
  pid: number | null;
  startedAt: string;
  updatedAt: string;
  seq: number;
  pendingUiRequest?: PendingUiRequest | null;
  recentTools: ToolActivity[];
  lastAssistantText: string | null;
  error: string | null;
  stats: TaskStats | null;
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

/** Resolve the shared runtime state directory (`AGY_ORCHESTRATES_PI_STATE_DIR` or `/tmp/agy-orchestrates-pi-<uid>`). */
export function resolveStateDir(overrideDir?: string): string {
  const configured = overrideDir?.trim() || process.env.AGY_ORCHESTRATES_PI_STATE_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `agy-orchestrates-pi-${uid}`);
}

/** Quote an argument safely for POSIX double-quoted shell invocation. */
export function quoteShellArg(value: string): string {
  const escaped = value.replace(/(["\\$`])/g, "\\$1");
  return `"${escaped}"`;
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

/**
 * Atomic JSON snapshot store for Delegation Tasks.
 */
export class StateStore {
  readonly stateDir: string;
  readonly tasksDir: string;
  readonly logsDir: string;
  readonly worktreesDir: string;

  constructor(stateDir?: string) {
    this.stateDir = resolveStateDir(stateDir);
    this.tasksDir = path.join(this.stateDir, "tasks");
    this.logsDir = path.join(this.stateDir, "logs");
    this.worktreesDir = path.join(this.stateDir, "worktrees");
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
  }

  /** Return the path where the sandbox-safe waiter CLI is staged. */
  waiterPath(): string {
    return path.join(this.stateDir, "bin", "wait.mjs");
  }

  /** Stage the zero-dependency waiter bundle atomically into `<stateDir>/bin/wait.mjs`. */
  ensureWaiterStaged(): string {
    const sourceBuf = fs.readFileSync(locateWaiterBundle());
    const destPath = this.waiterPath();

    try {
      if (fs.existsSync(destPath) && fs.readFileSync(destPath).equals(sourceBuf)) {
        return destPath;
      }
    } catch {
      // Rewrite if existing file cannot be read
    }

    this.writeAtomic(destPath, sourceBuf, 0o755);
    return destPath;
  }

  /** Build the ready-to-run `run_command` waiter invocation string. */
  buildWaitCommand(cwd: string, taskIds?: string[]): string {
    const waiter = this.ensureWaiterStaged();
    const parts = ["node", quoteShellArg(waiter), "--cwd", quoteShellArg(path.resolve(cwd))];
    if (taskIds && taskIds.length > 0) {
      parts.push("--task", quoteShellArg(taskIds.join(",")));
    }
    return parts.join(" ");
  }

  /** Persist a task snapshot atomically via temp-file + rename. */
  writeTask(snapshot: TaskSnapshot): TaskSnapshot {
    this.writeAtomic(this.taskFilePath(snapshot.taskId), JSON.stringify(snapshot, null, 2));
    return snapshot;
  }

  /** Persist buffered stderr diagnostics for stale-PID recovery. */
  writeStderr(taskId: string, stderr: string): void {
    if (!stderr) return;
    this.writeAtomic(this.stderrFilePath(taskId), stderr);
  }

  /** Read persisted stderr diagnostics for a task, or empty string if absent. */
  readStderr(taskId: string): string {
    const filePath = this.stderrFilePath(taskId);
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }

  /** Read a single task snapshot by ID, optionally reconciling dead worker PIDs to `failed`. */
  readTask(taskId: string, options?: ReadTaskOptions): TaskSnapshot | null {
    const filePath = this.taskFilePath(taskId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const snapshot = JSON.parse(raw) as TaskSnapshot;
    const reconcile = options?.reconcile ?? true;
    return reconcile ? this.reconcileStalePid(snapshot) : snapshot;
  }

  /** List all persisted task snapshots, optionally filtered by workspace `cwd`. */
  listTasks(cwdFilter?: string, options?: ReadTaskOptions): TaskSnapshot[] {
    if (!fs.existsSync(this.tasksDir)) {
      return [];
    }
    const reconcile = options?.reconcile ?? true;
    const normalizedFilter = cwdFilter ? path.resolve(cwdFilter) : null;
    const entries = fs.readdirSync(this.tasksDir);
    const tasks: TaskSnapshot[] = [];

    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const filePath = path.join(this.tasksDir, entry);
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as TaskSnapshot;
        const snapshot = reconcile ? this.reconcileStalePid(parsed) : parsed;
        if (normalizedFilter && !matchesTaskCwd(snapshot, normalizedFilter)) {
          continue;
        }
        tasks.push(snapshot);
      } catch {
        // Ignore unreadable or partially removed files
      }
    }

    tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return tasks;
  }

  private reconcileStalePid(snapshot: TaskSnapshot): TaskSnapshot {
    if (
      (snapshot.status === "running" || snapshot.status === "needs_input") &&
      snapshot.pid !== null &&
      !isPidAlive(snapshot.pid)
    ) {
      const now = new Date().toISOString();
      const bufferedStderr = this.readStderr(snapshot.taskId).trim();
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
      return this.writeTask(reconciled);
    }
    return snapshot;
  }

  private writeAtomic(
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

  private taskFilePath(taskId: string): string {
    return path.join(this.tasksDir, `${taskId}.json`);
  }

  private stderrFilePath(taskId: string): string {
    return path.join(this.logsDir, `${taskId}.stderr`);
  }
}

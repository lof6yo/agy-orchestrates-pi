import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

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

export interface TaskSnapshot {
  taskId: string;
  name?: string;
  cwd: string;
  status: TaskStatus;
  pid: number | null;
  startedAt: string;
  updatedAt: string;
  seq: number;
  recentTools: ToolActivity[];
  lastAssistantText: string | null;
  error: string | null;
  stats: TaskStats | null;
}

/** Resolve the shared runtime state directory (`PI_BRIDGE_STATE_DIR` or `/tmp/pi-bridge-<uid>`). */
export function resolveStateDir(overrideDir?: string): string {
  const configured = overrideDir?.trim() || process.env.PI_BRIDGE_STATE_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(os.tmpdir(), `pi-bridge-${uid}`);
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

  constructor(stateDir?: string) {
    this.stateDir = resolveStateDir(stateDir);
    this.tasksDir = path.join(this.stateDir, "tasks");
    this.logsDir = path.join(this.stateDir, "logs");
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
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

  /** Read a single task snapshot by ID, reconciling dead worker PIDs to `failed`. */
  readTask(taskId: string): TaskSnapshot | null {
    const filePath = this.taskFilePath(taskId);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const snapshot = JSON.parse(raw) as TaskSnapshot;
    return this.reconcileStalePid(snapshot);
  }

  /** List all persisted task snapshots, optionally filtered by workspace `cwd`. */
  listTasks(cwdFilter?: string): TaskSnapshot[] {
    if (!fs.existsSync(this.tasksDir)) {
      return [];
    }
    const normalizedFilter = cwdFilter ? path.resolve(cwdFilter) : null;
    const entries = fs.readdirSync(this.tasksDir);
    const tasks: TaskSnapshot[] = [];

    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const filePath = path.join(this.tasksDir, entry);
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const snapshot = this.reconcileStalePid(JSON.parse(raw) as TaskSnapshot);
        if (normalizedFilter && path.resolve(snapshot.cwd) !== normalizedFilter) {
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

  private writeAtomic(finalPath: string, content: string): void {
    fs.mkdirSync(path.dirname(finalPath), { recursive: true, mode: 0o700 });
    const suffix = crypto.randomBytes(6).toString("hex");
    const tmpPath = `${finalPath}.${process.pid}.${suffix}.tmp`;
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: 0o600,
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

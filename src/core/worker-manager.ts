import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PiRpcClient, type PiExitInfo } from "../rpc/pi-rpc-client.ts";
import {
  isBlockingUiMethod,
  type AgentMessageLike,
  type PromptDisposition,
  type QueuedInputDisposition,
  type RpcEvent,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcSessionStats,
  type RpcUsage,
  type ThinkingLevel,
} from "../rpc/rpc-types.ts";
import {
  StateStore,
  matchesTaskCwd,
  type PendingUiRequest,
  type TaskSnapshot,
  type TaskStats,
  type ToolActivity,
} from "./state-store.ts";
import {
  WorktreeManager,
  type WorktreeAllocation,
  type WorktreeRef,
  type WorktreeSummary,
} from "./worktree-manager.ts";

const MAX_RECENT_TOOLS = 20;

export interface DispatchParams {
  prompt: string;
  cwd?: string;
  name?: string;
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  tools?: string | string[];
  appendSystemPrompt?: string;
  ephemeral?: boolean;
  worktree?: boolean;
}

export interface DispatchResult {
  taskId: string;
  name?: string;
  status: TaskSnapshot["status"];
  disposition: PromptDisposition;
  cwd: string;
  workspaceCwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  pid: number | null;
  startedAt: string;
  updatedAt: string;
  waitCommand: string;
}

export type TaskStatusResult = TaskSnapshot & Partial<WorktreeSummary>;

export interface RespondParams {
  taskId: string;
  requestId?: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface RespondResult {
  taskId: string;
  status: TaskSnapshot["status"];
  waitCommand: string;
}

export type SendMode = "follow_up" | "steer";

export interface SendParams {
  taskId: string;
  message: string;
  mode?: SendMode;
}

export interface SendResult {
  taskId: string;
  status: TaskSnapshot["status"];
  command: "prompt" | SendMode;
  disposition: PromptDisposition | QueuedInputDisposition;
  cwd: string;
  pid: number | null;
  updatedAt: string;
  waitCommand: string;
}

export interface AbortParams {
  taskId: string;
  terminate?: boolean;
}

export interface AbortResult {
  taskId: string;
  status: TaskSnapshot["status"];
  aborted: boolean;
  terminated: boolean;
  alive: boolean;
  updatedAt: string;
}

export interface CleanupParams {
  taskId?: string;
  cwd?: string;
  force?: boolean;
  removeWorktree?: boolean;
  deleteBranch?: boolean;
}

export interface CleanupResult {
  cleaned: Array<{
    taskId: string;
    status: TaskSnapshot["status"];
    pid: number | null;
    exited: boolean;
    worktreeRemoved?: boolean;
    branchDeleted?: boolean;
  }>;
  skipped: Array<{
    taskId: string;
    status: TaskSnapshot["status"];
    reason: string;
  }>;
}

interface ManagedWorker {
  client: PiRpcClient;
  snapshot: TaskSnapshot;
  textBlocks: Map<number, string>;
  lastAssistantError: string | null;
  settled: boolean;
  settledListeners: Set<() => void>;
}

function extractWorktreeRef(snapshot: TaskSnapshot): WorktreeRef | null {
  if (!snapshot.repoRoot || !snapshot.worktreePath || !snapshot.branch) {
    return null;
  }
  return {
    repoRoot: snapshot.repoRoot,
    worktreePath: snapshot.worktreePath,
    branch: snapshot.branch,
  };
}

function summarizeArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  try {
    const raw = JSON.stringify(args);
    return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
  } catch {
    return undefined;
  }
}

function extractAssistantText(message: AgentMessageLike): string | null {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return null;
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function mergeUsageIntoStats(
  existing: TaskStats | null,
  usage: RpcUsage,
): TaskStats {
  return {
    ...existing,
    tokens: {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usage.totalTokens,
    },
    cost: usage.cost?.total ?? existing?.cost,
  };
}

function mergeSessionStats(
  existing: TaskStats | null,
  stats: RpcSessionStats,
): TaskStats {
  return {
    ...existing,
    sessionId: stats.sessionId ?? existing?.sessionId,
    userMessages: stats.userMessages ?? existing?.userMessages,
    assistantMessages: stats.assistantMessages ?? existing?.assistantMessages,
    toolCalls: stats.toolCalls ?? existing?.toolCalls,
    toolResults: stats.toolResults ?? existing?.toolResults,
    totalMessages: stats.totalMessages ?? existing?.totalMessages,
    tokens: stats.tokens ?? existing?.tokens,
    cost: stats.cost ?? existing?.cost,
  };
}

/**
 * Coordinates Delegation Tasks and their underlying stateful Pi Worker subprocesses.
 */
export class WorkerManager {
  readonly store: StateStore;
  readonly worktrees: WorktreeManager;
  private readonly workers = new Map<string, ManagedWorker>();

  constructor(store?: StateStore) {
    this.store = store ?? new StateStore();
    this.worktrees = new WorktreeManager(this.store.worktreesDir);
    this.store.ensureWaiterStaged();
  }

  /** Dispatch a new Delegation Task to a fresh Pi Worker and return immediately. */
  async dispatch(params: DispatchParams): Promise<DispatchResult> {
    const requestedCwd = path.resolve(params.cwd ?? process.cwd());
    if (!fs.existsSync(requestedCwd) || !fs.statSync(requestedCwd).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${requestedCwd}`);
    }

    const taskId = `task-${crypto.randomBytes(4).toString("hex")}`;
    let allocation: WorktreeAllocation | null = null;
    if (params.worktree) {
      allocation = await this.worktrees.createWorktree(requestedCwd, taskId);
    }

    const workerCwd = allocation ? allocation.worktreePath : requestedCwd;
    const now = new Date().toISOString();

    let client: PiRpcClient;
    try {
      client = PiRpcClient.spawn({
        cwd: workerCwd,
        name: params.name,
        model: params.model,
        provider: params.provider,
        thinking: params.thinking,
        tools: params.tools,
        appendSystemPrompt: params.appendSystemPrompt,
        ephemeral: params.ephemeral,
      });
    } catch (err) {
      if (allocation) {
        await this.worktrees
          .cleanupWorktree(allocation, {
            removeWorktree: true,
            deleteBranch: true,
            force: true,
          })
          .catch(() => {});
      }
      throw err;
    }

    const worker: ManagedWorker = {
      client,
      snapshot: {
        taskId,
        ...(params.name ? { name: params.name } : {}),
        cwd: workerCwd,
        ...(allocation
          ? {
              workspaceCwd: requestedCwd,
              repoRoot: allocation.repoRoot,
              worktreePath: allocation.worktreePath,
              branch: allocation.branch,
            }
          : {}),
        status: "running",
        pid: client.pid,
        startedAt: now,
        updatedAt: now,
        seq: 0,
        pendingUiRequest: null,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      },
      textBlocks: new Map(),
      lastAssistantError: null,
      settled: false,
      settledListeners: new Set(),
    };

    this.workers.set(taskId, worker);
    this.persist(worker);

    client.on("event", (event: RpcEvent) => {
      this.handleWorkerEvent(worker, event);
    });

    client.on("ui_request", (request: RpcExtensionUIRequest) => {
      this.handleWorkerUiRequest(worker, request);
    });

    client.on("stderr", () => {
      this.store.writeStderr(taskId, client.getStderr());
    });

    client.on("exit", (exitInfo: PiExitInfo) => {
      this.handleWorkerExit(worker, exitInfo);
    });

    const disposition = await this.sendPromptCommand(worker, params.prompt, {
      closeOnError: true,
    });

    return {
      taskId,
      ...(worker.snapshot.name ? { name: worker.snapshot.name } : {}),
      status: worker.snapshot.status,
      disposition,
      cwd: worker.snapshot.cwd,
      ...(worker.snapshot.workspaceCwd ? { workspaceCwd: worker.snapshot.workspaceCwd } : {}),
      ...(worker.snapshot.repoRoot ? { repoRoot: worker.snapshot.repoRoot } : {}),
      ...(worker.snapshot.worktreePath ? { worktreePath: worker.snapshot.worktreePath } : {}),
      ...(worker.snapshot.branch ? { branch: worker.snapshot.branch } : {}),
      pid: worker.snapshot.pid,
      startedAt: worker.snapshot.startedAt,
      updatedAt: worker.snapshot.updatedAt,
      waitCommand: this.store.buildWaitCommand(requestedCwd, [taskId]),
    };
  }

  /**
   * Send a follow-up prompt or mid-run steering/follow-up message to an existing Pi Worker.
   */
  async send(params: SendParams): Promise<SendResult> {
    const worker = this.requireActiveWorker(params.taskId, "send to task");
    if (worker.snapshot.status === "needs_input") {
      throw new Error(
        `Cannot send message while task ${params.taskId} is awaiting extension UI input (needs_input); respond via pi_respond first.`,
      );
    }

    const waitCwd = worker.snapshot.workspaceCwd ?? worker.snapshot.cwd;
    const waitCommand = this.store.buildWaitCommand(waitCwd, [params.taskId]);

    if (!worker.settled && worker.snapshot.status === "running") {
      const mode: SendMode = params.mode ?? "follow_up";
      const response = await worker.client.sendCommand({
        type: mode,
        message: params.message,
      });

      if (response.success) {
        const disposition =
          (response.data as { disposition?: QueuedInputDisposition } | undefined)
            ?.disposition ?? "queued";
        return {
          taskId: params.taskId,
          status: worker.snapshot.status,
          command: mode,
          disposition,
          cwd: worker.snapshot.cwd,
          pid: worker.snapshot.pid,
          updatedAt: worker.snapshot.updatedAt,
          waitCommand,
        };
      }

      if (worker.client.hasExited()) {
        throw new Error(`Pi rejected ${mode}: ${response.error}`);
      }
      // Worker settled right before steer/follow_up arrived; fall back safely to prompt.
    }

    worker.settled = false;
    worker.lastAssistantError = null;
    worker.textBlocks.clear();
    worker.snapshot.status = "running";
    worker.snapshot.error = null;
    this.persist(worker);

    const disposition = await this.sendPromptCommand(worker, params.message, {
      closeOnError: false,
    });

    return {
      taskId: params.taskId,
      status: worker.snapshot.status,
      command: "prompt",
      disposition,
      cwd: worker.snapshot.cwd,
      pid: worker.snapshot.pid,
      updatedAt: worker.snapshot.updatedAt,
      waitCommand,
    };
  }

  /** Return single-task details or list tasks filtered by workspace `cwd`. */
  async status(params: {
    taskId?: string;
    cwd?: string;
  }): Promise<TaskStatusResult | { tasks: TaskStatusResult[] }> {
    if (params.taskId) {
      const task = this.store.readTask(params.taskId);
      if (!task) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      return this.enrichTaskStatus(task);
    }
    const tasks = this.store.listTasks(params.cwd);
    return {
      tasks: await Promise.all(tasks.map((task) => this.enrichTaskStatus(task))),
    };
  }

  private async enrichTaskStatus(task: TaskSnapshot): Promise<TaskStatusResult> {
    const ref = extractWorktreeRef(task);
    if (!ref) {
      return task;
    }
    const summary = await this.worktrees.summarizeWorktree(ref);
    return {
      ...task,
      ...summary,
    };
  }

  /** Deliver a response to a pending blocking extension UI dialog and resume `running`. */
  async respond(params: RespondParams): Promise<RespondResult> {
    const worker = this.requireActiveWorker(params.taskId, "respond to task");

    const pending = worker.snapshot.pendingUiRequest;
    if (worker.snapshot.status !== "needs_input" || !pending) {
      throw new Error(
        `Task ${params.taskId} is not awaiting input (status: ${worker.snapshot.status})`,
      );
    }

    if (params.requestId !== undefined && params.requestId !== pending.requestId) {
      throw new Error(
        `Request ID mismatch for task ${params.taskId}: expected '${pending.requestId}', got '${params.requestId}'`,
      );
    }

    const uiResponse = this.buildUiResponse(pending, params);
    await worker.client.sendExtensionUiResponse(uiResponse);

    worker.snapshot.pendingUiRequest = null;
    worker.snapshot.status = "running";
    this.persist(worker);

    return {
      taskId: worker.snapshot.taskId,
      status: worker.snapshot.status,
      waitCommand: this.store.buildWaitCommand(
        worker.snapshot.workspaceCwd ?? worker.snapshot.cwd,
        [worker.snapshot.taskId],
      ),
    };
  }

  /**
   * Abort an active Delegation Task, optionally terminating the underlying Pi Worker subprocess.
   */
  async abort(params: AbortParams): Promise<AbortResult> {
    const persisted = this.store.readTask(params.taskId);
    const worker = this.workers.get(params.taskId);
    if (!worker && !persisted) {
      throw new Error(`Unknown taskId: ${params.taskId}`);
    }

    if (!worker || worker.client.hasExited()) {
      const snapshot = worker?.snapshot ?? persisted!;
      return {
        taskId: params.taskId,
        status: snapshot.status,
        aborted: snapshot.status === "aborted",
        terminated: false,
        alive: false,
        updatedAt: snapshot.updatedAt,
      };
    }

    if (params.terminate) {
      if (!worker.settled) {
        this.markSettled(worker, "aborted", null);
      }
      await worker.client.close();
      this.workers.delete(params.taskId);
      return {
        taskId: params.taskId,
        status: worker.snapshot.status,
        aborted: worker.snapshot.status === "aborted",
        terminated: true,
        alive: false,
        updatedAt: worker.snapshot.updatedAt,
      };
    }

    if (!worker.settled) {
      const settledPromise = this.waitForWorkerSettled(worker, 2_000);
      const response = await worker.client.sendCommand({ type: "abort" });
      if (!response.success) {
        throw new Error(`Pi rejected abort: ${response.error}`);
      }
      await settledPromise;
    }

    return {
      taskId: params.taskId,
      status: worker.snapshot.status,
      aborted: worker.snapshot.status === "aborted",
      terminated: false,
      alive: !worker.client.hasExited(),
      updatedAt: worker.snapshot.updatedAt,
    };
  }

  /**
   * Gracefully shut down finished/idle Pi Workers via stdin EOF with SIGTERM/SIGKILL fallback,
   * and optionally remove associated git Worktrees and branches without auto-merging.
   */
  async cleanup(params: CleanupParams = {}): Promise<CleanupResult> {
    if (params.taskId) {
      const persisted = this.store.readTask(params.taskId);
      const worker = this.workers.get(params.taskId);
      if (!worker && !persisted) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }

      const snapshot = worker ? worker.snapshot : persisted!;
      const exited = worker ? await this.stopWorkerForCleanup(worker, params.force) : true;
      const worktreeResult = await this.cleanupTaskWorktree(snapshot, params);
      return {
        cleaned: [this.buildCleanedEntry(snapshot, exited, worktreeResult)],
        skipped: [],
      };
    }

    // Reconcile any stale persisted PIDs matching the workspace filter.
    const persistedTasks = this.store.listTasks(params.cwd);

    const cwdFilter = params.cwd ? path.resolve(params.cwd) : null;
    const toClose: ManagedWorker[] = [];
    const skipped: CleanupResult["skipped"] = [];
    const seenTaskIds = new Set<string>();

    for (const worker of this.workers.values()) {
      if (cwdFilter && !matchesTaskCwd(worker.snapshot, cwdFilter)) {
        continue;
      }
      seenTaskIds.add(worker.snapshot.taskId);
      if (!worker.settled && !worker.client.hasExited() && !params.force) {
        skipped.push({
          taskId: worker.snapshot.taskId,
          status: worker.snapshot.status,
          reason: "Task is still active",
        });
        continue;
      }
      toClose.push(worker);
    }

    const cleaned: CleanupResult["cleaned"] = [];

    await Promise.all(
      toClose.map(async (worker) => {
        const exited = await this.stopWorkerForCleanup(worker, params.force);
        await this.tryCleanupEntry(worker.snapshot, exited, params, cleaned, skipped);
      }),
    );

    if (params.removeWorktree || params.deleteBranch) {
      for (const task of persistedTasks) {
        if (seenTaskIds.has(task.taskId)) continue;
        const ref = extractWorktreeRef(task);
        if (!ref) continue;
        const hasArtifacts =
          fs.existsSync(ref.worktreePath) ||
          (await this.worktrees.branchExists(ref.repoRoot, ref.branch));
        if (!hasArtifacts) continue;

        await this.tryCleanupEntry(task, true, params, cleaned, skipped);
      }
    }

    return { cleaned, skipped };
  }

  private async stopWorkerForCleanup(
    worker: ManagedWorker,
    force?: boolean,
  ): Promise<boolean> {
    const active = !worker.settled && !worker.client.hasExited();
    if (active && !force) {
      throw new Error(
        `Cannot clean up active task ${worker.snapshot.taskId} (status: ${worker.snapshot.status}); abort it first or pass force: true`,
      );
    }
    if (active) {
      this.markSettled(worker, "aborted", null);
    }
    await worker.client.close();
    this.workers.delete(worker.snapshot.taskId);
    return worker.client.hasExited();
  }

  private buildCleanedEntry(
    snapshot: TaskSnapshot,
    exited: boolean,
    worktreeResult: { worktreeRemoved: boolean; branchDeleted: boolean } | null,
  ): CleanupResult["cleaned"][number] {
    return {
      taskId: snapshot.taskId,
      status: snapshot.status,
      pid: snapshot.pid,
      exited,
      ...(worktreeResult ?? {}),
    };
  }

  private async tryCleanupEntry(
    snapshot: TaskSnapshot,
    exited: boolean,
    params: CleanupParams,
    cleaned: CleanupResult["cleaned"],
    skipped: CleanupResult["skipped"],
  ): Promise<void> {
    try {
      const worktreeResult = await this.cleanupTaskWorktree(snapshot, params);
      cleaned.push(this.buildCleanedEntry(snapshot, exited, worktreeResult));
    } catch (err) {
      skipped.push({
        taskId: snapshot.taskId,
        status: snapshot.status,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async cleanupTaskWorktree(
    snapshot: TaskSnapshot,
    params: CleanupParams,
  ): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean } | null> {
    const ref = extractWorktreeRef(snapshot);
    if (!ref) {
      return null;
    }
    if (!params.removeWorktree && !params.deleteBranch) {
      return { worktreeRemoved: false, branchDeleted: false };
    }
    return this.worktrees.cleanupWorktree(ref, {
      removeWorktree: params.removeWorktree,
      deleteBranch: params.deleteBranch,
      force: params.force,
    });
  }

  /** Gracefully terminate all active Pi Worker subprocesses. */
  async shutdown(): Promise<void> {
    const closing = Array.from(this.workers.values()).map((w) =>
      w.client.close().catch(() => {}),
    );
    await Promise.all(closing);
  }

  private handleWorkerEvent(worker: ManagedWorker, event: RpcEvent): void {
    switch (event.type) {
      case "tool_execution_start": {
        const startEvent = event as Extract<RpcEvent, { type: "tool_execution_start" }>;
        const activity: ToolActivity = {
          toolCallId: startEvent.toolCallId,
          toolName: startEvent.toolName,
          argsSummary: summarizeArgs(startEvent.args),
          status: "running",
        };
        worker.snapshot.recentTools.push(activity);
        if (worker.snapshot.recentTools.length > MAX_RECENT_TOOLS) {
          worker.snapshot.recentTools.shift();
        }
        this.persist(worker);
        break;
      }

      case "tool_execution_end": {
        const endEvent = event as Extract<RpcEvent, { type: "tool_execution_end" }>;
        const entry = worker.snapshot.recentTools.find(
          (t) => t.toolCallId === endEvent.toolCallId,
        );
        if (entry) {
          entry.status = endEvent.isError ? "error" : "completed";
          if (typeof endEvent.durationMs === "number") {
            entry.durationMs = endEvent.durationMs;
          }
          this.persist(worker);
        }
        break;
      }

      case "message_start": {
        const msgEvent = event as Extract<RpcEvent, { type: "message_start" }>;
        if (msgEvent.message?.role === "assistant") {
          worker.textBlocks.clear();
        }
        break;
      }

      case "message_update": {
        const updateEvent = event as Extract<RpcEvent, { type: "message_update" }>;
        let changed = false;
        if (updateEvent.usage) {
          worker.snapshot.stats = mergeUsageIntoStats(
            worker.snapshot.stats,
            updateEvent.usage,
          );
          changed = true;
        }
        const inner = updateEvent.assistantMessageEvent;
        if (inner && typeof inner.contentIndex === "number") {
          if (inner.type === "text_delta" && typeof inner.delta === "string") {
            const prev = worker.textBlocks.get(inner.contentIndex) ?? "";
            worker.textBlocks.set(inner.contentIndex, prev + inner.delta);
            worker.snapshot.lastAssistantText = this.joinTextBlocks(worker.textBlocks);
            changed = true;
          } else if (inner.type === "text_end" && typeof inner.content === "string") {
            worker.textBlocks.set(inner.contentIndex, inner.content);
            worker.snapshot.lastAssistantText = this.joinTextBlocks(worker.textBlocks);
            changed = true;
          }
        }
        if (changed) {
          this.persist(worker);
        }
        break;
      }

      case "message_end": {
        const endEvent = event as Extract<RpcEvent, { type: "message_end" }>;
        const msg = endEvent.message;
        if (msg?.role === "assistant") {
          const text = extractAssistantText(msg);
          if (text !== null) {
            worker.snapshot.lastAssistantText = text;
          }
          if (msg.usage) {
            worker.snapshot.stats = mergeUsageIntoStats(
              worker.snapshot.stats,
              msg.usage,
            );
          }
          if (msg.stopReason === "error") {
            worker.lastAssistantError =
              msg.errorMessage ?? "Assistant turn ended with error";
          } else {
            worker.lastAssistantError = null;
          }
          this.persist(worker);
        }
        break;
      }

      case "auto_retry_start": {
        worker.lastAssistantError = null;
        break;
      }

      case "auto_retry_end": {
        const retryEnd = event as Extract<RpcEvent, { type: "auto_retry_end" }>;
        if (retryEnd.success === false && retryEnd.finalError) {
          worker.lastAssistantError = retryEnd.finalError;
        }
        break;
      }

      case "agent_settled": {
        const settledEvent = event as Extract<RpcEvent, { type: "agent_settled" }>;
        if (settledEvent.aborted) {
          this.markSettled(worker, "aborted", null);
        } else if (worker.lastAssistantError) {
          this.markSettled(worker, "failed", worker.lastAssistantError);
        } else {
          this.markSettled(worker, "completed", null);
        }
        void this.enrichSettledStats(worker);
        break;
      }

      default:
        break;
    }
  }

  private handleWorkerUiRequest(
    worker: ManagedWorker,
    request: RpcExtensionUIRequest,
  ): void {
    if (worker.settled || !isBlockingUiMethod(request.method)) {
      // Fire-and-forget methods (notify, setStatus, setWidget, setTitle, set_editor_text)
      // never block execution or transition to needs_input.
      return;
    }

    const pending: PendingUiRequest = {
      requestId: request.id,
      method: request.method,
      ...(typeof request.title === "string" ? { title: request.title } : {}),
      ...(typeof request.message === "string" ? { message: request.message } : {}),
      ...(Array.isArray(request.options)
        ? { options: request.options.map((o) => String(o)) }
        : {}),
      ...(typeof request.placeholder === "string"
        ? { placeholder: request.placeholder }
        : {}),
      ...(typeof request.prefill === "string" ? { prefill: request.prefill } : {}),
      ...(typeof request.timeout === "number" ? { timeout: request.timeout } : {}),
      requestedAt: new Date().toISOString(),
    };

    worker.snapshot.pendingUiRequest = pending;
    worker.snapshot.status = "needs_input";
    this.persist(worker);
  }

  private buildUiResponse(
    pending: PendingUiRequest,
    params: RespondParams,
  ): RpcExtensionUIResponse {
    if (params.cancelled === true) {
      return {
        type: "extension_ui_response",
        id: pending.requestId,
        cancelled: true,
      };
    }

    if (pending.method === "confirm") {
      if (typeof params.confirmed !== "boolean") {
        throw new Error(
          `Pending 'confirm' dialog (${pending.requestId}) requires 'confirmed' boolean or 'cancelled: true'`,
        );
      }
      return {
        type: "extension_ui_response",
        id: pending.requestId,
        confirmed: params.confirmed,
      };
    }

    if (typeof params.value !== "string") {
      throw new Error(
        `Pending '${pending.method}' dialog (${pending.requestId}) requires 'value' string or 'cancelled: true'`,
      );
    }
    return {
      type: "extension_ui_response",
      id: pending.requestId,
      value: params.value,
    };
  }

  private handleWorkerExit(worker: ManagedWorker, exitInfo: PiExitInfo): void {
    if (worker.settled) {
      return;
    }
    const exitDetail = exitInfo.signal
      ? `signal ${exitInfo.signal}`
      : `exit code ${exitInfo.code ?? "unknown"}`;
    const stderrSnippet = exitInfo.stderr.trim();
    const error = stderrSnippet
      ? `Pi Worker exited unexpectedly (${exitDetail}): ${stderrSnippet}`
      : `Pi Worker exited unexpectedly (${exitDetail})`;
    this.markSettled(worker, "failed", error);
  }

  private async enrichSettledStats(worker: ManagedWorker): Promise<void> {
    if (worker.client.hasExited()) {
      return;
    }
    try {
      const statsRes = await worker.client.sendCommand(
        { type: "get_session_stats" },
        2_000,
      );
      if (statsRes.success && statsRes.command === "get_session_stats") {
        worker.snapshot.stats = mergeSessionStats(
          worker.snapshot.stats,
          statsRes.data as RpcSessionStats,
        );
        this.persist(worker);
      }
    } catch {
      // Best-effort only: worker may exit immediately after settling
    }
  }

  private joinTextBlocks(blocks: Map<number, string>): string {
    return Array.from(blocks.entries())
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join("");
  }

  private async sendPromptCommand(
    worker: ManagedWorker,
    message: string,
    options: { closeOnError: boolean },
  ): Promise<PromptDisposition> {
    let response;
    try {
      response = await worker.client.sendCommand({
        type: "prompt",
        message,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return this.failPromptCommand(
        worker,
        errMsg,
        options.closeOnError,
        "Failed to send prompt",
      );
    }

    if (!response.success) {
      return this.failPromptCommand(
        worker,
        response.error,
        options.closeOnError,
        "Pi rejected prompt",
      );
    }

    const disposition =
      (response.data as { disposition?: PromptDisposition } | undefined)?.disposition ??
      "started";

    if (disposition === "handled" && !worker.settled) {
      this.markSettled(worker, "completed", null);
    }

    return disposition;
  }

  private async failPromptCommand(
    worker: ManagedWorker,
    errorDetail: string,
    closeOnError: boolean,
    prefix: string,
  ): Promise<never> {
    if (!worker.settled) {
      this.markSettled(worker, "failed", errorDetail);
    }
    if (closeOnError) {
      await worker.client.close().catch(() => {});
    }
    throw new Error(`${prefix}: ${errorDetail}`);
  }

  private markSettled(
    worker: ManagedWorker,
    status: "completed" | "failed" | "aborted",
    error: string | null,
  ): void {
    worker.settled = true;
    worker.snapshot.pendingUiRequest = null;
    worker.snapshot.status = status;
    worker.snapshot.error = error;
    this.persist(worker);
    for (const listener of worker.settledListeners) {
      listener();
    }
    worker.settledListeners.clear();
  }

  private waitForWorkerSettled(worker: ManagedWorker, timeoutMs: number): Promise<void> {
    if (worker.settled) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onSettled = () => {
        clearTimeout(timer);
        worker.settledListeners.delete(onSettled);
        resolve();
      };
      const timer = setTimeout(onSettled, timeoutMs);
      timer.unref();
      worker.settledListeners.add(onSettled);
    });
  }

  private requireActiveWorker(taskId: string, action: string): ManagedWorker {
    const persisted = this.store.readTask(taskId);
    const worker = this.workers.get(taskId);
    if (!worker) {
      if (!persisted) {
        throw new Error(`Unknown taskId: ${taskId}`);
      }
      throw new Error(
        `Cannot ${action} ${taskId}: Pi Worker process is not running (status: ${persisted.status})`,
      );
    }
    if (worker.client.hasExited()) {
      const exitInfo = worker.client.getExitInfo();
      const stderr = exitInfo?.stderr.trim();
      const detail = stderr ? `: ${stderr}` : "";
      throw new Error(
        `Cannot ${action} ${taskId}: Pi Worker process is not running (status: ${worker.snapshot.status})${detail}`,
      );
    }
    return worker;
  }

  private persist(worker: ManagedWorker): void {
    worker.snapshot.updatedAt = new Date().toISOString();
    worker.snapshot.seq += 1;
    this.store.writeTask(worker.snapshot);
  }
}

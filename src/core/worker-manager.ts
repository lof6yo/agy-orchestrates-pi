import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PiRpcClient, type PiExitInfo } from "../rpc/pi-rpc-client.ts";
import type {
  PromptDisposition,
  QueuedInputDisposition,
  RpcEvent,
  RpcExtensionUIRequest,
  RpcSessionStats,
  ThinkingLevel,
} from "../rpc/rpc-types.ts";
import {
  clearModelPolicy,
  getModelPolicyState,
  resolveModelPolicyForDispatch,
  setModelPolicy,
  type ModelPolicyScope,
  type ModelPolicyState,
  type ModelTier,
  type ResolvedModelPolicy,
} from "./model-policy.ts";
import {
  getTaskToolCount,
  initTask,
  isActiveTaskStatus,
  normalizeConversationId,
  stepTask,
  taskDurationMs,
  type SendMode,
  type TaskSnapshot,
  type TaskState,
  type TaskStatus,
  type TaskStepResult,
} from "./task-lifecycle.ts";
import {
  matchesTaskCwd,
  openWakeupWriter,
  type WakeupWriter,
} from "./wakeup.ts";
import {
  WorktreeManager,
  type WorktreeAllocation,
  type WorktreeRef,
  type WorktreeSummary,
} from "./worktree-manager.ts";

export interface DispatchParams {
  prompt: string;
  cwd?: string;
  name?: string;
  conversationId?: string;
  tier?: ModelTier;
  usePiDefault?: boolean;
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
  conversationId?: string;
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
  modelPolicy: ResolvedModelPolicy;
}

export type TaskStatusResult = TaskSnapshot & Partial<WorktreeSummary> & { durationMs: number };

export interface CompactTaskStatus {
  taskId: string;
  name?: string;
  status: TaskStatus;
  cwd: string;
  workspaceCwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  gitStatus: string | null;
  commitsAhead: number | null;
  diffStat: string | null;
  durationMs: number;
  toolCount: number;
  lastTool?: string;
  error: string | null;
  modelPolicy?: ResolvedModelPolicy;
  startedAt: string;
  updatedAt: string;
}

export interface TaskStatusListResult {
  tasks: TaskStatusResult[] | CompactTaskStatus[];
  summary: string;
}

const STATUS_ORDER: TaskStatus[] = [
  "running",
  "needs_input",
  "completed",
  "failed",
  "aborted",
];

function summarizeTaskStatuses(tasks: readonly TaskSnapshot[]): string {
  if (tasks.length === 0) {
    return "No tasks found.";
  }
  const counts = new Map<TaskStatus, number>();
  for (const task of tasks) {
    counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  }
  const details = STATUS_ORDER.filter((status) => counts.has(status)).map(
    (status) => `${counts.get(status)} ${status}`,
  );
  return `${tasks.length} task${tasks.length === 1 ? "" : "s"}: ${details.join(", ")}`;
}

function compactTaskStatus(task: TaskStatusResult): CompactTaskStatus {
  const lastTool = task.recentTools.at(-1)?.toolName;
  return {
    taskId: task.taskId,
    ...(task.name !== undefined ? { name: task.name } : {}),
    status: task.status,
    cwd: task.cwd,
    ...(task.workspaceCwd !== undefined ? { workspaceCwd: task.workspaceCwd } : {}),
    ...(task.repoRoot !== undefined ? { repoRoot: task.repoRoot } : {}),
    ...(task.worktreePath !== undefined ? { worktreePath: task.worktreePath } : {}),
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
    gitStatus: task.gitStatus ?? null,
    commitsAhead: task.commitsAhead ?? null,
    diffStat: task.diffStat ?? null,
    durationMs: task.durationMs,
    toolCount: getTaskToolCount(task),
    ...(lastTool !== undefined ? { lastTool } : {}),
    error: task.error,
    ...(task.modelPolicy !== undefined ? { modelPolicy: task.modelPolicy } : {}),
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
  };
}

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

export type { SendMode };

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
  conversationId?: string;
  force?: boolean;
  removeWorktree?: boolean;
  deleteBranch?: boolean;
}

export interface ModelPolicyParams {
  action: "get" | "set" | "clear";
  scope?: ModelPolicyScope;
  cwd?: string;
  policy?: unknown;
  includeAvailableModels?: boolean;
}

export interface ModelPolicyResult extends ModelPolicyState {
  action: ModelPolicyParams["action"];
  scope?: ModelPolicyScope;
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
  task: TaskState;
  settledListeners: Set<() => void>;
}

/** Resolve `cwd` and fail fast unless it names an existing directory. */
function requireDirectory(cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolvedCwd}`);
  }
  return resolvedCwd;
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

/**
 * Coordinates Delegation Tasks and their underlying stateful Pi Worker subprocesses.
 */
export class WorkerManager {
  readonly store: WakeupWriter;
  readonly worktrees: WorktreeManager;
  private readonly workers = new Map<string, ManagedWorker>();

  constructor(store?: WakeupWriter) {
    this.store = store ?? openWakeupWriter();
    this.worktrees = new WorktreeManager(this.store.worktreesDir);
    this.store.stageWaiter();
  }

  /** Dispatch a new Delegation Task to a fresh Pi Worker and return immediately. */
  async dispatch(params: DispatchParams): Promise<DispatchResult> {
    const requestedCwd = requireDirectory(params.cwd ?? process.cwd());
    const conversationId = normalizeConversationId(params.conversationId);

    // Resolve the Model Policy before allocating a worktree so a corrupt policy
    // file fails fast without leaving an orphan worktree or branch behind.
    const { policy: modelPolicy, spawn: modelSpawn } = await resolveModelPolicyForDispatch({
      cwd: requestedCwd,
      tier: params.tier,
      provider: params.provider,
      model: params.model,
      thinking: params.thinking,
      usePiDefault: params.usePiDefault,
    });

    const taskId = `task-${crypto.randomBytes(4).toString("hex")}`;
    let allocation: WorktreeAllocation | null = null;
    if (params.worktree) {
      allocation = await this.worktrees.createWorktree(requestedCwd, taskId);
    }

    const workerCwd = allocation ? allocation.worktreePath : requestedCwd;
    let client: PiRpcClient;
    try {
      client = PiRpcClient.spawn({
        cwd: workerCwd,
        name: params.name,
        model: modelSpawn.model,
        provider: modelSpawn.provider,
        thinking: modelSpawn.thinking,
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
      task: initTask({
        taskId,
        cwd: workerCwd,
        pid: client.pid,
        name: params.name,
        ...(conversationId ? { conversationId } : {}),
        modelPolicy,
        ...(allocation
          ? {
              workspaceCwd: requestedCwd,
              repoRoot: allocation.repoRoot,
              worktreePath: allocation.worktreePath,
              branch: allocation.branch,
            }
          : {}),
      }),
      settledListeners: new Set(),
    };

    this.workers.set(taskId, worker);
    this.store.writeTask(worker.task.snapshot);

    client.on("event", (event: RpcEvent) => {
      this.applyStep(worker, stepTask(worker.task, { kind: "rpc_event", event }));
    });

    client.on("ui_request", (request: RpcExtensionUIRequest) => {
      this.applyStep(worker, stepTask(worker.task, { kind: "ui_request", request }));
    });

    client.on("stderr", () => {
      this.store.writeStderr(taskId, client.getStderr());
    });

    client.on("exit", (exitInfo: PiExitInfo) => {
      this.applyStep(worker, stepTask(worker.task, { kind: "worker_exit", exitInfo }));
    });

    const disposition = await this.sendPromptCommand(worker, params.prompt, {
      closeOnError: true,
    });

    const snap = worker.task.snapshot;
    return {
      taskId: snap.taskId,
      ...(snap.name ? { name: snap.name } : {}),
      ...(snap.conversationId ? { conversationId: snap.conversationId } : {}),
      status: snap.status,
      disposition,
      cwd: snap.cwd,
      ...(snap.workspaceCwd ? { workspaceCwd: snap.workspaceCwd } : {}),
      ...(snap.repoRoot ? { repoRoot: snap.repoRoot } : {}),
      ...(snap.worktreePath ? { worktreePath: snap.worktreePath } : {}),
      ...(snap.branch ? { branch: snap.branch } : {}),
      pid: snap.pid,
      startedAt: snap.startedAt,
      updatedAt: snap.updatedAt,
      waitCommand: this.buildTaskWaitCommand(snap),
      modelPolicy,
    };
  }

  /**
   * Send a follow-up prompt or mid-run steering/follow-up message to an existing Pi Worker.
   */
  async send(params: SendParams): Promise<SendResult> {
    const worker = this.requireActiveWorker(params.taskId, "send to task");
    const mode: SendMode = params.mode ?? "follow_up";
    let step = stepTask(worker.task, { kind: "send", mode });

    if (step.effect?.type === "rpc_queued") {
      const response = await worker.client.sendCommand({
        type: mode,
        message: params.message,
      });

      if (response.success) {
        const disposition =
          (response.data as { disposition?: QueuedInputDisposition } | undefined)
            ?.disposition ?? "queued";
        return this.buildSendResult(worker.task.snapshot, mode, disposition);
      }

      if (worker.client.hasExited()) {
        throw new Error(`Pi rejected ${mode}: ${response.error}`);
      }
      // Worker settled right before steer/follow_up arrived; fall back safely to prompt.
      step = stepTask(worker.task, { kind: "send", mode, forceReopen: true });
    }

    this.applyStep(worker, step);
    const disposition = await this.sendPromptCommand(worker, params.message, {
      closeOnError: false,
    });

    return this.buildSendResult(worker.task.snapshot, "prompt", disposition);
  }

  /** Return single-task details or list tasks filtered by workspace `cwd`. */
  async status(params: {
    taskId?: string;
    cwd?: string;
    verbose?: boolean;
    conversationId?: string;
  }): Promise<TaskStatusResult | TaskStatusListResult> {
    const ownedTaskIds = new Set(this.workers.keys());
    if (params.taskId) {
      const task = this.store.reconcileUnownedTask(params.taskId, ownedTaskIds);
      if (!task) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      return this.enrichTaskStatus(task);
    }
    const conversationId = normalizeConversationId(params.conversationId);
    const tasks = this.store
      .reconcileUnownedTasks(ownedTaskIds, params.cwd)
      .filter((task) => !conversationId || task.conversationId === conversationId);
    const enriched = await Promise.all(tasks.map((task) => this.enrichTaskStatus(task)));
    return {
      tasks: params.verbose ? enriched : enriched.map(compactTaskStatus),
      summary: summarizeTaskStatuses(tasks),
    };
  }

  /** Deliver a response to a pending blocking extension UI dialog and resume `running`. */
  async respond(params: RespondParams): Promise<RespondResult> {
    const worker = this.requireActiveWorker(params.taskId, "respond to task");
    const step = stepTask(worker.task, {
      kind: "respond",
      requestId: params.requestId,
      value: params.value,
      confirmed: params.confirmed,
      cancelled: params.cancelled,
    });
    if (step.effect?.type !== "rpc_ui_response") {
      throw new Error(`Unexpected lifecycle effect for respond on ${params.taskId}`);
    }

    await worker.client.sendExtensionUiResponse(step.effect.response);
    this.applyStep(worker, step);

    return {
      taskId: worker.task.snapshot.taskId,
      status: worker.task.snapshot.status,
      waitCommand: this.buildTaskWaitCommand(worker.task.snapshot),
    };
  }

  /**
   * Abort an active Delegation Task, optionally terminating the underlying Pi Worker subprocess.
   */
  async abort(params: AbortParams): Promise<AbortResult> {
    const ownedTaskIds = new Set(this.workers.keys());
    const worker = this.workers.get(params.taskId);
    const persisted = worker
      ? worker.task.snapshot
      : this.store.reconcileUnownedTask(params.taskId, ownedTaskIds);

    if (!worker && !persisted) {
      throw new Error(`Unknown taskId: ${params.taskId}`);
    }

    if (!worker || worker.client.hasExited()) {
      const snapshot = worker?.task.snapshot ?? persisted!;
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
      this.applyStep(worker, stepTask(worker.task, { kind: "abort", terminate: true }));
      const snapshot = worker.task.snapshot;
      await worker.client.close();
      this.workers.delete(params.taskId);
      return {
        taskId: params.taskId,
        status: snapshot.status,
        aborted: snapshot.status === "aborted",
        terminated: true,
        alive: false,
        updatedAt: snapshot.updatedAt,
      };
    }

    if (isActiveTaskStatus(worker.task.snapshot.status)) {
      const settledPromise = this.waitForWorkerSettled(worker, 2_000);
      const response = await worker.client.sendCommand({ type: "abort" });
      if (!response.success) {
        throw new Error(`Pi rejected abort: ${response.error}`);
      }
      await settledPromise;
    }

    const snapshot = worker.task.snapshot;
    return {
      taskId: params.taskId,
      status: snapshot.status,
      aborted: snapshot.status === "aborted",
      terminated: false,
      alive: !worker.client.hasExited(),
      updatedAt: snapshot.updatedAt,
    };
  }

  /**
   * Gracefully shut down finished/idle Pi Workers via stdin EOF with SIGTERM/SIGKILL fallback,
   * and optionally remove associated git Worktrees and branches without auto-merging.
   */
  async cleanup(params: CleanupParams = {}): Promise<CleanupResult> {
    const ownedTaskIds = new Set(this.workers.keys());
    if (params.taskId) {
      const worker = this.workers.get(params.taskId);
      const persisted = worker
        ? worker.task.snapshot
        : this.store.reconcileUnownedTask(params.taskId, ownedTaskIds);
      if (!worker && !persisted) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }

      const snapshot = worker ? worker.task.snapshot : persisted!;
      const exited = worker ? await this.stopWorkerForCleanup(worker, params.force) : true;
      const latestSnapshot = worker ? worker.task.snapshot : snapshot;
      const worktreeResult = await this.cleanupTaskWorktree(latestSnapshot, params);
      return {
        cleaned: [this.buildCleanedEntry(latestSnapshot, exited, worktreeResult)],
        skipped: [],
      };
    }

    const conversationId = normalizeConversationId(params.conversationId);
    const persistedTasks = this.store
      .reconcileUnownedTasks(ownedTaskIds, params.cwd)
      .filter((task) => !conversationId || task.conversationId === conversationId);
    const cwdFilter = params.cwd ? path.resolve(params.cwd) : null;
    const toClose: ManagedWorker[] = [];
    const skipped: CleanupResult["skipped"] = [];
    const seenTaskIds = new Set<string>();

    for (const worker of this.workers.values()) {
      const snapshot = worker.task.snapshot;
      if (cwdFilter && !matchesTaskCwd(snapshot, cwdFilter)) {
        continue;
      }
      if (conversationId && snapshot.conversationId !== conversationId) {
        continue;
      }
      seenTaskIds.add(snapshot.taskId);
      if (isActiveTaskStatus(snapshot.status) && !worker.client.hasExited() && !params.force) {
        skipped.push({
          taskId: snapshot.taskId,
          status: snapshot.status,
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
        await this.tryCleanupEntry(worker.task.snapshot, exited, params, cleaned, skipped);
      }),
    );

    if (params.removeWorktree || params.deleteBranch) {
      for (const task of persistedTasks) {
        if (seenTaskIds.has(task.taskId)) continue;
        if (isActiveTaskStatus(task.status) && !params.force) {
          skipped.push({
            taskId: task.taskId,
            status: task.status,
            reason: "Task is still active",
          });
          continue;
        }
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

  /**
   * Inspect, persist, or clear the Model Policy for the current project or global scope.
   */
  async manageModelPolicy(params: ModelPolicyParams): Promise<ModelPolicyResult> {
    if (params.cwd !== undefined) {
      requireDirectory(params.cwd);
    }

    switch (params.action) {
      case "get": {
        const state = await getModelPolicyState({
          cwd: params.cwd,
          includeAvailableModels: params.includeAvailableModels,
        });
        return { action: "get", ...state };
      }
      case "set": {
        if (params.policy === undefined || params.policy === null) {
          throw new Error(
            'pi_model_policy set requires a policy payload (for example { mode: "fixed", fixed: { model: "..." } }).',
          );
        }
        const scope = params.scope ?? "project";
        const state = await setModelPolicy({
          scope,
          cwd: params.cwd,
          policy: params.policy,
        });
        return { action: "set", scope, ...state };
      }
      case "clear": {
        const scope = params.scope ?? "project";
        const state = await clearModelPolicy({ scope, cwd: params.cwd });
        return { action: "clear", scope, ...state };
      }
      default:
        throw new Error(`Unsupported pi_model_policy action: ${String(params.action)}`);
    }
  }

  /** Gracefully terminate all active Pi Worker subprocesses. */
  async shutdown(): Promise<void> {
    const closing = Array.from(this.workers.values()).map((w) =>
      w.client.close().catch(() => {}),
    );
    await Promise.all(closing);
  }

  private buildTaskWaitCommand(snapshot: TaskSnapshot): string {
    return this.store.buildWaitCommand(snapshot.workspaceCwd ?? snapshot.cwd, [snapshot.taskId]);
  }

  private buildSendResult(
    snapshot: TaskSnapshot,
    command: "prompt" | SendMode,
    disposition: PromptDisposition | QueuedInputDisposition,
  ): SendResult {
    return {
      taskId: snapshot.taskId,
      status: snapshot.status,
      command,
      disposition,
      cwd: snapshot.cwd,
      pid: snapshot.pid,
      updatedAt: snapshot.updatedAt,
      waitCommand: this.buildTaskWaitCommand(snapshot),
    };
  }

  private async enrichTaskStatus(task: TaskSnapshot): Promise<TaskStatusResult> {
    const ref = extractWorktreeRef(task);
    if (!ref) {
      return { ...task, durationMs: taskDurationMs(task) };
    }
    const summary = await this.worktrees.summarizeWorktree(ref);
    const enriched = {
      ...task,
      ...summary,
    };
    return { ...enriched, durationMs: taskDurationMs(enriched) };
  }

  private async stopWorkerForCleanup(
    worker: ManagedWorker,
    force?: boolean,
  ): Promise<boolean> {
    const active =
      isActiveTaskStatus(worker.task.snapshot.status) && !worker.client.hasExited();
    if (active && !force) {
      throw new Error(
        `Cannot clean up active task ${worker.task.snapshot.taskId} (status: ${worker.task.snapshot.status}); abort it first or pass force: true`,
      );
    }
    if (active) {
      this.applyStep(worker, stepTask(worker.task, { kind: "abort", terminate: true }));
    }
    await worker.client.close();
    this.workers.delete(worker.task.snapshot.taskId);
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

  private applyStep(worker: ManagedWorker, step: TaskStepResult): void {
    worker.task = step.state;
    if (step.persist) {
      this.store.writeTask(worker.task.snapshot);
    }
    if (step.settledNow) {
      for (const listener of worker.settledListeners) {
        listener();
      }
      worker.settledListeners.clear();
    }
    if (step.effect?.type === "fetch_session_stats") {
      void this.enrichSettledStats(worker, step.effect.epoch);
    }
  }

  private async enrichSettledStats(worker: ManagedWorker, epoch: number): Promise<void> {
    if (worker.client.hasExited()) {
      return;
    }
    try {
      const statsRes = await worker.client.sendCommand(
        { type: "get_session_stats" },
        2_000,
      );
      if (statsRes.success && statsRes.command === "get_session_stats") {
        this.applyStep(
          worker,
          stepTask(worker.task, {
            kind: "session_stats",
            stats: statsRes.data as RpcSessionStats,
            epoch,
          }),
        );
      }
    } catch {
      // Best-effort only: worker may exit immediately after settling
    }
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

    this.applyStep(
      worker,
      stepTask(worker.task, { kind: "prompt_outcome", outcome: disposition }),
    );
    return disposition;
  }

  private async failPromptCommand(
    worker: ManagedWorker,
    errorDetail: string,
    closeOnError: boolean,
    prefix: string,
  ): Promise<never> {
    this.applyStep(
      worker,
      stepTask(worker.task, { kind: "prompt_outcome", outcome: { error: errorDetail } }),
    );
    if (closeOnError) {
      await worker.client.close().catch(() => {});
    }
    throw new Error(`${prefix}: ${errorDetail}`);
  }

  private waitForWorkerSettled(worker: ManagedWorker, timeoutMs: number): Promise<void> {
    if (!isActiveTaskStatus(worker.task.snapshot.status)) {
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
    const worker = this.workers.get(taskId);
    if (!worker) {
      const persisted = this.store.reconcileUnownedTask(taskId, new Set());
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
        `Cannot ${action} ${taskId}: Pi Worker process is not running (status: ${worker.task.snapshot.status})${detail}`,
      );
    }
    return worker;
  }
}

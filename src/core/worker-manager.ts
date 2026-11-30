import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PiRpcClient, type PiExitInfo } from "../rpc/pi-rpc-client.ts";
import {
  isBlockingUiMethod,
  type AgentMessageLike,
  type PromptDisposition,
  type RpcEvent,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcSessionStats,
  type RpcUsage,
  type ThinkingLevel,
} from "../rpc/rpc-types.ts";
import {
  StateStore,
  type PendingUiRequest,
  type TaskSnapshot,
  type TaskStats,
  type ToolActivity,
} from "./state-store.ts";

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
  offline?: boolean;
}

export interface DispatchResult {
  taskId: string;
  name?: string;
  status: TaskSnapshot["status"];
  disposition: PromptDisposition;
  cwd: string;
  pid: number | null;
  startedAt: string;
  updatedAt: string;
  waitCommand: string;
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

interface ManagedWorker {
  client: PiRpcClient;
  snapshot: TaskSnapshot;
  textBlocks: Map<number, string>;
  lastAssistantError: string | null;
  settled: boolean;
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
  private readonly workers = new Map<string, ManagedWorker>();

  constructor(store?: StateStore) {
    this.store = store ?? new StateStore();
    this.store.ensureWaiterStaged();
  }

  /** Dispatch a new Delegation Task to a fresh Pi Worker and return immediately. */
  async dispatch(params: DispatchParams): Promise<DispatchResult> {
    const cwd = path.resolve(params.cwd ?? process.cwd());
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
    }

    const taskId = `task-${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    const client = PiRpcClient.spawn({
      cwd,
      name: params.name,
      model: params.model,
      provider: params.provider,
      thinking: params.thinking,
      tools: params.tools,
      appendSystemPrompt: params.appendSystemPrompt,
      ephemeral: params.ephemeral,
      offline: params.offline,
    });

    const worker: ManagedWorker = {
      client,
      snapshot: {
        taskId,
        ...(params.name ? { name: params.name } : {}),
        cwd,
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
    };

    this.workers.set(taskId, worker);
    this.persist(worker);

    client.on("event", (event: RpcEvent) => {
      this.handleWorkerEvent(worker, event);
    });

    client.on("ui_request", (request: RpcExtensionUIRequest) => {
      this.handleWorkerUiRequest(worker, request);
    });

    client.on("exit", (exitInfo: PiExitInfo) => {
      this.handleWorkerExit(worker, exitInfo);
    });

    let response;
    try {
      response = await client.sendCommand({
        type: "prompt",
        message: params.prompt,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!worker.settled) {
        worker.settled = true;
        worker.snapshot.status = "failed";
        worker.snapshot.error = message;
        this.persist(worker);
      }
      await client.close().catch(() => {});
      throw new Error(`Failed to dispatch prompt: ${message}`);
    }

    if (!response.success) {
      worker.settled = true;
      worker.snapshot.status = "failed";
      worker.snapshot.error = response.error;
      this.persist(worker);
      await client.close().catch(() => {});
      throw new Error(`Pi rejected prompt: ${response.error}`);
    }

    const disposition =
      (response.data as { disposition?: PromptDisposition } | undefined)?.disposition ??
      "started";

    if (disposition === "handled" && !worker.settled) {
      worker.settled = true;
      worker.snapshot.status = "completed";
      this.persist(worker);
    }

    return {
      taskId,
      ...(worker.snapshot.name ? { name: worker.snapshot.name } : {}),
      status: worker.snapshot.status,
      disposition,
      cwd: worker.snapshot.cwd,
      pid: worker.snapshot.pid,
      startedAt: worker.snapshot.startedAt,
      updatedAt: worker.snapshot.updatedAt,
      waitCommand: this.store.buildWaitCommand(cwd, [taskId]),
    };
  }

  /** Return single-task details or list tasks filtered by workspace `cwd`. */
  status(params: { taskId?: string; cwd?: string }): TaskSnapshot | { tasks: TaskSnapshot[] } {
    if (params.taskId) {
      const task = this.store.readTask(params.taskId);
      if (!task) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      return task;
    }
    return { tasks: this.store.listTasks(params.cwd) };
  }

  /** Deliver a response to a pending blocking extension UI dialog and resume `running`. */
  async respond(params: RespondParams): Promise<RespondResult> {
    const worker = this.workers.get(params.taskId);
    if (!worker) {
      const stored = this.store.readTask(params.taskId);
      if (!stored) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      throw new Error(
        `Task ${params.taskId} is not an active worker (status: ${stored.status})`,
      );
    }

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
      waitCommand: this.store.buildWaitCommand(worker.snapshot.cwd, [
        worker.snapshot.taskId,
      ]),
    };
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
        worker.settled = true;
        worker.snapshot.pendingUiRequest = null;
        if (settledEvent.aborted) {
          worker.snapshot.status = "aborted";
        } else if (worker.lastAssistantError) {
          worker.snapshot.status = "failed";
          worker.snapshot.error = worker.lastAssistantError;
        } else {
          worker.snapshot.status = "completed";
        }
        this.persist(worker);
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
    worker.settled = true;
    worker.snapshot.pendingUiRequest = null;
    worker.snapshot.status = "failed";
    const exitDetail = exitInfo.signal
      ? `signal ${exitInfo.signal}`
      : `exit code ${exitInfo.code ?? "unknown"}`;
    const stderrSnippet = exitInfo.stderr.trim();
    worker.snapshot.error = stderrSnippet
      ? `Pi Worker exited unexpectedly (${exitDetail}): ${stderrSnippet}`
      : `Pi Worker exited unexpectedly (${exitDetail})`;
    this.persist(worker);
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

  private persist(worker: ManagedWorker): void {
    worker.snapshot.updatedAt = new Date().toISOString();
    worker.snapshot.seq += 1;
    this.store.writeTask(worker.snapshot);
  }
}

import type { PiExitInfo } from "../rpc/pi-rpc-client.ts";
import type { ResolvedModelPolicy } from "./model-policy.ts";
import {
  isBlockingUiMethod,
  type AgentMessageLike,
  type PromptDisposition,
  type RpcEvent,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcSessionStats,
  type RpcUsage,
} from "../rpc/rpc-types.ts";

const MAX_RECENT_TOOLS = 20;

export type ActiveTaskStatus = "running" | "needs_input";
export type SettledTaskStatus = "completed" | "failed" | "aborted";
export type TaskStatus = ActiveTaskStatus | SettledTaskStatus;
export type SendMode = "follow_up" | "steer";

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
  conversationId?: string;
  cwd: string;
  workspaceCwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  modelPolicy?: ResolvedModelPolicy;
  status: TaskStatus;
  pid: number | null;
  startedAt: string;
  updatedAt: string;
  seq: number;
  pendingUiRequest?: PendingUiRequest | null;
  recentTools: ToolActivity[];
  /** Total tool executions observed, including entries evicted from `recentTools`. */
  toolCount?: number;
  lastAssistantText: string | null;
  error: string | null;
  stats: TaskStats | null;
}

/** Pure in-memory Delegation Task state with a single authoritative status and turn epoch. */
export interface TaskState {
  readonly snapshot: TaskSnapshot;
  readonly epoch: number;
  readonly textBlocks: ReadonlyMap<number, string>;
  readonly lastAssistantError: string | null;
}

export interface InitTaskParams {
  taskId: string;
  cwd: string;
  pid: number | null;
  name?: string;
  conversationId?: string;
  workspaceCwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  modelPolicy?: ResolvedModelPolicy;
  now?: string;
}

export type TaskInput =
  | { kind: "rpc_event"; event: RpcEvent; now?: string }
  | { kind: "ui_request"; request: RpcExtensionUIRequest; now?: string }
  | { kind: "worker_exit"; exitInfo: PiExitInfo; now?: string }
  | { kind: "session_stats"; stats: RpcSessionStats; epoch: number; now?: string }
  | { kind: "prompt_outcome"; outcome: PromptDisposition | { error: string }; now?: string }
  | { kind: "send"; mode: SendMode; forceReopen?: boolean; now?: string }
  | {
      kind: "respond";
      requestId?: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
      now?: string;
    }
  | { kind: "abort"; terminate: boolean; now?: string };

export type TaskStepEffect =
  | { type: "fetch_session_stats"; epoch: number }
  | { type: "rpc_queued"; command: SendMode }
  | { type: "rpc_prompt" }
  | { type: "rpc_ui_response"; response: RpcExtensionUIResponse }
  | { type: "rpc_abort" };

export interface TaskStepResult {
  state: TaskState;
  persist: boolean;
  settledNow: boolean;
  effect?: TaskStepEffect;
}

/** Normalize an optional conversation ID to a trimmed non-empty string. */
export function normalizeConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Return true when a Delegation Task is active (`running` or `needs_input`). */
export function isActiveTaskStatus(status: TaskStatus): status is ActiveTaskStatus {
  return status === "running" || status === "needs_input";
}

/** Return true when a Delegation Task has reached a settled status (`completed`, `failed`, or `aborted`). */
export function isSettledTaskStatus(status: TaskStatus): status is SettledTaskStatus {
  return !isActiveTaskStatus(status);
}

/**
 * Elapsed task duration: `startedAt` to `updatedAt` for settled tasks, or to
 * `now` (default `Date.now()`) while the task is still active.
 */
export function taskDurationMs(
  snapshot: Pick<TaskSnapshot, "status" | "startedAt" | "updatedAt">,
  now: number = Date.now(),
): number {
  const started = Date.parse(snapshot.startedAt);
  if (!Number.isFinite(started)) return 0;
  const settledEnd = Date.parse(snapshot.updatedAt);
  const ended = isSettledTaskStatus(snapshot.status) && Number.isFinite(settledEnd)
    ? settledEnd
    : now;
  return Math.max(0, Math.round(ended - started));
}

/**
 * Best-effort total tool executions for a Delegation Task: session stats win, then
 * the live counter, then the capped `recentTools` history.
 */
export function getTaskToolCount(
  snapshot: Pick<TaskSnapshot, "stats" | "toolCount" | "recentTools">,
): number {
  return snapshot.stats?.toolCalls ?? snapshot.toolCount ?? snapshot.recentTools.length;
}

/** Create the initial `running` Delegation Task state (`epoch: 1`, `seq: 0`). */
export function initTask(params: InitTaskParams): TaskState {
  const now = params.now ?? new Date().toISOString();
  const conversationId = normalizeConversationId(params.conversationId);
  return {
    snapshot: {
      taskId: params.taskId,
      ...(params.name ? { name: params.name } : {}),
      ...(conversationId ? { conversationId } : {}),
      cwd: params.cwd,
      ...(params.workspaceCwd ? { workspaceCwd: params.workspaceCwd } : {}),
      ...(params.repoRoot ? { repoRoot: params.repoRoot } : {}),
      ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
      ...(params.branch ? { branch: params.branch } : {}),
      ...(params.modelPolicy ? { modelPolicy: params.modelPolicy } : {}),
      status: "running",
      pid: params.pid,
      startedAt: now,
      updatedAt: now,
      seq: 0,
      pendingUiRequest: null,
      recentTools: [],
      toolCount: 0,
      lastAssistantText: null,
      error: null,
      stats: null,
    },
    epoch: 1,
    textBlocks: new Map(),
    lastAssistantError: null,
  };
}

/** Advance a Delegation Task state machine purely for one event, exit, or Orchestrator command. */
export function stepTask(state: TaskState, input: TaskInput): TaskStepResult {
  const now = input.now ?? new Date().toISOString();

  switch (input.kind) {
    case "rpc_event":
      return applyRpcEvent(state, input.event, now);
    case "ui_request":
      return applyUiRequest(state, input.request, now);
    case "worker_exit":
      return applyWorkerExit(state, input.exitInfo, now);
    case "session_stats":
      return applySessionStats(state, input.stats, input.epoch, now);
    case "prompt_outcome":
      return applyPromptOutcome(state, input.outcome, now);
    case "send":
      return applySend(state, input.mode, input.forceReopen ?? false, now);
    case "respond":
      return applyRespond(state, input, now);
    case "abort":
      return applyAbort(state, input.terminate, now);
  }
}

function noop(state: TaskState, effect?: TaskStepEffect): TaskStepResult {
  return {
    state,
    persist: false,
    settledNow: false,
    ...(effect ? { effect } : {}),
  };
}

function persistTransition(
  state: TaskState,
  snapshotPatch: Partial<TaskSnapshot>,
  now: string,
  statePatch?: {
    epoch?: number;
    textBlocks?: ReadonlyMap<number, string>;
    lastAssistantError?: string | null;
  },
  options?: { settledNow?: boolean; effect?: TaskStepEffect },
): TaskStepResult {
  const nextSnapshot: TaskSnapshot = {
    ...state.snapshot,
    ...snapshotPatch,
    updatedAt: now,
    seq: state.snapshot.seq + 1,
  };
  const nextState: TaskState = {
    snapshot: nextSnapshot,
    epoch: statePatch?.epoch ?? state.epoch,
    textBlocks: statePatch?.textBlocks ?? state.textBlocks,
    lastAssistantError:
      statePatch?.lastAssistantError !== undefined
        ? statePatch.lastAssistantError
        : state.lastAssistantError,
  };
  return {
    state: nextState,
    persist: true,
    settledNow: options?.settledNow ?? false,
    ...(options?.effect ? { effect: options.effect } : {}),
  };
}

function settleTask(
  state: TaskState,
  status: SettledTaskStatus,
  error: string | null,
  now: string,
  options?: { incrementEpoch?: boolean; effect?: TaskStepEffect },
): TaskStepResult {
  return persistTransition(
    state,
    {
      status,
      pendingUiRequest: null,
      error,
    },
    now,
    options?.incrementEpoch ? { epoch: state.epoch + 1 } : undefined,
    { settledNow: true, effect: options?.effect },
  );
}

function applyRpcEvent(state: TaskState, event: RpcEvent, now: string): TaskStepResult {
  if (!isActiveTaskStatus(state.snapshot.status)) {
    return noop(state);
  }

  switch (event.type) {
    case "tool_execution_start": {
      const startEvent = event as Extract<RpcEvent, { type: "tool_execution_start" }>;
      const activity: ToolActivity = {
        toolCallId: startEvent.toolCallId,
        toolName: startEvent.toolName,
        argsSummary: summarizeArgs(startEvent.args),
        status: "running",
      };
      const recentTools = [...state.snapshot.recentTools, activity].slice(-MAX_RECENT_TOOLS);
      const toolCount = (state.snapshot.toolCount ?? state.snapshot.recentTools.length) + 1;
      return persistTransition(state, { recentTools, toolCount }, now);
    }

    case "tool_execution_end": {
      const endEvent = event as Extract<RpcEvent, { type: "tool_execution_end" }>;
      const idx = state.snapshot.recentTools.findIndex(
        (t) => t.toolCallId === endEvent.toolCallId,
      );
      if (idx === -1) {
        return noop(state);
      }
      const existing = state.snapshot.recentTools[idx]!;
      const updatedEntry: ToolActivity = {
        ...existing,
        status: endEvent.isError ? "error" : "completed",
        ...(typeof endEvent.durationMs === "number" ? { durationMs: endEvent.durationMs } : {}),
      };
      const recentTools = state.snapshot.recentTools.slice();
      recentTools[idx] = updatedEntry;
      return persistTransition(state, { recentTools }, now);
    }

    case "message_start": {
      const msgEvent = event as Extract<RpcEvent, { type: "message_start" }>;
      if (msgEvent.message?.role === "assistant") {
        return {
          state: { ...state, textBlocks: new Map() },
          persist: false,
          settledNow: false,
        };
      }
      return noop(state);
    }

    case "message_update": {
      const updateEvent = event as Extract<RpcEvent, { type: "message_update" }>;
      let changed = false;
      let stats = state.snapshot.stats;
      let lastAssistantText = state.snapshot.lastAssistantText;
      let nextBlocks: Map<number, string> | null = null;

      if (updateEvent.usage) {
        stats = mergeUsageIntoStats(stats, updateEvent.usage);
        changed = true;
      }

      const inner = updateEvent.assistantMessageEvent;
      if (inner && typeof inner.contentIndex === "number") {
        if (inner.type === "text_delta" && typeof inner.delta === "string") {
          nextBlocks = new Map(state.textBlocks);
          const prev = nextBlocks.get(inner.contentIndex) ?? "";
          nextBlocks.set(inner.contentIndex, prev + inner.delta);
          lastAssistantText = joinTextBlocks(nextBlocks);
          changed = true;
        } else if (inner.type === "text_end" && typeof inner.content === "string") {
          nextBlocks = new Map(state.textBlocks);
          nextBlocks.set(inner.contentIndex, inner.content);
          lastAssistantText = joinTextBlocks(nextBlocks);
          changed = true;
        }
      }

      if (!changed) {
        return noop(state);
      }
      return persistTransition(
        state,
        { stats, lastAssistantText },
        now,
        nextBlocks ? { textBlocks: nextBlocks } : undefined,
      );
    }

    case "message_end": {
      const endEvent = event as Extract<RpcEvent, { type: "message_end" }>;
      const msg = endEvent.message;
      if (msg?.role !== "assistant") {
        return noop(state);
      }
      const text = extractAssistantText(msg);
      const lastAssistantText = text !== null ? text : state.snapshot.lastAssistantText;
      const stats = msg.usage ? mergeUsageIntoStats(state.snapshot.stats, msg.usage) : state.snapshot.stats;
      const lastAssistantError =
        msg.stopReason === "error"
          ? msg.errorMessage ?? "Assistant turn ended with error"
          : null;
      return persistTransition(
        state,
        { lastAssistantText, stats },
        now,
        { lastAssistantError },
      );
    }

    case "auto_retry_start":
      return {
        state: { ...state, lastAssistantError: null },
        persist: false,
        settledNow: false,
      };

    case "auto_retry_end": {
      const retryEnd = event as Extract<RpcEvent, { type: "auto_retry_end" }>;
      if (retryEnd.success === false && retryEnd.finalError) {
        return {
          state: { ...state, lastAssistantError: retryEnd.finalError },
          persist: false,
          settledNow: false,
        };
      }
      return noop(state);
    }

    case "agent_settled": {
      const settledEvent = event as Extract<RpcEvent, { type: "agent_settled" }>;
      const effect: TaskStepEffect = { type: "fetch_session_stats", epoch: state.epoch };
      if (settledEvent.aborted) {
        return settleTask(state, "aborted", null, now, { effect });
      }
      if (state.lastAssistantError) {
        return settleTask(state, "failed", state.lastAssistantError, now, { effect });
      }
      return settleTask(state, "completed", null, now, { effect });
    }

    default:
      return noop(state);
  }
}

function applyUiRequest(
  state: TaskState,
  request: RpcExtensionUIRequest,
  now: string,
): TaskStepResult {
  if (!isActiveTaskStatus(state.snapshot.status) || !isBlockingUiMethod(request.method)) {
    return noop(state);
  }

  const pendingUiRequest: PendingUiRequest = {
    requestId: request.id,
    method: request.method,
    ...(typeof request.title === "string" ? { title: request.title } : {}),
    ...(typeof request.message === "string" ? { message: request.message } : {}),
    ...(Array.isArray(request.options)
      ? { options: request.options.map((o) => String(o)) }
      : {}),
    ...(typeof request.placeholder === "string" ? { placeholder: request.placeholder } : {}),
    ...(typeof request.prefill === "string" ? { prefill: request.prefill } : {}),
    ...(typeof request.timeout === "number" ? { timeout: request.timeout } : {}),
    requestedAt: now,
  };

  return persistTransition(
    state,
    { status: "needs_input", pendingUiRequest },
    now,
  );
}

function applyRespond(
  state: TaskState,
  input: Extract<TaskInput, { kind: "respond" }>,
  now: string,
): TaskStepResult {
  const { taskId, status, pendingUiRequest } = state.snapshot;
  if (status !== "needs_input" || !pendingUiRequest) {
    throw new Error(`Task ${taskId} is not awaiting input (status: ${status})`);
  }

  if (input.requestId !== undefined && input.requestId !== pendingUiRequest.requestId) {
    throw new Error(
      `Request ID mismatch for task ${taskId}: expected '${pendingUiRequest.requestId}', got '${input.requestId}'`,
    );
  }

  const response = buildUiResponse(pendingUiRequest, input);
  return persistTransition(
    state,
    { status: "running", pendingUiRequest: null },
    now,
    undefined,
    { effect: { type: "rpc_ui_response", response } },
  );
}

function applySend(
  state: TaskState,
  mode: SendMode,
  forceReopen: boolean,
  now: string,
): TaskStepResult {
  if (state.snapshot.status === "needs_input") {
    throw new Error(
      `Cannot send message while task ${state.snapshot.taskId} is awaiting extension UI input (needs_input); respond via pi_respond first.`,
    );
  }

  if (state.snapshot.status === "running" && !forceReopen) {
    return noop(state, { type: "rpc_queued", command: mode });
  }

  return persistTransition(
    state,
    {
      status: "running",
      error: null,
      pendingUiRequest: null,
    },
    now,
    {
      epoch: state.epoch + 1,
      textBlocks: new Map(),
      lastAssistantError: null,
    },
    { effect: { type: "rpc_prompt" } },
  );
}

function applyPromptOutcome(
  state: TaskState,
  outcome: PromptDisposition | { error: string },
  now: string,
): TaskStepResult {
  if (!isActiveTaskStatus(state.snapshot.status)) {
    return noop(state);
  }
  if (typeof outcome === "object") {
    return settleTask(state, "failed", outcome.error, now);
  }
  if (outcome === "handled") {
    return settleTask(state, "completed", null, now);
  }
  return noop(state);
}

function applyAbort(state: TaskState, terminate: boolean, now: string): TaskStepResult {
  if (!isActiveTaskStatus(state.snapshot.status)) {
    return noop(state);
  }
  if (terminate) {
    return settleTask(state, "aborted", null, now, { incrementEpoch: true });
  }
  return noop(state, { type: "rpc_abort" });
}

function applyWorkerExit(state: TaskState, exitInfo: PiExitInfo, now: string): TaskStepResult {
  if (!isActiveTaskStatus(state.snapshot.status)) {
    return noop(state);
  }
  const exitDetail = exitInfo.signal
    ? `signal ${exitInfo.signal}`
    : `exit code ${exitInfo.code ?? "unknown"}`;
  const stderrSnippet = exitInfo.stderr.trim();
  const error = stderrSnippet
    ? `Pi Worker exited unexpectedly (${exitDetail}): ${stderrSnippet}`
    : `Pi Worker exited unexpectedly (${exitDetail})`;
  return settleTask(state, "failed", error, now);
}

function applySessionStats(
  state: TaskState,
  stats: RpcSessionStats,
  epoch: number,
  now: string,
): TaskStepResult {
  // Ignore stats from earlier turns or if a follow-up reopened the task.
  if (epoch !== state.epoch || isActiveTaskStatus(state.snapshot.status)) {
    return noop(state);
  }
  return persistTransition(
    state,
    { stats: mergeSessionStats(state.snapshot.stats, stats) },
    now,
  );
}

function buildUiResponse(
  pending: PendingUiRequest,
  input: Extract<TaskInput, { kind: "respond" }>,
): RpcExtensionUIResponse {
  if (input.cancelled === true) {
    return {
      type: "extension_ui_response",
      id: pending.requestId,
      cancelled: true,
    };
  }

  if (pending.method === "confirm") {
    if (typeof input.confirmed !== "boolean") {
      throw new Error(
        `Pending 'confirm' dialog (${pending.requestId}) requires 'confirmed' boolean or 'cancelled: true'`,
      );
    }
    return {
      type: "extension_ui_response",
      id: pending.requestId,
      confirmed: input.confirmed,
    };
  }

  if (typeof input.value !== "string") {
    throw new Error(
      `Pending '${pending.method}' dialog (${pending.requestId}) requires 'value' string or 'cancelled: true'`,
    );
  }
  return {
    type: "extension_ui_response",
    id: pending.requestId,
    value: input.value,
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

function joinTextBlocks(blocks: ReadonlyMap<number, string>): string {
  return Array.from(blocks.entries())
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join("");
}

function mergeUsageIntoStats(existing: TaskStats | null, usage: RpcUsage): TaskStats {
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

function mergeSessionStats(existing: TaskStats | null, stats: RpcSessionStats): TaskStats {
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

/** Supported Pi thinking levels. */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type PromptDisposition = "started" | "queued" | "handled";
export type QueuedInputDisposition = "queued" | "handled";

export interface RpcUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface RpcSessionStats {
  sessionFile?: string;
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
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export interface RpcSessionState {
  model?: { id: string; provider?: string; name?: string };
  thinkingLevel?: ThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
  pendingMessageCount: number;
}

export type RpcCommand =
  | {
      id?: string;
      type: "prompt";
      message: string;
      streamingBehavior?: "steer" | "followUp";
    }
  | { id?: string; type: "steer"; message: string }
  | { id?: string; type: "follow_up"; message: string }
  | { id?: string; type: "abort" }
  | { id?: string; type: "get_state" }
  | { id?: string; type: "get_last_assistant_text" }
  | { id?: string; type: "get_session_stats" }
  | { id?: string; type: "set_session_name"; name: string };

export type RpcResponse =
  | {
      id?: string;
      type: "response";
      command: "prompt";
      success: true;
      data: { disposition: PromptDisposition };
    }
  | {
      id?: string;
      type: "response";
      command: "steer" | "follow_up";
      success: true;
      data: { disposition: QueuedInputDisposition };
    }
  | {
      id?: string;
      type: "response";
      command: "get_state";
      success: true;
      data: RpcSessionState;
    }
  | {
      id?: string;
      type: "response";
      command: "get_session_stats";
      success: true;
      data: RpcSessionStats;
    }
  | {
      id?: string;
      type: "response";
      command: "get_last_assistant_text";
      success: true;
      data: { text: string | null };
    }
  | {
      id?: string;
      type: "response";
      command: string;
      success: true;
      data?: Record<string, unknown>;
    }
  | {
      id?: string;
      type: "response";
      command: string;
      success: false;
      error: string;
    };

export interface AssistantMessageEvent {
  type: string;
  contentIndex?: number;
  delta?: string;
  content?: string;
  id?: string;
  toolName?: string;
  reason?: string;
  error?: unknown;
}

export interface AgentMessageLike {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  usage?: RpcUsage;
}

export type RpcEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages?: AgentMessageLike[]; willRetry?: boolean }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "turn_start" }
  | { type: "turn_end"; message?: AgentMessageLike; toolResults?: unknown[] }
  | { type: "message_start"; message?: AgentMessageLike }
  | {
      type: "message_update";
      usage?: RpcUsage;
      assistantMessageEvent?: AssistantMessageEvent;
    }
  | { type: "message_end"; message?: AgentMessageLike }
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args?: unknown;
    }
  | {
      type: "tool_execution_update";
      toolCallId: string;
      toolName: string;
      args?: unknown;
      partialResult?: unknown;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result?: unknown;
      isError?: boolean;
      durationMs?: number;
    }
  | {
      type: "auto_retry_start";
      attempt?: number;
      maxAttempts?: number;
      delayMs?: number;
      errorMessage?: string;
    }
  | {
      type: "auto_retry_end";
      success?: boolean;
      attempt?: number;
      finalError?: string;
    }
  | { type: "compaction_start"; reason?: string }
  | { type: "compaction_end"; aborted?: boolean; willRetry?: boolean; errorMessage?: string }
  | { type: "extension_error"; extensionPath?: string; event?: string; error?: string }
  | { type: string; [key: string]: unknown };

export type BlockingUiMethod = "select" | "confirm" | "input" | "editor";

export const BLOCKING_UI_METHODS: ReadonlySet<string> = new Set<BlockingUiMethod>([
  "select",
  "confirm",
  "input",
  "editor",
]);

export function isBlockingUiMethod(method: string): method is BlockingUiMethod {
  return BLOCKING_UI_METHODS.has(method);
}

export type RpcExtensionUIRequest = {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  notifyType?: "info" | "warning" | "error";
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: "aboveEditor" | "belowEditor";
  text?: string;
  [key: string]: unknown;
};

export type RpcExtensionUIResponse =
  | {
      type: "extension_ui_response";
      id: string;
      value: string;
    }
  | {
      type: "extension_ui_response";
      id: string;
      confirmed: boolean;
    }
  | {
      type: "extension_ui_response";
      id: string;
      cancelled: true;
    };

export type RpcRecord = RpcResponse | RpcExtensionUIRequest | RpcEvent;

export function isRpcResponse(record: unknown): record is RpcResponse {
  return (
    typeof record === "object" &&
    record !== null &&
    (record as { type?: unknown }).type === "response"
  );
}

export function isExtensionUiRequest(record: unknown): record is RpcExtensionUIRequest {
  return (
    typeof record === "object" &&
    record !== null &&
    (record as { type?: unknown }).type === "extension_ui_request"
  );
}

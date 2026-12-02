import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MODEL_TIERS } from "../core/model-policy.ts";
import { normalizeConversationId } from "../core/task-lifecycle.ts";
import { WorkerManager } from "../core/worker-manager.ts";
import { THINKING_LEVELS } from "../rpc/rpc-types.ts";

const ThinkingSchema = z.enum(THINKING_LEVELS);

const ModelSlotSchema = z.object({
  provider: z.string().optional().describe("Optional Pi provider name or pattern."),
  model: z.string().optional().describe("Optional Pi model name or pattern."),
  thinking: ThinkingSchema.optional().describe("Optional Pi thinking level."),
});

const ModelPolicySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("tiered"),
    tiers: z
      .object({
        light: ModelSlotSchema.optional(),
        standard: ModelSlotSchema.optional(),
        heavy: ModelSlotSchema.optional(),
      })
      .optional()
      .describe("Optional provider/model/thinking slots per workload tier."),
  }),
  z.object({
    mode: z.literal("fixed"),
    fixed: ModelSlotSchema.optional().describe(
      "Provider/model/thinking slot applied to every Pi Worker.",
    ),
  }),
  z.object({ mode: z.literal("pi-default") }),
]);

function formatJsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function formatErrorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/** Safely read an Antigravity conversation ID from the MCP request `_meta` envelope. */
function extractMetaConversationId(extra: unknown): string | undefined {
  if (typeof extra !== "object" || extra === null) return undefined;
  const meta = (extra as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  return normalizeConversationId((meta as { conversationId?: unknown }).conversationId);
}

/** Create and configure the agy-orchestrates-pi MCP server instance. */
export function createAgyOrchestratesPiServer(manager: WorkerManager = new WorkerManager()): {
  server: McpServer;
  manager: WorkerManager;
} {
  const server = new McpServer({
    name: "agy-orchestrates-pi",
    version: "0.1.0",
  });

  server.registerTool(
    "pi_dispatch",
    {
      description:
        "Dispatch an asynchronous coding Delegation Task to a headless Pi Worker and return immediately with its taskId, initial status, and sandbox-safe waitCommand.",
      inputSchema: {
        prompt: z.string().min(1).describe("Coding task instructions for the Pi Worker."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Working directory for the Pi Worker (defaults to current working directory)."),
        name: z.string().min(1).optional().describe("Optional display name for the task."),
        conversationId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional Antigravity conversation ID that owns this task, used to isolate parallel conversations in the same project.",
          ),
        tier: z
          .enum(MODEL_TIERS)
          .optional()
          .describe(
            'Optional workload tier for tiered Model Policies (defaults to "standard").',
          ),
        usePiDefault: z
          .boolean()
          .optional()
          .describe(
            "When true, bypass the Model Policy for this task and let Pi use its own provider/model/thinking defaults.",
          ),
        model: z.string().min(1).optional().describe("Optional Pi --model pattern override."),
        provider: z.string().min(1).optional().describe("Optional Pi --provider override."),
        thinking: ThinkingSchema.optional().describe("Optional Pi --thinking level override."),
        tools: z
          .union([z.string().min(1), z.array(z.string().min(1))])
          .optional()
          .describe("Optional Pi --tools allowlist or +name/-name modifiers."),
        appendSystemPrompt: z
          .string()
          .min(1)
          .optional()
          .describe("Optional text or path passed via --append-system-prompt."),
        ephemeral: z
          .boolean()
          .optional()
          .describe("When true, pass --no-session so the session is not persisted."),
        worktree: z
          .boolean()
          .optional()
          .describe(
            "When true, allocate an isolated git branch (agy-orchestrates-pi/<taskId>) and Worktree under the runtime state directory for parallel Pi Workers.",
          ),
      },
    },
    async (args, extra) => {
      try {
        const result = await manager.dispatch({
          ...args,
          conversationId:
            args.conversationId ?? extractMetaConversationId(extra),
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_send",
    {
      description:
        "Send a follow-up prompt or mid-run steering/follow-up message to an existing Pi Worker.",
      inputSchema: {
        taskId: z.string().min(1).describe("Target Delegation Task ID."),
        message: z.string().min(1).describe("Follow-up or steering message to deliver."),
        mode: z
          .enum(["follow_up", "steer"])
          .optional()
          .describe(
            "Mid-run delivery mode when worker is actively streaming (defaults to follow_up). Automatically sends prompt when worker is idle/settled/aborted.",
          ),
      },
    },
    async (args) => {
      try {
        const result = await manager.send(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_respond",
    {
      description:
        "Respond to a pending blocking extension UI dialog (select, confirm, input, editor) for a Pi Worker in needs_input state, resuming execution and returning a fresh waitCommand.",
      inputSchema: {
        taskId: z.string().min(1).describe("Task ID awaiting input."),
        requestId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional pending extension UI request ID to verify against."),
        value: z
          .string()
          .optional()
          .describe("Text or option value for select, input, or editor dialogs."),
        confirmed: z
          .boolean()
          .optional()
          .describe("Boolean decision for confirm dialogs."),
        cancelled: z
          .boolean()
          .optional()
          .describe("When true, cancel/dismiss the pending dialog."),
      },
    },
    async (args) => {
      try {
        const result = await manager.respond(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_status",
    {
      description:
        "Inspect a single Delegation Task by taskId or list tasks filtered by workspace cwd.",
      inputSchema: {
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe("Specific task ID to inspect. Omit to list tasks."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Workspace directory filter when listing tasks."),
        conversationId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional Antigravity conversation ID filter when listing tasks.",
          ),
        verbose: z
          .boolean()
          .optional()
          .describe(
            "When true, list tasks include full snapshots (recentTools, lastAssistantText); by default listings are compact summaries.",
          ),
      },
    },
    async (args) => {
      try {
        const result = await manager.status(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_abort",
    {
      description:
        "Abort an in-flight Delegation Task while keeping the Pi Worker alive by default, or terminate the subprocess when terminate is true.",
      inputSchema: {
        taskId: z.string().min(1).describe("Target Delegation Task ID to abort."),
        terminate: z
          .boolean()
          .optional()
          .describe("When true, forcefully close/terminate the Pi Worker subprocess."),
      },
    },
    async (args) => {
      try {
        const result = await manager.abort(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_cleanup",
    {
      description:
        "Gracefully shut down finished or idle Pi Workers via stdin EOF (with SIGTERM/SIGKILL fallback), filtered by taskId or workspace cwd.",
      inputSchema: {
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe("Specific task ID to clean up. Omit to clean up completed/idle tasks."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Workspace directory filter when cleaning up multiple tasks."),
        conversationId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional Antigravity conversation ID filter when cleaning up multiple tasks.",
          ),
        force: z
          .boolean()
          .optional()
          .describe(
            "When true, also abort/terminate active running tasks and force-remove dirty worktrees or unmerged branches.",
          ),
        removeWorktree: z
          .boolean()
          .optional()
          .describe("When true, remove the git Worktree directory for worktree-backed tasks."),
        deleteBranch: z
          .boolean()
          .optional()
          .describe(
            "When true, delete the task branch (agy-orchestrates-pi/<taskId>) without auto-merging (uses safe -d unless force is true).",
          ),
      },
    },
    async (args) => {
      try {
        const result = await manager.cleanup(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    "pi_model_policy",
    {
      description:
        "Inspect, persist, or clear the effective Model Policy (tiered, fixed, or pi-default provider/model/thinking assignment) for the current project or global scope, with optional best-effort `pi --list-models` discovery.",
      inputSchema: {
        action: z
          .enum(["get", "set", "clear"])
          .describe("Read the effective policy, persist one, or clear a stored scope."),
        scope: z
          .enum(["project", "global"])
          .optional()
          .describe(
            "Scope for set/clear (defaults to project). Project keys resolve to the canonical main git repository root.",
          ),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Working directory used to resolve the project key (defaults to the MCP server working directory).",
          ),
        policy: ModelPolicySchema.optional().describe(
          "Policy payload for action=set. Each provider/model/thinking field and each tier is independently optional.",
        ),
        includeAvailableModels: z
          .boolean()
          .optional()
          .describe(
            "For action=get, best-effort `pi --list-models` discovery. Degrades gracefully when pi is missing, slow, or failing.",
          ),
      },
    },
    async (args) => {
      try {
        const result = await manager.manageModelPolicy(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  return { server, manager };
}

async function main(): Promise<void> {
  const { server, manager } = createAgyOrchestratesPiServer();
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await manager.shutdown();
    await server.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
  transport.onclose = () => {
    void shutdown().finally(() => process.exit(0));
  };

  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`agy-orchestrates-pi mcp-server fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});

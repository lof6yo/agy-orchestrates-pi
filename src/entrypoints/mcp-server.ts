import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { WorkerManager } from "../core/worker-manager.ts";

const ThinkingSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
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

/** Create and configure the pi-bridge MCP server instance. */
export function createPiBridgeServer(manager: WorkerManager = new WorkerManager()): {
  server: McpServer;
  manager: WorkerManager;
} {
  const server = new McpServer({
    name: "pi-bridge",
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
        offline: z
          .boolean()
          .optional()
          .describe("When true, pass --offline to disable network catalog refreshes."),
      },
    },
    async (args) => {
      try {
        const result = await manager.dispatch(args);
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
      },
    },
    async (args) => {
      try {
        const result = manager.status(args);
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  return { server, manager };
}

async function main(): Promise<void> {
  const { server, manager } = createPiBridgeServer();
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
  process.stderr.write(`pi-bridge mcp-server fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

interface TestContext {
  tempDir: string;
  stateDir: string;
  fakePiPath: string;
  client: Client;
  transport: StdioClientTransport;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createFakePi(dir: string, scriptBody: string): string {
  const filePath = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(
    filePath,
    `#!/usr/bin/env node\nprocess.stdin.on("end", () => process.exit(0));\n${scriptBody}\n`,
    { mode: 0o755 },
  );
  return filePath;
}

async function startMcpHarness(
  fakePiScript: string,
  options: { useDistBundle?: boolean } = {},
): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-test-"));
  const stateDir = path.join(tempDir, "state");
  const fakePiPath = createFakePi(tempDir, fakePiScript);

  const serverEntry = path.resolve(
    options.useDistBundle ? "dist/mcp-server.js" : "src/entrypoints/mcp-server.ts",
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      PI_BIN: fakePiPath,
      AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
      // Keep spawn-argument assertions independent of any user-level Model Policy.
      AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE: path.join(tempDir, "model-policy.json"),
    },
  });

  const client = new Client({ name: "agy-orchestrates-pi-test-client", version: "1.0.0" });
  await client.connect(transport);

  cleanups.push(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return { tempDir, stateDir, fakePiPath, client, transport };
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const first = content[0];
  assert.ok(first && first.type === "text" && typeof first.text === "string");
  return JSON.parse(first.text) as T;
}

async function waitForStatus<T extends { status: string }>(
  client: Client,
  taskId: string,
  predicate: (snap: T) => boolean,
): Promise<T> {
  let latest: T | null = null;
  for (let i = 0; i < 60; i++) {
    const res = await client.callTool({
      name: "pi_status",
      arguments: { taskId },
    });
    const parsed = parseToolJson<T>(res);
    latest = parsed;
    if (predicate(parsed)) return parsed;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`Timed out waiting for task ${taskId}; latest status: ${JSON.stringify(latest)}`);
}

describe("MCP pi_dispatch and pi_status", () => {
  it("dispatches a task, persists atomic state, and settles to completed with tools, output, and stats", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");

            setTimeout(() => {
              const events = [
                { type: "agent_start" },
                { type: "turn_start" },
                {
                  type: "tool_execution_start",
                  toolCallId: "tc-1",
                  toolName: "edit",
                  args: { path: "src/app.ts" }
                },
                {
                  type: "tool_execution_end",
                  toolCallId: "tc-1",
                  toolName: "edit",
                  result: { content: [{ type: "text", text: "ok" }] },
                  isError: false,
                  durationMs: 12
                },
                {
                  type: "message_update",
                  usage: {
                    input: 120,
                    output: 45,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 165,
                    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 }
                  },
                  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done " }
                },
                {
                  type: "message_update",
                  usage: {
                    input: 120,
                    output: 50,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 170,
                    cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 }
                  },
                  assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Done editing." }
                },
                {
                  type: "message_end",
                  message: {
                    role: "assistant",
                    content: [{ type: "text", text: "Done editing." }],
                    stopReason: "stop",
                    usage: {
                      input: 120,
                      output: 50,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 170,
                      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 }
                    }
                  }
                },
                { type: "agent_end", messages: [], willRetry: false },
                { type: "agent_settled", aborted: false }
              ];
              for (const ev of events) {
                process.stdout.write(JSON.stringify(ev) + "\\n");
              }
            }, 60);
          } else if (cmd.type === "get_session_stats") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "get_session_stats",
              success: true,
              data: {
                sessionId: "sess-1",
                userMessages: 1,
                assistantMessages: 1,
                toolCalls: 1,
                toolResults: 1,
                totalMessages: 2,
                tokens: { input: 120, output: 50, cacheRead: 0, cacheWrite: 0, total: 170 },
                cost: 0.003
              }
            }) + "\\n");
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: {
        prompt: "Update app.ts",
        cwd: ctx.tempDir,
        name: "app-update",
      },
    });
    assert.notEqual(dispatchRes.isError, true);

    const dispatched = parseToolJson<{
      taskId: string;
      status: string;
      cwd: string;
      name?: string;
      pid: number;
    }>(dispatchRes);

    assert.ok(dispatched.taskId.length > 0);
    assert.equal(dispatched.status, "running");
    assert.equal(dispatched.cwd, ctx.tempDir);
    assert.equal(dispatched.name, "app-update");
    assert.ok(typeof dispatched.pid === "number" && dispatched.pid > 0);

    const tasksDir = path.join(ctx.stateDir, "tasks");
    const files = fs.readdirSync(tasksDir);
    assert.ok(files.includes(`${dispatched.taskId}.json`));
    assert.equal(files.some((f) => f.endsWith(".tmp")), false);

    type StatusResponse = {
      taskId: string;
      status: string;
      seq: number;
      lastAssistantText: string | null;
      recentTools: Array<{ toolName: string; status: string; durationMs?: number }>;
      stats: { tokens?: { total?: number }; cost?: number } | null;
    };

    const statusData = await waitForStatus<StatusResponse>(
      ctx.client,
      dispatched.taskId,
      (s) => s.status === "completed",
    );

    assert.equal(statusData.lastAssistantText, "Done editing.");
    assert.equal(statusData.recentTools.length, 1);
    assert.equal(statusData.recentTools[0]?.toolName, "edit");
    assert.equal(statusData.recentTools[0]?.status, "completed");
    assert.equal(statusData.recentTools[0]?.durationMs, 12);
    assert.equal(statusData.stats?.tokens?.total, 170);
    assert.equal(statusData.stats?.cost, 0.003);
    assert.ok(statusData.seq >= 2);
  });

  it("returns compact pi_status listings by default and full snapshots with verbose, including durationMs", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            if (cmd.message === "stay-running") continue;
            setTimeout(() => {
              const events = [
                {
                  type: "tool_execution_start",
                  toolCallId: "tc-status-1",
                  toolName: "edit",
                  args: { path: "src/app.ts" }
                },
                {
                  type: "tool_execution_end",
                  toolCallId: "tc-status-1",
                  toolName: "edit",
                  result: { content: [{ type: "text", text: "ok" }] },
                  isError: false,
                  durationMs: 9
                },
                {
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Compact status complete." }]
                  }
                },
                { type: "agent_settled", aborted: false }
              ];
              for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");
            }, 30);
          }
        }
      });
    `);

    const completedRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "finish", cwd: ctx.tempDir, name: "status-complete" },
    });
    const completed = parseToolJson<{ taskId: string }>(completedRes);
    const runningRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "stay-running", cwd: ctx.tempDir },
    });
    const running = parseToolJson<{ taskId: string }>(runningRes);

    await waitForStatus<{ status: string }>(
      ctx.client,
      completed.taskId,
      (snapshot) => snapshot.status === "completed",
    );

    type CompactStatus = {
      taskId: string;
      name?: string;
      status: string;
      cwd: string;
      durationMs: number;
      toolCount: number;
      lastTool?: string;
      error: string | null;
      recentTools?: unknown;
      lastAssistantText?: unknown;
    };
    type StatusList = { summary: string; tasks: CompactStatus[] };

    const compactList = parseToolJson<StatusList>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { cwd: ctx.tempDir },
      }),
    );
    assert.match(compactList.summary, /2 tasks:/);
    assert.match(compactList.summary, /1 running/);
    assert.match(compactList.summary, /1 completed/);
    assert.equal(compactList.tasks.length, 2);

    const compactCompleted = compactList.tasks.find((task) => task.taskId === completed.taskId);
    assert.ok(compactCompleted);
    assert.equal(compactCompleted.status, "completed");
    assert.equal(compactCompleted.name, "status-complete");
    assert.equal(compactCompleted.cwd, ctx.tempDir);
    assert.equal(compactCompleted.toolCount, 1);
    assert.equal(compactCompleted.lastTool, "edit");
    assert.equal(typeof compactCompleted.durationMs, "number");
    assert.ok(compactCompleted.durationMs >= 0);
    assert.equal("recentTools" in compactCompleted, false);
    assert.equal("lastAssistantText" in compactCompleted, false);

    const compactRunning = compactList.tasks.find((task) => task.taskId === running.taskId);
    assert.ok(compactRunning);
    assert.equal(compactRunning.status, "running");
    assert.equal(compactRunning.toolCount, 0);
    assert.equal(typeof compactRunning.durationMs, "number");
    assert.equal("recentTools" in compactRunning, false);
    assert.equal("lastAssistantText" in compactRunning, false);

    const single = parseToolJson<{
      status: string;
      durationMs: number;
      recentTools: unknown[];
      lastAssistantText: string | null;
    }>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { taskId: completed.taskId },
      }),
    );
    assert.equal(single.status, "completed");
    assert.equal(typeof single.durationMs, "number");
    assert.ok(single.durationMs >= 0);
    assert.equal(single.lastAssistantText, "Compact status complete.");

    const verboseList = parseToolJson<{
      summary: string;
      tasks: Array<{
        taskId: string;
        status: string;
        durationMs: number;
        recentTools: Array<{ toolName: string }>;
        lastAssistantText: string | null;
      }>;
    }>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { cwd: ctx.tempDir, verbose: true },
      }),
    );
    assert.match(verboseList.summary, /2 tasks:/);
    const verboseCompleted = verboseList.tasks.find(
      (task) => task.taskId === completed.taskId,
    );
    assert.ok(verboseCompleted);
    assert.equal(verboseCompleted.recentTools.length, 1);
    assert.equal(verboseCompleted.recentTools[0]?.toolName, "edit");
    assert.equal(verboseCompleted.lastAssistantText, "Compact status complete.");
    assert.equal(typeof verboseCompleted.durationMs, "number");
  });

  it("settles immediately to completed when prompt disposition is handled", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "handled" }
            }) + "\\n");
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "/my-extension-cmd", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{
      taskId: string;
      status: string;
      disposition: string;
    }>(dispatchRes);

    assert.equal(dispatched.disposition, "handled");
    assert.equal(dispatched.status, "completed");

    const statusRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { taskId: dispatched.taskId },
    });
    const statusData = parseToolJson<{ status: string }>(statusRes);
    assert.equal(statusData.status, "completed");
  });

  it("keeps running on agent_end with retry until agent_settled and preserves U+2028/U+2029", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");

            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "agent_end",
                messages: [],
                willRetry: true
              }) + "\\n");
              process.stdout.write(JSON.stringify({
                type: "auto_retry_start",
                attempt: 1,
                maxAttempts: 3,
                delayMs: 50,
                errorMessage: "rate limited"
              }) + "\\n");
            }, 30);

            setTimeout(() => {
              const text = "First\\u2028Second\\u2029Third";
              // Write raw U+2028 and U+2029 characters inside JSON string
              const rawJson = '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"First\u2028Second\u2029Third"}]}}\\n';
              process.stdout.write(rawJson);
              process.stdout.write(JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            }, 180);
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Handle retry", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string }>(dispatchRes);

    // Wait past agent_end (30ms) + retry start, before agent_settled (180ms)
    await new Promise((r) => setTimeout(r, 90));
    const midRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { taskId: dispatched.taskId },
    });
    const midStatus = parseToolJson<{ status: string }>(midRes);
    assert.equal(midStatus.status, "running");

    const finalStatus = await waitForStatus<{
      status: string;
      lastAssistantText: string | null;
    }>(ctx.client, dispatched.taskId, (s) => s.status === "completed");

    assert.equal(finalStatus.lastAssistantText, "First\u2028Second\u2029Third");
  });

  it("inherits defaults by omitting overrides and forwards optional overrides when provided", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      const argvJson = JSON.stringify(process.argv.slice(2));
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: argvJson }] }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
          }
        }
      });
    `);

    const toolsList = await ctx.client.listTools();
    const dispatchTool = toolsList.tools.find((t) => t.name === "pi_dispatch");
    assert.ok(dispatchTool);
    const props = (dispatchTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    assert.equal("offline" in props, false, "pi_dispatch schema must not expose offline override");

    // 1. Default dispatch
    const defRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "default", cwd: ctx.tempDir },
    });
    const defTask = parseToolJson<{ taskId: string }>(defRes);
    const defStatus = await waitForStatus<{ status: string; lastAssistantText: string }>(
      ctx.client,
      defTask.taskId,
      (s) => s.status === "completed",
    );
    assert.deepEqual(JSON.parse(defStatus.lastAssistantText), ["--mode", "rpc"]);

    // 2. Override dispatch
    const ovrRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: {
        prompt: "override",
        cwd: ctx.tempDir,
        name: "custom-run",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        thinking: "high",
        tools: ["read", "edit"],
        appendSystemPrompt: "Be concise.",
        ephemeral: true,
      },
    });
    const ovrTask = parseToolJson<{ taskId: string }>(ovrRes);
    const ovrStatus = await waitForStatus<{ status: string; lastAssistantText: string }>(
      ctx.client,
      ovrTask.taskId,
      (s) => s.status === "completed",
    );
    assert.deepEqual(JSON.parse(ovrStatus.lastAssistantText), [
      "--mode",
      "rpc",
      "--no-session",
      "--name",
      "custom-run",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet-4-5",
      "--thinking",
      "high",
      "--tools",
      "read,edit",
      "--append-system-prompt",
      "Be concise.",
    ]);
  });

  it("filters pi_status task listings by workspace cwd and records stderr on unexpected exit", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            if (cmd.message === "crash") {
              process.stderr.write("fatal provider auth error\\n");
              setTimeout(() => process.exit(2), 30);
            } else {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 30);
            }
          }
        }
      });
    `);

    const wsA = path.join(ctx.tempDir, "ws-a");
    const wsASub = path.join(wsA, "packages", "app");
    const wsAPrefix = path.join(ctx.tempDir, "ws-a-other");
    const wsB = path.join(ctx.tempDir, "ws-b");
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsASub, { recursive: true });
    fs.mkdirSync(wsAPrefix);
    fs.mkdirSync(wsB);

    const resA = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "ok", cwd: wsA },
    });
    const taskA = parseToolJson<{ taskId: string }>(resA);

    const resASub = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "ok-sub", cwd: wsASub },
    });
    const taskASub = parseToolJson<{ taskId: string }>(resASub);

    const resAPrefix = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "ok-prefix", cwd: wsAPrefix },
    });
    const taskAPrefix = parseToolJson<{ taskId: string }>(resAPrefix);

    const resB = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "crash", cwd: wsB },
    });
    const taskB = parseToolJson<{ taskId: string }>(resB);

    await waitForStatus<{ status: string }>(ctx.client, taskA.taskId, (s) => s.status === "completed");
    await waitForStatus<{ status: string }>(ctx.client, taskASub.taskId, (s) => s.status === "completed");
    await waitForStatus<{ status: string }>(ctx.client, taskAPrefix.taskId, (s) => s.status === "completed");
    const failedB = await waitForStatus<{ status: string; error: string | null }>(
      ctx.client,
      taskB.taskId,
      (s) => s.status === "failed",
    );
    assert.ok(failedB.error?.includes("exit code 2"));
    assert.ok(failedB.error?.includes("fatal provider auth error"));

    // Workspace-filtered listing includes workspace root and subdirectories, excluding sibling prefixes
    const listARes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { cwd: wsA },
    });
    const listA = parseToolJson<{ tasks: Array<{ taskId: string }> }>(listARes);
    assert.deepEqual(
      new Set(listA.tasks.map((t) => t.taskId)),
      new Set([taskA.taskId, taskASub.taskId]),
    );

    const listAllRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: {},
    });
    const listAll = parseToolJson<{ tasks: Array<{ taskId: string }> }>(listAllRes);
    assert.equal(listAll.tasks.length, 4);

    // Stale PID reconciliation: write a fake running snapshot with a dead PID
    const deadPidResult = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.equal(deadPidResult.status, 0);
    const staleId = "task-stale01";
    fs.writeFileSync(
      path.join(ctx.stateDir, "tasks", `${staleId}.json`),
      JSON.stringify({
        taskId: staleId,
        cwd: wsA,
        status: "running",
        pid: 99999999,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        seq: 1,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      }),
    );
    const staleRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { taskId: staleId },
    });
    const staleStatus = parseToolJson<{ status: string; error: string | null }>(staleRes);
    assert.equal(staleStatus.status, "failed");
    assert.ok(staleStatus.error?.includes("99999999"));
  });

  it("persists conversationId on dispatch and filters pi_status listings by it", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "handled" }
            }) + "\\n");
          }
        }
      });
    `);

    type DispatchJson = { taskId: string; conversationId?: string; status: string };
    const convA = parseToolJson<DispatchJson>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "/noop-a", cwd: ctx.tempDir, conversationId: "conv-a" },
      }),
    );
    const convB = parseToolJson<DispatchJson>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "/noop-b", cwd: ctx.tempDir, conversationId: "conv-b" },
      }),
    );
    const unowned = parseToolJson<DispatchJson>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "/noop-unowned", cwd: ctx.tempDir },
      }),
    );

    assert.equal(convA.conversationId, "conv-a");
    assert.equal(convB.conversationId, "conv-b");
    assert.equal("conversationId" in unowned, false);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(ctx.stateDir, "tasks", `${convA.taskId}.json`), "utf8"),
    ) as { conversationId?: string };
    assert.equal(persisted.conversationId, "conv-a");

    type StatusList = { summary: string; tasks: Array<{ taskId: string }> };
    const listA = parseToolJson<StatusList>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { cwd: ctx.tempDir, conversationId: "conv-a" },
      }),
    );
    assert.match(listA.summary, /^1 task:/);
    assert.deepEqual(listA.tasks.map((task) => task.taskId), [convA.taskId]);

    const listB = parseToolJson<StatusList>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { cwd: ctx.tempDir, conversationId: "conv-b" },
      }),
    );
    assert.deepEqual(listB.tasks.map((task) => task.taskId), [convB.taskId]);

    const listAll = parseToolJson<StatusList>(
      await ctx.client.callTool({ name: "pi_status", arguments: { cwd: ctx.tempDir } }),
    );
    assert.equal(listAll.tasks.length, 3);

    const listMissing = parseToolJson<StatusList>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { cwd: ctx.tempDir, conversationId: "conv-missing" },
      }),
    );
    assert.deepEqual(listMissing.tasks, []);
    assert.equal(listMissing.summary, "No tasks found.");

    // Request `_meta` conversation ownership is forwarded when the argument is omitted.
    const metadataTask = parseToolJson<DispatchJson>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "/noop-meta", cwd: ctx.tempDir },
        _meta: { conversationId: "conv-meta" },
      }),
    );
    assert.equal(metadataTask.conversationId, "conv-meta");
  });

  it("runs cleanly from the bundled dist/mcp-server.js artifact", async () => {
    const distPath = path.resolve("dist/mcp-server.js");
    if (!fs.existsSync(distPath)) {
      assert.fail("dist/mcp-server.js must be built before running tests");
    }

    const ctx = await startMcpHarness(
      `
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "handled" }
            }) + "\\n");
          }
        }
      });
    `,
      { useDistBundle: true },
    );

    const res = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "/noop", cwd: ctx.tempDir },
    });
    const data = parseToolJson<{ status: string }>(res);
    assert.equal(data.status, "completed");
  });
});

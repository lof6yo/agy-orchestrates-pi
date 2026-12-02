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

function initTempGitRepo(parentDir: string, name = "repo"): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
  run(["add", "."]);
  run(["commit", "-m", "Initial commit"]);
  return repoDir;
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
  for (let i = 0; i < 80; i++) {
    const res = await client.callTool({
      name: "pi_status",
      arguments: { taskId },
    });
    const parsed = parseToolJson<T>(res);
    latest = parsed;
    if (predicate(parsed)) return parsed;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`Timed out waiting for task ${taskId}; latest status: ${JSON.stringify(latest)}`);
}

describe("MCP pi_send, pi_abort, and pi_cleanup", () => {
  it("keeps non-ephemeral Pi Worker alive across turns for stateful pi_send follow-up", async () => {
    const ctx = await startMcpHarness(
      `
      let buf = "";
      let turn = 0;
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            turn += 1;
            const currentTurn = turn;
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: "Turn " + currentTurn + ": " + cmd.message }]
                }
              }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            }, 30);
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Initial implementation", cwd: ctx.tempDir },
    });
    assert.notEqual(dispatchRes.isError, true);
    const dispatched = parseToolJson<{
      taskId: string;
      status: string;
      pid: number;
      waitCommand?: string;
    }>(dispatchRes);
    assert.equal(dispatched.status, "running");
    assert.ok(dispatched.waitCommand?.includes("wait.mjs"));
    assert.ok(dispatched.waitCommand?.includes(dispatched.taskId));

    const firstDone = await waitForStatus<{
      status: string;
      lastAssistantText: string | null;
      pid: number;
    }>(ctx.client, dispatched.taskId, (s) => s.status === "completed");
    assert.equal(firstDone.lastAssistantText, "Turn 1: Initial implementation");

    const sendRes = await ctx.client.callTool({
      name: "pi_send",
      arguments: {
        taskId: dispatched.taskId,
        message: "Fix edge case in parser",
      },
    });
    assert.notEqual(sendRes.isError, true);
    const sent = parseToolJson<{
      taskId: string;
      status: string;
      command: string;
      disposition: string;
      pid: number;
      waitCommand?: string;
    }>(sendRes);
    assert.equal(sent.taskId, dispatched.taskId);
    assert.equal(sent.command, "prompt");
    assert.equal(sent.disposition, "started");
    assert.equal(sent.status, "running");
    assert.equal(sent.pid, dispatched.pid);
    assert.ok(sent.waitCommand?.includes("wait.mjs"));
    assert.ok(sent.waitCommand?.includes(dispatched.taskId));

    const secondDone = await waitForStatus<{
      status: string;
      lastAssistantText: string | null;
    }>(ctx.client, dispatched.taskId, (s) => s.status === "completed");
    assert.equal(secondDone.lastAssistantText, "Turn 2: Fix edge case in parser");
  });

  it("routes pi_send to steer or follow_up while a Pi Worker is actively streaming", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      const received = [];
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
            process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
          } else if (cmd.type === "steer" || cmd.type === "follow_up") {
            received.push(cmd.type + ":" + cmd.message);
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: cmd.type,
              success: true,
              data: { disposition: "queued" }
            }) + "\\n");
            if (received.length === 2) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: received.join("|") }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 20);
            }
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Long running refactor", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; status: string }>(dispatchRes);
    assert.equal(dispatched.status, "running");

    // 1. Mid-run steer
    const steerRes = await ctx.client.callTool({
      name: "pi_send",
      arguments: {
        taskId: dispatched.taskId,
        message: "Use Map instead of plain object",
        mode: "steer",
      },
    });
    assert.notEqual(steerRes.isError, true);
    const steered = parseToolJson<{ command: string; disposition: string; status: string }>(steerRes);
    assert.equal(steered.command, "steer");
    assert.equal(steered.disposition, "queued");
    assert.equal(steered.status, "running");

    // 2. Default mode -> follow_up while still running
    const followUpRes = await ctx.client.callTool({
      name: "pi_send",
      arguments: {
        taskId: dispatched.taskId,
        message: "Also update unit tests",
      },
    });
    assert.notEqual(followUpRes.isError, true);
    const followedUp = parseToolJson<{ command: string; disposition: string; status: string }>(
      followUpRes,
    );
    assert.equal(followedUp.command, "follow_up");
    assert.equal(followedUp.disposition, "queued");

    const done = await waitForStatus<{ status: string; lastAssistantText: string | null }>(
      ctx.client,
      dispatched.taskId,
      (s) => s.status === "completed",
    );
    assert.equal(
      done.lastAssistantText,
      "steer:Use Map instead of plain object|follow_up:Also update unit tests",
    );
  });

  it("falls back safely to prompt when a streaming worker settles right before pi_send arrives", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      let settled = false;
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            const firstRun = !settled;
            settled = false;
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            if (!firstRun) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Recovered via prompt: " + cmd.message }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
                settled = true;
              }, 20);
            }
          } else if (cmd.type === "steer" || cmd.type === "follow_up") {
            // Simulate worker having settled just before steer/follow_up arrived on stdin
            settled = true;
            process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: cmd.type,
              success: false,
              error: "Agent is not streaming"
            }) + "\\n");
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Almost done task", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string }>(dispatchRes);

    const sendRes = await ctx.client.callTool({
      name: "pi_send",
      arguments: {
        taskId: dispatched.taskId,
        message: "Run final check",
        mode: "steer",
      },
    });
    assert.notEqual(sendRes.isError, true);
    const sent = parseToolJson<{ command: string; disposition: string; status: string }>(sendRes);
    assert.equal(sent.command, "prompt");
    assert.equal(sent.disposition, "started");
    assert.equal(sent.status, "running");

    const done = await waitForStatus<{ status: string; lastAssistantText: string | null }>(
      ctx.client,
      dispatched.taskId,
      (s) => s.status === "completed",
    );
    assert.equal(done.lastAssistantText, "Recovered via prompt: Run final check");
  });

  it("aborts an active run with pi_abort while keeping the Pi Worker session alive for follow-up", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      let turn = 0;
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "prompt") {
            turn += 1;
            const currentTurn = turn;
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            if (currentTurn === 2) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Resumed: " + cmd.message }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 20);
            }
          } else if (cmd.type === "abort") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "abort",
              success: true
            }) + "\\n");
            setTimeout(() => {
              process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: true }) + "\\n");
            }, 25);
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Runaway task", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; pid: number }>(dispatchRes);

    const abortRes = await ctx.client.callTool({
      name: "pi_abort",
      arguments: { taskId: dispatched.taskId },
    });
    assert.notEqual(abortRes.isError, true);
    const aborted = parseToolJson<{
      taskId: string;
      status: string;
      aborted: boolean;
      terminated: boolean;
      alive: boolean;
    }>(abortRes);
    assert.equal(aborted.taskId, dispatched.taskId);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.terminated, false);
    assert.equal(aborted.alive, true);

    // Worker stays alive and accepts a follow-up prompt in the same session
    const sendRes = await ctx.client.callTool({
      name: "pi_send",
      arguments: { taskId: dispatched.taskId, message: "Try smaller scope" },
    });
    assert.notEqual(sendRes.isError, true);
    const sent = parseToolJson<{ command: string; pid: number }>(sendRes);
    assert.equal(sent.command, "prompt");
    assert.equal(sent.pid, dispatched.pid);

    const completed = await waitForStatus<{ status: string; lastAssistantText: string | null }>(
      ctx.client,
      dispatched.taskId,
      (s) => s.status === "completed",
    );
    assert.equal(completed.lastAssistantText, "Resumed: Try smaller scope");
  });

  it("terminates the Pi Worker subprocess when pi_abort is called with terminate: true", async () => {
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
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Hung task", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; pid: number }>(dispatchRes);

    const abortRes = await ctx.client.callTool({
      name: "pi_abort",
      arguments: { taskId: dispatched.taskId, terminate: true },
    });
    assert.notEqual(abortRes.isError, true);
    const aborted = parseToolJson<{
      taskId: string;
      status: string;
      aborted: boolean;
      terminated: boolean;
      alive: boolean;
    }>(abortRes);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.terminated, true);
    assert.equal(aborted.alive, false);

    assert.throws(() => process.kill(dispatched.pid, 0), { code: "ESRCH" });

    const statusRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { taskId: dispatched.taskId },
    });
    const statusData = parseToolJson<{ status: string; error: string | null }>(statusRes);
    assert.equal(statusData.status, "aborted");
    assert.equal(statusData.error, null);

    const sendAfterTerm = await ctx.client.callTool({
      name: "pi_send",
      arguments: { taskId: dispatched.taskId, message: "Hello?" },
    });
    assert.equal(sendAfterTerm.isError, true);
  });

  it("cleans up completed workspace workers via stdin EOF while skipping active tasks and other workspaces", async () => {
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
            if (cmd.message !== "stay-running") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 20);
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

    const a1 = parseToolJson<{ taskId: string; pid: number }>(
      await ctx.client.callTool({ name: "pi_dispatch", arguments: { prompt: "done-a", cwd: wsA } }),
    );
    const aSub = parseToolJson<{ taskId: string; pid: number }>(
      await ctx.client.callTool({ name: "pi_dispatch", arguments: { prompt: "done-a-sub", cwd: wsASub } }),
    );
    const a2 = parseToolJson<{ taskId: string; pid: number }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "stay-running", cwd: wsA },
      }),
    );
    const aPrefix = parseToolJson<{ taskId: string; pid: number }>(
      await ctx.client.callTool({ name: "pi_dispatch", arguments: { prompt: "done-prefix", cwd: wsAPrefix } }),
    );
    const b1 = parseToolJson<{ taskId: string; pid: number }>(
      await ctx.client.callTool({ name: "pi_dispatch", arguments: { prompt: "done-b", cwd: wsB } }),
    );

    await waitForStatus(ctx.client, a1.taskId, (s) => s.status === "completed");
    await waitForStatus(ctx.client, aSub.taskId, (s) => s.status === "completed");
    await waitForStatus(ctx.client, aPrefix.taskId, (s) => s.status === "completed");
    await waitForStatus(ctx.client, b1.taskId, (s) => s.status === "completed");

    const cleanupARes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { cwd: wsA },
    });
    assert.notEqual(cleanupARes.isError, true);
    const cleanedA = parseToolJson<{
      cleaned: Array<{ taskId: string; status: string; exited: boolean }>;
      skipped: Array<{ taskId: string; status: string }>;
    }>(cleanupARes);

    assert.deepEqual(
      new Set(cleanedA.cleaned.map((c) => c.taskId)),
      new Set([a1.taskId, aSub.taskId]),
    );
    assert.ok(cleanedA.cleaned.every((c) => c.exited === true));
    assert.deepEqual(
      cleanedA.skipped.map((s) => s.taskId),
      [a2.taskId],
    );

    assert.throws(() => process.kill(a1.pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(aSub.pid, 0), { code: "ESRCH" });
    assert.doesNotThrow(() => process.kill(a2.pid, 0));
    assert.doesNotThrow(() => process.kill(aPrefix.pid, 0));
    assert.doesNotThrow(() => process.kill(b1.pid, 0));

    // Refuses to clean up active task by taskId without force
    const activeCleanupRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: a2.taskId },
    });
    assert.equal(activeCleanupRes.isError, true);

    // Target cleanup by taskId for completed ws-b worker
    const cleanupBRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: b1.taskId },
    });
    assert.notEqual(cleanupBRes.isError, true);
    assert.throws(() => process.kill(b1.pid, 0), { code: "ESRCH" });
  });

  it("escalates pi_cleanup shutdown from stdin EOF to SIGTERM and SIGKILL when worker is unresponsive", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-stubborn-"));
    const stateDir = path.join(tempDir, "state");
    const fakePiPath = path.join(tempDir, "stubborn-pi.mjs");
    // Intentionally do NOT exit on stdin EOF and trap SIGTERM to force SIGKILL escalation.
    fs.writeFileSync(
      fakePiPath,
      `#!/usr/bin/env node
process.on("SIGTERM", () => {});
process.stdin.on("end", () => {});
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
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      }, 20);
    }
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const serverEntry = path.resolve("src/entrypoints/mcp-server.ts");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        PI_BIN: fakePiPath,
        AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
      },
    });
    const client = new Client({ name: "agy-orchestrates-pi-stubborn-client", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const dispatched = parseToolJson<{ taskId: string; pid: number }>(
      await client.callTool({ name: "pi_dispatch", arguments: { prompt: "stubborn", cwd: tempDir } }),
    );
    await waitForStatus(client, dispatched.taskId, (s) => s.status === "completed");

    const cleanupRes = await client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: dispatched.taskId },
    });
    assert.notEqual(cleanupRes.isError, true);
    const cleaned = parseToolJson<{
      cleaned: Array<{ taskId: string; exited: boolean }>;
    }>(cleanupRes);
    assert.equal(cleaned.cleaned.length, 1);
    assert.equal(cleaned.cleaned[0]?.taskId, dispatched.taskId);
    assert.equal(cleaned.cleaned[0]?.exited, true);
    assert.throws(() => process.kill(dispatched.pid, 0), { code: "ESRCH" });
  });

  it("reconciles mid-follow-up crashes and stale persisted PIDs to failed with buffered stderr diagnostics", async () => {
    // Part A: Crash during Turn 2 follow-up after Turn 1 succeeded
    const ctx1 = await startMcpHarness(`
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
            if (cmd.message === "turn-1") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 20);
            } else if (cmd.message === "crash-turn-2") {
              process.stderr.write("segfault in tool runner\\n");
              setTimeout(() => process.exit(3), 25);
            } else if (cmd.message === "warn-then-hang") {
              process.stderr.write("OOM killer approaching\\n");
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "tool_execution_start",
                  toolCallId: "tc-oom",
                  toolName: "bash",
                  args: { command: "make" }
                }) + "\\n");
              }, 30);
            }
          }
        }
      });
    `);

    const crashDispatch = parseToolJson<{ taskId: string }>(
      await ctx1.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "turn-1", cwd: ctx1.tempDir },
      }),
    );
    await waitForStatus(ctx1.client, crashDispatch.taskId, (s) => s.status === "completed");

    await ctx1.client.callTool({
      name: "pi_send",
      arguments: { taskId: crashDispatch.taskId, message: "crash-turn-2" },
    });

    const crashedStatus = await waitForStatus<{ status: string; error: string | null }>(
      ctx1.client,
      crashDispatch.taskId,
      (s) => s.status === "failed",
    );
    assert.ok(crashedStatus.error?.includes("exit code 3"));
    assert.ok(crashedStatus.error?.includes("segfault in tool runner"));

    // Part B: Stale persisted PID across server restart preserves buffered stderr diagnostics
    const staleTask = parseToolJson<{ taskId: string }>(
      await ctx1.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "warn-then-hang", cwd: ctx1.tempDir },
      }),
    );
    await waitForStatus<{ status: string; recentTools: unknown[] }>(
      ctx1.client,
      staleTask.taskId,
      (s) => s.recentTools.length === 1,
    );

    const runningSnapshotPath = path.join(ctx1.stateDir, "tasks", `${staleTask.taskId}.json`);
    const runningSnapshot = JSON.parse(fs.readFileSync(runningSnapshotPath, "utf8")) as Record<
      string,
      unknown
    >;

    // Shut down server #1 and simulate an unclean crash leaving a stale running PID on disk
    await ctx1.client.close().catch(() => {});
    await ctx1.transport.close().catch(() => {});
    fs.writeFileSync(
      runningSnapshotPath,
      JSON.stringify({ ...runningSnapshot, status: "running", pid: 99999999 }),
    );

    // Start a fresh MCP server #2 pointing at the same stateDir
    const transport2 = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("src/entrypoints/mcp-server.ts")],
      env: {
        ...process.env,
        PI_BIN: ctx1.fakePiPath,
        AGY_ORCHESTRATES_PI_STATE_DIR: ctx1.stateDir,
      },
    });
    const client2 = new Client({ name: "agy-orchestrates-pi-test-client-2", version: "1.0.0" });
    await client2.connect(transport2);
    cleanups.push(async () => {
      await client2.close().catch(() => {});
      await transport2.close().catch(() => {});
    });

    const reconciled = parseToolJson<{ status: string; error: string | null }>(
      await client2.callTool({
        name: "pi_status",
        arguments: { taskId: staleTask.taskId },
      }),
    );
    assert.equal(reconciled.status, "failed");
    assert.ok(reconciled.error?.includes("99999999"));
    assert.ok(reconciled.error?.includes("OOM killer approaching"));

    const sendToDead = await client2.callTool({
      name: "pi_send",
      arguments: { taskId: staleTask.taskId, message: "still there?" },
    });
    assert.equal(sendToDead.isError, true);
  });

  it("scopes multi-task pi_cleanup to one conversation and leaves parallel conversations running", async () => {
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
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            }, 20);
          }
        }
      });
    `);

    const dispatch = async (conversationId?: string) =>
      parseToolJson<{ taskId: string; pid: number; conversationId?: string }>(
        await ctx.client.callTool({
          name: "pi_dispatch",
          arguments: {
            prompt: "done",
            cwd: ctx.tempDir,
            ...(conversationId ? { conversationId } : {}),
          },
        }),
      );

    const taskA = await dispatch("conv-a");
    const taskB = await dispatch("conv-b");
    const taskUnowned = await dispatch();
    assert.equal(taskA.conversationId, "conv-a");
    assert.equal(taskB.conversationId, "conv-b");
    assert.equal("conversationId" in taskUnowned, false);

    for (const task of [taskA, taskB, taskUnowned]) {
      await waitForStatus(ctx.client, task.taskId, (s) => s.status === "completed");
    }

    const cleanupRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { cwd: ctx.tempDir, conversationId: "conv-a" },
    });
    assert.notEqual(cleanupRes.isError, true);
    const cleanup = parseToolJson<{
      cleaned: Array<{ taskId: string; exited: boolean }>;
      skipped: Array<{ taskId: string }>;
    }>(cleanupRes);
    assert.deepEqual(cleanup.cleaned.map((entry) => entry.taskId), [taskA.taskId]);
    assert.equal(cleanup.cleaned[0]?.exited, true);
    assert.deepEqual(cleanup.skipped, []);

    assert.throws(() => process.kill(taskA.pid, 0), { code: "ESRCH" });
    assert.doesNotThrow(() => process.kill(taskB.pid, 0));
    assert.doesNotThrow(() => process.kill(taskUnowned.pid, 0));
  });

  it("skips active unowned worktree tasks during artifact cleanup unless force is set", async () => {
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

    const repoDir = initTempGitRepo(ctx.tempDir);
    const taskId = "task-active-wt";
    const branch = `agy-orchestrates-pi/${taskId}`;
    const worktreePath = path.join(ctx.stateDir, "worktrees", taskId);
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const worktreeAdd = spawnSync(
      "git",
      ["worktree", "add", "-b", branch, worktreePath, "HEAD"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(worktreeAdd.status, 0, worktreeAdd.stderr);

    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(ctx.stateDir, "tasks", `${taskId}.json`),
      JSON.stringify({
        taskId,
        cwd: worktreePath,
        workspaceCwd: repoDir,
        repoRoot: repoDir,
        worktreePath,
        branch,
        status: "running",
        pid: null,
        startedAt: now,
        updatedAt: now,
        seq: 1,
        pendingUiRequest: null,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      }),
    );

    type CleanupJson = {
      cleaned: Array<{
        taskId: string;
        worktreeRemoved?: boolean;
        branchDeleted?: boolean;
      }>;
      skipped: Array<{ taskId: string; status: string; reason: string }>;
    };

    const unforcedRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { cwd: repoDir, removeWorktree: true, deleteBranch: true },
    });
    assert.notEqual(unforcedRes.isError, true);
    const unforced = parseToolJson<CleanupJson>(unforcedRes);
    assert.deepEqual(unforced.cleaned, []);
    assert.deepEqual(unforced.skipped, [
      { taskId, status: "running", reason: "Task is still active" },
    ]);
    assert.ok(fs.existsSync(worktreePath));
    assert.equal(
      spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: repoDir,
        encoding: "utf8",
      }).status,
      0,
    );

    const forcedRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: {
        cwd: repoDir,
        removeWorktree: true,
        deleteBranch: true,
        force: true,
      },
    });
    assert.notEqual(forcedRes.isError, true);
    const forced = parseToolJson<CleanupJson>(forcedRes);
    assert.deepEqual(forced.skipped, []);
    assert.deepEqual(
      forced.cleaned.map((entry) => ({
        taskId: entry.taskId,
        worktreeRemoved: entry.worktreeRemoved,
        branchDeleted: entry.branchDeleted,
      })),
      [{ taskId, worktreeRemoved: true, branchDeleted: true }],
    );
    assert.equal(fs.existsSync(worktreePath), false);
    assert.notEqual(
      spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: repoDir,
        encoding: "utf8",
      }).status,
      0,
    );
  });
});

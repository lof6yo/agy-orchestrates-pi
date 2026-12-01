import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

async function startMcpHarness(fakePiScript: string): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-waiter-test-"));
  const stateDir = path.join(tempDir, "state");
  const fakePiPath = createFakePi(tempDir, fakePiScript);

  const serverEntry = path.resolve("dist/mcp-server.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      PI_BIN: fakePiPath,
      AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
    },
  });

  const client = new Client({ name: "agy-orchestrates-pi-waiter-test-client", version: "1.0.0" });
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

describe("Sandbox-safe waiter staging and waitCommand", () => {
  it("stages zero-dep wait.mjs on MCP startup and returns waitCommand from pi_dispatch", async () => {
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

    const stagedWaiter = path.join(ctx.stateDir, "bin", "wait.mjs");
    assert.ok(fs.existsSync(stagedWaiter), "wait.mjs should be staged on MCP server startup");

    const wsDir = path.join(ctx.tempDir, "ws");
    fs.mkdirSync(wsDir);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "/noop", cwd: wsDir },
    });
    const dispatched = parseToolJson<{ taskId: string; waitCommand: string; cwd: string }>(
      dispatchRes,
    );

    assert.equal(
      dispatched.waitCommand,
      `node "${stagedWaiter}" --cwd "${wsDir}" --task "${dispatched.taskId}"`,
    );
  });

  it("exits immediately with JSON summary when target tasks are already completed, failed, aborted, or needs_input", async () => {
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
            if (cmd.message === "handled") {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "handled" }
              }) + "\\n");
            } else if (cmd.message === "crash") {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "started" }
              }) + "\\n");
              process.stderr.write("boom\\n");
              setTimeout(() => process.exit(3), 20);
            } else if (cmd.message === "abort-self") {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "started" }
              }) + "\\n");
              setTimeout(() => {
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: true }) + "\\n");
              }, 20);
            } else {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "started" }
              }) + "\\n");
            }
          }
        }
      });
    `);

    const wsDir = path.join(ctx.tempDir, "ws-immediate");
    fs.mkdirSync(wsDir);
    const stagedWaiter = path.join(ctx.stateDir, "bin", "wait.mjs");

    // 1. completed (handled) - run without AGY_ORCHESTRATES_PI_STATE_DIR to verify sandbox inference
    const completedRes = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "handled", cwd: wsDir },
      }),
    );
    const runWaiter = (args: string[], envOverride?: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [stagedWaiter, ...args], {
        encoding: "utf8",
        timeout: 3000,
        env: envOverride ?? { PATH: process.env.PATH },
      });

    const completedWait = runWaiter(["--cwd", wsDir, "--task", completedRes.taskId]);
    assert.equal(completedWait.status, 0, completedWait.stderr);
    const completedJson = JSON.parse(completedWait.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string }>;
      tasks: Array<{ taskId: string; status: string }>;
    };
    assert.equal(completedJson.status, "settled");
    assert.equal(completedJson.triggered.length, 1);
    assert.equal(completedJson.triggered[0]?.taskId, completedRes.taskId);
    assert.equal(completedJson.triggered[0]?.status, "completed");

    // 2. failed (unexpected exit)
    const failedRes = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "crash", cwd: wsDir },
      }),
    );
    for (let i = 0; i < 40; i++) {
      const s = parseToolJson<{ status: string }>(
        await ctx.client.callTool({ name: "pi_status", arguments: { taskId: failedRes.taskId } }),
      );
      if (s.status === "failed") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const failedWait = runWaiter(["--cwd", wsDir, "--task", failedRes.taskId]);
    assert.equal(failedWait.status, 0, failedWait.stderr);
    const failedJson = JSON.parse(failedWait.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string; error: string | null }>;
    };
    assert.equal(failedJson.status, "settled");
    assert.equal(failedJson.triggered[0]?.status, "failed");
    assert.ok(failedJson.triggered[0]?.error?.includes("boom"));

    // 3. aborted (agent_settled { aborted: true })
    const abortedRes = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "abort-self", cwd: wsDir },
      }),
    );
    for (let i = 0; i < 40; i++) {
      const s = parseToolJson<{ status: string }>(
        await ctx.client.callTool({ name: "pi_status", arguments: { taskId: abortedRes.taskId } }),
      );
      if (s.status === "aborted") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const abortedWait = runWaiter(["--cwd", wsDir, "--task", abortedRes.taskId]);
    assert.equal(abortedWait.status, 0, abortedWait.stderr);
    const abortedJson = JSON.parse(abortedWait.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string }>;
    };
    assert.equal(abortedJson.status, "settled");
    assert.equal(abortedJson.triggered[0]?.status, "aborted");

    // 4. needs_input (keep alive with a running task alongside it)
    const runningRes = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "stay-running", cwd: wsDir },
      }),
    );
    const needsInputId = "task-needsinput01";
    fs.writeFileSync(
      path.join(ctx.stateDir, "tasks", `${needsInputId}.json`),
      JSON.stringify({
        taskId: needsInputId,
        cwd: wsDir,
        status: "needs_input",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        seq: 2,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      }),
    );
    const mixedWait = runWaiter(["--cwd", wsDir, "--task", `${runningRes.taskId},${needsInputId}`]);
    assert.equal(mixedWait.status, 0, mixedWait.stderr);
    const mixedJson = JSON.parse(mixedWait.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string }>;
      tasks: Array<{ taskId: string; status: string }>;
    };
    assert.equal(mixedJson.status, "settled");
    assert.deepEqual(
      mixedJson.triggered.map((t) => t.taskId),
      [needsInputId],
    );
    assert.equal(mixedJson.tasks.length, 2);
  });

  it("blocks on active running task until MCP writes a transition, and supports timeout and workspace scoping", async () => {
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

            if (cmd.message === "finish-slow") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Async wakeup complete." }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({
                  type: "agent_settled",
                  aborted: false
                }) + "\\n");
              }, 250);
            }
          }
        }
      });
    `);

    const wsA = path.join(ctx.tempDir, "ws-async-a");
    const wsB = path.join(ctx.tempDir, "ws-async-b");
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsB);

    // Background task in wsB that stays running forever
    await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "stay-running-b", cwd: wsB },
    });

    // Timeout test against running task in wsB
    const timeoutRun = spawnSync(
      process.execPath,
      [path.resolve("dist/waiter.js"), "--cwd", wsB, "--timeout", "0.2"],
      {
        encoding: "utf8",
        timeout: 3000,
        env: { ...process.env, AGY_ORCHESTRATES_PI_STATE_DIR: ctx.stateDir },
      },
    );
    assert.equal(timeoutRun.status, 0, timeoutRun.stderr);
    const timeoutJson = JSON.parse(timeoutRun.stdout) as {
      status: string;
      triggered: unknown[];
      tasks: Array<{ status: string }>;
    };
    assert.equal(timeoutJson.status, "timeout");
    assert.equal(timeoutJson.triggered.length, 0);
    assert.equal(timeoutJson.tasks.length, 1);
    assert.equal(timeoutJson.tasks[0]?.status, "running");

    // Dispatch slow task in wsA and spawn staged wait.mjs asynchronously
    const dispatched = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "finish-slow", cwd: wsA },
      }),
    );

    const stagedWaiter = path.join(ctx.stateDir, "bin", "wait.mjs");
    const startedAt = Date.now();
    const waitResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [stagedWaiter, "--cwd", wsA], {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(waitResult.code, 0, waitResult.stderr);
    assert.ok(elapsedMs >= 150, `Expected waiter to block until transition, elapsed=${elapsedMs}ms`);
    const resultJson = JSON.parse(waitResult.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string; lastAssistantText: string | null }>;
      tasks: Array<{ taskId: string }>;
    };
    assert.equal(resultJson.status, "settled");
    assert.equal(resultJson.triggered.length, 1);
    assert.equal(resultJson.triggered[0]?.taskId, dispatched.taskId);
    assert.equal(resultJson.triggered[0]?.status, "completed");
    assert.equal(resultJson.triggered[0]?.lastAssistantText, "Async wakeup complete.");
    assert.deepEqual(
      resultJson.tasks.map((t) => t.taskId),
      [dispatched.taskId],
    );
  });

  it("does not reconcile or mutate a running snapshot whose PID is invisible in a sandboxed PID namespace", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-ns-test-"));
    cleanups.push(async () => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const stateDir = path.join(tempDir, "state");
    const tasksDir = path.join(stateDir, "tasks");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const taskId = "task-nonlocal-pid";
    const taskFile = path.join(tasksDir, `${taskId}.json`);
    const snapshot = {
      taskId,
      cwd: wsDir,
      status: "running",
      pid: 99999998,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      seq: 1,
      pendingUiRequest: null,
      recentTools: [],
      lastAssistantText: null,
      error: null,
      stats: null,
    };
    fs.writeFileSync(taskFile, JSON.stringify(snapshot, null, 2));

    // Timeout check: waiter must NOT mark non-local PID as failed
    const timeoutRun = spawnSync(
      process.execPath,
      [path.resolve("dist/waiter.js"), "--state-dir", stateDir, "--cwd", wsDir, "--task", taskId, "--timeout", "0.15"],
      { encoding: "utf8", timeout: 3000 },
    );
    assert.equal(timeoutRun.status, 0, timeoutRun.stderr);
    const timeoutJson = JSON.parse(timeoutRun.stdout) as {
      status: string;
      tasks: Array<{ taskId: string; status: string }>;
    };
    assert.equal(timeoutJson.status, "timeout");
    assert.equal(timeoutJson.tasks[0]?.status, "running");

    const onDiskAfterTimeout = JSON.parse(fs.readFileSync(taskFile, "utf8")) as {
      status: string;
      seq: number;
    };
    assert.equal(onDiskAfterTimeout.status, "running");
    assert.equal(onDiskAfterTimeout.seq, 1);

    // Waiter keeps waiting until external writer transitions snapshot to completed
    const waitPromise = new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.resolve("dist/waiter.js"), "--state-dir", stateDir, "--cwd", wsDir, "--task", taskId, "--timeout", "3"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );

    setTimeout(() => {
      fs.writeFileSync(
        taskFile,
        JSON.stringify(
          {
            ...snapshot,
            status: "completed",
            seq: 2,
            updatedAt: new Date().toISOString(),
            lastAssistantText: "Completed on host",
          },
          null,
          2,
        ),
      );
    }, 150);

    const waitRes = await waitPromise;
    assert.equal(waitRes.code, 0, waitRes.stderr);
    const waitJson = JSON.parse(waitRes.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string; lastAssistantText: string | null }>;
    };
    assert.equal(waitJson.status, "settled");
    assert.equal(waitJson.triggered[0]?.taskId, taskId);
    assert.equal(waitJson.triggered[0]?.status, "completed");
    assert.equal(waitJson.triggered[0]?.lastAssistantText, "Completed on host");
  });
});

describe("Stop hook safety net", () => {
  function runStopHook(payload: unknown, stateDir: string): Record<string, unknown> {
    const hookEntry = path.resolve("dist/stop-hook.js");
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    const res = spawnSync(process.execPath, [hookEntry], {
      input,
      encoding: "utf8",
      timeout: 3000,
      env: {
        ...process.env,
        AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as Record<string, unknown>;
  }

  it("allows stopping when fullyIdle is false, continuationActive is true, terminationReason is not NO_TOOL_CALL, or task belongs to another workspace", async () => {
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

    const wsA = path.join(ctx.tempDir, "ws-a");
    const wsB = path.join(ctx.tempDir, "ws-b");
    const wsAPrefix = path.join(ctx.tempDir, "ws-a-other");
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsB);
    fs.mkdirSync(wsAPrefix);

    await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "active-in-a", cwd: wsA },
    });

    assert.deepEqual(
      runStopHook(
        {
          cwd: wsA,
          workspacePaths: [wsA],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
          continuationActive: false,
        },
        ctx.stateDir,
      ),
      {},
    );

    assert.deepEqual(
      runStopHook(
        {
          cwd: wsA,
          workspacePaths: [wsA],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: true,
        },
        ctx.stateDir,
      ),
      {},
    );

    for (const reason of ["USER_CANCELED", "ERROR", "MAX_INVOCATIONS"]) {
      assert.deepEqual(
        runStopHook(
          {
            cwd: wsA,
            workspacePaths: [wsA],
            terminationReason: reason,
            fullyIdle: true,
            continuationActive: false,
          },
          ctx.stateDir,
        ),
        {},
      );
    }

    assert.deepEqual(
      runStopHook(
        {
          cwd: wsB,
          workspacePaths: [wsB],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        ctx.stateDir,
      ),
      {},
    );

    assert.deepEqual(
      runStopHook(
        {
          cwd: wsAPrefix,
          workspacePaths: [wsAPrefix],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        ctx.stateDir,
      ),
      {},
    );

    // Malformed / empty input fails open
    assert.deepEqual(runStopHook("", ctx.stateDir), {});
  });

  it("blocks stopping with decision continue and actionable guidance when fullyIdle is true and workspace has active tasks", async () => {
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
            if (cmd.message === "done") {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "handled" }
              }) + "\\n");
            } else {
              process.stdout.write(JSON.stringify({
                id: cmd.id,
                type: "response",
                command: "prompt",
                success: true,
                data: { disposition: "started" }
              }) + "\\n");
            }
          }
        }
      });
    `);

    const wsA = path.join(ctx.tempDir, "ws-block");
    const wsASub = path.join(wsA, "packages", "app");
    fs.mkdirSync(wsASub, { recursive: true });

    // Completed task alone should not block
    await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "done", cwd: wsA },
    });
    assert.deepEqual(
      runStopHook(
        {
          cwd: wsA,
          workspacePaths: [wsA],
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: false,
        },
        ctx.stateDir,
      ),
      {},
    );

    // Running task in subdirectory should block when workspacePaths includes wsA
    const activeRes = parseToolJson<{ taskId: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "still-working", cwd: wsASub, name: "worker-sub" },
      }),
    );

    const blockDecision = runStopHook(
      {
        cwd: wsA,
        workspacePaths: [wsA],
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      ctx.stateDir,
    ) as { decision?: string; reason?: string };

    assert.equal(blockDecision.decision, "continue");
    assert.equal(typeof blockDecision.reason, "string");
    assert.ok(blockDecision.reason?.includes(activeRes.taskId));
    assert.ok(blockDecision.reason?.includes("wait.mjs"));

    // Also block with pi_respond guidance when a task needs_input
    const needsInputId = "task-input-hook";
    fs.writeFileSync(
      path.join(ctx.stateDir, "tasks", `${needsInputId}.json`),
      JSON.stringify({
        taskId: needsInputId,
        cwd: wsA,
        status: "needs_input",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        seq: 2,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      }),
    );

    const inputDecision = runStopHook(
      {
        cwd: wsA,
        workspacePaths: [wsA],
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      ctx.stateDir,
    ) as { decision?: string; reason?: string };

    assert.equal(inputDecision.decision, "continue");
    assert.ok(inputDecision.reason?.includes(needsInputId));
    assert.ok(inputDecision.reason?.includes("pi_respond"));

    // Stop hook must NOT reconcile or mutate a running snapshot whose PID is non-local
    const nonLocalId = "task-nonlocal-stop";
    const nonLocalFile = path.join(ctx.stateDir, "tasks", `${nonLocalId}.json`);
    fs.writeFileSync(
      nonLocalFile,
      JSON.stringify({
        taskId: nonLocalId,
        cwd: wsA,
        status: "running",
        pid: 99999998,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        seq: 1,
        recentTools: [],
        lastAssistantText: null,
        error: null,
        stats: null,
      }),
    );

    const nonLocalDecision = runStopHook(
      {
        cwd: wsA,
        workspacePaths: [wsA],
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      ctx.stateDir,
    ) as { decision?: string; reason?: string };
    assert.equal(nonLocalDecision.decision, "continue");
    assert.ok(nonLocalDecision.reason?.includes(nonLocalId));

    const persistedNonLocal = JSON.parse(fs.readFileSync(nonLocalFile, "utf8")) as {
      status: string;
      seq: number;
    };
    assert.equal(persistedNonLocal.status, "running");
    assert.equal(persistedNonLocal.seq, 1);
  });
});

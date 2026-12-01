import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-ui-test-"));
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

  const client = new Client({ name: "agy-orchestrates-pi-ui-test-client", version: "1.0.0" });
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

function runWaiterAsync(
  waitCommand: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // waitCommand format: node "<waiter>" --cwd "<cwd>" --task "<taskId>"
  const matches = Array.from(waitCommand.matchAll(/"([^"]*)"/g)).map((m) => m[1] ?? "");
  const [waiterPath, cwd, taskIds] = matches;
  assert.ok(waiterPath && cwd && taskIds, `Unexpected waitCommand format: ${waitCommand}`);

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [waiterPath, "--cwd", cwd, "--task", taskIds, "--timeout", "3"],
      {
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("MCP extension UI dialogs (needs_input & pi_respond)", () => {
  it("pauses on blocking select request, wakes waiter, and resumes running via pi_respond", async () => {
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
                type: "extension_ui_request",
                id: "ui-select-1",
                method: "select",
                title: "Allow dangerous command?",
                options: ["Allow", "Block"],
                timeout: 10000
              }) + "\\n");
            }, 80);
          } else if (cmd.type === "extension_ui_response") {
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: "Selected: " + cmd.value }]
                }
              }) + "\\n");
              process.stdout.write(JSON.stringify({
                type: "agent_settled",
                aborted: false
              }) + "\\n");
            }, 60);
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Run guarded command", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{
      taskId: string;
      status: string;
      waitCommand: string;
    }>(dispatchRes);
    assert.equal(dispatched.status, "running");

    // Real waiter should block until select request transitions task to needs_input
    const firstWait = await runWaiterAsync(dispatched.waitCommand);
    assert.equal(firstWait.code, 0, firstWait.stderr);
    const firstWaitJson = JSON.parse(firstWait.stdout) as {
      status: string;
      triggered: Array<{
        taskId: string;
        status: string;
        pendingUiRequest?: {
          requestId: string;
          method: string;
          title?: string;
          options?: string[];
          timeout?: number;
        } | null;
      }>;
    };
    assert.equal(firstWaitJson.status, "settled");
    assert.equal(firstWaitJson.triggered[0]?.taskId, dispatched.taskId);
    assert.equal(firstWaitJson.triggered[0]?.status, "needs_input");
    assert.equal(firstWaitJson.triggered[0]?.pendingUiRequest?.requestId, "ui-select-1");
    assert.equal(firstWaitJson.triggered[0]?.pendingUiRequest?.method, "select");

    // pi_status exposes full pendingUiRequest metadata
    const statusBefore = parseToolJson<{
      status: string;
      pendingUiRequest: {
        requestId: string;
        method: string;
        title?: string;
        options?: string[];
        timeout?: number;
      } | null;
    }>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { taskId: dispatched.taskId },
      }),
    );
    assert.equal(statusBefore.status, "needs_input");
    assert.equal(statusBefore.pendingUiRequest?.requestId, "ui-select-1");
    assert.equal(statusBefore.pendingUiRequest?.method, "select");
    assert.equal(statusBefore.pendingUiRequest?.title, "Allow dangerous command?");
    assert.deepEqual(statusBefore.pendingUiRequest?.options, ["Allow", "Block"]);
    assert.equal(statusBefore.pendingUiRequest?.timeout, 10000);

    // Respond via pi_respond
    const respondRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: {
        taskId: dispatched.taskId,
        requestId: "ui-select-1",
        value: "Allow",
      },
    });
    assert.notEqual(respondRes.isError, true);
    const responded = parseToolJson<{
      taskId: string;
      status: string;
      waitCommand: string;
    }>(respondRes);
    assert.equal(responded.taskId, dispatched.taskId);
    assert.equal(responded.status, "running");
    assert.ok(responded.waitCommand.includes(dispatched.taskId));

    // Real waiter sleeps on returned waitCommand until worker settles to completed
    const secondWait = await runWaiterAsync(responded.waitCommand);
    assert.equal(secondWait.code, 0, secondWait.stderr);
    const secondWaitJson = JSON.parse(secondWait.stdout) as {
      status: string;
      triggered: Array<{
        taskId: string;
        status: string;
        lastAssistantText: string | null;
        pendingUiRequest?: unknown;
      }>;
    };
    assert.equal(secondWaitJson.status, "settled");
    assert.equal(secondWaitJson.triggered[0]?.status, "completed");
    assert.equal(secondWaitJson.triggered[0]?.lastAssistantText, "Selected: Allow");
    assert.equal(secondWaitJson.triggered[0]?.pendingUiRequest ?? null, null);
  });

  it("handles confirm, input (including empty value), editor, cancelled responses, and omitted requestId", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      let step = 0;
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
                type: "extension_ui_request",
                id: "ui-confirm-1",
                method: "confirm",
                title: "Apply migration?",
                message: "This updates schema v2.",
                timeout: 5000
              }) + "\\n");
            }, 30);
          } else if (cmd.type === "extension_ui_response") {
            step += 1;
            if (step === 1) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "extension_ui_request",
                  id: "ui-input-2",
                  method: "input",
                  title: "Optional note",
                  placeholder: "leave blank for default"
                }) + "\\n");
              }, 30);
            } else if (step === 2) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "extension_ui_request",
                  id: "ui-editor-3",
                  method: "editor",
                  title: "Review commit message",
                  prefill: "feat: initial"
                }) + "\\n");
              }, 30);
            } else if (step === 3) {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Dialog flow finished: " + JSON.stringify(cmd) }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({
                  type: "agent_settled",
                  aborted: false
                }) + "\\n");
              }, 30);
            }
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Multi-dialog flow", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; waitCommand: string }>(dispatchRes);

    // 1. Wait for confirm dialog
    const wait1 = JSON.parse((await runWaiterAsync(dispatched.waitCommand)).stdout) as {
      triggered: Array<{
        status: string;
        pendingUiRequest: {
          requestId: string;
          method: string;
          title?: string;
          message?: string;
          timeout?: number;
        };
      }>;
    };
    assert.equal(wait1.triggered[0]?.status, "needs_input");
    assert.equal(wait1.triggered[0]?.pendingUiRequest.method, "confirm");
    assert.equal(wait1.triggered[0]?.pendingUiRequest.message, "This updates schema v2.");

    // Respond with confirmed: false and omitted requestId
    const resp1 = parseToolJson<{ status: string; waitCommand: string }>(
      await ctx.client.callTool({
        name: "pi_respond",
        arguments: { taskId: dispatched.taskId, confirmed: false },
      }),
    );
    assert.equal(resp1.status, "running");

    // 2. Wait for input dialog
    const wait2 = JSON.parse((await runWaiterAsync(resp1.waitCommand)).stdout) as {
      triggered: Array<{
        status: string;
        pendingUiRequest: {
          requestId: string;
          method: string;
          placeholder?: string;
        };
      }>;
    };
    assert.equal(wait2.triggered[0]?.status, "needs_input");
    assert.equal(wait2.triggered[0]?.pendingUiRequest.requestId, "ui-input-2");
    assert.equal(wait2.triggered[0]?.pendingUiRequest.method, "input");
    assert.equal(wait2.triggered[0]?.pendingUiRequest.placeholder, "leave blank for default");

    // Respond with empty string value
    const resp2 = parseToolJson<{ status: string; waitCommand: string }>(
      await ctx.client.callTool({
        name: "pi_respond",
        arguments: { taskId: dispatched.taskId, requestId: "ui-input-2", value: "" },
      }),
    );
    assert.equal(resp2.status, "running");

    // 3. Wait for editor dialog
    const wait3 = JSON.parse((await runWaiterAsync(resp2.waitCommand)).stdout) as {
      triggered: Array<{
        status: string;
        pendingUiRequest: {
          requestId: string;
          method: string;
          prefill?: string;
        };
      }>;
    };
    assert.equal(wait3.triggered[0]?.status, "needs_input");
    assert.equal(wait3.triggered[0]?.pendingUiRequest.requestId, "ui-editor-3");
    assert.equal(wait3.triggered[0]?.pendingUiRequest.method, "editor");
    assert.equal(wait3.triggered[0]?.pendingUiRequest.prefill, "feat: initial");

    // Respond with cancelled: true
    const resp3 = parseToolJson<{ status: string; waitCommand: string }>(
      await ctx.client.callTool({
        name: "pi_respond",
        arguments: { taskId: dispatched.taskId, cancelled: true },
      }),
    );
    assert.equal(resp3.status, "running");

    // 4. Wait for completion
    const wait4 = JSON.parse((await runWaiterAsync(resp3.waitCommand)).stdout) as {
      status: string;
      triggered: Array<{ status: string; lastAssistantText: string }>;
    };
    assert.equal(wait4.status, "settled");
    assert.equal(wait4.triggered[0]?.status, "completed");
    assert.ok(wait4.triggered[0]?.lastAssistantText.includes('"cancelled":true'));
    assert.ok(wait4.triggered[0]?.lastAssistantText.includes('"id":"ui-editor-3"'));
  });

  it("ignores fire-and-forget UI events (notify, setStatus, setWidget, setTitle, set_editor_text) without blocking or entering needs_input", async () => {
    const ctx = await startMcpHarness(`
      let buf = "";
      let sawUiResponse = false;
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const cmd = JSON.parse(line);
          if (cmd.type === "extension_ui_response") {
            sawUiResponse = true;
          } else if (cmd.type === "prompt") {
            process.stdout.write(JSON.stringify({
              id: cmd.id,
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "started" }
            }) + "\\n");
            setTimeout(() => {
              const events = [
                { type: "extension_ui_request", id: "ff-1", method: "notify", message: "Building...", notifyType: "info" },
                { type: "extension_ui_request", id: "ff-2", method: "setStatus", statusKey: "ext", statusText: "Running" },
                { type: "extension_ui_request", id: "ff-3", method: "setWidget", widgetKey: "ext", widgetLines: ["Line 1"], widgetPlacement: "aboveEditor" },
                { type: "extension_ui_request", id: "ff-4", method: "setTitle", title: "pi - working" },
                { type: "extension_ui_request", id: "ff-5", method: "set_editor_text", text: "draft" }
              ];
              for (const ev of events) {
                process.stdout.write(JSON.stringify(ev) + "\\n");
              }
            }, 30);
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: sawUiResponse ? "UNEXPECTED_UI_RESPONSE" : "Completed smoothly" }]
                }
              }) + "\\n");
              process.stdout.write(JSON.stringify({
                type: "agent_settled",
                aborted: false
              }) + "\\n");
            }, 150);
          }
        }
      });
    `);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Emit fire-and-forget UI events", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; waitCommand: string }>(dispatchRes);

    // Waiter should NOT wake up on fire-and-forget UI events; it waits until agent_settled
    const waitResult = await runWaiterAsync(dispatched.waitCommand);
    assert.equal(waitResult.code, 0, waitResult.stderr);
    const waitJson = JSON.parse(waitResult.stdout) as {
      status: string;
      triggered: Array<{
        status: string;
        lastAssistantText: string | null;
        pendingUiRequest?: unknown;
      }>;
    };
    assert.equal(waitJson.status, "settled");
    assert.equal(waitJson.triggered[0]?.status, "completed");
    assert.equal(waitJson.triggered[0]?.lastAssistantText, "Completed smoothly");
    assert.equal(waitJson.triggered[0]?.pendingUiRequest ?? null, null);
  });

  it("rejects unknown taskId, non-waiting tasks, mismatched requestId, and invalid payloads without corrupting worker state", async () => {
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
              data: { disposition: "started" }
            }) + "\\n");
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "extension_ui_request",
                id: "req-real-42",
                method: "confirm",
                title: "Proceed?",
                message: "Confirm action"
              }) + "\\n");
            }, 100);
          } else if (cmd.type === "extension_ui_response") {
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: "Confirmed: " + String(cmd.confirmed) }]
                }
              }) + "\\n");
              process.stdout.write(JSON.stringify({
                type: "agent_settled",
                aborted: false
              }) + "\\n");
            }, 30);
          }
        }
      });
    `,
      { useDistBundle: true },
    );

    // 1. Unknown taskId
    const unknownRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: "task-does-not-exist", confirmed: true },
    });
    assert.equal(unknownRes.isError, true);
    assert.ok(
      ((unknownRes.content as Array<{ text?: string }>)[0]?.text ?? "").includes("Unknown taskId"),
    );

    // Dispatch task (starts in running)
    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "Ask confirmation", cwd: ctx.tempDir },
    });
    const dispatched = parseToolJson<{ taskId: string; waitCommand: string }>(dispatchRes);

    // 2. Reject while still running (before extension_ui_request arrives)
    const earlyRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: dispatched.taskId, confirmed: true },
    });
    assert.equal(earlyRes.isError, true);
    assert.ok(
      ((earlyRes.content as Array<{ text?: string }>)[0]?.text ?? "").includes("not awaiting input"),
    );

    // Wait for needs_input
    const wait1 = JSON.parse((await runWaiterAsync(dispatched.waitCommand)).stdout) as {
      status: string;
      triggered: Array<{ status: string }>;
    };
    assert.equal(wait1.status, "settled");
    assert.equal(wait1.triggered[0]?.status, "needs_input");

    // 3. Mismatched requestId must fail without corrupting pendingUiRequest
    const mismatchRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: dispatched.taskId, requestId: "req-wrong", confirmed: true },
    });
    assert.equal(mismatchRes.isError, true);
    const mismatchMsg = (mismatchRes.content as Array<{ text?: string }>)[0]?.text ?? "";
    assert.ok(mismatchMsg.includes("req-real-42"));
    assert.ok(mismatchMsg.includes("req-wrong"));

    // 4. Wrong payload for confirm dialog (value instead of confirmed) must fail cleanly
    const badPayloadRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: dispatched.taskId, requestId: "req-real-42", value: "yes" },
    });
    assert.equal(badPayloadRes.isError, true);
    assert.ok(
      ((badPayloadRes.content as Array<{ text?: string }>)[0]?.text ?? "").includes("confirmed"),
    );

    // Verify task state is still intact in needs_input with req-real-42
    const statusIntact = parseToolJson<{
      status: string;
      pendingUiRequest: { requestId: string; method: string } | null;
    }>(
      await ctx.client.callTool({
        name: "pi_status",
        arguments: { taskId: dispatched.taskId },
      }),
    );
    assert.equal(statusIntact.status, "needs_input");
    assert.equal(statusIntact.pendingUiRequest?.requestId, "req-real-42");
    assert.equal(statusIntact.pendingUiRequest?.method, "confirm");

    // 5. Valid pi_respond now succeeds and settles cleanly
    const validRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: dispatched.taskId, requestId: "req-real-42", confirmed: true },
    });
    assert.notEqual(validRes.isError, true);
    const responded = parseToolJson<{ status: string; waitCommand: string }>(validRes);
    assert.equal(responded.status, "running");

    const wait2 = JSON.parse((await runWaiterAsync(responded.waitCommand)).stdout) as {
      status: string;
      triggered: Array<{ status: string; lastAssistantText: string | null }>;
    };
    assert.equal(wait2.status, "settled");
    assert.equal(wait2.triggered[0]?.status, "completed");
    assert.equal(wait2.triggered[0]?.lastAssistantText, "Confirmed: true");

    // 6. Calling pi_respond after completion fails cleanly
    const postCompleteRes = await ctx.client.callTool({
      name: "pi_respond",
      arguments: { taskId: dispatched.taskId, confirmed: true },
    });
    assert.equal(postCompleteRes.isError, true);
  });
});

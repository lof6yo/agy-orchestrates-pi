import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { initTask, stepTask } from "../src/core/task-lifecycle.ts";
import { openWakeupWriter } from "../src/core/wakeup.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix = "agy-orchestrates-pi-cli-smoke-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("Waiter and Stop hook CLI subprocess smoke tests", () => {
  it("stages bin/wait.mjs on MCP startup and wakes via staged sibling inference without env vars", async () => {
    const tempDir = makeTempDir();
    const stateDir = path.join(tempDir, "state");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const fakePiPath = path.join(tempDir, "fake-pi.mjs");
    fs.writeFileSync(
      fakePiPath,
      `#!/usr/bin/env node
process.stdin.on("end", () => process.exit(0));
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
          type: "message_end",
          message: { role: "assistant", content: "Staged waiter woke cleanly.", stopReason: "stop" }
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
      }, 150);
    }
  }
});
`,
      { mode: 0o755 },
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/mcp-server.js")],
      env: {
        ...process.env,
        PI_BIN: fakePiPath,
        AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
      },
    });
    const client = new Client({ name: "waiter-cli-smoke-client", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    });

    const stagedWaiter = path.join(stateDir, "bin", "wait.mjs");
    assert.ok(fs.existsSync(stagedWaiter), "wait.mjs should be staged on MCP startup");

    const res = await client.callTool({
      name: "pi_dispatch",
      arguments: { prompt: "hello", cwd: wsDir },
    });
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    const dispatched = JSON.parse(text) as { taskId: string; waitCommand: string };
    assert.equal(
      dispatched.waitCommand,
      `node "${stagedWaiter}" --cwd "${wsDir}" --task "${dispatched.taskId}"`,
    );

    // Execute staged wait.mjs with AGY_ORCHESTRATES_PI_STATE_DIR stripped to verify sibling inference
    const waitResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [stagedWaiter, "--cwd", wsDir, "--task", dispatched.taskId, "--timeout", "3"],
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
      },
    );

    assert.equal(waitResult.code, 0, waitResult.stderr);
    const parsed = JSON.parse(waitResult.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string; lastAssistantText: string | null }>;
    };
    assert.equal(parsed.status, "settled");
    assert.equal(parsed.triggered[0]?.taskId, dispatched.taskId);
    assert.equal(parsed.triggered[0]?.status, "completed");
    assert.equal(parsed.triggered[0]?.lastAssistantText, "Staged waiter woke cleanly.");
  });

  it("exits cleanly on SIGTERM and fails open / blocks appropriately in dist/stop-hook.js", async () => {
    const tempDir = makeTempDir();
    const stateDir = path.join(tempDir, "state");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const writer = openWakeupWriter({ stateDir });
    writer.writeTask(initTask({ taskId: "task-sig", cwd: wsDir, pid: 12345 }).snapshot);

    // Verify dist/stop-hook.js blocks on active task via stdin/stdout JSON protocol
    const hookBlocked = spawnSync(process.execPath, [path.resolve("dist/stop-hook.js")], {
      input: JSON.stringify({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        cwd: wsDir,
      }),
      encoding: "utf8",
      env: { ...process.env, AGY_ORCHESTRATES_PI_STATE_DIR: stateDir },
    });
    assert.equal(hookBlocked.status, 0, hookBlocked.stderr);
    const hookOut = JSON.parse(hookBlocked.stdout) as { decision?: string; reason?: string };
    assert.equal(hookOut.decision, "continue");
    assert.match(hookOut.reason ?? "", /task-sig/);

    // Verify dist/stop-hook.js fails open on malformed stdin
    const hookMalformed = spawnSync(process.execPath, [path.resolve("dist/stop-hook.js")], {
      input: "{not json",
      encoding: "utf8",
      env: { ...process.env, AGY_ORCHESTRATES_PI_STATE_DIR: stateDir },
    });
    assert.equal(hookMalformed.status, 0, hookMalformed.stderr);
    assert.deepEqual(JSON.parse(hookMalformed.stdout), {});

    // Verify dist/waiter.js cleans up and exits 143 on SIGTERM
    const waiterExit = await new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.resolve("dist/waiter.js"), "--state-dir", stateDir, "--cwd", wsDir, "--task", "task-sig"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal }));
        setTimeout(() => child.kill("SIGTERM"), 60);
      },
    );
    assert.ok(waiterExit.code === 143 || waiterExit.signal === "SIGTERM");

    // Mark task completed so clean teardown doesn't leave active snapshots
    writer.writeTask(
      stepTask(initTask({ taskId: "task-sig", cwd: wsDir, pid: 12345 }), {
        kind: "abort",
        terminate: true,
      }).state.snapshot,
    );
  });
});

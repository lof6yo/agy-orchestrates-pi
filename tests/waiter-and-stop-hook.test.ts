import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { initTask, stepTask } from "../src/core/task-lifecycle.ts";
import { createWaiterProgressTracker, DEFAULT_PROGRESS_HEARTBEAT_MS, formatWaiterProgress } from "../src/entrypoints/waiter.ts";
import { observeWakeup, openWakeupWriter } from "../src/core/wakeup.ts";
import { evaluatePreToolGuardrail } from "../src/entrypoints/pre-tool-guardrail.ts";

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

  it("throttles waiter progress lines to initial sighting and status changes", () => {
    const startedAt = "2026-01-01T00:00:00.000Z";
    const t0 = Date.parse(startedAt);
    assert.equal(DEFAULT_PROGRESS_HEARTBEAT_MS, 0);

    let state = initTask({ taskId: "task-track", name: "track", cwd: "/repo", pid: 99, now: startedAt });
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "tool_execution_start", toolCallId: "call-1", toolName: "read" },
      now: startedAt,
    }).state;

    const track = createWaiterProgressTracker();

    // First sighting always emits.
    assert.equal(track(state.snapshot, t0), "[task-track · track] running — read (1 tools, 0ms)");

    // Streaming text deltas bump seq but not the status.
    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" },
      },
    }).state;
    assert.equal(track(state.snapshot, t0 + 1_000), null);

    // tool_execution_end without a new tool start stays quiet too.
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "tool_execution_end", toolCallId: "call-1", toolName: "read", isError: false },
    }).state;
    assert.equal(track(state.snapshot, t0 + 2_000), null);

    // New tool starts keep the status at `running`, so none of them emit.
    for (let i = 2; i <= 25; i++) {
      state = stepTask(state, {
        kind: "rpc_event",
        event: { type: "tool_execution_start", toolCallId: `call-${i}`, toolName: "read" },
      }).state;
      assert.equal(
        track(state.snapshot, t0 + 2_000 + i),
        null,
        `tool start call-${i} must not append a stderr line`,
      );
    }
    assert.equal(state.snapshot.status, "running");

    // Long idle periods stay quiet because the default heartbeat is disabled.
    assert.equal(track(state.snapshot, t0 + 60_000), null);

    // A status transition emits immediately (`running` -> `needs_input`).
    state = stepTask(state, {
      kind: "ui_request",
      request: {
        type: "extension_ui_request",
        id: "ui-ask-1",
        method: "confirm",
        title: "Proceed?",
      },
    }).state;
    assert.equal(
      track(state.snapshot, t0 + 61_000),
      "[task-track · track] needs_input — read (25 tools, 1m01s)",
    );
    assert.equal(track(state.snapshot, t0 + 61_500), null);

    // Resuming (`needs_input` -> `running`) emits as well.
    state = stepTask(state, {
      kind: "respond",
      requestId: "ui-ask-1",
      confirmed: true,
    }).state;
    assert.equal(
      track(state.snapshot, t0 + 62_000),
      "[task-track · track] running — read (25 tools, 1m02s)",
    );

    // Opt-in heartbeat emits once per interval; default (no heartbeat) never does.
    const noHeartbeat = createWaiterProgressTracker({ heartbeatMs: 0 });
    assert.ok(noHeartbeat(state.snapshot, t0));
    assert.equal(noHeartbeat(state.snapshot, t0 + 60_000), null);

    const heartbeat = createWaiterProgressTracker({ heartbeatMs: 30_000 });
    assert.ok(heartbeat(state.snapshot, t0));
    assert.equal(heartbeat(state.snapshot, t0 + 29_999), null);
    assert.equal(
      heartbeat(state.snapshot, t0 + 30_000),
      "[task-track · track] running — read (25 tools, 30s)",
    );
    assert.equal(heartbeat(state.snapshot, t0 + 30_001), null);

    // quiet: true always suppresses stderr progress.
    const quiet = createWaiterProgressTracker({ quiet: true });
    assert.equal(quiet(state.snapshot, t0), null);
    assert.equal(quiet(state.snapshot, t0 + 60_000), null);

    // The rendered line uses the live toolCount, not the capped recentTools buffer.
    assert.equal(state.snapshot.recentTools.length, 20);
    assert.match(formatWaiterProgress(state.snapshot, t0), /\(25 tools, 0ms\)$/);
  });

  it("streams stderr progress and compact stdout JSON, with --verbose preserving full snapshots", async () => {
    const tempDir = makeTempDir();
    const stateDir = path.join(tempDir, "state");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const writer = openWakeupWriter({ stateDir });
    let state = initTask({
      taskId: "task-progress-cli",
      name: "progress-cli",
      cwd: wsDir,
      pid: 4242,
    });
    for (let i = 0; i < 8; i++) {
      state = stepTask(state, {
        kind: "rpc_event",
        event: {
          type: "tool_execution_start",
          toolCallId: `tc-cli-${i}`,
          toolName: `tool-${i}`,
        },
      }).state;
    }
    writer.writeTask(state.snapshot);

    const waiterScript = path.resolve("src/entrypoints/waiter.ts");
    const runWaiter = (
      extraArgs: string[] = [],
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            waiterScript,
            "--state-dir",
            stateDir,
            "--cwd",
            wsDir,
            "--task",
            state.snapshot.taskId,
            "--timeout",
            "5",
            ...extraArgs,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (data) => (stdout += data.toString("utf8")));
        child.stderr.on("data", (data) => (stderr += data.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const pending = runWaiter();
    await new Promise((resolve) => setTimeout(resolve, 100));
    writer.writeTask(
      stepTask(state, {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      }).state.snapshot,
    );
    const settledRun = await pending;

    assert.equal(settledRun.code, 0, settledRun.stderr);
    assert.match(
      settledRun.stderr,
      /\[task-progress-cli · progress-cli\] running — tool-7 \(\d+ tools, \d+(?:ms|s)\)/,
    );
    for (const line of settledRun.stderr.trim().split("\n")) {
      assert.equal(line.includes("{"), false, "stderr progress must not leak JSON");
    }

    type CompactWaiterResult = {
      status: string;
      summary?: string;
      triggered: Array<{
        taskId: string;
        status: string;
        durationMs: number;
        lastAssistantText: string | null;
        recentTools: Array<{ toolName: string }>;
      }>;
      tasks: Array<{ taskId: string }>;
    };
    const compact = JSON.parse(settledRun.stdout) as CompactWaiterResult;
    assert.equal(compact.status, "settled");
    assert.match(compact.summary ?? "", /task-progress-cli \(progress-cli\) completed after/);
    assert.equal(compact.triggered[0]?.taskId, "task-progress-cli");
    assert.equal(compact.triggered[0]?.status, "completed");
    assert.equal(typeof compact.triggered[0]?.durationMs, "number");
    assert.deepEqual(
      compact.triggered[0]?.recentTools.map((tool) => tool.toolName),
      ["tool-3", "tool-4", "tool-5", "tool-6", "tool-7"],
    );
    assert.deepEqual(compact.tasks, [], "triggered tasks must not be repeated in tasks");

    const verboseRun = await runWaiter(["--verbose"]);
    assert.equal(verboseRun.code, 0, verboseRun.stderr);
    const verbose = JSON.parse(verboseRun.stdout) as CompactWaiterResult & {
      triggered: Array<{ recentTools: Array<{ toolName: string }> }>;
    };
    assert.equal("summary" in verbose, false, "--verbose must emit the raw WaiterResult");
    assert.equal(verbose.triggered[0]?.recentTools.length, 8);
  });

  it("coalesces stderr progress across seq bumps and honors --quiet", async () => {
    const tempDir = makeTempDir();
    const stateDir = path.join(tempDir, "state");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const writer = openWakeupWriter({ stateDir });
    const waiterScript = path.resolve("src/entrypoints/waiter.ts");
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const runWaiter = (
      taskId: string,
      extraArgs: string[] = [],
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            waiterScript,
            "--state-dir",
            stateDir,
            "--cwd",
            wsDir,
            "--task",
            taskId,
            "--timeout",
            "5",
            ...extraArgs,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (data) => (stdout += data.toString("utf8")));
        child.stderr.on("data", (data) => (stderr += data.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    let state = initTask({ taskId: "task-no-flood", name: "no-flood", cwd: wsDir, pid: 4242 });
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "tool_execution_start", toolCallId: "call-a", toolName: "read" },
    }).state;
    writer.writeTask(state.snapshot);

    const pending = runWaiter("task-no-flood");
    await sleep(100);

    // Stream text deltas (each bumps seq) for well over a second without a new tool.
    for (let i = 0; i < 4; i++) {
      state = stepTask(state, {
        kind: "rpc_event",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `chunk-${i} ` },
        },
      }).state;
      writer.writeTask(state.snapshot);
      await sleep(400);
    }

    // New tool starts while the status stays `running` must not add stderr lines.
    for (const toolCallId of ["call-b", "call-c"]) {
      state = stepTask(state, {
        kind: "rpc_event",
        event: { type: "tool_execution_start", toolCallId, toolName: "bash" },
      }).state;
      writer.writeTask(state.snapshot);
      await sleep(200);
    }

    writer.writeTask(
      stepTask(state, {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      }).state.snapshot,
    );
    const settledRun = await pending;

    assert.equal(settledRun.code, 0, settledRun.stderr);
    const progressLines = settledRun.stderr.split("\n").filter((line) => line.length > 0);
    assert.equal(
      progressLines.length,
      1,
      `expected only the single initial running progress line, got:\n${settledRun.stderr}`,
    );
    assert.match(progressLines[0] ?? "", /running — read \(1 tools, /);
    const compact = JSON.parse(settledRun.stdout) as { status: string; summary?: string };
    assert.equal(compact.status, "settled");
    assert.match(compact.summary ?? "", /task-no-flood \(no-flood\) completed after/);

    // --quiet: empty stderr while compact JSON still lands on stdout.
    let quietState = initTask({ taskId: "task-quiet", name: "quiet", cwd: wsDir, pid: 4243 });
    quietState = stepTask(quietState, {
      kind: "rpc_event",
      event: { type: "tool_execution_start", toolCallId: "call-q", toolName: "bash" },
    }).state;
    writer.writeTask(quietState.snapshot);

    const quietPending = runWaiter("task-quiet", ["--quiet"]);
    await sleep(100);
    for (let i = 0; i < 2; i++) {
      quietState = stepTask(quietState, {
        kind: "rpc_event",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `q-${i} ` },
        },
      }).state;
      writer.writeTask(quietState.snapshot);
      await sleep(400);
    }
    writer.writeTask(
      stepTask(quietState, {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      }).state.snapshot,
    );
    const quietRun = await quietPending;

    assert.equal(quietRun.code, 0, quietRun.stderr);
    assert.equal(quietRun.stderr, "");
    const quietCompact = JSON.parse(quietRun.stdout) as { status: string; summary?: string };
    assert.equal(quietCompact.status, "settled");
    assert.match(quietCompact.summary ?? "", /task-quiet \(quiet\) completed after/);
  });

  it("uses bullet notices for multiple Stop hook tasks and a concise guardrail ask prompt", async () => {
    const tempDir = makeTempDir();
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const writer = openWakeupWriter({ stateDir: path.join(tempDir, "state") });
    writer.writeTask(
      initTask({ taskId: "task-run-a", name: "alpha", cwd: wsDir, pid: 1 }).snapshot,
    );
    writer.writeTask(
      initTask({ taskId: "task-run-b", name: "beta", cwd: wsDir, pid: 2 }).snapshot,
    );
    writer.writeTask(
      stepTask(initTask({ taskId: "task-ui", name: "gamma", cwd: wsDir, pid: 3 }), {
        kind: "ui_request",
        request: {
          type: "extension_ui_request",
          id: "ui-ask-1",
          method: "confirm",
          title: "Proceed?",
        },
      }).state.snapshot,
    );

    const observer = observeWakeup({ stateDir: writer.stateDir });
    const stop = observer.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      cwd: wsDir,
    });
    assert.equal("decision" in stop ? stop.decision : undefined, "continue");
    const reason = "reason" in stop ? stop.reason : "";
    assert.match(reason, /\n• /);
    for (const token of [
      "task-run-a",
      "alpha",
      "task-run-b",
      "beta",
      "task-ui",
      "gamma",
      "pi_respond",
      "WaitMsBeforeAsync: 500",
    ]) {
      assert.ok(reason.includes(token), `Stop hook reason should include ${token}`);
    }
    assert.equal(
      reason.split("\n").filter((line) => line.startsWith("• ")).length,
      3,
      "each active task should get its own bullet",
    );

    const targetPath = path.join(tempDir, "src", "app.ts");
    const payload = {
      toolCall: { id: "toolu_ask", name: "edit_file", args: { Path: targetPath } },
      cwd: tempDir,
    };
    const ask = evaluatePreToolGuardrail(payload, { env: {} });
    assert.equal(ask.decision, "ask");
    assert.equal(
      ask.reason,
      `Delegate edit_file on "${targetPath}" to a Pi Worker via pi_dispatch, or allow this surgical edit?\n(Config: AGY_ORCHESTRATES_PI_GUARDRAIL or $PLUGIN_DATA/guardrail.json)`,
    );

    const deny = evaluatePreToolGuardrail(payload, {
      env: { AGY_ORCHESTRATES_PI_GUARDRAIL: "deny" },
    });
    assert.equal(deny.decision, "deny");
    for (const token of ["pi_dispatch", "AGY_ORCHESTRATES_PI_GUARDRAIL", "guardrail.json"]) {
      assert.ok(deny.reason?.includes(token), `deny reason should include ${token}`);
    }
  });

  it("isolates Stop hook decisions per conversation using transcript ownership", () => {
    const tempDir = makeTempDir();
    const stateDir = path.join(tempDir, "state");
    const wsDir = path.join(tempDir, "ws");
    fs.mkdirSync(wsDir);

    const writer = openWakeupWriter({ stateDir });
    writer.writeTask(initTask({ taskId: "task-conv-a", cwd: wsDir, pid: 12345 }).snapshot);
    writer.writeTask(
      initTask({
        taskId: "task-bound",
        cwd: wsDir,
        pid: 12346,
        conversationId: "conv-a",
      }).snapshot,
    );

    const convADir = path.join(tempDir, "conv-a");
    const convBDir = path.join(tempDir, "conv-b");
    fs.mkdirSync(convADir);
    fs.mkdirSync(convBDir);

    const dispatchContent = [
      "Created At: 2026-01-01T00:00:00.000Z",
      "Completed At: 2026-01-01T00:00:01.000Z",
      JSON.stringify({
        taskId: "task-conv-a",
        status: "running",
        waitCommand: `node wait.mjs --cwd "${wsDir}" --task "task-conv-a"`,
      }),
    ].join("\n");
    fs.writeFileSync(
      path.join(convADir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: dispatchContent,
      })}\n`,
    );
    fs.writeFileSync(
      path.join(convBDir, "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "Check task-conv-a; node wait.mjs --task task-conv-a",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          content: [
            "Created At: 2026-01-01T00:00:02.000Z",
            "Completed At: 2026-01-01T00:00:03.000Z",
            JSON.stringify({ tasks: [{ taskId: "task-conv-a", status: "running" }] }),
          ].join("\n"),
        }),
      ].join("\n")}\n`,
    );

    const runHook = (input: Record<string, unknown>) => {
      const res = spawnSync(process.execPath, [path.resolve("dist/stop-hook.js")], {
        input: JSON.stringify(input),
        encoding: "utf8",
        env: { ...process.env, AGY_ORCHESTRATES_PI_STATE_DIR: stateDir },
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout) as { decision?: string; reason?: string };
    };

    const convADecision = runHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      cwd: wsDir,
      workspacePaths: [wsDir],
      conversationId: "conv-a",
      transcriptPath: path.join(convADir, "transcript.jsonl"),
    });
    assert.equal(convADecision.decision, "continue");
    assert.match(convADecision.reason ?? "", /task-conv-a/);
    assert.match(convADecision.reason ?? "", /task-bound/);

    const convBDecision = runHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      cwd: wsDir,
      workspacePaths: [wsDir],
      conversationId: "conv-b",
      transcriptPath: path.join(convBDir, "transcript.jsonl"),
    });
    assert.deepEqual(convBDecision, {});

    // Unidentified legacy payloads ignore explicitly conversation-bound tasks.
    writer.writeTask(
      stepTask(initTask({ taskId: "task-conv-a", cwd: wsDir, pid: 12345 }), {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      }).state.snapshot,
    );
    assert.deepEqual(
      runHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        cwd: wsDir,
        workspacePaths: [wsDir],
      }),
      {},
    );

    // A missing transcript for an unbound task fails closed rather than leaking ownership.
    writer.writeTask(initTask({ taskId: "task-unowned", cwd: wsDir, pid: 12347 }).snapshot);
    assert.deepEqual(
      runHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        cwd: wsDir,
        workspacePaths: [wsDir],
        conversationId: "conv-missing",
        transcriptPath: path.join(tempDir, "missing", "transcript.jsonl"),
      }),
      {},
    );
  });
});

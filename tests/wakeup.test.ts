import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { initTask, stepTask, type TaskSnapshot } from "../src/core/task-lifecycle.ts";
import {
  formatWaiterCliResult,
  type WaiterCliResult,
} from "../src/entrypoints/waiter.ts";
import {
  WakeupAbortError,
  formatWaitCommand,
  isAttentionOrTerminalStatus,
  matchesTaskCwd,
  observeWakeup,
  openWakeupWriter,
  parseWaitArgs,
  readConversationOwnedTaskIds,
  resolveWakeupStateDir,
} from "../src/core/wakeup.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-orchestrates-pi-wakeup-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wakeup module (local-substitutable)", () => {
  it("keeps observeWakeup strictly read-only with zero mkdir or PID reconciliation", () => {
    const root = makeTempDir();
    const missingStateDir = path.join(root, "never-created");
    const observer = observeWakeup({ stateDir: missingStateDir });

    assert.equal(observer.readTask("task-1"), null);
    assert.deepEqual(observer.listTasks(), []);
    assert.equal(fs.existsSync(missingStateDir), false, "observeWakeup must never mkdir");

    assert.deepEqual(
      observer.evaluateWait({ cwd: root, taskIds: [], all: false }),
      { status: "empty", triggered: [], tasks: [] },
    );
    assert.deepEqual(
      observer.evaluateStopHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        cwd: root,
      }),
      {},
    );

    // Even when a snapshot has a dead PID, read-only observer leaves it running and untouched
    const writer = openWakeupWriter({ stateDir: path.join(root, "state"), probePidAlive: () => false });
    const task = initTask({ taskId: "task-dead-pid", cwd: root, pid: 99999998 }).snapshot;
    writer.writeTask(task);

    const ro = observeWakeup({ stateDir: writer.stateDir });
    const read = ro.readTask(task.taskId);
    assert.equal(read?.status, "running");
    assert.equal(read?.seq, 0);
    assert.equal(
      ro.evaluateWait({ cwd: root, taskIds: [task.taskId], all: false }),
      null,
    );
  });

  it("resolves stateDir precedence including staged bin/wait.mjs sibling inference", () => {
    const root = makeTempDir();
    const stateDir = path.join(root, "custom-state");
    fs.mkdirSync(path.join(stateDir, "tasks"), { recursive: true });
    const stagedScript = path.join(stateDir, "bin", "wait.mjs");
    fs.mkdirSync(path.dirname(stagedScript), { recursive: true });
    fs.writeFileSync(stagedScript, "// staged\n");

    const scriptUrl = pathToFileURL(stagedScript).href;

    assert.equal(
      resolveWakeupStateDir({
        stateDir: path.join(root, "explicit"),
        scriptUrl,
        env: { AGY_ORCHESTRATES_PI_STATE_DIR: path.join(root, "env") },
      }),
      path.join(root, "explicit"),
    );

    assert.equal(
      resolveWakeupStateDir({
        scriptUrl,
        env: { AGY_ORCHESTRATES_PI_STATE_DIR: path.join(root, "env") },
      }),
      path.join(root, "env"),
    );

    assert.equal(
      resolveWakeupStateDir({ scriptUrl, env: {} }),
      stateDir,
    );
  });

  it("reconciles only unowned dead active tasks and preserves owned live tasks", () => {
    const root = makeTempDir();
    const writer = openWakeupWriter({
      stateDir: path.join(root, "state"),
      probePidAlive: (pid) => pid === 111,
    });

    const ownedDeadPid = initTask({ taskId: "task-owned", cwd: root, pid: 222 }).snapshot;
    const unownedDeadPid = initTask({ taskId: "task-orphan", cwd: root, pid: 333 }).snapshot;
    const unownedLivePid = initTask({ taskId: "task-live", cwd: root, pid: 111 }).snapshot;
    writer.writeTask(ownedDeadPid);
    writer.writeTask(unownedDeadPid);
    writer.writeTask(unownedLivePid);
    writer.writeStderr("task-orphan", "fatal panic\n");

    const owned = new Set(["task-owned"]);
    const tasks = writer.reconcileUnownedTasks(owned, root);
    const byId = new Map(tasks.map((t) => [t.taskId, t]));

    assert.equal(byId.get("task-owned")?.status, "running");
    assert.equal(byId.get("task-live")?.status, "running");
    assert.equal(byId.get("task-orphan")?.status, "failed");
    assert.equal(byId.get("task-orphan")?.seq, 1);
    assert.match(byId.get("task-orphan")?.error ?? "", /PID 333.*fatal panic/);

    assert.equal(writer.reconcileUnownedTask("missing", owned), null);
  });

  it("matches cwds, classifies statuses, stages waiter, and round-trips waitCommand", () => {
    const root = makeTempDir();
    const workspace = path.join(root, "repo");
    const worktree = path.join(root, "wt", "task-1");
    const nested = path.join(workspace, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    const staged = writer.stageWaiter();
    assert.ok(fs.existsSync(staged));

    const cmd = writer.buildWaitCommand(workspace, ["task-a", "task-b"]);
    assert.equal(
      cmd,
      formatWaitCommand(staged, workspace, ["task-a", "task-b"]),
    );

    const matches = Array.from(cmd.matchAll(/"([^"]*)"/g)).map((m) => m[1] ?? "");
    const parsed = parseWaitArgs(["--cwd", matches[1]!, "--task", matches[2]!, "--timeout", "12", "--all", "--verbose"]);
    assert.equal(parsed.cwd, workspace);
    assert.deepEqual(parsed.taskIds, ["task-a", "task-b"]);
    assert.equal(parsed.timeoutSec, 12);
    assert.equal(parsed.all, true);
    assert.equal(parsed.verbose, true);

    const wtTask = initTask({
      taskId: "task-wt",
      cwd: worktree,
      workspaceCwd: nested,
      repoRoot: workspace,
      worktreePath: worktree,
      branch: "agy-orchestrates-pi/task-wt",
      pid: 1,
    }).snapshot;
    assert.equal(matchesTaskCwd(wtTask, workspace), true);
    assert.equal(matchesTaskCwd(wtTask, path.join(root, "other")), false);

    assert.equal(isAttentionOrTerminalStatus("running"), false);
    assert.equal(isAttentionOrTerminalStatus("needs_input"), true);
    assert.equal(isAttentionOrTerminalStatus("completed"), true);
    assert.equal(isAttentionOrTerminalStatus("failed"), true);
    assert.equal(isAttentionOrTerminalStatus("aborted"), true);
  });

  it("parses --quiet and --heartbeat waiter flags", () => {
    const quiet = parseWaitArgs(["--task", "task-a", "--quiet"]);
    assert.equal(quiet.quiet, true);
    assert.equal(quiet.heartbeatSec, undefined);

    assert.equal(parseWaitArgs(["--heartbeat", "0"]).heartbeatSec, 0);
    assert.equal(parseWaitArgs(["--heartbeat", "15"]).heartbeatSec, 15);

    // Invalid or missing values keep the heartbeat disabled rather than throwing.
    assert.equal(parseWaitArgs(["--heartbeat", "-5"]).heartbeatSec, undefined);
    assert.equal(parseWaitArgs(["--heartbeat", "soon"]).heartbeatSec, undefined);
    assert.equal(parseWaitArgs(["--heartbeat"]).heartbeatSec, undefined);
  });

  it("evaluates Stop hook decisions and wait() resolution, timeout, and AbortSignal", async () => {
    const root = makeTempDir();
    const ws1 = path.join(root, "ws1");
    const ws2 = path.join(root, "ws2");
    fs.mkdirSync(ws1);
    fs.mkdirSync(ws2);

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    let runningState = initTask({
      taskId: "task-run",
      name: "worker-one",
      cwd: ws1,
      pid: 500,
    });
    writer.writeTask(runningState.snapshot);

    let inputState = initTask({ taskId: "task-ui", cwd: ws1, pid: 501 });
    inputState = stepTask(inputState, {
      kind: "ui_request",
      request: { type: "extension_ui_request", id: "u1", method: "confirm", title: "Proceed?" },
    }).state;
    writer.writeTask(inputState.snapshot);

    const observer = observeWakeup({ stateDir: writer.stateDir });

    // Allows when not fullyIdle, continuationActive, wrong terminationReason, or other workspace
    assert.deepEqual(
      observer.evaluateStopHook({ terminationReason: "NO_TOOL_CALL", fullyIdle: false, cwd: ws1 }),
      {},
    );
    assert.deepEqual(
      observer.evaluateStopHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: true,
        cwd: ws1,
      }),
      {},
    );
    assert.deepEqual(
      observer.evaluateStopHook({ terminationReason: "USER_CANCELED", fullyIdle: true, cwd: ws1 }),
      {},
    );
    assert.deepEqual(
      observer.evaluateStopHook({ terminationReason: "NO_TOOL_CALL", fullyIdle: true, cwd: ws2 }),
      {},
    );

    // Blocks with actionable guidance when active tasks belong to workspace
    const blocked = observer.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      workspacePaths: [ws1],
    });
    assert.equal("decision" in blocked ? blocked.decision : undefined, "continue");
    if ("reason" in blocked) {
      assert.match(blocked.reason, /pi_respond/);
      assert.match(blocked.reason, /WaitMsBeforeAsync: 500/);
      assert.match(blocked.reason, /task-run/);
    }

    // wait() times out when task stays running
    const timedOut = await observer.wait(
      { cwd: ws1, taskIds: ["task-run"], all: false, timeoutSec: 0.05 },
      { scanIntervalMs: 15 },
    );
    assert.equal(timedOut.status, "timeout");
    assert.equal(timedOut.tasks[0]?.status, "running");

    // wait() supports AbortSignal
    const controller = new AbortController();
    setTimeout(() => controller.abort(130), 20);
    await assert.rejects(
      observer.wait(
        { cwd: ws1, taskIds: ["task-run"], all: false, timeoutSec: 5 },
        { signal: controller.signal, scanIntervalMs: 15 },
      ),
      (err: unknown) => err instanceof WakeupAbortError && err.reason === 130,
    );

    // wait() wakes as soon as writer transitions task to completed
    const waiting = observer.wait(
      { cwd: ws1, taskIds: ["task-run"], all: false, timeoutSec: 2 },
      { scanIntervalMs: 25 },
    );
    setTimeout(() => {
      const done = stepTask(runningState, {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      });
      writer.writeTask(done.state.snapshot);
    }, 40);

    const woken = await waiting;
    assert.equal(woken.status, "settled");
    assert.equal(woken.triggered[0]?.taskId, "task-run");
    assert.equal(woken.triggered[0]?.status, "completed");
  });

  it("fires onProgress on the initial check and on task changes without duplicates", async () => {
    const root = makeTempDir();
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws);

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    let state = initTask({
      taskId: "task-progress",
      name: "progress-worker",
      cwd: ws,
      pid: 900,
    });
    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "tool_execution_start",
        toolCallId: "tc-progress",
        toolName: "edit",
      },
    }).state;
    writer.writeTask(state.snapshot);

    const observer = observeWakeup({ stateDir: writer.stateDir });
    const progress: TaskSnapshot[][] = [];
    const waiting = observer.wait(
      { cwd: ws, taskIds: [state.snapshot.taskId], all: false, timeoutSec: 3 },
      { scanIntervalMs: 15, onProgress: (tasks) => progress.push(tasks) },
    );

    // The initial check reports the still-running task before any transition.
    assert.equal(progress.length, 1);
    assert.equal(progress[0]?.[0]?.taskId, "task-progress");
    assert.equal(progress[0]?.[0]?.status, "running");
    assert.equal(progress[0]?.[0]?.recentTools[0]?.toolName, "edit");

    await new Promise((resolve) => setTimeout(resolve, 60));
    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "tool_execution_end",
        toolCallId: "tc-progress",
        toolName: "edit",
        isError: false,
        durationMs: 5,
      },
    }).state;
    writer.writeTask(state.snapshot);

    await new Promise((resolve) => setTimeout(resolve, 60));
    writer.writeTask(
      stepTask(state, {
        kind: "rpc_event",
        event: { type: "agent_settled", aborted: false },
      }).state.snapshot,
    );

    const result = await waiting;
    assert.equal(result.status, "settled");
    assert.equal(result.triggered[0]?.status, "completed");
    assert.ok(progress.length >= 2, "a task transition must emit another progress snapshot");
    const signatures = progress.map((tasks) =>
      tasks.map((task) => `${task.taskId}:${task.status}:${task.seq}`).join("|"),
    );
    assert.equal(new Set(signatures).size, signatures.length, "progress must be deduped");

    // Already-settled waits resolve immediately and never invoke onProgress.
    const settledProgress: TaskSnapshot[][] = [];
    const settled = await observer.wait(
      { cwd: ws, taskIds: [state.snapshot.taskId], all: false },
      { onProgress: (tasks) => settledProgress.push(tasks) },
    );
    assert.equal(settled.status, "settled");
    assert.equal(settledProgress.length, 0);
  });

  it("formats compact waiter CLI results while honoring verbose", () => {
    const root = makeTempDir();
    const startedAt = "2026-01-01T00:00:00.000Z";
    const updatedAt = "2026-01-01T00:01:05.000Z";
    const base = initTask({
      taskId: "task-done",
      name: "done-worker",
      cwd: root,
      pid: 1,
      now: startedAt,
    }).snapshot;
    const recentTools = Array.from({ length: 8 }, (_, i) => ({
      toolCallId: `tc-${i}`,
      toolName: `tool-${i}`,
      status: "completed" as const,
      durationMs: i,
    }));
    const triggered: TaskSnapshot = {
      ...base,
      status: "completed",
      seq: 4,
      updatedAt,
      recentTools,
      lastAssistantText: "All done.",
    };
    const remaining: TaskSnapshot = {
      ...initTask({
        taskId: "task-other",
        cwd: root,
        pid: 2,
        now: startedAt,
      }).snapshot,
      seq: 1,
      updatedAt,
      recentTools: [
        { toolCallId: "tc-x", toolName: "bash", status: "running" as const },
      ],
    };
    const result = {
      status: "settled" as const,
      triggered: [triggered],
      tasks: [triggered, remaining],
    };

    const compact = formatWaiterCliResult(result, {
      now: Date.parse(updatedAt),
    }) as WaiterCliResult;

    assert.equal(compact.summary, "task-done (done-worker) completed after 1m05s.");
    assert.equal(compact.triggered[0]?.durationMs, 65_000);
    assert.deepEqual(
      compact.triggered[0]?.recentTools.map((tool) => tool.toolName),
      ["tool-3", "tool-4", "tool-5", "tool-6", "tool-7"],
    );
    assert.equal(compact.tasks.length, 1, "triggered tasks must not be duplicated in tasks");
    assert.deepEqual(compact.tasks[0], {
      taskId: "task-other",
      status: "running",
      durationMs: 65_000,
      lastTool: "bash",
      error: null,
    });

    assert.equal(formatWaiterCliResult(result, { verbose: true }), result);

    const empty = formatWaiterCliResult({ status: "empty", triggered: [], tasks: [] });
    assert.equal((empty as WaiterCliResult).summary, "No matching Delegation Tasks found.");
    const timeout = formatWaiterCliResult({
      status: "timeout",
      triggered: [],
      tasks: [remaining],
    });
    assert.match((timeout as WaiterCliResult).summary, /still active: task-other/);
  });

  it("isolates parallel conversations by transcript ownership and explicit task conversationIds", () => {
    const root = makeTempDir();
    const workspace = path.join(root, "repo");
    const nested = path.join(workspace, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    writer.writeTask(initTask({ taskId: "task-a", cwd: nested, pid: 100 }).snapshot);
    writer.writeTask(initTask({ taskId: "task-b", cwd: workspace, pid: 101 }).snapshot);

    const convADir = path.join(root, "conversations", "conv-a");
    const convBDir = path.join(root, "conversations", "conv-b");
    fs.mkdirSync(convADir, { recursive: true });
    fs.mkdirSync(convBDir, { recursive: true });

    const dispatchContent = [
      "Created At: 2026-01-01T00:00:00.000Z",
      "Completed At: 2026-01-01T00:00:01.000Z",
      JSON.stringify({
        taskId: "task-a",
        status: "running",
        waitCommand: `node /tmp/wait.mjs --cwd "${workspace}" --task "task-a"`,
      }),
    ].join("\n");
    fs.writeFileSync(
      path.join(convADir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: dispatchContent,
      })}\n`,
    );

    // Conversation B only mentions task-a through user text, planning, status,
    // file reads, and a raw task snapshot, so it must not claim ownership.
    const taskSnapshot = JSON.stringify(
      initTask({ taskId: "task-a", cwd: nested, pid: 100 }).snapshot,
    );
    const convBEntries = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "Please inspect task-a and run `node wait.mjs --task task-a`.",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "pi_status", args: { taskId: "task-a" } }],
        thinking: "task-a may still be running",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        content: [
          "Created At: 2026-01-01T00:00:02.000Z",
          "Completed At: 2026-01-01T00:00:03.000Z",
          JSON.stringify({ tasks: [{ taskId: "task-a", status: "running" }] }),
        ].join("\n"),
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        content: [
          "Created At: 2026-01-01T00:00:02.000Z",
          "Completed At: 2026-01-01T00:00:03.000Z",
          "Showing lines 1-3 of 3",
          taskSnapshot,
        ].join("\n"),
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        content: "waitCommand: node wait.mjs --task task-a",
      },
    ];
    fs.writeFileSync(
      path.join(convBDir, "transcript.jsonl"),
      `${convBEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const reader = observeWakeup({ stateDir: writer.stateDir });
    const workspacePaths = [workspace];

    const convA = reader.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      workspacePaths,
      conversationId: "conv-a",
      transcriptPath: path.join(convADir, "transcript.jsonl"),
    });
    assert.equal("decision" in convA ? convA.decision : undefined, "continue");
    assert.match("reason" in convA ? convA.reason : "", /task-a/);
    assert.doesNotMatch("reason" in convA ? convA.reason : "", /task-b/);

    const convB = reader.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      workspacePaths,
      conversationId: "conv-b",
      transcriptPath: path.join(convBDir, "transcript.jsonl"),
    });
    assert.deepEqual(convB, {});
    assert.deepEqual(
      readConversationOwnedTaskIds(path.join(convADir, "transcript.jsonl")),
      new Set(["task-a"]),
    );
    assert.deepEqual(
      readConversationOwnedTaskIds(path.join(convBDir, "transcript.jsonl")),
      new Set(),
    );

    // Explicit task ownership isolates conversations without reading a transcript.
    const explicitWriter = openWakeupWriter({
      stateDir: path.join(root, "explicit-state"),
    });
    explicitWriter.writeTask(
      initTask({
        taskId: "task-owned-a",
        cwd: workspace,
        pid: 102,
        conversationId: "  conv-a  ",
      }).snapshot,
    );
    assert.equal(explicitWriter.readTask("task-owned-a")?.conversationId, "conv-a");

    const explicitReader = observeWakeup({ stateDir: explicitWriter.stateDir });
    const explicitA = explicitReader.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      workspacePaths,
      conversationId: "conv-a",
    });
    assert.equal("decision" in explicitA ? explicitA.decision : undefined, "continue");
    assert.match("reason" in explicitA ? explicitA.reason : "", /task-owned-a/);
    assert.deepEqual(
      explicitReader.evaluateStopHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        workspacePaths,
        conversationId: "conv-b",
      }),
      {},
    );
    assert.deepEqual(
      explicitReader.evaluateStopHook({
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        workspacePaths,
      }),
      {},
    );
  });

  it("resolves truncated transcript content from the sibling transcript_full.jsonl", () => {
    const root = makeTempDir();
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace);

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    writer.writeTask(initTask({ taskId: "task-trunc", cwd: workspace, pid: 1 }).snapshot);
    writer.writeTask(initTask({ taskId: "task-decoy", cwd: workspace, pid: 2 }).snapshot);

    const conversationDir = path.join(root, "conversation");
    fs.mkdirSync(conversationDir);
    fs.writeFileSync(
      path.join(conversationDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 7,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        truncated_fields: ["content"],
        content: "Created At: 2026-01-01T00:00:00.000Z\nCompleted At: 2026-01-01T00:00:01.000Z\n<truncated 2048 bytes>",
      })}\n${JSON.stringify({
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "No task output here.",
      })}\n`,
    );

    const fullEntry = (stepIndex: number, taskId: string) =>
      JSON.stringify({
        step_index: stepIndex,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: [
          "Created At: 2026-01-01T00:00:00.000Z",
          "Completed At: 2026-01-01T00:00:01.000Z",
          JSON.stringify({
            taskId,
            status: "running",
            waitCommand: `node wait.mjs --cwd "${workspace}" --task ${taskId}`,
          }),
        ].join("\n"),
      });
    fs.writeFileSync(
      path.join(conversationDir, "transcript_full.jsonl"),
      `${fullEntry(7, "task-trunc")}\n${fullEntry(8, "task-decoy")}\n`,
    );

    assert.deepEqual(
      readConversationOwnedTaskIds(path.join(conversationDir, "transcript.jsonl")),
      new Set(["task-trunc"]),
    );

    const reader = observeWakeup({ stateDir: writer.stateDir });
    const blocked = reader.evaluateStopHook({
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      cwd: workspace,
      conversationId: "conv-trunc",
      transcriptPath: path.join(conversationDir, "transcript.jsonl"),
    });
    assert.match("reason" in blocked ? blocked.reason : "", /task-trunc/);
    assert.doesNotMatch("reason" in blocked ? blocked.reason : "", /task-decoy/);

    // Missing the sibling full transcript fails closed instead of trusting truncation.
    fs.rmSync(path.join(conversationDir, "transcript_full.jsonl"));
    assert.deepEqual(
      readConversationOwnedTaskIds(path.join(conversationDir, "transcript.jsonl")),
      new Set(),
    );
  });

  it("fails closed when a conversation transcript is missing, unreadable, or malformed", () => {
    const root = makeTempDir();
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace);

    const writer = openWakeupWriter({ stateDir: path.join(root, "state") });
    writer.writeTask(initTask({ taskId: "task-orphan", cwd: workspace, pid: 1 }).snapshot);
    const reader = observeWakeup({ stateDir: writer.stateDir });

    const malformedPath = path.join(root, "malformed-transcript.jsonl");
    fs.writeFileSync(malformedPath, '{not json\n{"content":"{\\"taskId\\":\\"task-orphan\\"}"}\n');

    for (const transcriptPath of [
      undefined,
      "   ",
      path.join(root, "missing", "transcript.jsonl"),
      root,
      malformedPath,
    ]) {
      assert.deepEqual(readConversationOwnedTaskIds(transcriptPath), new Set());
      assert.deepEqual(
        reader.evaluateStopHook({
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          cwd: workspace,
          conversationId: "conv-a",
          transcriptPath,
        }),
        {},
      );
    }
  });
});

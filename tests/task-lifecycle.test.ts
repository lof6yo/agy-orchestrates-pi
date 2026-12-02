import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getTaskToolCount,
  initTask,
  isActiveTaskStatus,
  isSettledTaskStatus,
  stepTask,
} from "../src/core/task-lifecycle.ts";

describe("Delegation Task lifecycle (in-process)", () => {
  it("tracks tool activity ring buffer, streaming text blocks, usage, and settles cleanly", () => {
    let state = initTask({
      taskId: "task-1",
      cwd: "/repo",
      pid: 4242,
      name: "demo",
      now: "2026-11-30T00:00:00.000Z",
    });

    assert.equal(state.snapshot.status, "running");
    assert.equal(state.snapshot.toolCount, 0);
    assert.equal(state.epoch, 1);
    assert.equal(state.snapshot.seq, 0);
    assert.equal(isActiveTaskStatus(state.snapshot.status), true);
    assert.equal(isSettledTaskStatus(state.snapshot.status), false);

    // Emit 22 tool executions to verify MAX_RECENT_TOOLS (20) cap
    for (let i = 1; i <= 22; i++) {
      const startStep = stepTask(state, {
        kind: "rpc_event",
        event: {
          type: "tool_execution_start",
          toolCallId: `call-${i}`,
          toolName: "read",
          args: { path: `file-${i}.ts` },
        },
        now: "2026-11-30T00:00:01.000Z",
      });
      assert.equal(startStep.persist, true);
      state = startStep.state;

      const endStep = stepTask(state, {
        kind: "rpc_event",
        event: {
          type: "tool_execution_end",
          toolCallId: `call-${i}`,
          toolName: "read",
          isError: i === 22,
          durationMs: i * 10,
        },
        now: "2026-11-30T00:00:02.000Z",
      });
      assert.equal(endStep.persist, true);
      state = endStep.state;
    }

    assert.equal(state.snapshot.recentTools.length, 20);
    assert.equal(state.snapshot.recentTools[0]?.toolCallId, "call-3");
    assert.equal(state.snapshot.recentTools[19]?.status, "error");
    assert.equal(state.snapshot.recentTools[19]?.durationMs, 220);

    // Unknown tool_execution_end is a no-op
    const unknownToolStep = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "tool_execution_end",
        toolCallId: "missing",
        toolName: "bash",
        isError: false,
      },
    });
    assert.equal(unknownToolStep.persist, false);
    assert.equal(unknownToolStep.state, state);

    // Streaming message updates and U+2028/U+2029 preservation
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "message_start", message: { role: "assistant" } },
    }).state;

    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Line1\u2028" },
      },
    }).state;
    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Line2\u2029" },
        usage: {
          input: 10,
          output: 20,
          cacheRead: 1,
          cacheWrite: 2,
          totalTokens: 33,
          cost: { total: 0.01 },
        },
      },
    }).state;
    assert.equal(state.snapshot.lastAssistantText, "Line1\u2028Line2\u2029");
    assert.equal(state.snapshot.stats?.tokens?.total, 33);
    assert.equal(state.snapshot.stats?.cost, 0.01);

    const settled = stepTask(state, {
      kind: "rpc_event",
      event: { type: "agent_settled", aborted: false },
      now: "2026-11-30T00:00:05.000Z",
    });
    assert.equal(settled.persist, true);
    assert.equal(settled.settledNow, true);
    assert.equal(settled.state.snapshot.status, "completed");
    assert.deepEqual(settled.effect, { type: "fetch_session_stats", epoch: 1 });
  });

  it("counts tools past MAX_RECENT_TOOLS while the recentTools ring buffer stays capped", () => {
    let state = initTask({ taskId: "task-tool-count", cwd: "/repo", pid: 7 });
    assert.equal(state.snapshot.toolCount, 0);
    assert.equal(getTaskToolCount(state.snapshot), 0);

    for (let i = 1; i <= 25; i++) {
      state = stepTask(state, {
        kind: "rpc_event",
        event: { type: "tool_execution_start", toolCallId: `call-${i}`, toolName: "read" },
        now: "2026-11-30T00:00:01.000Z",
      }).state;
    }

    assert.equal(state.snapshot.recentTools.length, 20);
    assert.equal(state.snapshot.toolCount, 25);
    assert.equal(getTaskToolCount(state.snapshot), 25);

    // Session stats are authoritative once available; legacy snapshots fall back to recentTools.
    assert.equal(
      getTaskToolCount({ stats: { toolCalls: 42 }, toolCount: 25, recentTools: [] }),
      42,
    );
    assert.equal(
      getTaskToolCount({ stats: null, toolCount: undefined, recentTools: state.snapshot.recentTools }),
      20,
    );
  });

  it("handles retry recovery vs failed assistant turn and handled prompt disposition", () => {
    let state = initTask({ taskId: "task-2", cwd: "/repo", pid: 10 });

    // Error followed by auto_retry_start then clean message_end recovers
    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "rate limit" },
      },
    }).state;
    assert.equal(state.lastAssistantError, "rate limit");

    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "auto_retry_start", attempt: 1, maxAttempts: 2 },
    }).state;
    assert.equal(state.lastAssistantError, null);

    state = stepTask(state, {
      kind: "rpc_event",
      event: {
        type: "message_end",
        message: { role: "assistant", content: "Recovered", stopReason: "stop" },
      },
    }).state;
    const recovered = stepTask(state, {
      kind: "rpc_event",
      event: { type: "agent_settled", aborted: false },
    });
    assert.equal(recovered.state.snapshot.status, "completed");
    assert.equal(recovered.state.snapshot.error, null);

    // auto_retry_end failure surfaces on agent_settled
    let failState = initTask({ taskId: "task-3", cwd: "/repo", pid: 11 });
    failState = stepTask(failState, {
      kind: "rpc_event",
      event: { type: "auto_retry_end", success: false, attempt: 2, finalError: "exhausted" },
    }).state;
    const failed = stepTask(failState, {
      kind: "rpc_event",
      event: { type: "agent_settled", aborted: false },
    });
    assert.equal(failed.state.snapshot.status, "failed");
    assert.equal(failed.state.snapshot.error, "exhausted");

    // prompt_outcome: "handled" completes immediately
    const instant = stepTask(initTask({ taskId: "task-4", cwd: "/repo", pid: 12 }), {
      kind: "prompt_outcome",
      outcome: "handled",
    });
    assert.equal(instant.persist, true);
    assert.equal(instant.settledNow, true);
    assert.equal(instant.state.snapshot.status, "completed");
  });

  it("enforces blocking extension UI dialog protocol without mutating state on invalid inputs", () => {
    let state = initTask({ taskId: "task-ui", cwd: "/repo", pid: 20 });

    // Fire-and-forget UI methods never enter needs_input
    const notifyStep = stepTask(state, {
      kind: "ui_request",
      request: { type: "extension_ui_request", id: "n1", method: "notify", message: "hi" },
    });
    assert.equal(notifyStep.persist, false);
    assert.equal(notifyStep.state.snapshot.status, "running");

    // Blocking request transitions to needs_input
    const selectStep = stepTask(state, {
      kind: "ui_request",
      request: {
        type: "extension_ui_request",
        id: "req-1",
        method: "select",
        title: "Pick",
        options: ["a", "b"],
      },
      now: "2026-11-30T00:01:00.000Z",
    });
    assert.equal(selectStep.persist, true);
    state = selectStep.state;
    assert.equal(state.snapshot.status, "needs_input");
    assert.equal(state.snapshot.pendingUiRequest?.requestId, "req-1");

    // send is blocked while needs_input
    assert.throws(
      () => stepTask(state, { kind: "send", mode: "follow_up" }),
      /needs_input/,
    );

    // Invalid respond throws and leaves state untouched
    assert.throws(
      () => stepTask(state, { kind: "respond", requestId: "wrong", value: "a" }),
      /Request ID mismatch/,
    );
    assert.throws(
      () => stepTask(state, { kind: "respond" }),
      /requires 'value' string/,
    );
    assert.equal(state.snapshot.status, "needs_input");

    // Valid response resumes running and returns RPC UI response effect
    const okStep = stepTask(state, { kind: "respond", value: "b" });
    assert.equal(okStep.persist, true);
    assert.equal(okStep.state.snapshot.status, "running");
    assert.equal(okStep.state.snapshot.pendingUiRequest, null);
    assert.deepEqual(okStep.effect, {
      type: "rpc_ui_response",
      response: { type: "extension_ui_response", id: "req-1", value: "b" },
    });

    // confirm dialog requires boolean confirmed unless cancelled
    let confirmState = stepTask(okStep.state, {
      kind: "ui_request",
      request: { type: "extension_ui_request", id: "req-2", method: "confirm", title: "Sure?" },
    }).state;
    assert.throws(
      () => stepTask(confirmState, { kind: "respond", value: "yes" }),
      /requires 'confirmed' boolean/,
    );
    const cancelledConfirm = stepTask(confirmState, { kind: "respond", cancelled: true });
    assert.deepEqual(cancelledConfirm.effect, {
      type: "rpc_ui_response",
      response: { type: "extension_ui_response", id: "req-2", cancelled: true },
    });
  });

  it("handles send reopening, turn-epoch guard for session_stats, abort, and worker_exit", () => {
    let state = initTask({ taskId: "task-reopen", cwd: "/repo", pid: 30 });

    // Running send queues mid-run
    const queued = stepTask(state, { kind: "send", mode: "steer" });
    assert.equal(queued.persist, false);
    assert.deepEqual(queued.effect, { type: "rpc_queued", command: "steer" });

    // Settle turn 1
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "agent_settled", aborted: false },
    }).state;
    assert.equal(state.epoch, 1);
    assert.equal(state.snapshot.status, "completed");

    // Reopen via send -> epoch increments to 2
    const reopened = stepTask(state, { kind: "send", mode: "follow_up" });
    assert.equal(reopened.persist, true);
    assert.deepEqual(reopened.effect, { type: "rpc_prompt" });
    state = reopened.state;
    assert.equal(state.epoch, 2);
    assert.equal(state.snapshot.status, "running");

    // Late session_stats from epoch 1 must be ignored
    const staleStats = stepTask(state, {
      kind: "session_stats",
      epoch: 1,
      stats: { sessionId: "stale", totalMessages: 99 },
    });
    assert.equal(staleStats.persist, false);
    assert.equal(staleStats.state.snapshot.stats, null);

    // Settle turn 2, then matching epoch 2 stats enriches snapshot; stale epoch 1 still ignored
    state = stepTask(state, {
      kind: "rpc_event",
      event: { type: "agent_settled", aborted: false },
    }).state;
    assert.equal(
      stepTask(state, {
        kind: "session_stats",
        epoch: 1,
        stats: { sessionId: "stale" },
      }).persist,
      false,
    );
    const freshStats = stepTask(state, {
      kind: "session_stats",
      epoch: 2,
      stats: { sessionId: "sess-2", totalMessages: 4 },
    });
    assert.equal(freshStats.persist, true);
    assert.equal(freshStats.state.snapshot.stats?.sessionId, "sess-2");

    // Terminate abort settles immediately and ignores subsequent worker_exit
    let active = initTask({ taskId: "task-abort", cwd: "/repo", pid: 31 });
    const term = stepTask(active, { kind: "abort", terminate: true });
    assert.equal(term.settledNow, true);
    assert.equal(term.state.snapshot.status, "aborted");
    assert.equal(term.state.epoch, 2);

    const lateExit = stepTask(term.state, {
      kind: "worker_exit",
      exitInfo: { code: 1, signal: null, stderr: "ignored" },
    });
    assert.equal(lateExit.persist, false);
    assert.equal(lateExit.state.snapshot.status, "aborted");

    // Active worker exit fails task with stderr snippet
    const crashed = stepTask(initTask({ taskId: "task-crash", cwd: "/repo", pid: 32 }), {
      kind: "worker_exit",
      exitInfo: { code: 2, signal: null, stderr: "boom\n" },
    });
    assert.equal(crashed.settledNow, true);
    assert.equal(crashed.state.snapshot.status, "failed");
    assert.match(crashed.state.snapshot.error ?? "", /exit code 2\): boom/);
  });
});

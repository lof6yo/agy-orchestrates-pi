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

async function startMcpHarness(
  fakePiScript: string,
  extraEnv: Record<string, string> = {},
): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-wt-test-"));
  const stateDir = path.join(tempDir, "state");
  const fakePiPath = createFakePi(tempDir, fakePiScript);

  const serverEntry = path.resolve("src/entrypoints/mcp-server.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      ...process.env,
      PI_BIN: fakePiPath,
      AGY_ORCHESTRATES_PI_STATE_DIR: stateDir,
      ...extraEnv,
    },
  });

  const client = new Client({ name: "agy-orchestrates-pi-wt-test-client", version: "1.0.0" });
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

function getErrorText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content[0]?.text ?? "";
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
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "shared.txt"), "base line\n", "utf8");
  run(["add", "."]);
  run(["commit", "-m", "Initial commit"]);
  return repoDir;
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

describe("Git Worktree isolation for parallel Pi Workers", () => {
  it("fails fast before spawning a worker when worktree: true is dispatched outside a git repository", async () => {
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-wt-marker-"));
    const spawnMarker = path.join(markerDir, "spawned.txt");
    cleanups.push(async () => {
      fs.rmSync(markerDir, { recursive: true, force: true });
    });

    const ctx = await startMcpHarness(
      `
      import fs from "node:fs";
      fs.writeFileSync(${JSON.stringify(spawnMarker)}, "spawned");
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
    );

    const nonGitDir = path.join(ctx.tempDir, "not-a-git-repo");
    fs.mkdirSync(nonGitDir);

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: {
        prompt: "Should fail fast",
        cwd: nonGitDir,
        worktree: true,
      },
    });

    assert.equal(dispatchRes.isError, true);
    const errText = getErrorText(dispatchRes);
    assert.match(errText, /git repository/i);
    assert.equal(
      fs.existsSync(spawnMarker),
      false,
      "Pi Worker must NOT be spawned when git repository validation fails",
    );
  });

  it("allocates worktree outside main repo, runs worker inside it, and keeps workspace association for pi_status(cwd), wait.mjs, and Stop hook", async () => {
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
            if (cmd.message === "finish-fast") {
              setTimeout(() => {
                process.stdout.write(JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: process.cwd() }]
                  }
                }) + "\\n");
                process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
              }, 120);
            }
          }
        }
      });
    `);

    const repoDir = initTempGitRepo(ctx.tempDir, "main-repo");
    const subDir = path.join(repoDir, "src");

    const dispatchRes = await ctx.client.callTool({
      name: "pi_dispatch",
      arguments: {
        prompt: "finish-fast",
        cwd: subDir,
        worktree: true,
      },
    });
    assert.notEqual(dispatchRes.isError, true);

    const dispatched = parseToolJson<{
      taskId: string;
      status: string;
      cwd: string;
      workspaceCwd: string;
      repoRoot: string;
      worktreePath: string;
      branch: string;
      waitCommand: string;
    }>(dispatchRes);

    const expectedWorktreePath = path.join(ctx.stateDir, "worktrees", dispatched.taskId);
    assert.equal(dispatched.worktreePath, expectedWorktreePath);
    assert.equal(dispatched.cwd, expectedWorktreePath);
    assert.equal(dispatched.workspaceCwd, subDir);
    assert.equal(dispatched.repoRoot, repoDir);
    assert.equal(dispatched.branch, `agy-orchestrates-pi/${dispatched.taskId}`);
    assert.ok(
      !dispatched.worktreePath.startsWith(repoDir + path.sep),
      "Worktree must live outside the main repo tree",
    );
    assert.ok(fs.existsSync(dispatched.worktreePath));
    assert.ok(dispatched.waitCommand.includes(`--cwd "${subDir}"`));

    // Main repo has zero untracked worktree directories
    const repoGitStatus = spawnSync("git", ["status", "--short"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(repoGitStatus.stdout.trim(), "");

    // Stop hook sees active worktree task via workspacePaths = [repoDir]
    const stopHookRes = spawnSync(process.execPath, [path.resolve("dist/stop-hook.js")], {
      input: JSON.stringify({
        cwd: repoDir,
        workspacePaths: [repoDir],
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      }),
      encoding: "utf8",
      timeout: 3000,
      env: { ...process.env, AGY_ORCHESTRATES_PI_STATE_DIR: ctx.stateDir },
    });
    assert.equal(stopHookRes.status, 0, stopHookRes.stderr);
    const stopDecision = JSON.parse(stopHookRes.stdout) as { decision?: string; reason?: string };
    assert.equal(stopDecision.decision, "continue");
    assert.ok(stopDecision.reason?.includes(dispatched.taskId));

    // pi_status(cwd = subDir) and pi_status(cwd = repoDir) both find the task
    const listSub = parseToolJson<{ tasks: Array<{ taskId: string }> }>(
      await ctx.client.callTool({ name: "pi_status", arguments: { cwd: subDir } }),
    );
    assert.deepEqual(
      listSub.tasks.map((t) => t.taskId),
      [dispatched.taskId],
    );
    const listRoot = parseToolJson<{ tasks: Array<{ taskId: string }> }>(
      await ctx.client.callTool({ name: "pi_status", arguments: { cwd: repoDir } }),
    );
    assert.deepEqual(
      listRoot.tasks.map((t) => t.taskId),
      [dispatched.taskId],
    );

    // Staged waiter with --cwd <subDir> wakes up when worktree task completes
    const stagedWaiter = path.join(ctx.stateDir, "bin", "wait.mjs");
    const waitResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [stagedWaiter, "--cwd", subDir], {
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
    assert.equal(waitResult.code, 0, waitResult.stderr);
    const waitJson = JSON.parse(waitResult.stdout) as {
      status: string;
      triggered: Array<{ taskId: string; status: string; lastAssistantText: string | null }>;
    };
    assert.equal(waitJson.status, "settled");
    assert.equal(waitJson.triggered[0]?.taskId, dispatched.taskId);
    assert.equal(waitJson.triggered[0]?.status, "completed");
    assert.equal(
      fs.realpathSync(waitJson.triggered[0]?.lastAssistantText ?? ""),
      fs.realpathSync(dispatched.worktreePath),
    );
  });

  it("supports parallel worktree workers without collisions and enriches pi_status with gitStatus, commitsAhead, and diffStat", async () => {
    const ctx = await startMcpHarness(`
      import fs from "node:fs";
      import path from "node:path";
      import { execFileSync } from "node:child_process";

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
              const cwd = process.cwd();
              if (cmd.message === "dirty-edit") {
                fs.writeFileSync(path.join(cwd, "src", "shared.txt"), "worker 1 dirty edit\\n", "utf8");
                fs.writeFileSync(path.join(cwd, "notes.txt"), "untracked note\\n", "utf8");
              } else if (cmd.message === "commit-edit") {
                fs.writeFileSync(path.join(cwd, "src", "shared.txt"), "worker 2 committed edit\\n", "utf8");
                execFileSync("git", ["add", "src/shared.txt"], { cwd });
                execFileSync("git", ["commit", "-m", "Worker 2 change 1"], { cwd });
                fs.writeFileSync(path.join(cwd, "extra.txt"), "second commit\\n", "utf8");
                execFileSync("git", ["add", "extra.txt"], { cwd });
                execFileSync("git", ["commit", "-m", "Worker 2 change 2"], { cwd });
              }
              process.stdout.write(JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  content: [{ type: "text", text: "done:" + cmd.message }]
                }
              }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            }, 30);
          }
        }
      });
    `);

    const repoDir = initTempGitRepo(ctx.tempDir, "parallel-repo");

    const [res1, res2] = await Promise.all([
      ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "dirty-edit", cwd: repoDir, worktree: true },
      }),
      ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "commit-edit", cwd: repoDir, worktree: true },
      }),
    ]);

    assert.notEqual(res1.isError, true);
    assert.notEqual(res2.isError, true);
    const w1 = parseToolJson<{ taskId: string; worktreePath: string; branch: string }>(res1);
    const w2 = parseToolJson<{ taskId: string; worktreePath: string; branch: string }>(res2);
    assert.notEqual(w1.worktreePath, w2.worktreePath);
    assert.notEqual(w1.branch, w2.branch);

    type WorktreeStatus = {
      taskId: string;
      status: string;
      worktreePath?: string;
      branch?: string;
      gitStatus?: string | null;
      commitsAhead?: number | null;
      diffStat?: string | null;
    };

    const [s1, s2] = await Promise.all([
      waitForStatus<WorktreeStatus>(ctx.client, w1.taskId, (s) => s.status === "completed"),
      waitForStatus<WorktreeStatus>(ctx.client, w2.taskId, (s) => s.status === "completed"),
    ]);

    // Main working tree remains completely clean and untouched
    assert.equal(fs.readFileSync(path.join(repoDir, "src", "shared.txt"), "utf8"), "base line\n");
    const mainStatus = spawnSync("git", ["status", "--short"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(mainStatus.stdout.trim(), "");

    // Worker 1 status: dirty uncommitted + untracked file, 0 commits ahead
    assert.equal(s1.worktreePath, w1.worktreePath);
    assert.equal(s1.branch, `agy-orchestrates-pi/${w1.taskId}`);
    assert.ok(s1.gitStatus?.includes("M src/shared.txt"), `gitStatus was: ${s1.gitStatus}`);
    assert.ok(s1.gitStatus?.includes("?? notes.txt"), `gitStatus was: ${s1.gitStatus}`);
    assert.equal(s1.commitsAhead, 0);
    assert.ok(s1.diffStat?.includes("src/shared.txt"), `diffStat was: ${s1.diffStat}`);

    // Worker 2 status: clean working tree, 2 commits ahead, diffStat covers both commits
    assert.equal(s2.worktreePath, w2.worktreePath);
    assert.equal(s2.branch, `agy-orchestrates-pi/${w2.taskId}`);
    assert.equal(s2.gitStatus, "");
    assert.equal(s2.commitsAhead, 2);
    assert.ok(s2.diffStat?.includes("src/shared.txt"), `diffStat was: ${s2.diffStat}`);
    assert.ok(s2.diffStat?.includes("extra.txt"), `diffStat was: ${s2.diffStat}`);

    // Workspace-scoped listing also includes enriched worktree metadata
    const listRes = await ctx.client.callTool({
      name: "pi_status",
      arguments: { cwd: repoDir },
    });
    const listData = parseToolJson<{ tasks: WorktreeStatus[] }>(listRes);
    assert.equal(listData.tasks.length, 2);
    const listed1 = listData.tasks.find((t) => t.taskId === w1.taskId);
    const listed2 = listData.tasks.find((t) => t.taskId === w2.taskId);
    assert.equal(listed1?.commitsAhead, 0);
    assert.equal(listed2?.commitsAhead, 2);
  });

  it("cleans up worktrees and branches safely or forcefully in pi_cleanup without auto-merging", async () => {
    const ctx = await startMcpHarness(`
      import fs from "node:fs";
      import path from "node:path";
      import { execFileSync } from "node:child_process";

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
              const cwd = process.cwd();
              if (cmd.message === "dirty") {
                fs.writeFileSync(path.join(cwd, "untracked.txt"), "dirty\\n", "utf8");
              } else if (cmd.message === "commit-feature") {
                fs.writeFileSync(path.join(cwd, "feature.txt"), "from feature\\n", "utf8");
                execFileSync("git", ["add", "feature.txt"], { cwd });
                execFileSync("git", ["commit", "-m", "Add feature"], { cwd });
              } else if (cmd.message === "commit-discard") {
                fs.writeFileSync(path.join(cwd, "discard.txt"), "discard me\\n", "utf8");
                execFileSync("git", ["add", "discard.txt"], { cwd });
                execFileSync("git", ["commit", "-m", "Discardable commit"], { cwd });
              } else if (cmd.message === "stay-active") {
                return;
              }
              process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
            }, 25);
          }
        }
      });
    `);

    const repoDir = initTempGitRepo(ctx.tempDir, "cleanup-repo");
    const branchExists = (branch: string) =>
      spawnSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: repoDir,
      }).status === 0;

    const dirtyWt = parseToolJson<{ taskId: string; worktreePath: string; branch: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "dirty", cwd: repoDir, worktree: true },
      }),
    );
    const featureWt = parseToolJson<{ taskId: string; worktreePath: string; branch: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "commit-feature", cwd: repoDir, worktree: true },
      }),
    );
    const discardWt = parseToolJson<{ taskId: string; worktreePath: string; branch: string }>(
      await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "commit-discard", cwd: repoDir, worktree: true },
      }),
    );

    await Promise.all([
      waitForStatus(ctx.client, dirtyWt.taskId, (s) => s.status === "completed"),
      waitForStatus(ctx.client, featureWt.taskId, (s) => s.status === "completed"),
      waitForStatus(ctx.client, discardWt.taskId, (s) => s.status === "completed"),
    ]);

    // 1. Default pi_cleanup closes worker but keeps worktree and branch
    const defaultClean = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: dirtyWt.taskId },
    });
    assert.notEqual(defaultClean.isError, true);
    assert.ok(fs.existsSync(dirtyWt.worktreePath));
    assert.equal(branchExists(dirtyWt.branch), true);

    // 2. Safe removeWorktree refuses dirty worktree; force: true removes it while keeping branch
    const safeDirtyClean = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: dirtyWt.taskId, removeWorktree: true },
    });
    assert.equal(safeDirtyClean.isError, true);
    assert.ok(fs.existsSync(dirtyWt.worktreePath));

    const forceDirtyClean = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: dirtyWt.taskId, removeWorktree: true, force: true },
    });
    assert.notEqual(forceDirtyClean.isError, true);
    const forceDirtyParsed = parseToolJson<{
      cleaned: Array<{ taskId: string; worktreeRemoved?: boolean; branchDeleted?: boolean }>;
    }>(forceDirtyClean);
    assert.equal(forceDirtyParsed.cleaned[0]?.worktreeRemoved, true);
    assert.equal(forceDirtyParsed.cleaned[0]?.branchDeleted, false);
    assert.equal(fs.existsSync(dirtyWt.worktreePath), false);
    assert.equal(branchExists(dirtyWt.branch), true);

    // 3. Safe deleteBranch refuses unmerged branch and never auto-merges
    const safeUnmergedClean = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { taskId: featureWt.taskId, removeWorktree: true, deleteBranch: true },
    });
    assert.equal(safeUnmergedClean.isError, true);
    assert.equal(fs.existsSync(path.join(repoDir, "feature.txt")), false);
    assert.equal(branchExists(featureWt.branch), true);

    // 4. Force deleteBranch deletes unmerged branch without merging
    const forceDiscardClean = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: {
        taskId: discardWt.taskId,
        removeWorktree: true,
        deleteBranch: true,
        force: true,
      },
    });
    assert.notEqual(forceDiscardClean.isError, true);
    assert.equal(fs.existsSync(discardWt.worktreePath), false);
    assert.equal(branchExists(discardWt.branch), false);
    assert.equal(fs.existsSync(path.join(repoDir, "discard.txt")), false);

    // 5. After Orchestrator manually merges feature branch, safe cleanup via workspace cwd deletes branch
    const mergeRes = spawnSync("git", ["merge", "--no-ff", featureWt.branch, "-m", "Merge feature"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(mergeRes.status, 0, mergeRes.stderr);
    assert.ok(fs.existsSync(path.join(repoDir, "feature.txt")));

    const batchCleanRes = await ctx.client.callTool({
      name: "pi_cleanup",
      arguments: { cwd: repoDir, removeWorktree: true, deleteBranch: true },
    });
    assert.notEqual(batchCleanRes.isError, true);
    assert.equal(fs.existsSync(featureWt.worktreePath), false);
    assert.equal(branchExists(featureWt.branch), false);

    // pi_status after worktree removal degrades gracefully without throwing
    const postCleanStatus = parseToolJson<{
      taskId: string;
      gitStatus: string | null;
      commitsAhead: number | null;
      diffStat: string | null;
    }>(await ctx.client.callTool({ name: "pi_status", arguments: { taskId: featureWt.taskId } }));
    assert.equal(postCleanStatus.taskId, featureWt.taskId);
    assert.equal(postCleanStatus.gitStatus, null);
    assert.equal(postCleanStatus.commitsAhead, null);
    assert.equal(postCleanStatus.diffStat, null);
  });
});

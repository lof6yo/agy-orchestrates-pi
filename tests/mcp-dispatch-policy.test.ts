import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveModelPolicyForDispatch } from "../src/core/model-policy.ts";

interface TestContext {
  tempDir: string;
  pluginDataDir: string;
  stateDir: string;
  argvLog: string;
  fakePiPath: string;
  client: Client;
  transport: StdioClientTransport;
}

interface TestHarnessOptions {
  useDistBundle?: boolean;
  env?: Record<string, string | undefined>;
}

interface ResolvedPolicy {
  scope: "project" | "global" | "default";
  mode: "tiered" | "fixed" | "pi-default";
  tier?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  overridden: boolean;
}

interface DispatchResponse {
  taskId: string;
  status: string;
  cwd: string;
  workspaceCwd?: string;
  worktreePath?: string;
  branch?: string;
  modelPolicy: ResolvedPolicy;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

/** Fake `pi` that records its argv and answers prompt commands so dispatch settles. */
function captureArgvScript(argvLog: string): string {
  return `
    import fs from "node:fs";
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
    fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
  `;
}

function createFakePi(dir: string, scriptBody: string): string {
  const filePath = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(
    filePath,
    `#!/usr/bin/env node\nprocess.stdin.on("end", () => process.exit(0));\n${scriptBody}\n`,
    { mode: 0o755 },
  );
  return filePath;
}

async function startMcpHarness(options: TestHarnessOptions = {}): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-dispatch-policy-"));
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const stateDir = path.join(tempDir, "state");
  const argvLog = path.join(tempDir, "spawn-argv.jsonl");
  const fakePiPath = createFakePi(tempDir, captureArgvScript(argvLog));

  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  // Keep the host environment from leaking a policy path into the isolated test.
  delete env.AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE;
  env.PLUGIN_DATA = pluginDataDir;
  env.AGY_ORCHESTRATES_PI_STATE_DIR = stateDir;
  env.PI_BIN = fakePiPath;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  const serverEntry = path.resolve(
    options.useDistBundle ? "dist/mcp-server.js" : "src/entrypoints/mcp-server.ts",
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env,
  });

  const client = new Client({ name: "agy-orchestrates-pi-dispatch-policy-client", version: "1.0.0" });
  await client.connect(transport);

  cleanups.push(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return { tempDir, pluginDataDir, stateDir, argvLog, fakePiPath, client, transport };
}

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const first = content[0];
  assert.ok(first && first.type === "text" && typeof first.text === "string");
  return JSON.parse(first.text) as T;
}

function toolErrorText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type?: string; text?: string }>;
  return content.map((entry) => entry.text ?? "").join("\n");
}

function spawnArgLines(ctx: TestContext): string[][] {
  if (!fs.existsSync(ctx.argvLog)) return [];
  return fs
    .readFileSync(ctx.argvLog, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

async function waitForSpawnArgs(ctx: TestContext, count: number): Promise<string[][]> {
  for (let i = 0; i < 200; i++) {
    const lines = spawnArgLines(ctx);
    if (lines.length >= count) return lines;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Timed out waiting for ${count} pi spawn(s); saw ${spawnArgLines(ctx).length}`);
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function assertNoModelFlags(args: string[]): void {
  for (const flag of ["--provider", "--model", "--thinking"]) {
    assert.equal(args.includes(flag), false, `unexpected ${flag} in ${JSON.stringify(args)}`);
  }
}

/**
 * Dispatch a task and return the spawn argv recorded by the fake `pi`.
 * Tests that dispatch multiple tasks rely on this call order.
 */
async function dispatchAndCapture(
  ctx: TestContext,
  args: Record<string, unknown>,
): Promise<{ dispatched: DispatchResponse; spawnArgs: string[] }> {
  const before = spawnArgLines(ctx).length;
  const res = await ctx.client.callTool({ name: "pi_dispatch", arguments: args });
  assert.notEqual(res.isError, true, `pi_dispatch failed: ${toolErrorText(res)}`);
  const dispatched = parseToolJson<DispatchResponse>(res);
  const spawns = await waitForSpawnArgs(ctx, before + 1);
  return { dispatched, spawnArgs: spawns[before]! };
}

async function getStatusPolicy(
  ctx: TestContext,
  taskId: string,
): Promise<{ modelPolicy?: ResolvedPolicy }> {
  const res = await ctx.client.callTool({ name: "pi_status", arguments: { taskId } });
  assert.notEqual(res.isError, true, `pi_status failed: ${toolErrorText(res)}`);
  return parseToolJson<{ modelPolicy?: ResolvedPolicy }>(res);
}

async function setPolicy(
  ctx: TestContext,
  args: Record<string, unknown>,
): Promise<void> {
  const res = await ctx.client.callTool({ name: "pi_model_policy", arguments: args });
  assert.notEqual(res.isError, true, `pi_model_policy failed: ${toolErrorText(res)}`);
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initGitRepo(parentDir: string, name = "repo"): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  runGit(repoDir, ["config", "user.name", "Dispatch Policy Test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test repo\n");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "init"]);
  return repoDir;
}

const SERVER_ENTRIES: Array<{ label: string; useDistBundle: boolean }> = [
  { label: "TypeScript source", useDistBundle: false },
  { label: "bundled dist", useDistBundle: true },
];

for (const entry of SERVER_ENTRIES) {
  describe(`pi_dispatch Model Policy enforcement (${entry.label})`, () => {
    it("spawns with Pi defaults and exposes the pi-default baseline without a policy file", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      const workspace = path.join(ctx.tempDir, "workspace");
      fs.mkdirSync(workspace, { recursive: true });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "do the thing",
        cwd: workspace,
      });

      assertNoModelFlags(spawnArgs);
      assert.deepEqual(dispatched.modelPolicy, {
        scope: "default",
        mode: "pi-default",
        overridden: false,
      });

      const status = await getStatusPolicy(ctx, dispatched.taskId);
      assert.deepEqual(status.modelPolicy, dispatched.modelPolicy);
    });

    it("enforces a full fixed slot even when pi_dispatch omits provider/model/thinking", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "fixed",
          fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" },
        },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "fixed slot",
        cwd: ctx.tempDir,
      });

      assert.equal(flagValue(spawnArgs, "--provider"), "openai");
      assert.equal(flagValue(spawnArgs, "--model"), "gpt-5.4");
      assert.equal(flagValue(spawnArgs, "--thinking"), "high");
      const expected: ResolvedPolicy = {
        scope: "global",
        mode: "fixed",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "high",
        overridden: false,
      };
      assert.deepEqual(dispatched.modelPolicy, expected);
      assert.deepEqual((await getStatusPolicy(ctx, dispatched.taskId)).modelPolicy, expected);
    });

    it("enforces a thinking-only fixed slot without inventing provider or model flags", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "fixed", fixed: { thinking: "minimal" } },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "thinking only",
        cwd: ctx.tempDir,
      });

      assert.equal(spawnArgs.includes("--provider"), false);
      assert.equal(spawnArgs.includes("--model"), false);
      assert.equal(flagValue(spawnArgs, "--thinking"), "minimal");
      assert.deepEqual(dispatched.modelPolicy, {
        scope: "global",
        mode: "fixed",
        thinking: "minimal",
        overridden: false,
      });
    });

    it("enforces a model-only fixed slot with no provider flag", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "fixed", fixed: { model: "gemini-3.5-flash" } },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "model only",
        cwd: ctx.tempDir,
      });

      assert.equal(spawnArgs.includes("--provider"), false);
      assert.equal(flagValue(spawnArgs, "--model"), "gemini-3.5-flash");
      assert.equal(spawnArgs.includes("--thinking"), false);
      assert.deepEqual(dispatched.modelPolicy, {
        scope: "global",
        mode: "fixed",
        model: "gemini-3.5-flash",
        overridden: false,
      });
    });

    it("applies the fixed policy inside a worktree-backed dispatch", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      const repo = initGitRepo(ctx.tempDir, "worktree-repo");
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "fixed",
          fixed: { provider: "google", model: "gemini-3.1-pro-preview", thinking: "medium" },
        },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "worktree policy",
        cwd: repo,
        worktree: true,
      });

      assert.ok(dispatched.worktreePath, "worktree must be allocated");
      assert.equal(flagValue(spawnArgs, "--provider"), "google");
      assert.equal(flagValue(spawnArgs, "--model"), "gemini-3.1-pro-preview");
      assert.equal(flagValue(spawnArgs, "--thinking"), "medium");
      assert.equal(dispatched.workspaceCwd, repo);
      const status = await getStatusPolicy(ctx, dispatched.taskId);
      assert.deepEqual(status.modelPolicy, {
        scope: "global",
        mode: "fixed",
        provider: "google",
        model: "gemini-3.1-pro-preview",
        thinking: "medium",
        overridden: false,
      });
    });

    it("selects tiered slots and falls back to standard when tier is omitted", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: {
            light: { model: "gemini-3.5-flash", thinking: "low" },
            standard: { provider: "google", model: "gemini-3.1-pro-preview" },
            heavy: { provider: "openai", model: "gpt-5.4", thinking: "max" },
          },
        },
      });

      const cases: Array<{ tier?: string; expected: ResolvedPolicy }> = [
        {
          tier: "light",
          expected: {
            scope: "global",
            mode: "tiered",
            tier: "light",
            model: "gemini-3.5-flash",
            thinking: "low",
            overridden: false,
          },
        },
        {
          tier: "heavy",
          expected: {
            scope: "global",
            mode: "tiered",
            tier: "heavy",
            provider: "openai",
            model: "gpt-5.4",
            thinking: "max",
            overridden: false,
          },
        },
        {
          expected: {
            scope: "global",
            mode: "tiered",
            tier: "standard",
            provider: "google",
            model: "gemini-3.1-pro-preview",
            overridden: false,
          },
        },
      ];

      for (const testCase of cases) {
        const args: Record<string, unknown> = { prompt: `tier ${testCase.tier ?? "default"}` };
        if (testCase.tier) args.tier = testCase.tier;
        const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, args);
        assert.deepEqual(dispatched.modelPolicy, testCase.expected, `tier ${testCase.tier}`);

        if (testCase.expected.provider) {
          assert.equal(flagValue(spawnArgs, "--provider"), testCase.expected.provider);
        } else {
          assert.equal(spawnArgs.includes("--provider"), false);
        }
        if (testCase.expected.model) {
          assert.equal(flagValue(spawnArgs, "--model"), testCase.expected.model);
        } else {
          assert.equal(spawnArgs.includes("--model"), false);
        }
        if (testCase.expected.thinking) {
          assert.equal(flagValue(spawnArgs, "--thinking"), testCase.expected.thinking);
        } else {
          assert.equal(spawnArgs.includes("--thinking"), false);
        }
        assert.deepEqual((await getStatusPolicy(ctx, dispatched.taskId)).modelPolicy, testCase.expected);
      }
    });

    it("resolves project policy over global fallback and honors an explicit project pi-default", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      const projectRepo = initGitRepo(ctx.tempDir, "project-repo");
      const inheritingRepo = initGitRepo(ctx.tempDir, "inheriting-repo");
      const optedOutRepo = initGitRepo(ctx.tempDir, "opted-out-repo");

      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: { standard: { provider: "google", model: "gemini-3.5-flash" } },
        },
      });
      await setPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: projectRepo,
        policy: {
          mode: "fixed",
          fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" },
        },
      });
      await setPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: optedOutRepo,
        policy: { mode: "pi-default" },
      });

      const project = await dispatchAndCapture(ctx, { prompt: "project", cwd: projectRepo });
      assert.deepEqual(project.dispatched.modelPolicy, {
        scope: "project",
        mode: "fixed",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "high",
        overridden: false,
      });
      assert.equal(flagValue(project.spawnArgs, "--provider"), "openai");
      assert.equal(flagValue(project.spawnArgs, "--model"), "gpt-5.4");
      assert.equal(flagValue(project.spawnArgs, "--thinking"), "high");

      const inherited = await dispatchAndCapture(ctx, { prompt: "global", cwd: inheritingRepo });
      assert.deepEqual(inherited.dispatched.modelPolicy, {
        scope: "global",
        mode: "tiered",
        tier: "standard",
        provider: "google",
        model: "gemini-3.5-flash",
        overridden: false,
      });
      assert.equal(flagValue(inherited.spawnArgs, "--provider"), "google");
      assert.equal(flagValue(inherited.spawnArgs, "--model"), "gemini-3.5-flash");
      assert.equal(inherited.spawnArgs.includes("--thinking"), false);

      const optedOut = await dispatchAndCapture(ctx, { prompt: "opt out", cwd: optedOutRepo });
      assertNoModelFlags(optedOut.spawnArgs);
      assert.deepEqual(optedOut.dispatched.modelPolicy, {
        scope: "project",
        mode: "pi-default",
        overridden: false,
      });
    });

    it("merges a thinking-only override over fixed and tiered slots", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "fixed",
          fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" },
        },
      });

      const fixed = await dispatchAndCapture(ctx, {
        prompt: "thinking override",
        cwd: ctx.tempDir,
        thinking: "low",
      });
      assert.equal(flagValue(fixed.spawnArgs, "--provider"), "openai");
      assert.equal(flagValue(fixed.spawnArgs, "--model"), "gpt-5.4");
      assert.equal(flagValue(fixed.spawnArgs, "--thinking"), "low");
      assert.deepEqual(fixed.dispatched.modelPolicy, {
        scope: "global",
        mode: "fixed",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "low",
        overridden: true,
      });

      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: {
            heavy: { provider: "google", model: "gemini-3.1-pro-preview", thinking: "medium" },
          },
        },
      });
      const tiered = await dispatchAndCapture(ctx, {
        prompt: "tiered thinking override",
        cwd: ctx.tempDir,
        tier: "heavy",
        thinking: "max",
      });
      assert.equal(flagValue(tiered.spawnArgs, "--provider"), "google");
      assert.equal(flagValue(tiered.spawnArgs, "--model"), "gemini-3.1-pro-preview");
      assert.equal(flagValue(tiered.spawnArgs, "--thinking"), "max");
      assert.deepEqual(tiered.dispatched.modelPolicy, {
        scope: "global",
        mode: "tiered",
        tier: "heavy",
        provider: "google",
        model: "gemini-3.1-pro-preview",
        thinking: "max",
        overridden: true,
      });
    });

    it("clears the inherited provider when model alone is overridden and preserves policy thinking", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "fixed",
          fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" },
        },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "model override",
        cwd: ctx.tempDir,
        model: "gemini-3.5-flash",
      });

      assert.equal(spawnArgs.includes("--provider"), false);
      assert.equal(flagValue(spawnArgs, "--model"), "gemini-3.5-flash");
      assert.equal(flagValue(spawnArgs, "--thinking"), "high");
      assert.deepEqual(dispatched.modelPolicy, {
        scope: "global",
        mode: "fixed",
        model: "gemini-3.5-flash",
        thinking: "high",
        overridden: true,
      });
      assert.deepEqual((await getStatusPolicy(ctx, dispatched.taskId)).modelPolicy, dispatched.modelPolicy);
    });

    it("applies provider and model overrides together while keeping the policy thinking", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: { standard: { provider: "google", model: "gemini-3.5-flash", thinking: "low" } },
        },
      });

      const { dispatched, spawnArgs } = await dispatchAndCapture(ctx, {
        prompt: "both override",
        cwd: ctx.tempDir,
        provider: "opencode-go",
        model: "glm-5.3",
      });

      assert.equal(flagValue(spawnArgs, "--provider"), "opencode-go");
      assert.equal(flagValue(spawnArgs, "--model"), "glm-5.3");
      assert.equal(flagValue(spawnArgs, "--thinking"), "low");
      assert.deepEqual(dispatched.modelPolicy, {
        scope: "global",
        mode: "tiered",
        tier: "standard",
        provider: "opencode-go",
        model: "glm-5.3",
        thinking: "low",
        overridden: true,
      });
    });

    it("usePiDefault suppresses every policy flag under fixed and tiered modes", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });

      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "fixed",
          fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" },
        },
      });
      const fixed = await dispatchAndCapture(ctx, {
        prompt: "bypass fixed",
        cwd: ctx.tempDir,
        usePiDefault: true,
      });
      assertNoModelFlags(fixed.spawnArgs);
      assert.deepEqual(fixed.dispatched.modelPolicy, {
        scope: "global",
        mode: "fixed",
        overridden: true,
      });

      await setPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: { light: { provider: "google", model: "gemini-3.5-flash", thinking: "low" } },
        },
      });
      const tiered = await dispatchAndCapture(ctx, {
        prompt: "bypass tiered",
        cwd: ctx.tempDir,
        tier: "light",
        usePiDefault: true,
        // usePiDefault must win over ad-hoc overrides too.
        provider: "opencode-go",
        model: "glm-5.3",
        thinking: "max",
      });
      assertNoModelFlags(tiered.spawnArgs);
      assert.deepEqual(tiered.dispatched.modelPolicy, {
        scope: "global",
        mode: "tiered",
        overridden: true,
      });
      assert.deepEqual((await getStatusPolicy(ctx, tiered.dispatched.taskId)).modelPolicy, {
        scope: "global",
        mode: "tiered",
        overridden: true,
      });
    });

    it("fails before creating a worktree or spawning pi when the policy file is corrupt", async () => {
      const ctx = await startMcpHarness({ useDistBundle: entry.useDistBundle });
      const repo = initGitRepo(ctx.tempDir, "corrupt-repo");
      fs.mkdirSync(ctx.pluginDataDir, { recursive: true });
      const policyFile = path.join(ctx.pluginDataDir, "model-policy.json");
      fs.writeFileSync(policyFile, '{ "version": 1, "global": ');

      const res = await ctx.client.callTool({
        name: "pi_dispatch",
        arguments: { prompt: "must fail fast", cwd: repo, worktree: true },
      });
      assert.equal(res.isError, true);
      assert.match(toolErrorText(res), /not valid JSON/i);
      assert.ok(toolErrorText(res).includes(policyFile));
      assert.equal(fs.existsSync(ctx.argvLog), false, "pi must not be spawned");
      const worktreesDir = path.join(ctx.stateDir, "worktrees");
      assert.equal(
        fs.existsSync(worktreesDir) && fs.readdirSync(worktreesDir).length > 0,
        false,
        "no orphan worktree may be created",
      );
      const branches = runGit(repo, ["branch", "--list", "agy-orchestrates-pi/*"]);
      assert.equal(branches, "");
    });
  });
}

describe("resolveModelPolicyForDispatch", () => {
  const cleanupEnv: Array<() => void> = [];

  afterEach(() => {
    while (cleanupEnv.length > 0) cleanupEnv.pop()?.();
  });

  function policyEnv(mode: "missing" | "global-fixed" | "global-tiered" | "project-fixed" | "project-default") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-unit-policy-"));
    cleanupEnv.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const policyFile = path.join(dir, "model-policy.json");
    const cwd = path.join(dir, "workspace");
    fs.mkdirSync(cwd, { recursive: true });

    if (mode !== "missing") {
      const fixed = { mode: "fixed", fixed: { provider: "openai", model: "gpt-5.4", thinking: "high" } };
      const tiered = {
        mode: "tiered",
        tiers: {
          light: { thinking: "low" },
          standard: { provider: "google", model: "gemini-3.5-flash" },
        },
      };
      const document =
        mode === "global-fixed"
          ? { version: 1, global: fixed }
          : mode === "global-tiered"
            ? { version: 1, global: tiered }
            : mode === "project-fixed"
              ? { version: 1, global: tiered, projects: { [cwd]: fixed } }
              : { version: 1, global: fixed, projects: { [cwd]: { mode: "pi-default" } } };
      fs.writeFileSync(policyFile, JSON.stringify(document));
    }

    return { cwd, env: { AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE: policyFile } };
  }

  it("returns the pi-default baseline without spawn flags", async () => {
    const { cwd, env } = policyEnv("missing");
    const resolved = await resolveModelPolicyForDispatch({ cwd, env });
    assert.deepEqual(resolved, {
      policy: { scope: "default", mode: "pi-default", overridden: false },
      spawn: {},
    });
  });

  it("uses fixed slots and normalizes whitespace-only ad-hoc overrides away", async () => {
    const { cwd, env } = policyEnv("global-fixed");
    const resolved = await resolveModelPolicyForDispatch({
      cwd,
      env,
      provider: "   ",
      model: "",
    });
    assert.deepEqual(resolved, {
      policy: {
        scope: "global",
        mode: "fixed",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "high",
        overridden: false,
      },
      spawn: { provider: "openai", model: "gpt-5.4", thinking: "high" },
    });
  });

  it("drops inherited provider when only model is overridden", async () => {
    const { cwd, env } = policyEnv("global-fixed");
    const resolved = await resolveModelPolicyForDispatch({
      cwd,
      env,
      model: "  gemini-3.5-flash  ",
    });
    assert.deepEqual(resolved.policy, {
      scope: "global",
      mode: "fixed",
      model: "gemini-3.5-flash",
      thinking: "high",
      overridden: true,
    });
    assert.deepEqual(resolved.spawn, { model: "gemini-3.5-flash", thinking: "high" });
  });

  it("resolves project overrides and explicit project pi-default opt-outs", async () => {
    const projectFixed = policyEnv("project-fixed");
    const fixed = await resolveModelPolicyForDispatch({ cwd: projectFixed.cwd, env: projectFixed.env });
    assert.equal(fixed.policy.scope, "project");
    assert.equal(fixed.policy.mode, "fixed");
    assert.equal(fixed.spawn.provider, "openai");

    const projectDefault = policyEnv("project-default");
    const optedOut = await resolveModelPolicyForDispatch({
      cwd: projectDefault.cwd,
      env: projectDefault.env,
    });
    assert.deepEqual(optedOut, {
      policy: { scope: "project", mode: "pi-default", overridden: false },
      spawn: {},
    });
  });

  it("selects tiers and defaults to standard when tier is omitted", async () => {
    const { cwd, env } = policyEnv("global-tiered");
    const light = await resolveModelPolicyForDispatch({ cwd, env, tier: "light" });
    assert.deepEqual(light.policy, {
      scope: "global",
      mode: "tiered",
      tier: "light",
      thinking: "low",
      overridden: false,
    });
    assert.deepEqual(light.spawn, { thinking: "low" });

    const standard = await resolveModelPolicyForDispatch({ cwd, env });
    assert.deepEqual(standard.policy, {
      scope: "global",
      mode: "tiered",
      tier: "standard",
      provider: "google",
      model: "gemini-3.5-flash",
      overridden: false,
    });
    assert.deepEqual(standard.spawn, { provider: "google", model: "gemini-3.5-flash" });
  });

  it("usePiDefault suppresses all spawn flags but still reports the effective policy", async () => {
    const { cwd, env } = policyEnv("project-fixed");
    const resolved = await resolveModelPolicyForDispatch({
      cwd,
      env,
      tier: "light",
      provider: "opencode-go",
      model: "glm-5.3",
      thinking: "max",
      usePiDefault: true,
    });
    assert.deepEqual(resolved, {
      policy: { scope: "project", mode: "fixed", overridden: true },
      spawn: {},
    });
  });
});

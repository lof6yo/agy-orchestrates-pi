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
  pluginDataDir: string;
  policyFile: string;
  stateDir: string;
  fakePiPath: string;
  client: Client;
  transport: StdioClientTransport;
}

interface TestHarnessOptions {
  useDistBundle?: boolean;
  /** Override `PI_BIN` (e.g. a nonexistent path to simulate a missing binary). */
  piBin?: string;
  /** Extra environment variables for the MCP server process. */
  env?: Record<string, string | undefined>;
}

interface PolicySlot {
  provider?: string;
  model?: string;
  thinking?: string;
}

type PolicyConfig =
  | { mode: "tiered"; tiers: { light?: PolicySlot; standard?: PolicySlot; heavy?: PolicySlot } }
  | { mode: "fixed"; fixed: PolicySlot }
  | { mode: "pi-default" };

interface DiscoveredModel {
  provider: string;
  model: string;
  context?: string;
  maxOut?: string;
  thinking?: boolean;
  images?: boolean;
  raw?: string;
}

interface PolicyResponse {
  action?: string;
  scope?: string;
  storagePath: string;
  projectKey: string;
  effectiveScope: "project" | "global" | "default";
  effective: PolicyConfig;
  global: PolicyConfig | null;
  project: PolicyConfig | null;
  availableModels?: {
    available: boolean;
    models: DiscoveredModel[];
    raw?: string;
    error?: string;
  };
}

interface PolicyDocument {
  version?: number;
  global?: PolicyConfig;
  projects?: Record<string, PolicyConfig>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

const LIST_MODELS_OUTPUT =
  [
    "provider     model                    context  max-out  thinking  images",
    "google       gemini-3.5-flash         1.0M     65.5K    yes       yes",
    "google       gemini-3.1-pro-preview   1.0M     65.5K    yes       no",
  ].join("\n") + "\n";

function listModelsScript(): string {
  return `
    const args = process.argv.slice(2);
    if (args.includes("--list-models")) {
      process.stdout.write(${JSON.stringify(LIST_MODELS_OUTPUT)});
      process.exit(0);
    }
  `;
}

function failingListModelsScript(): string {
  return `
    const args = process.argv.slice(2);
    if (args.includes("--list-models")) {
      process.stderr.write("fake pi: model discovery exploded\\n");
      process.exit(7);
    }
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

async function startMcpHarness(
  fakePiScript: string,
  options: TestHarnessOptions = {},
): Promise<TestContext> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-policy-test-"));
  const pluginDataDir = path.join(tempDir, "plugin-data");
  const stateDir = path.join(tempDir, "state");
  const fakePiPath = createFakePi(tempDir, fakePiScript);
  const policyFile = path.join(pluginDataDir, "model-policy.json");

  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  // Keep the host environment from leaking a policy path into the isolated test.
  delete env.AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE;
  env.PLUGIN_DATA = pluginDataDir;
  env.AGY_ORCHESTRATES_PI_STATE_DIR = stateDir;
  env.PI_BIN = options.piBin ?? fakePiPath;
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

  const client = new Client({ name: "agy-orchestrates-pi-policy-test-client", version: "1.0.0" });
  await client.connect(transport);

  cleanups.push(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return { tempDir, pluginDataDir, policyFile, stateDir, fakePiPath, client, transport };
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
  runGit(repoDir, ["config", "user.name", "Policy Test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test repo\n");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "init"]);
  return repoDir;
}

function readPolicyDocument(policyFile: string): PolicyDocument {
  return JSON.parse(fs.readFileSync(policyFile, "utf8")) as PolicyDocument;
}

async function callPolicy(
  ctx: TestContext,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  return ctx.client.callTool({ name: "pi_model_policy", arguments: args });
}

async function getPolicy(
  ctx: TestContext,
  args: Record<string, unknown> = {},
): Promise<PolicyResponse> {
  const res = await callPolicy(ctx, { action: "get", ...args });
  assert.notEqual(res.isError, true, `pi_model_policy get failed: ${toolErrorText(res)}`);
  return parseToolJson<PolicyResponse>(res);
}

const SERVER_ENTRIES: Array<{ label: string; useDistBundle: boolean }> = [
  { label: "TypeScript source", useDistBundle: false },
  { label: "bundled dist", useDistBundle: true },
];

for (const entry of SERVER_ENTRIES) {
  describe(`pi_model_policy MCP tool (${entry.label})`, () => {
    it("reports the pi-default baseline for a new installation without writing a file", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const nonGitDir = path.join(ctx.tempDir, "workspace");
      fs.mkdirSync(nonGitDir, { recursive: true });

      const state = await getPolicy(ctx, { cwd: nonGitDir });

      assert.equal(state.effectiveScope, "default");
      assert.deepEqual(state.effective, { mode: "pi-default" });
      assert.equal(state.global, null);
      assert.equal(state.project, null);
      assert.equal(state.projectKey, path.resolve(nonGitDir));
      assert.equal(state.storagePath, path.join(ctx.pluginDataDir, "model-policy.json"));
      assert.equal(fs.existsSync(ctx.policyFile), false, "get must not create a policy file");
    });

    it("persists a global tiered policy with partial slots and inherits it across projects", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const repoA = initGitRepo(ctx.tempDir, "repo-a");
      const repoB = initGitRepo(ctx.tempDir, "repo-b");

      const setRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: {
            light: { thinking: "low" },
            standard: { model: "  gemini-3.5-flash  ", provider: "" },
            heavy: {
              provider: " google ",
              model: " gemini-3.1-pro-preview ",
              thinking: "high",
            },
          },
        },
      });
      assert.notEqual(setRes.isError, true, toolErrorText(setRes));
      const setState = parseToolJson<PolicyResponse>(setRes);
      assert.equal(setState.action, "set");
      assert.equal(setState.scope, "global");
      assert.equal(setState.effectiveScope, "global");
      assert.deepEqual(setState.effective, {
        mode: "tiered",
        tiers: {
          light: { thinking: "low" },
          standard: { model: "gemini-3.5-flash" },
          heavy: {
            provider: "google",
            model: "gemini-3.1-pro-preview",
            thinking: "high",
          },
        },
      });

      const document = readPolicyDocument(ctx.policyFile);
      assert.equal(document.version, 1);
      assert.deepEqual(document.global, setState.effective);
      assert.equal(document.projects, undefined);
      assert.deepEqual(
        fs.readdirSync(ctx.pluginDataDir),
        ["model-policy.json"],
        "atomic writes must not leave temporary files behind",
      );

      for (const cwd of [repoA, path.join(repoA, "packages", "app"), repoB]) {
        if (cwd !== repoA && cwd !== repoB) fs.mkdirSync(cwd, { recursive: true });
        const state = await getPolicy(ctx, { cwd });
        assert.equal(state.effectiveScope, "global");
        assert.equal(state.project, null);
        assert.deepEqual(state.effective, setState.effective);
      }

      // Global set replaces the previous policy rather than merging into it.
      const fixedRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "fixed", fixed: { thinking: "max" } },
      });
      assert.notEqual(fixedRes.isError, true, toolErrorText(fixedRes));
      const fixedState = parseToolJson<PolicyResponse>(fixedRes);
      assert.deepEqual(fixedState.effective, { mode: "fixed", fixed: { thinking: "max" } });
      assert.deepEqual(readPolicyDocument(ctx.policyFile).global, {
        mode: "fixed",
        fixed: { thinking: "max" },
      });
    });

    it("resolves one canonical project key for repo root, nested subdirectories, and worktrees", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const repo = initGitRepo(ctx.tempDir, "monorepo");
      const nested = path.join(repo, "packages", "app", "src");
      fs.mkdirSync(nested, { recursive: true });
      const worktreePath = path.join(ctx.tempDir, "monorepo-worktree");
      runGit(repo, ["worktree", "add", "-b", "policy-wt", worktreePath]);
      const nonGitDir = path.join(ctx.tempDir, "standalone");
      fs.mkdirSync(nonGitDir, { recursive: true });

      const canonicalRoot = path.resolve(repo);
      const setRes = await callPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: nested,
        policy: { mode: "fixed", fixed: { provider: "opencode-go", model: "glm-5.3" } },
      });
      assert.notEqual(setRes.isError, true, toolErrorText(setRes));
      const setState = parseToolJson<PolicyResponse>(setRes);
      assert.equal(setState.projectKey, canonicalRoot);
      assert.equal(setState.effectiveScope, "project");

      for (const cwd of [repo, nested, worktreePath]) {
        const state = await getPolicy(ctx, { cwd });
        assert.equal(state.projectKey, canonicalRoot, `unexpected project key for ${cwd}`);
        assert.equal(state.effectiveScope, "project");
        assert.deepEqual(state.project, {
          mode: "fixed",
          fixed: { provider: "opencode-go", model: "glm-5.3" },
        });
      }

      const document = readPolicyDocument(ctx.policyFile);
      assert.deepEqual(Object.keys(document.projects ?? {}), [canonicalRoot]);
      assert.equal(document.global, undefined);

      const nonGitRes = await callPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: nonGitDir,
        policy: { mode: "fixed", fixed: { thinking: "low" } },
      });
      assert.notEqual(nonGitRes.isError, true, toolErrorText(nonGitRes));
      const nonGitState = parseToolJson<PolicyResponse>(nonGitRes);
      assert.equal(nonGitState.projectKey, path.resolve(nonGitDir));
      assert.equal(nonGitState.effectiveScope, "project");

      // Clearing the standalone project leaves the monorepo (and its worktree) untouched.
      const clearRes = await callPolicy(ctx, {
        action: "clear",
        scope: "project",
        cwd: nonGitDir,
      });
      assert.notEqual(clearRes.isError, true, toolErrorText(clearRes));
      const cleared = parseToolJson<PolicyResponse>(clearRes);
      assert.equal(cleared.effectiveScope, "default");
      assert.deepEqual(cleared.effective, { mode: "pi-default" });
      const afterClear = await getPolicy(ctx, { cwd: worktreePath });
      assert.equal(afterClear.effectiveScope, "project");
      assert.deepEqual(afterClear.project, {
        mode: "fixed",
        fixed: { provider: "opencode-go", model: "glm-5.3" },
      });
    });

    it("distinguishes an explicit project pi-default override from clearing back to the global policy", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const optedOutRepo = initGitRepo(ctx.tempDir, "opted-out");
      const inheritingRepo = initGitRepo(ctx.tempDir, "inheriting");

      const globalRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: {
          mode: "tiered",
          tiers: { standard: { provider: "google", model: "gemini-3.5-flash" } },
        },
      });
      assert.notEqual(globalRes.isError, true, toolErrorText(globalRes));

      const projectDefaultRes = await callPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: optedOutRepo,
        policy: { mode: "pi-default" },
      });
      assert.notEqual(projectDefaultRes.isError, true, toolErrorText(projectDefaultRes));
      const projectDefaultState = parseToolJson<PolicyResponse>(projectDefaultRes);
      assert.equal(projectDefaultState.effectiveScope, "project");
      assert.deepEqual(projectDefaultState.effective, { mode: "pi-default" });
      assert.deepEqual(projectDefaultState.project, { mode: "pi-default" });

      let document = readPolicyDocument(ctx.policyFile);
      assert.deepEqual(document.projects, {
        [path.resolve(optedOutRepo)]: { mode: "pi-default" },
      });

      // Nested subdirectories and worktrees inherit the explicit opt-out.
      const nested = path.join(optedOutRepo, "packages", "app");
      fs.mkdirSync(nested, { recursive: true });
      const optedOutNested = await getPolicy(ctx, { cwd: nested });
      assert.equal(optedOutNested.effectiveScope, "project");
      assert.deepEqual(optedOutNested.effective, { mode: "pi-default" });

      const inheriting = await getPolicy(ctx, { cwd: inheritingRepo });
      assert.equal(inheriting.effectiveScope, "global");
      assert.deepEqual(inheriting.effective, {
        mode: "tiered",
        tiers: { standard: { provider: "google", model: "gemini-3.5-flash" } },
      });

      // Clearing the project override restores global inheritance.
      const clearProjectRes = await callPolicy(ctx, {
        action: "clear",
        scope: "project",
        cwd: optedOutRepo,
      });
      assert.notEqual(clearProjectRes.isError, true, toolErrorText(clearProjectRes));
      const afterProjectClear = parseToolJson<PolicyResponse>(clearProjectRes);
      assert.equal(afterProjectClear.action, "clear");
      assert.equal(afterProjectClear.effectiveScope, "global");
      assert.deepEqual(afterProjectClear.effective, {
        mode: "tiered",
        tiers: { standard: { provider: "google", model: "gemini-3.5-flash" } },
      });
      assert.equal(afterProjectClear.project, null);
      document = readPolicyDocument(ctx.policyFile);
      assert.equal(document.projects, undefined);
      assert.ok(document.global, "global policy must survive clearing a project override");

      // Explicit pi-default also overrides a fixed global policy.
      const fixedRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "fixed", fixed: { provider: "opencode-go", model: "gpt-6-luna" } },
      });
      assert.notEqual(fixedRes.isError, true, toolErrorText(fixedRes));
      const optOutAgain = await callPolicy(ctx, {
        action: "set",
        scope: "project",
        cwd: optedOutRepo,
        policy: { mode: "pi-default" },
      });
      assert.notEqual(optOutAgain.isError, true, toolErrorText(optOutAgain));
      assert.deepEqual(parseToolJson<PolicyResponse>(optOutAgain).effective, { mode: "pi-default" });
      const inheritsFixed = await getPolicy(ctx, { cwd: inheritingRepo });
      assert.deepEqual(inheritsFixed.effective, {
        mode: "fixed",
        fixed: { provider: "opencode-go", model: "gpt-6-luna" },
      });

      // Clearing global reverts un-overridden projects to the pi-default baseline.
      const clearGlobalRes = await callPolicy(ctx, { action: "clear", scope: "global" });
      assert.notEqual(clearGlobalRes.isError, true, toolErrorText(clearGlobalRes));
      const afterGlobalClear = parseToolJson<PolicyResponse>(clearGlobalRes);
      assert.equal(afterGlobalClear.effectiveScope, "default");
      assert.deepEqual(afterGlobalClear.effective, { mode: "pi-default" });
      assert.equal(afterGlobalClear.global, null);

      const stillOptedOut = await getPolicy(ctx, { cwd: optedOutRepo });
      assert.equal(stillOptedOut.effectiveScope, "project");
      assert.deepEqual(stillOptedOut.effective, { mode: "pi-default" });
      const nowDefault = await getPolicy(ctx, { cwd: inheritingRepo });
      assert.equal(nowDefault.effectiveScope, "default");
      assert.deepEqual(nowDefault.effective, { mode: "pi-default" });
    });

    it("defaults set and clear to the project scope", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const repo = initGitRepo(ctx.tempDir, "default-scope");

      const setRes = await callPolicy(ctx, {
        action: "set",
        cwd: repo,
        policy: { mode: "fixed", fixed: { model: "gemini-3.5-flash" } },
      });
      assert.notEqual(setRes.isError, true, toolErrorText(setRes));
      const setState = parseToolJson<PolicyResponse>(setRes);
      assert.equal(setState.scope, "project");
      assert.equal(setState.effectiveScope, "project");
      assert.deepEqual(readPolicyDocument(ctx.policyFile).global, undefined);

      const clearRes = await callPolicy(ctx, { action: "clear", cwd: repo });
      assert.notEqual(clearRes.isError, true, toolErrorText(clearRes));
      const clearState = parseToolJson<PolicyResponse>(clearRes);
      assert.equal(clearState.scope, "project");
      assert.equal(clearState.effectiveScope, "default");
      assert.deepEqual(clearState.effective, { mode: "pi-default" });
    });

    it("honors AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE over PLUGIN_DATA", async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-policy-env-"));
      cleanups.push(async () => fs.rmSync(tempDir, { recursive: true, force: true }));
      const explicitPolicyFile = path.join(tempDir, "custom", "nested", "policy.json");
      const ctx = await startMcpHarness(listModelsScript(), {
        useDistBundle: entry.useDistBundle,
        env: { AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE: explicitPolicyFile },
      });

      const state = await getPolicy(ctx, { cwd: ctx.tempDir });
      assert.equal(state.storagePath, path.resolve(explicitPolicyFile));

      const setRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "fixed", fixed: { thinking: "medium" } },
      });
      assert.notEqual(setRes.isError, true, toolErrorText(setRes));
      assert.equal(fs.existsSync(ctx.policyFile), false, "PLUGIN_DATA path must not be used");
      assert.deepEqual(readPolicyDocument(explicitPolicyFile).global, {
        mode: "fixed",
        fixed: { thinking: "medium" },
      });
    });

    it("discovers available models on demand and omits them otherwise", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });

      const withoutDiscovery = await getPolicy(ctx, { cwd: ctx.tempDir });
      assert.equal(withoutDiscovery.availableModels, undefined);

      const state = await getPolicy(ctx, {
        cwd: ctx.tempDir,
        includeAvailableModels: true,
      });
      assert.ok(state.availableModels);
      assert.equal(state.availableModels.available, true);
      assert.equal(state.availableModels.models.length, 2);
      assert.deepEqual(
        state.availableModels.models.map((model) => ({
          provider: model.provider,
          model: model.model,
          context: model.context,
          maxOut: model.maxOut,
          thinking: model.thinking,
          images: model.images,
        })),
        [
          {
            provider: "google",
            model: "gemini-3.5-flash",
            context: "1.0M",
            maxOut: "65.5K",
            thinking: true,
            images: true,
          },
          {
            provider: "google",
            model: "gemini-3.1-pro-preview",
            context: "1.0M",
            maxOut: "65.5K",
            thinking: true,
            images: false,
          },
        ],
      );
      assert.match(state.availableModels.raw ?? "", /gemini-3\.5-flash/);
      // Discovery must not disturb the policy state.
      assert.equal(state.effectiveScope, "default");
    });

    it("degrades gracefully when model discovery fails or pi is missing", async () => {
      const failing = await startMcpHarness(failingListModelsScript(), {
        useDistBundle: entry.useDistBundle,
      });
      const failedState = await getPolicy(failing, {
        cwd: failing.tempDir,
        includeAvailableModels: true,
      });
      assert.ok(failedState.availableModels);
      assert.equal(failedState.availableModels.available, false);
      assert.deepEqual(failedState.availableModels.models, []);
      assert.match(failedState.availableModels.error ?? "", /exit|failed|code/i);

      const missing = await startMcpHarness(listModelsScript(), {
        useDistBundle: entry.useDistBundle,
        piBin: path.join(failing.tempDir, "definitely-missing-pi"),
      });
      const missingState = await getPolicy(missing, {
        cwd: missing.tempDir,
        includeAvailableModels: true,
      });
      assert.ok(missingState.availableModels);
      assert.equal(missingState.availableModels.available, false);
      assert.deepEqual(missingState.availableModels.models, []);
      assert.ok((missingState.availableModels.error ?? "").length > 0);
    });

    it("surfaces a clear error for a corrupt policy file and never overwrites it silently", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      fs.mkdirSync(ctx.pluginDataDir, { recursive: true });
      const corrupt = '{ "version": 1, "global": ';
      fs.writeFileSync(ctx.policyFile, corrupt);

      const getRes = await callPolicy(ctx, { action: "get", cwd: ctx.tempDir });
      assert.equal(getRes.isError, true);
      assert.match(toolErrorText(getRes), /not valid JSON/i);
      assert.ok(toolErrorText(getRes).includes(ctx.policyFile));

      const setRes = await callPolicy(ctx, {
        action: "set",
        scope: "global",
        policy: { mode: "pi-default" },
      });
      assert.equal(setRes.isError, true);
      assert.match(toolErrorText(setRes), /not valid JSON/i);
      assert.equal(fs.readFileSync(ctx.policyFile, "utf8"), corrupt);
    });

    it("rejects invalid mutations with actionable errors", async () => {
      const ctx = await startMcpHarness(listModelsScript(), { useDistBundle: entry.useDistBundle });
      const repo = initGitRepo(ctx.tempDir, "validation");

      const missingPolicy = await callPolicy(ctx, { action: "set", cwd: repo });
      assert.equal(missingPolicy.isError, true);
      assert.match(toolErrorText(missingPolicy), /policy/i);

      const missingCwd = await callPolicy(ctx, {
        action: "get",
        cwd: path.join(ctx.tempDir, "does-not-exist"),
      });
      assert.equal(missingCwd.isError, true);
      assert.match(toolErrorText(missingCwd), /does not exist|not a directory/i);

      const fileCwd = path.join(repo, "README.md");
      const notADirectory = await callPolicy(ctx, { action: "get", cwd: fileCwd });
      assert.equal(notADirectory.isError, true);
      assert.match(toolErrorText(notADirectory), /does not exist|not a directory/i);

      // A failed mutation must not leave a policy file behind.
      assert.equal(fs.existsSync(ctx.policyFile), false);
    });
  });
}

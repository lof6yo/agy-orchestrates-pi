import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const GUARDRAIL_ENV_KEYS = ["AGY_ORCHESTRATES_PI_GUARDRAIL", "PLUGIN_DATA"] as const;

/** Build a spawn env with guardrail inputs cleared, then apply explicit overrides. */
function guardrailEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GUARDRAIL_ENV_KEYS) delete env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runPreToolGuardrail(
  payload: unknown,
  env?: Readonly<Record<string, string | undefined>>,
): { decision: string; reason?: string } {
  const bundlePath = path.join(REPO_ROOT, "dist", "pre-tool-guardrail.js");
  assert.ok(fs.existsSync(bundlePath), `Expected bundle at ${bundlePath}`);
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [bundlePath], {
    input,
    encoding: "utf8",
    env: guardrailEnv(env),
  });
  assert.equal(res.status, 0, `guardrail exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
}

describe("PreToolUse direct-edit guardrail", () => {
  it("defaults to ask for source/test edits and allows docs, artifacts, .gemini, non-edit tools, and malformed stdin", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-guardrail-"));
    try {
      const artifactDir = path.join(tmp, "artifacts");

      const sourceEdit = runPreToolGuardrail({
        toolCall: {
          id: "toolu_1",
          name: "edit_file",
          args: { Path: path.join(tmp, "src", "index.ts") },
        },
        cwd: tmp,
        artifactDirectoryPath: artifactDir,
      });
      assert.equal(sourceEdit.decision, "ask");
      assert.match(sourceEdit.reason ?? "", /pi_dispatch/);
      assert.match(sourceEdit.reason ?? "", /AGY_ORCHESTRATES_PI_GUARDRAIL/);
      assert.match(sourceEdit.reason ?? "", /guardrail\.json/);

      const sourceWrite = runPreToolGuardrail({
        toolCall: {
          id: "toolu_2",
          name: "write_file",
          args: { Path: path.join(tmp, "tests", "app.test.ts") },
        },
        cwd: tmp,
        artifactDirectoryPath: artifactDir,
      });
      assert.equal(sourceWrite.decision, "ask");

      const docEdit = runPreToolGuardrail({
        toolCall: {
          id: "toolu_3",
          name: "edit_file",
          args: { Path: path.join(tmp, "README.md") },
        },
        cwd: tmp,
        artifactDirectoryPath: artifactDir,
      });
      assert.equal(docEdit.decision, "allow");

      const artifactWrite = runPreToolGuardrail({
        toolCall: {
          id: "toolu_4",
          name: "write_file",
          args: { Path: path.join(artifactDir, "plan.ts") },
        },
        cwd: tmp,
        artifactDirectoryPath: artifactDir,
      });
      assert.equal(artifactWrite.decision, "allow");

      const geminiConfigWrite = runPreToolGuardrail({
        toolCall: {
          id: "toolu_5",
          name: "write_file",
          args: { Path: path.join(tmp, ".gemini", "settings.json") },
        },
        cwd: tmp,
      });
      assert.equal(geminiConfigWrite.decision, "allow");

      const nonEditTool = runPreToolGuardrail({
        toolCall: {
          id: "toolu_6",
          name: "run_command",
          args: { CommandLine: "npm test" },
        },
        cwd: tmp,
      });
      assert.equal(nonEditTool.decision, "allow");

      const malformed = runPreToolGuardrail("{not json");
      assert.equal(malformed.decision, "allow");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors AGY_ORCHESTRATES_PI_GUARDRAIL=deny|allow|off and ignores unknown values", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-guardrail-env-"));
    try {
      const payload = {
        toolCall: {
          id: "toolu_env",
          name: "edit_file",
          args: { Path: path.join(tmp, "src", "index.ts") },
        },
        cwd: tmp,
      };

      const denied = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "deny",
      });
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason ?? "", /pi_dispatch/);
      assert.match(denied.reason ?? "", /AGY_ORCHESTRATES_PI_GUARDRAIL/);

      const deniedLoose = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "  DeNy  ",
      });
      assert.equal(deniedLoose.decision, "deny");

      const allowed = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "allow",
      });
      assert.equal(allowed.decision, "allow");

      const off = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "off",
      });
      assert.equal(off.decision, "allow");

      const unknown = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "sometimes",
      });
      assert.equal(unknown.decision, "ask");

      const empty = runPreToolGuardrail(payload, {
        AGY_ORCHESTRATES_PI_GUARDRAIL: "   ",
      });
      assert.equal(empty.decision, "ask");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads <PLUGIN_DATA>/guardrail.json with the env var taking precedence", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-guardrail-file-"));
    try {
      const configPath = path.join(tmp, "guardrail.json");
      const payload = {
        toolCall: {
          id: "toolu_file",
          name: "write_file",
          args: { Path: path.join(tmp, "src", "index.ts") },
        },
        cwd: tmp,
      };
      const writeMode = (mode: string): void => {
        fs.writeFileSync(configPath, JSON.stringify({ mode }), "utf8");
      };

      writeMode("deny");
      const fileDeny = runPreToolGuardrail(payload, { PLUGIN_DATA: tmp });
      assert.equal(fileDeny.decision, "deny");
      assert.match(fileDeny.reason ?? "", /pi_dispatch/);

      writeMode("allow");
      assert.equal(runPreToolGuardrail(payload, { PLUGIN_DATA: tmp }).decision, "allow");

      writeMode("off");
      assert.equal(runPreToolGuardrail(payload, { PLUGIN_DATA: tmp }).decision, "allow");

      writeMode("deny");
      assert.equal(
        runPreToolGuardrail(payload, {
          PLUGIN_DATA: tmp,
          AGY_ORCHESTRATES_PI_GUARDRAIL: "allow",
        }).decision,
        "allow",
      );

      writeMode("allow");
      assert.equal(
        runPreToolGuardrail(payload, {
          PLUGIN_DATA: tmp,
          AGY_ORCHESTRATES_PI_GUARDRAIL: "deny",
        }).decision,
        "deny",
      );

      writeMode("nonsense");
      assert.equal(runPreToolGuardrail(payload, { PLUGIN_DATA: tmp }).decision, "ask");

      fs.writeFileSync(configPath, "{not json", "utf8");
      assert.equal(runPreToolGuardrail(payload, { PLUGIN_DATA: tmp }).decision, "ask");

      fs.rmSync(configPath, { force: true });
      assert.equal(runPreToolGuardrail(payload, { PLUGIN_DATA: tmp }).decision, "ask");
      assert.equal(
        runPreToolGuardrail(payload, { PLUGIN_DATA: path.join(tmp, "absent") }).decision,
        "ask",
      );
      assert.equal(runPreToolGuardrail(payload).decision, "ask");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Antigravity plugin bundle and strict validation", () => {
  it("passes agy plugin validate --strict --json with zero errors and zero warnings", () => {
    const res = spawnSync("agy", ["plugin", "validate", "--strict", "--json", REPO_ROOT], {
      encoding: "utf8",
    });
    assert.equal(
      res.status,
      0,
      `agy plugin validate failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
    const report = JSON.parse(res.stdout) as {
      components?: {
        skills?: number;
        rules?: number;
        hooks?: number;
        mcpServers?: number;
      };
      findings?: Array<{ severity?: string; message?: string }>;
    };
    const errorsOrWarnings = (report.findings ?? []).filter(
      (f) => f.severity === "error" || f.severity === "warning",
    );
    assert.deepEqual(errorsOrWarnings, []);
    assert.ok(
      (report.components?.skills ?? 0) >= 2,
      "expected at least 2 skills (pi-orchestrator and pi-models)",
    );
    assert.ok((report.components?.rules ?? 0) >= 1, "expected at least 1 rule");
    assert.ok((report.components?.hooks ?? 0) >= 2, "expected at least 2 hook groups");
    assert.equal(report.components?.mcpServers, 1, "expected 1 mcpServer");
  });

  it("bundles self-contained ESM artifacts runnable without node_modules", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orchestrates-pi-isolated-bundle-"));
    try {
      const distDir = path.join(REPO_ROOT, "dist");
      for (const file of [
        "mcp-server.js",
        "waiter.js",
        "stop-hook.js",
        "pre-tool-guardrail.js",
      ]) {
        const src = path.join(distDir, file);
        assert.ok(fs.existsSync(src), `missing bundle ${file}`);
        fs.copyFileSync(src, path.join(tmp, file));
      }

      const stopRes = spawnSync(process.execPath, [path.join(tmp, "stop-hook.js")], {
        input: JSON.stringify({ terminationReason: "USER_CANCELED", fullyIdle: true }),
        encoding: "utf8",
      });
      assert.equal(stopRes.status, 0, stopRes.stderr);
      assert.deepEqual(JSON.parse(stopRes.stdout.trim()), {});

      const guardPayload = JSON.stringify({
        toolCall: { name: "edit_file", args: { Path: "src/foo.ts" } },
      });
      const guardRes = spawnSync(
        process.execPath,
        [path.join(tmp, "pre-tool-guardrail.js")],
        { input: guardPayload, encoding: "utf8", env: guardrailEnv() },
      );
      assert.equal(guardRes.status, 0, guardRes.stderr);
      assert.equal(JSON.parse(guardRes.stdout.trim()).decision, "ask");

      const guardDenyRes = spawnSync(
        process.execPath,
        [path.join(tmp, "pre-tool-guardrail.js")],
        {
          input: guardPayload,
          encoding: "utf8",
          env: guardrailEnv({ AGY_ORCHESTRATES_PI_GUARDRAIL: "deny" }),
        },
      );
      assert.equal(guardDenyRes.status, 0, guardDenyRes.stderr);
      assert.equal(JSON.parse(guardDenyRes.stdout.trim()).decision, "deny");

      const stateDir = path.join(tmp, "state");
      const waiterRes = spawnSync(
        process.execPath,
        [path.join(tmp, "waiter.js"), "--state-dir", stateDir, "--cwd", tmp],
        { encoding: "utf8" },
      );
      assert.equal(waiterRes.status, 0, waiterRes.stderr);
      assert.equal(JSON.parse(waiterRes.stdout.trim()).status, "empty");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wires plugin.json, mcp_config.json, hooks.json, rules/AGENTS.md, both skills, README.md, and ADR-0002", () => {
    const pluginJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(pluginJson.name, "agy-orchestrates-pi");
    assert.equal(typeof pluginJson.version, "string");

    const mcpConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "mcp_config.json"), "utf8"),
    ) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(mcpConfig.mcpServers["agy-orchestrates-pi"], {
      command: "node",
      args: ["${PLUGIN_ROOT}/dist/mcp-server.js"],
    });

    const hooksConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"),
    ) as Record<
      string,
      {
        enabled?: boolean;
        Stop?: Array<{ command: string }>;
        PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
      }
    >;

    const hookEntries = Object.values(hooksConfig);
    const stopGroup = hookEntries.find((entry) => Array.isArray(entry.Stop));
    assert.ok(stopGroup, "hooks.json must define a Stop hook");
    assert.notEqual(stopGroup.enabled, false, "Stop hook must be enabled by default");
    assert.ok(
      stopGroup.Stop?.some((h) => h.command.includes("dist/stop-hook.js")),
      "Stop hook must run dist/stop-hook.js",
    );

    const guardrailGroup = hookEntries.find((entry) => Array.isArray(entry.PreToolUse));
    assert.ok(guardrailGroup, "hooks.json must define a PreToolUse guardrail");
    assert.notEqual(
      guardrailGroup.enabled,
      false,
      "PreToolUse direct-edit guardrail must be enabled by default",
    );
    assert.ok(
      guardrailGroup.PreToolUse?.some(
        (g) =>
          g.matcher.includes("edit_file") &&
          g.matcher.includes("write_file") &&
          g.hooks.some((h) => h.command.includes("dist/pre-tool-guardrail.js")),
      ),
      "PreToolUse guardrail must match edit_file|write_file and invoke dist/pre-tool-guardrail.js",
    );

    const rulesPath = path.join(REPO_ROOT, "rules", "AGENTS.md");
    const rules = fs.readFileSync(rulesPath, "utf8");
    assert.ok(Buffer.byteLength(rules, "utf8") < 24_000, "rules/AGENTS.md must stay under 24KB");
    for (const term of ["Orchestrator", "Pi Worker", "Delegation Task", "Wakeup", "Worktree"]) {
      assert.ok(rules.includes(term), `rules/AGENTS.md should use GLOSSARY term: ${term}`);
    }
    for (const token of [
      "pi_dispatch",
      "waitCommand",
      "WaitMsBeforeAsync",
      "pi_status",
      "worktree: true",
      "Model Policy",
      "pi_model_policy",
      "tier",
      "usePiDefault",
    ]) {
      assert.ok(rules.includes(token), `rules/AGENTS.md should mention ${token}`);
    }

    const skillPath = path.join(REPO_ROOT, "skills", "pi-orchestrator", "SKILL.md");
    const skill = fs.readFileSync(skillPath, "utf8");
    assert.ok(Buffer.byteLength(skill, "utf8") < 24_000, "SKILL.md must stay under 24KB");
    assert.match(skill, /^---\n[\s\S]*name:\s*pi-orchestrator[\s\S]*description:/m);
    for (const token of [
      "pi_dispatch",
      "pi_send",
      "pi_respond",
      "pi_cleanup",
      "needs_input",
      "steer",
      "follow_up",
      "pi_model_policy",
      "Model Policy",
      "usePiDefault",
      "light",
    ]) {
      assert.ok(skill.includes(token), `SKILL.md should document ${token}`);
    }

    const modelsSkillPath = path.join(REPO_ROOT, "skills", "pi-models", "SKILL.md");
    assert.ok(fs.existsSync(modelsSkillPath), "skills/pi-models/SKILL.md must exist");
    const modelsSkill = fs.readFileSync(modelsSkillPath, "utf8");
    assert.ok(
      Buffer.byteLength(modelsSkill, "utf8") < 24_000,
      "skills/pi-models/SKILL.md must stay under 24KB",
    );
    assert.match(
      modelsSkill,
      /^---\n[\s\S]*name:\s*pi-models[\s\S]*description:/m,
      "skills/pi-models/SKILL.md must declare name: pi-models and a description",
    );
    for (const token of ["pi_model_policy", "tiered", "fixed", "pi-default", "Model Policy"]) {
      assert.ok(modelsSkill.includes(token), `skills/pi-models/SKILL.md should document ${token}`);
    }

    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    for (const token of [
      "agy plugin install",
      "PI_BIN",
      "AGY_ORCHESTRATES_PI_STATE_DIR",
      "Troubleshooting",
      "hooks.json",
      "pi_model_policy",
      "/pi-models",
      "AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE",
      "ADR-0002",
    ]) {
      assert.ok(readme.includes(token), `README.md should document ${token}`);
    }

    const adrPath = path.join(
      REPO_ROOT,
      "docs",
      "adr",
      "0002-model-policy-storage-and-mcp-tool.md",
    );
    assert.ok(
      fs.existsSync(adrPath),
      "docs/adr/0002-model-policy-storage-and-mcp-tool.md must exist",
    );
    const adr = fs.readFileSync(adrPath, "utf8");
    for (const token of ["pi_model_policy", "Model Policy"]) {
      assert.ok(adr.includes(token), `ADR-0002 should mention ${token}`);
    }
  });
});

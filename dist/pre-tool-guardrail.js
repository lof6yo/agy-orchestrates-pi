// src/entrypoints/pre-tool-guardrail.ts
import fs from "node:fs";
import path2 from "node:path";
import { pathToFileURL } from "node:url";

// src/core/paths.ts
import path from "node:path";
function isSameOrSubpath(candidatePath, rootPath) {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// src/entrypoints/hook-utils.ts
async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// src/entrypoints/pre-tool-guardrail.ts
var GUARDED_TOOLS = /* @__PURE__ */ new Set(["edit_file", "write_file"]);
var ALLOWED_DOC_EXTENSIONS = /* @__PURE__ */ new Set([".md", ".mdx", ".txt"]);
var GUARDRAIL_MODE_ENV = "AGY_ORCHESTRATES_PI_GUARDRAIL";
var GUARDRAIL_CONFIG_FILENAME = "guardrail.json";
var DEFAULT_GUARDRAIL_MODE = "ask";
function extractTargetPath(args) {
  if (!args) return null;
  for (const key of ["Path", "path", "file_path", "TargetFile"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}
function isAllowedDirectEditPath(targetPath, input) {
  const resolved = input.cwd ? path2.resolve(input.cwd, targetPath) : path2.resolve(targetPath);
  if (typeof input.artifactDirectoryPath === "string" && input.artifactDirectoryPath.trim().length > 0 && isSameOrSubpath(resolved, input.artifactDirectoryPath)) {
    return true;
  }
  const segments = resolved.split(path2.sep);
  if (segments.includes(".gemini")) {
    return true;
  }
  const ext = path2.extname(resolved).toLowerCase();
  return ALLOWED_DOC_EXTENSIONS.has(ext);
}
function normalizeGuardrailMode(value) {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase()) {
    case "ask":
      return "ask";
    case "deny":
      return "deny";
    case "allow":
    case "off":
      return "allow";
    default:
      return null;
  }
}
function readGuardrailConfigMode(env) {
  const dataDir = env.PLUGIN_DATA;
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    return null;
  }
  try {
    const raw = fs.readFileSync(
      path2.join(dataDir.trim(), GUARDRAIL_CONFIG_FILENAME),
      "utf8"
    );
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return normalizeGuardrailMode(parsed.mode);
  } catch {
    return null;
  }
}
function resolveGuardrailMode(options) {
  const env = options?.env ?? process.env;
  return normalizeGuardrailMode(env[GUARDRAIL_MODE_ENV]) ?? readGuardrailConfigMode(env) ?? DEFAULT_GUARDRAIL_MODE;
}
function modeSwitchHint() {
  return `Set ${GUARDRAIL_MODE_ENV}=ask|deny|allow|off or write {"mode":"ask"|"deny"|"allow"|"off"} to $PLUGIN_DATA/${GUARDRAIL_CONFIG_FILENAME} to change this.`;
}
function evaluatePreToolGuardrail(input, options) {
  const toolName = input.toolCall?.name;
  if (!toolName || !GUARDED_TOOLS.has(toolName)) {
    return { decision: "allow" };
  }
  const targetPath = extractTargetPath(input.toolCall?.args);
  if (!targetPath || isAllowedDirectEditPath(targetPath, input)) {
    return { decision: "allow" };
  }
  const mode = resolveGuardrailMode(options);
  if (mode === "allow") {
    return { decision: "allow" };
  }
  if (mode === "deny") {
    return {
      decision: "deny",
      reason: `Direct ${toolName} on "${targetPath}" is blocked by the agy-orchestrates-pi PreToolUse guardrail. Delegate coding and test lifting to a Pi Worker via pi_dispatch instead. ${modeSwitchHint()}`
    };
  }
  return {
    decision: "ask",
    reason: `Direct ${toolName} on "${targetPath}" needs Orchestrator confirmation: delegate the coding or test lifting to a Pi Worker via pi_dispatch, or confirm that a direct surgical edit is intended. ${modeSwitchHint()}`
  };
}
function emit(output) {
  process.stdout.write(`${JSON.stringify(output)}
`);
}
async function main() {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    emit({ decision: "allow" });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    emit({ decision: "allow" });
    return;
  }
  emit(evaluatePreToolGuardrail(parsed));
}
function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path2.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}
if (isDirectExecution()) {
  main().catch(() => {
    emit({ decision: "allow" });
  });
}
export {
  evaluatePreToolGuardrail
};

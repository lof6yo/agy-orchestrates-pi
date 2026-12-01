// src/entrypoints/pre-tool-guardrail.ts
import path2 from "node:path";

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
function evaluatePreToolGuardrail(input) {
  const toolName = input.toolCall?.name;
  if (!toolName || !GUARDED_TOOLS.has(toolName)) {
    return { decision: "allow" };
  }
  const targetPath = extractTargetPath(input.toolCall?.args);
  if (!targetPath || isAllowedDirectEditPath(targetPath, input)) {
    return { decision: "allow" };
  }
  return {
    decision: "deny",
    reason: `Direct ${toolName} on "${targetPath}" is blocked by the opt-in agy-orchestrates-pi PreToolUse guardrail. Delegate coding changes to a Pi Worker via pi_dispatch instead (or disable this guardrail in hooks.json).`
  };
}
async function main() {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    process.stdout.write(`${JSON.stringify({ decision: "allow" })}
`);
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.stdout.write(`${JSON.stringify({ decision: "allow" })}
`);
    return;
  }
  const result = evaluatePreToolGuardrail(parsed);
  process.stdout.write(`${JSON.stringify(result)}
`);
}
main().catch(() => {
  process.stdout.write(`${JSON.stringify({ decision: "allow" })}
`);
});
export {
  evaluatePreToolGuardrail
};

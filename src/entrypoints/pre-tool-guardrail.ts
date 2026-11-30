import path from "node:path";

export interface PreToolUseInput {
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  cwd?: string;
  artifactDirectoryPath?: string;
}

export interface PreToolUseOutput {
  decision: "allow" | "deny";
  reason?: string;
}

const GUARDED_TOOLS = new Set(["edit_file", "write_file"]);
const ALLOWED_DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);

function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function extractTargetPath(args?: Record<string, unknown>): string | null {
  if (!args) return null;
  for (const key of ["Path", "path", "file_path", "TargetFile"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function isAllowedDirectEditPath(targetPath: string, input: PreToolUseInput): boolean {
  const resolved = input.cwd
    ? path.resolve(input.cwd, targetPath)
    : path.resolve(targetPath);

  if (
    typeof input.artifactDirectoryPath === "string" &&
    input.artifactDirectoryPath.trim().length > 0 &&
    isSameOrSubpath(resolved, input.artifactDirectoryPath)
  ) {
    return true;
  }

  const segments = resolved.split(path.sep);
  if (segments.includes(".gemini")) {
    return true;
  }

  const ext = path.extname(resolved).toLowerCase();
  return ALLOWED_DOC_EXTENSIONS.has(ext);
}

/** Evaluate a PreToolUse hook payload for the opt-in direct-edit guardrail. */
export function evaluatePreToolGuardrail(input: PreToolUseInput): PreToolUseOutput {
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
    reason: `Direct ${toolName} on "${targetPath}" is blocked by the opt-in pi-bridge PreToolUse guardrail. Delegate coding changes to a Pi Worker via pi_dispatch instead (or disable this guardrail in hooks.json).`,
  };
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
    return;
  }

  let parsed: PreToolUseInput;
  try {
    parsed = JSON.parse(raw) as PreToolUseInput;
  } catch {
    process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
    return;
  }

  const result = evaluatePreToolGuardrail(parsed);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(() => {
  // Fail open so hook errors never lock out edits
  process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
});

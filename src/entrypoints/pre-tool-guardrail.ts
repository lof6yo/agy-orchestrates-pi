import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isSameOrSubpath } from "../core/paths.ts";
import { readStdinUtf8 } from "./hook-utils.ts";

export interface PreToolUseInput {
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  cwd?: string;
  artifactDirectoryPath?: string;
}

export type GuardrailMode = "allow" | "deny" | "ask";

export interface PreToolUseOutput {
  decision: GuardrailMode;
  reason?: string;
}

export interface PreToolUseGuardrailOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

const GUARDED_TOOLS = new Set(["edit_file", "write_file"]);
const ALLOWED_DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
const GUARDRAIL_MODE_ENV = "AGY_ORCHESTRATES_PI_GUARDRAIL";
const GUARDRAIL_CONFIG_FILENAME = "guardrail.json";
const DEFAULT_GUARDRAIL_MODE: GuardrailMode = "ask";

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

/** Normalize a configured mode string; unknown values yield `null` so callers can fall through. */
function normalizeGuardrailMode(value: unknown): GuardrailMode | null {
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

/** Read `<PLUGIN_DATA>/guardrail.json`; missing, malformed, or unknown modes are ignored. */
function readGuardrailConfigMode(
  env: Readonly<Record<string, string | undefined>>,
): GuardrailMode | null {
  const dataDir = env.PLUGIN_DATA;
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    return null;
  }

  try {
    const raw = fs.readFileSync(
      path.join(dataDir.trim(), GUARDRAIL_CONFIG_FILENAME),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return normalizeGuardrailMode((parsed as { mode?: unknown }).mode);
  } catch {
    return null;
  }
}

/**
 * Resolve the guardrail mode: env var first, then `<PLUGIN_DATA>/guardrail.json`,
 * then the `"ask"` default.
 */
function resolveGuardrailMode(options?: PreToolUseGuardrailOptions): GuardrailMode {
  const env = options?.env ?? process.env;
  return (
    normalizeGuardrailMode(env[GUARDRAIL_MODE_ENV]) ??
    readGuardrailConfigMode(env) ??
    DEFAULT_GUARDRAIL_MODE
  );
}

function modeSwitchHint(): string {
  return `Set ${GUARDRAIL_MODE_ENV}=ask|deny|allow|off or write {"mode":"ask"|"deny"|"allow"|"off"} to $PLUGIN_DATA/${GUARDRAIL_CONFIG_FILENAME} to change this.`;
}

/** Evaluate a PreToolUse hook payload for the direct-edit guardrail. */
export function evaluatePreToolGuardrail(
  input: PreToolUseInput,
  options?: PreToolUseGuardrailOptions,
): PreToolUseOutput {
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
      reason: `Direct ${toolName} on "${targetPath}" is blocked by the agy-orchestrates-pi PreToolUse guardrail. Delegate coding and test lifting to a Pi Worker via pi_dispatch instead. ${modeSwitchHint()}`,
    };
  }

  return {
    decision: "ask",
    reason: `Direct ${toolName} on "${targetPath}" needs Orchestrator confirmation: delegate the coding or test lifting to a Pi Worker via pi_dispatch, or confirm that a direct surgical edit is intended. ${modeSwitchHint()}`,
  };
}

function emit(output: PreToolUseOutput): void {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function main(): Promise<void> {
  const raw = (await readStdinUtf8()).trim();
  if (!raw) {
    emit({ decision: "allow" });
    return;
  }

  let parsed: PreToolUseInput;
  try {
    parsed = JSON.parse(raw) as PreToolUseInput;
  } catch {
    emit({ decision: "allow" });
    return;
  }

  emit(evaluatePreToolGuardrail(parsed));
}

/** True only when this module is the process entrypoint (bundle or direct `.ts` run). */
function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch(() => {
    // Fail open so hook errors never lock out edits
    emit({ decision: "allow" });
  });
}

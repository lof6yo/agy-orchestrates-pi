import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePiBinary } from "../rpc/pi-rpc-client.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../rpc/rpc-types.ts";

/** Environment variable that overrides the persisted Model Policy file path. */
export const MODEL_POLICY_FILE_ENV = "AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE";
export const MODEL_POLICY_FILENAME = "model-policy.json";

const DEFAULT_DISCOVERY_TIMEOUT_MS = 2_500;
const MAX_DISCOVERY_OUTPUT_BYTES = 4 * 1024 * 1024;

export type ModelPolicyMode = "tiered" | "fixed" | "pi-default";
export type ModelPolicyScope = "project" | "global";
export type EffectiveModelPolicyScope = "project" | "global" | "default";

export const MODEL_TIERS = ["light", "standard", "heavy"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/** A partially specified provider/model/thinking assignment for a Pi Worker. */
export interface ModelSlot {
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
}

/**
 * A persisted Model Policy: `tiered` workload slots, a `fixed` slot applied to every
 * Pi Worker, or `pi-default` (spawn without provider/model/thinking overrides).
 */
export type ModelPolicyConfig =
  | { mode: "tiered"; tiers: { light?: ModelSlot; standard?: ModelSlot; heavy?: ModelSlot } }
  | { mode: "fixed"; fixed: ModelSlot }
  | { mode: "pi-default" };

export interface ModelPolicyDocument {
  version: 1;
  global?: ModelPolicyConfig;
  projects?: Record<string, ModelPolicyConfig>;
}

/** One entry parsed from `pi --list-models`. */
export interface PiModelInfo {
  provider: string;
  model: string;
  context?: string;
  maxOut?: string;
  thinking?: boolean;
  images?: boolean;
  raw: string;
}

export interface ModelDiscoveryResult {
  available: boolean;
  models: PiModelInfo[];
  raw?: string;
  error?: string;
}

export interface ModelPolicyState {
  storagePath: string;
  projectKey: string;
  effectiveScope: EffectiveModelPolicyScope;
  effective: ModelPolicyConfig;
  global: ModelPolicyConfig | null;
  project: ModelPolicyConfig | null;
  availableModels?: ModelDiscoveryResult;
}

export interface ModelPolicyStateParams {
  cwd?: string;
  includeAvailableModels?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface SetModelPolicyParams {
  scope: ModelPolicyScope;
  cwd?: string;
  policy: unknown;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ClearModelPolicyParams {
  scope: ModelPolicyScope;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface DiscoverPiModelsOptions {
  piBin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Effective Model Policy plus any ad-hoc overrides resolved for one Pi Worker spawn. */
export interface ResolvedModelPolicy {
  scope: EffectiveModelPolicyScope;
  mode: ModelPolicyMode;
  tier?: ModelTier;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  overridden: boolean;
}

export interface ResolveModelPolicyForDispatchParams {
  cwd?: string;
  tier?: ModelTier;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  usePiDefault?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolveModelPolicyForDispatchResult {
  policy: ResolvedModelPolicy;
  /** Flags to pass to `pi --mode rpc`; empty for `pi-default` and `usePiDefault`. */
  spawn: ModelSlot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultModelPolicyPath(): string {
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity-cli",
    "plugin_data",
    "agy-orchestrates-pi",
    MODEL_POLICY_FILENAME,
  );
}

/**
 * Resolve the persisted Model Policy path.
 * Precedence: `AGY_ORCHESTRATES_PI_MODEL_POLICY_FILE` -> `<PLUGIN_DATA>/model-policy.json`
 * -> `~/.gemini/antigravity-cli/plugin_data/agy-orchestrates-pi/model-policy.json`.
 */
export function resolveModelPolicyPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicitFile = env[MODEL_POLICY_FILE_ENV]?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  const pluginDataDir = env.PLUGIN_DATA?.trim();
  if (pluginDataDir) {
    return path.join(path.resolve(pluginDataDir), MODEL_POLICY_FILENAME);
  }

  return defaultModelPolicyPath();
}

function runGit(cwd: string, args: readonly string[]): string | null {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  const value = (result.stdout ?? "").trim();
  return value.length > 0 ? value : null;
}

/**
 * Resolve the canonical Model Policy project key for `cwd`.
 *
 * Inside a git repository this is the main repository root (via
 * `git rev-parse --git-common-dir`, so nested subdirectories and git Worktrees
 * share one key). Outside git, it is the resolved working directory.
 */
export function resolveProjectKey(cwd?: string): string {
  const requested = cwd?.trim();
  const resolvedCwd = path.resolve(requested && requested.length > 0 ? requested : process.cwd());

  const commonDir = runGit(resolvedCwd, ["rev-parse", "--git-common-dir"]);
  if (commonDir) {
    const absoluteCommonDir = path.isAbsolute(commonDir)
      ? path.resolve(commonDir)
      : path.resolve(resolvedCwd, commonDir);
    if (path.basename(absoluteCommonDir) === ".git") {
      return path.dirname(absoluteCommonDir);
    }
    const topLevel = runGit(resolvedCwd, ["rev-parse", "--show-toplevel"]);
    if (topLevel) {
      return path.resolve(resolvedCwd, topLevel);
    }
  }

  return resolvedCwd;
}

function parseThinkingLevel(value: string, context: string): ThinkingLevel {
  if ((THINKING_LEVELS as readonly string[]).includes(value)) {
    return value as ThinkingLevel;
  }
  throw new Error(
    `Invalid thinking level "${value}" at ${context}; expected one of: ${THINKING_LEVELS.join(", ")}`,
  );
}

/** Normalize a Model Slot: trim strings, drop empty fields, and validate thinking. */
export function normalizeModelSlot(input: unknown, context = "slot"): ModelSlot {
  if (!isRecord(input)) {
    throw new Error(`Invalid Model Policy ${context}: expected an object`);
  }

  const slot: ModelSlot = {};
  for (const field of ["provider", "model"] as const) {
    const value = input[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      throw new Error(`Invalid Model Policy ${context}: "${field}" must be a string`);
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      slot[field] = trimmed;
    }
  }

  const thinking = input.thinking;
  if (thinking !== undefined && thinking !== null) {
    if (typeof thinking !== "string") {
      throw new Error(`Invalid Model Policy ${context}: "thinking" must be a string`);
    }
    const trimmed = thinking.trim();
    if (trimmed.length > 0) {
      slot.thinking = parseThinkingLevel(trimmed, context);
    }
  }

  return slot;
}

/** Normalize and validate a persisted Model Policy configuration. */
export function normalizeModelPolicyConfig(input: unknown): ModelPolicyConfig {
  if (!isRecord(input)) {
    throw new Error("Model Policy must be an object with a supported \"mode\"");
  }

  const mode = input.mode;
  switch (mode) {
    case "tiered": {
      const tiers: { light?: ModelSlot; standard?: ModelSlot; heavy?: ModelSlot } = {};
      const rawTiers = input.tiers;
      if (rawTiers !== undefined && rawTiers !== null) {
        if (!isRecord(rawTiers)) {
          throw new Error("Invalid tiered Model Policy: \"tiers\" must be an object");
        }
        for (const tier of MODEL_TIERS) {
          const rawSlot = rawTiers[tier];
          if (rawSlot === undefined || rawSlot === null) continue;
          tiers[tier] = normalizeModelSlot(rawSlot, `tiers.${tier}`);
        }
      }
      return { mode: "tiered", tiers };
    }
    case "fixed": {
      const rawFixed = input.fixed;
      if (rawFixed === undefined || rawFixed === null) {
        return { mode: "fixed", fixed: {} };
      }
      return { mode: "fixed", fixed: normalizeModelSlot(rawFixed, "fixed") };
    }
    case "pi-default":
      return { mode: "pi-default" };
    default:
      throw new Error(
        `Unsupported Model Policy mode: ${String(mode)}; expected "tiered", "fixed", or "pi-default"`,
      );
  }
}

function normalizeModelPolicyDocument(input: unknown, storagePath: string): ModelPolicyDocument {
  if (!isRecord(input)) {
    throw new Error(`Model Policy file at ${storagePath} must contain a JSON object`);
  }
  if (input.version !== undefined && input.version !== 1) {
    throw new Error(
      `Unsupported Model Policy version ${String(input.version)} in ${storagePath}; expected 1`,
    );
  }

  const document: ModelPolicyDocument = { version: 1 };

  if (input.global !== undefined && input.global !== null) {
    try {
      document.global = normalizeModelPolicyConfig(input.global);
    } catch (error) {
      throw new Error(`Invalid global Model Policy in ${storagePath}: ${errorMessage(error)}`);
    }
  }

  if (input.projects !== undefined && input.projects !== null) {
    if (!isRecord(input.projects)) {
      throw new Error(`Invalid projects map in Model Policy file at ${storagePath}`);
    }
    const projects: Record<string, ModelPolicyConfig> = {};
    for (const [rawKey, value] of Object.entries(input.projects)) {
      const projectKey = rawKey.trim();
      if (projectKey.length === 0) continue;
      try {
        projects[projectKey] = normalizeModelPolicyConfig(value);
      } catch (error) {
        throw new Error(
          `Invalid Model Policy for project ${projectKey} in ${storagePath}: ${errorMessage(error)}`,
        );
      }
    }
    if (Object.keys(projects).length > 0) {
      document.projects = projects;
    }
  }

  return document;
}

export interface ReadModelPolicyDocumentResult {
  document: ModelPolicyDocument;
  storagePath: string;
  exists: boolean;
}

/** Read and normalize the persisted Model Policy document; a missing file is an empty document. */
export function readModelPolicyDocument(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadModelPolicyDocumentResult {
  const storagePath = resolveModelPolicyPath(env);

  let raw: string;
  try {
    raw = fs.readFileSync(storagePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { document: { version: 1 }, storagePath, exists: false };
    }
    throw new Error(`Unable to read Model Policy file at ${storagePath}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Model Policy file at ${storagePath} is not valid JSON: ${errorMessage(error)}`,
    );
  }

  return { document: normalizeModelPolicyDocument(parsed, storagePath), storagePath, exists: true };
}

/** Atomically write the Model Policy document via a sibling temp file and `rename`. */
export function writeModelPolicyDocument(
  storagePath: string,
  document: ModelPolicyDocument,
): void {
  const directory = path.dirname(storagePath);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new Error(
      `Unable to create Model Policy directory ${directory}: ${errorMessage(error)}`,
    );
  }

  const tempPath = path.join(
    directory,
    `.${path.basename(storagePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, storagePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of the temporary file
    }
    throw new Error(`Unable to write Model Policy file at ${storagePath}: ${errorMessage(error)}`);
  }
}

function normalizeOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolve the Model Policy slot that applies to one `pi_dispatch` call.
 *
 * Precedence: project policy > global policy > `pi-default` baseline. Ad-hoc
 * `provider`/`model`/`thinking` overrides are merged over the active slot;
 * `usePiDefault` bypasses the policy entirely for a one-shot Pi-default spawn.
 */
export async function resolveModelPolicyForDispatch(
  params: ResolveModelPolicyForDispatchParams = {},
): Promise<ResolveModelPolicyForDispatchResult> {
  const state = await getModelPolicyState({ cwd: params.cwd, env: params.env });

  if (params.usePiDefault === true) {
    return {
      policy: {
        scope: state.effectiveScope,
        mode: state.effective.mode,
        overridden: true,
      },
      spawn: {},
    };
  }

  let baseSlot: ModelSlot = {};
  let resolvedTier: ModelTier | undefined;
  if (state.effective.mode === "tiered") {
    resolvedTier = params.tier ?? "standard";
    baseSlot = state.effective.tiers[resolvedTier] ?? {};
  } else if (state.effective.mode === "fixed") {
    baseSlot = state.effective.fixed;
  }

  const overrideProvider = normalizeOverride(params.provider);
  const overrideModel = normalizeOverride(params.model);
  const overrideThinking = params.thinking;
  const overridden =
    overrideProvider !== undefined ||
    overrideModel !== undefined ||
    overrideThinking !== undefined;

  let provider: string | undefined;
  let model: string | undefined;
  if (overrideModel !== undefined && overrideProvider === undefined) {
    // An ad-hoc model alone must not silently inherit an incompatible provider.
    provider = undefined;
    model = overrideModel;
  } else {
    provider = overrideProvider ?? baseSlot.provider;
    model = overrideModel ?? baseSlot.model;
  }
  const thinking = overrideThinking ?? baseSlot.thinking;

  return {
    policy: {
      scope: state.effectiveScope,
      mode: state.effective.mode,
      ...(resolvedTier !== undefined ? { tier: resolvedTier } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      overridden,
    },
    spawn: {
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    },
  };
}

/** Return the resolved effective Model Policy state plus stored global/project entries. */
export async function getModelPolicyState(
  params: ModelPolicyStateParams = {},
): Promise<ModelPolicyState> {
  const { document, storagePath } = readModelPolicyDocument(params.env);
  const projectKey = resolveProjectKey(params.cwd);

  const globalPolicy = document.global ?? null;
  const projectPolicy = document.projects?.[projectKey] ?? null;
  const effectiveScope: EffectiveModelPolicyScope = projectPolicy
    ? "project"
    : globalPolicy
      ? "global"
      : "default";
  const effective: ModelPolicyConfig = projectPolicy ?? globalPolicy ?? { mode: "pi-default" };

  const state: ModelPolicyState = {
    storagePath,
    projectKey,
    effectiveScope,
    effective,
    global: globalPolicy,
    project: projectPolicy,
  };

  if (params.includeAvailableModels) {
    state.availableModels = await discoverPiModels();
  }

  return state;
}

/**
 * Persist a Model Policy for `project` or `global` scope.
 *
 * An explicit project `{ mode: "pi-default" }` is stored as an override so it can
 * shadow a `tiered` or `fixed` global policy.
 */
export async function setModelPolicy(params: SetModelPolicyParams): Promise<ModelPolicyState> {
  const { document, storagePath } = readModelPolicyDocument(params.env);
  const policy = normalizeModelPolicyConfig(params.policy);

  if (params.scope === "project") {
    const projectKey = resolveProjectKey(params.cwd);
    document.projects = { ...(document.projects ?? {}), [projectKey]: policy };
  } else if (params.scope === "global") {
    document.global = policy;
  } else {
    throw new Error(`Unsupported Model Policy scope: ${String(params.scope)}`);
  }

  writeModelPolicyDocument(storagePath, document);
  return getModelPolicyState({ cwd: params.cwd, env: params.env });
}

/**
 * Remove a project override (restoring global inheritance) or the global policy
 * (reverting un-overridden projects to the `pi-default` baseline).
 */
export async function clearModelPolicy(params: ClearModelPolicyParams): Promise<ModelPolicyState> {
  const { document, storagePath, exists } = readModelPolicyDocument(params.env);
  let changed = false;

  if (params.scope === "project") {
    const projectKey = resolveProjectKey(params.cwd);
    if (document.projects && Object.hasOwn(document.projects, projectKey)) {
      delete document.projects[projectKey];
      changed = true;
      if (Object.keys(document.projects).length === 0) {
        delete document.projects;
      }
    }
  } else if (params.scope === "global") {
    if (document.global !== undefined) {
      delete document.global;
      changed = true;
    }
  } else {
    throw new Error(`Unsupported Model Policy scope: ${String(params.scope)}`);
  }

  if (exists && changed) {
    writeModelPolicyDocument(storagePath, document);
  }

  return getModelPolicyState({ cwd: params.cwd, env: params.env });
}

function parseYesNo(value: string | undefined): boolean | undefined {
  if (value === "yes") return true;
  if (value === "no") return false;
  return undefined;
}

/** Parse `pi --list-models` table output into structured provider/model entries. */
export function parseModelList(output: string): PiModelInfo[] {
  const models: PiModelInfo[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    const columns = line.split(/\s+/);
    const [provider, model, context, maxOut, thinking, images] = columns;
    if (!provider || !model) continue;
    // Skip the table header row.
    if (provider === "provider" && model === "model") continue;

    const entry: PiModelInfo = { provider, model, raw: line };
    if (context) entry.context = context;
    if (maxOut) entry.maxOut = maxOut;
    const thinkingValue = parseYesNo(thinking);
    if (thinkingValue !== undefined) entry.thinking = thinkingValue;
    const imagesValue = parseYesNo(images);
    if (imagesValue !== undefined) entry.images = imagesValue;
    models.push(entry);
  }
  return models;
}

function runListModelsCommand(
  bin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ["--list-models"],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_DISCOVERY_OUTPUT_BYTES,
        env,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : String(stdout ?? ""));
      },
    );
  });
}

function describeDiscoveryError(error: unknown, timeoutMs: number): string {
  const execError = error as NodeJS.ErrnoException & {
    stderr?: string | Buffer;
    killed?: boolean;
    signal?: string;
    code?: string | number | null;
  };

  if (execError?.code === "ENOENT") {
    return "pi --list-models unavailable: pi executable not found";
  }
  if (execError?.killed || execError?.signal) {
    return `pi --list-models timed out after ${timeoutMs}ms`;
  }

  const stderr = Buffer.isBuffer(execError?.stderr)
    ? execError.stderr.toString("utf8").trim()
    : typeof execError?.stderr === "string"
      ? execError.stderr.trim()
      : "";
  if (typeof execError?.code === "number") {
    return `pi --list-models exited with code ${execError.code}${stderr ? `: ${stderr}` : ""}`;
  }
  return errorMessage(error);
}

/**
 * Best-effort model discovery via `pi --list-models`.
 * Never throws: missing binaries, timeouts, and non-zero exits degrade to `available: false`.
 */
export async function discoverPiModels(
  options: DiscoverPiModelsOptions = {},
): Promise<ModelDiscoveryResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  let piBin: string;
  try {
    piBin = resolvePiBinary(options.piBin);
  } catch (error) {
    return { available: false, models: [], error: errorMessage(error) };
  }

  try {
    const raw = await runListModelsCommand(piBin, timeoutMs, options.env ?? process.env);
    return { available: true, models: parseModelList(raw), raw };
  } catch (error) {
    return { available: false, models: [], error: describeDiscoveryError(error, timeoutMs) };
  }
}

import path from "node:path";
import { StateStore, type TaskSnapshot } from "../core/state-store.ts";

export interface StopHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export type StopHookOutput =
  | Record<string, never>
  | {
      decision: "continue";
      reason: string;
    };

function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function collectWorkspaceRoots(input: StopHookInput): string[] {
  const roots = new Set<string>();
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === "string" && p.trim()) {
        roots.add(path.resolve(p.trim()));
      }
    }
  }
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    roots.add(path.resolve(input.cwd.trim()));
  }
  return Array.from(roots);
}

function formatTaskList(tasks: TaskSnapshot[]): string {
  return tasks.map((t) => (t.name ? `${t.taskId} (${t.name})` : t.taskId)).join(", ");
}

function buildContinueReason(
  store: StateStore,
  primaryCwd: string,
  activeTasks: TaskSnapshot[],
): string {
  const needsInput = activeTasks.filter((t) => t.status === "needs_input");
  const running = activeTasks.filter((t) => t.status === "running");
  const parts: string[] = [];

  if (needsInput.length > 0) {
    parts.push(
      `Pi Worker(s) awaiting input (${formatTaskList(needsInput)}): inspect with pi_status and respond with pi_respond (or cancel with pi_abort).`,
    );
  }

  if (running.length > 0) {
    const waitCommand = store.buildWaitCommand(
      primaryCwd,
      running.map((t) => t.taskId),
    );
    parts.push(
      `Active Pi Worker(s) still running (${formatTaskList(running)}) with no background waiter: run \`${waitCommand}\` via run_command (WaitMsBeforeAsync: 500) to sleep until reactive Wakeup, or inspect with pi_status.`,
    );
  }

  return parts.join(" ");
}

export function evaluateStopHook(
  input: StopHookInput,
  store: StateStore = new StateStore(),
): StopHookOutput {
  if (input.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }
  if (input.continuationActive === true) {
    return {};
  }
  if (input.fullyIdle !== true) {
    return {};
  }

  const workspaceRoots = collectWorkspaceRoots(input);
  if (workspaceRoots.length === 0) {
    return {};
  }

  const activeTasks = store.listTasks().filter((task) => {
    if (task.status !== "running" && task.status !== "needs_input") {
      return false;
    }
    const candidates = [task.cwd, task.workspaceCwd, task.repoRoot].filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    );
    return candidates.some((candidate) => {
      const resolved = path.resolve(candidate);
      return workspaceRoots.some((root) => isSameOrSubpath(resolved, root));
    });
  });

  if (activeTasks.length === 0) {
    return {};
  }

  const primaryCwd = workspaceRoots[0] ?? activeTasks[0]!.cwd;
  return {
    decision: "continue",
    reason: buildContinueReason(store, primaryCwd, activeTasks),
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
    process.stdout.write("{}\n");
    return;
  }

  let parsed: StopHookInput;
  try {
    parsed = JSON.parse(raw) as StopHookInput;
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const decision = evaluateStopHook(parsed);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

main().catch(() => {
  // Fail open so hook errors never trap the Orchestrator session
  process.stdout.write("{}\n");
});

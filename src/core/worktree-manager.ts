import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorktreeRef {
  repoRoot: string;
  worktreePath: string;
  branch: string;
}

export type WorktreeAllocation = WorktreeRef;

export interface WorktreeSummary {
  worktreePath: string;
  branch: string;
  gitStatus: string | null;
  commitsAhead: number | null;
  diffStat: string | null;
}

export interface RemoveWorktreeOptions {
  removeWorktree?: boolean;
  deleteBranch?: boolean;
  force?: boolean;
}

export interface RemoveWorktreeResult {
  worktreeRemoved: boolean;
  branchDeleted: boolean;
}

interface GitErrorLike extends Error {
  stderr?: string;
  stdout?: string;
}

function formatGitError(err: unknown): string {
  if (err && typeof err === "object") {
    const gitErr = err as GitErrorLike;
    const stderr = typeof gitErr.stderr === "string" ? gitErr.stderr.trim() : "";
    if (stderr) return stderr;
    if (typeof gitErr.message === "string" && gitErr.message.trim()) {
      return gitErr.message.trim();
    }
  }
  return String(err);
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Manages isolated git Worktrees and branches for parallel Pi Workers.
 */
export class WorktreeManager {
  readonly worktreesDir: string;

  constructor(worktreesDir: string) {
    this.worktreesDir = path.resolve(worktreesDir);
  }

  /**
   * Validate that `cwd` is inside a git repository with an existing HEAD commit,
   * then create branch `agy-orchestrates-pi/<taskId>` and Worktree `<worktreesDir>/<taskId>`.
   */
  async createWorktree(cwd: string, taskId: string): Promise<WorktreeAllocation> {
    let repoRoot: string;
    try {
      repoRoot = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
    } catch (err) {
      throw new Error(
        `Worktree isolation requires a git repository (${cwd}): ${formatGitError(err)}`,
      );
    }

    try {
      await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    } catch (err) {
      throw new Error(
        `Git repository has no commits yet; cannot create worktree (${repoRoot}): ${formatGitError(err)}`,
      );
    }

    const branch = `agy-orchestrates-pi/${taskId}`;
    const worktreePath = path.join(this.worktreesDir, taskId);
    fs.mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });

    try {
      await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
    } catch (err) {
      throw new Error(
        `Failed to create git worktree at ${worktreePath} on branch ${branch}: ${formatGitError(err)}`,
      );
    }

    return {
      repoRoot: path.resolve(repoRoot),
      worktreePath: path.resolve(worktreePath),
      branch,
    };
  }

  /**
   * Inspect live working-tree status, commits ahead of repo HEAD, and diff stat for a Worktree.
   */
  async summarizeWorktree(ref: WorktreeRef): Promise<WorktreeSummary> {
    const { repoRoot, worktreePath, branch } = ref;
    if (!fs.existsSync(worktreePath)) {
      return {
        worktreePath,
        branch,
        gitStatus: null,
        commitsAhead: null,
        diffStat: null,
      };
    }

    const gitStatus = (await runGit(worktreePath, ["status", "--short"])).trimEnd();

    let repoHead: string | null = null;
    try {
      repoHead = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim();
    } catch {
      repoHead = null;
    }

    let commitsAhead: number | null = null;
    let diffBase = "HEAD";
    if (repoHead) {
      const countRaw = (
        await runGit(worktreePath, ["rev-list", "--count", `${repoHead}..HEAD`])
      ).trim();
      const parsed = Number.parseInt(countRaw, 10);
      commitsAhead = Number.isFinite(parsed) ? parsed : 0;

      try {
        diffBase = (await runGit(worktreePath, ["merge-base", repoHead, "HEAD"])).trim();
      } catch {
        diffBase = repoHead;
      }
    }

    const diffStat = (await runGit(worktreePath, ["diff", "--stat", diffBase])).trimEnd();

    return {
      worktreePath,
      branch,
      gitStatus,
      commitsAhead,
      diffStat,
    };
  }

  /** Return true if the branch ref currently exists in `repoRoot`. */
  async branchExists(repoRoot: string, branch: string): Promise<boolean> {
    try {
      await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Remove a task's Worktree and/or delete its branch without ever auto-merging.
   */
  async cleanupWorktree(
    ref: WorktreeRef,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult> {
    const { repoRoot, worktreePath, branch } = ref;
    let worktreeRemoved = false;
    let branchDeleted = false;

    if (options.removeWorktree && fs.existsSync(worktreePath)) {
      const args = ["worktree", "remove"];
      if (options.force) {
        args.push("--force");
      }
      args.push(worktreePath);
      try {
        await runGit(repoRoot, args);
        worktreeRemoved = true;
      } catch (err) {
        throw new Error(
          `Failed to remove git worktree ${worktreePath}: ${formatGitError(err)}`,
        );
      }
    }

    if (options.deleteBranch && (await this.branchExists(repoRoot, branch))) {
      const flag = options.force ? "-D" : "-d";
      try {
        await runGit(repoRoot, ["branch", flag, branch]);
        branchDeleted = true;
      } catch (err) {
        throw new Error(
          `Failed to delete branch ${branch} (never auto-merged; pass force: true to force-delete): ${formatGitError(err)}`,
        );
      }
    }

    return { worktreeRemoved, branchDeleted };
  }
}

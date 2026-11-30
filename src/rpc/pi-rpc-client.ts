import { EventEmitter } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JsonlDecoder } from "./jsonl-decoder.ts";
import {
  isExtensionUiRequest,
  isRpcResponse,
  type RpcCommand,
  type RpcEvent,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcResponse,
  type ThinkingLevel,
} from "./rpc-types.ts";

const MAX_STDERR_BYTES = 8192;
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

export interface PiSpawnOptions {
  cwd: string;
  piBin?: string;
  name?: string;
  model?: string;
  provider?: string;
  thinking?: ThinkingLevel;
  tools?: string | string[];
  appendSystemPrompt?: string;
  ephemeral?: boolean;
  offline?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface PendingRequest {
  command: string;
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the `pi` executable path.
 * Precedence: `explicitBin` -> `PI_BIN` -> `PATH` -> `~/.local/bin/pi` -> `~/.pi/agent/bin/pi`.
 */
export function resolvePiBinary(explicitBin?: string): string {
  const override = explicitBin?.trim() || process.env.PI_BIN?.trim();
  if (override) {
    return override;
  }

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "pi");
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const home = os.homedir();
  const standardCandidates = [
    path.join(home, ".local", "bin", "pi"),
    path.join(home, ".pi", "agent", "bin", "pi"),
  ];
  for (const candidate of standardCandidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return "pi";
}

/** Build CLI arguments for spawning `pi --mode rpc`. */
export function buildPiCliArgs(options: PiSpawnOptions): string[] {
  const args = ["--mode", "rpc"];

  if (options.ephemeral) {
    args.push("--no-session");
  }
  if (options.offline) {
    args.push("--offline");
  }
  if (options.name) {
    args.push("--name", options.name);
  }
  if (options.provider) {
    args.push("--provider", options.provider);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.thinking) {
    args.push("--thinking", options.thinking);
  }
  if (options.tools !== undefined) {
    const toolsArg = Array.isArray(options.tools)
      ? options.tools.join(",")
      : options.tools;
    if (toolsArg.length > 0) {
      args.push("--tools", toolsArg);
    }
  }
  if (options.appendSystemPrompt) {
    args.push("--append-system-prompt", options.appendSystemPrompt);
  }

  return args;
}

export interface PiExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/**
 * Manages one stateful `pi --mode rpc` subprocess over strict JSONL stdio.
 */
export class PiRpcClient extends EventEmitter {
  readonly pid: number | null;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder: JsonlDecoder;
  private readonly pending = new Map<string, PendingRequest>();
  private stderrBuf = "";
  private nextRequestId = 1;
  private closed = false;
  private exited = false;
  private finalized = false;
  private exitInfo: PiExitInfo | null = null;
  private closePromise: Promise<void> | null = null;

  private constructor(child: ChildProcessWithoutNullStreams) {
    super();
    this.child = child;
    this.pid = child.pid ?? null;
    this.decoder = new JsonlDecoder((line) => {
      this.appendStderr(`[malformed jsonl] ${line}\n`);
    });

    child.stdin.on("error", () => {
      // Handled via write callbacks and child exit/error events.
    });

    let stdoutEnded = false;
    let stderrEnded = false;
    let childExited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let drainTimer: NodeJS.Timeout | null = null;

    const finalizeExit = () => {
      if (this.finalized) return;
      this.finalized = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      for (const record of this.decoder.flush()) {
        this.handleRecord(record);
      }
      this.exited = true;
      this.exitInfo = {
        code: exitCode,
        signal: exitSignal,
        stderr: this.getStderr(),
      };
      const detail = exitSignal
        ? `signal ${exitSignal}`
        : `code ${exitCode ?? "unknown"}`;
      const stderrSnippet = this.exitInfo.stderr.trim();
      const errMsg = stderrSnippet
        ? `pi exited with ${detail}: ${stderrSnippet}`
        : `pi exited with ${detail}`;
      this.failAllPending(new Error(errMsg));
      this.emit("exit", this.exitInfo);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      for (const record of this.decoder.push(chunk)) {
        this.handleRecord(record);
      }
    });

    child.stdout.once("end", () => {
      stdoutEnded = true;
      if (childExited && stderrEnded) {
        finalizeExit();
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.appendStderr(text);
      this.emit("stderr", text);
    });

    child.stderr.once("end", () => {
      stderrEnded = true;
      if (childExited && stdoutEnded) {
        finalizeExit();
      }
    });

    child.on("error", (err) => {
      const message = `Failed to spawn pi process: ${err.message}`;
      this.appendStderr(`${message}\n`);
      this.failAllPending(new Error(message));
      if (!this.finalized) {
        this.finalized = true;
        this.exited = true;
        this.exitInfo = { code: null, signal: null, stderr: this.getStderr() };
        this.emit("exit", this.exitInfo);
      }
    });

    child.on("exit", (code, signal) => {
      childExited = true;
      exitCode = code;
      exitSignal = signal;
      this.exited = true;
      if (stdoutEnded && stderrEnded) {
        finalizeExit();
      } else {
        drainTimer = setTimeout(finalizeExit, 50);
        drainTimer.unref();
      }
    });

    child.on("close", (code, signal) => {
      if (!childExited) {
        exitCode = code;
        exitSignal = signal;
        this.exited = true;
      }
      finalizeExit();
    });
  }

  /** Spawn a `pi --mode rpc` subprocess and return a ready client. */
  static spawn(options: PiSpawnOptions): PiRpcClient {
    const bin = resolvePiBinary(options.piBin);
    const args = buildPiCliArgs(options);
    const child = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
    return new PiRpcClient(child);
  }

  /** Send a correlated RPC command and await its matching response. */
  async sendCommand(
    command: RpcCommand,
    timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<RpcResponse> {
    if (this.exited || this.closed) {
      throw new Error("Cannot send RPC command: pi process is not running");
    }

    const id = command.id ?? `req-${this.nextRequestId++}`;
    const payload = { ...command, id };

    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command '${command.type}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        command: command.type,
        resolve,
        reject,
        timer,
      });

      const line = `${JSON.stringify(payload)}\n`;
      this.child.stdin.write(line, "utf8", (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(new Error(`Failed writing RPC command '${command.type}': ${err.message}`));
          }
        }
      });
    });
  }

  /** Write an extension UI response on worker stdin without awaiting an RPC command reply. */
  async sendExtensionUiResponse(response: RpcExtensionUIResponse): Promise<void> {
    if (this.exited || this.closed) {
      throw new Error("Cannot send extension UI response: pi process is not running");
    }

    const line = `${JSON.stringify(response)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(line, "utf8", (err) => {
        if (err) {
          reject(new Error(`Failed writing extension UI response: ${err.message}`));
          return;
        }
        resolve();
      });
    });
  }

  /** Return buffered stderr diagnostics. */
  getStderr(): string {
    return this.stderrBuf;
  }

  /** Return whether the underlying subprocess has already exited. */
  hasExited(): boolean {
    return this.exited;
  }

  /** Return exit diagnostics if the subprocess has exited. */
  getExitInfo(): PiExitInfo | null {
    return this.exitInfo;
  }

  /** Gracefully shut down the subprocess via stdin EOF, then SIGTERM/SIGKILL fallback. */
  async close(graceMs: number = 2_000): Promise<void> {
    if (this.finalized) {
      return;
    }
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;

    this.closePromise = new Promise<void>((resolve) => {
      let settled = false;
      let postKillTimer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        if (postKillTimer) {
          clearTimeout(postKillTimer);
        }
        resolve();
      };

      if (this.finalized) {
        finish();
        return;
      }

      this.once("exit", finish);

      const termTimer = setTimeout(() => {
        if (!this.exited) {
          this.child.kill("SIGTERM");
        }
      }, Math.min(graceMs, 500));
      termTimer.unref();

      const killTimer = setTimeout(() => {
        if (!this.exited) {
          this.child.kill("SIGKILL");
          postKillTimer = setTimeout(finish, 500);
          postKillTimer.unref();
        } else {
          finish();
        }
      }, graceMs);
      killTimer.unref();

      try {
        this.child.stdin.end();
      } catch {
        this.child.kill("SIGTERM");
      }
    });

    return this.closePromise;
  }

  private handleRecord(record: unknown): void {
    if (isRpcResponse(record)) {
      if (record.id) {
        const entry = this.pending.get(record.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(record.id);
          entry.resolve(record);
          return;
        }
      }
      this.emit("response", record);
      return;
    }

    if (isExtensionUiRequest(record)) {
      this.emit("ui_request", record as RpcExtensionUIRequest);
      return;
    }

    if (typeof record === "object" && record !== null && "type" in record) {
      this.emit("event", record as RpcEvent);
    }
  }

  private appendStderr(text: string): void {
    this.stderrBuf += text;
    if (this.stderrBuf.length > MAX_STDERR_BYTES) {
      this.stderrBuf = this.stderrBuf.slice(-MAX_STDERR_BYTES);
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

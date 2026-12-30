import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import { type BridgeConfig } from "./config.js";
import { prepareSandboxedCommand } from "./guard.js";

export interface CommandJob {
  jobId: string;
  command: string;
  args: string[];
  cwd: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  sandboxMode: "bwrap" | "allowlist";
  exitCode: number | null;
  startedAt: string;
  finishedAt?: string;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error?: string;
}

const MAX_RETAINED_FINISHED_JOBS = 50;

function appendTail(
  current: Buffer,
  chunk: Buffer,
  maxBytes: number,
): { buffer: Buffer; truncated: boolean } {
  const combined = current.length === 0 ? chunk : Buffer.concat([current, chunk]);
  if (combined.length <= maxBytes) {
    return { buffer: combined, truncated: false };
  }
  return {
    buffer: combined.subarray(combined.length - maxBytes),
    truncated: true,
  };
}

export class CommandJobManager {
  private readonly config: BridgeConfig;
  private readonly jobs = new Map<string, CommandJob>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly completionPromises = new Map<string, Promise<void>>();

  constructor(config: BridgeConfig) {
    this.config = config;
  }

  activeJobCount(): number {
    return this.processes.size;
  }

  private activeJobIds(): string[] {
    return Array.from(this.processes.keys());
  }

  private pruneJobs(): void {
    const finished = Array.from(this.jobs.entries()).filter(([, j]) => j.status !== "running");
    if (finished.length <= MAX_RETAINED_FINISHED_JOBS) return;
    const toDrop = finished.length - MAX_RETAINED_FINISHED_JOBS;
    for (let i = 0; i < toDrop; i++) {
      const id = finished[i][0];
      this.jobs.delete(id);
      this.completionPromises.delete(id);
    }
  }

  async startJob(opts: {
    command: string;
    args?: string[];
    cwd?: string;
    timeoutSeconds?: number;
    timeoutMs?: number;
    waitSeconds?: number;
    maxBytes?: number;
    forceAllowlist?: boolean;
  }): Promise<CommandJob | { status: "busy"; activeJobIds: string[] }> {
    if (this.processes.size >= this.config.maxConcurrentCommandJobs) {
      return { status: "busy", activeJobIds: this.activeJobIds() };
    }

    const args = opts.args ?? [];
    const prepared = prepareSandboxedCommand({
      command: opts.command,
      args,
      cwd: opts.cwd ?? this.config.allowedRoots[0],
      allowedRoots: this.config.allowedRoots,
      forceAllowlist: opts.forceAllowlist,
      allowUnsandboxedCommands: this.config.allowUnsandboxedCommands,
    });

    const maxTimeoutMs = this.config.maxCommandTimeoutSeconds * 1000;
    const requestedMs =
      opts.timeoutMs !== undefined
        ? opts.timeoutMs
        : opts.timeoutSeconds !== undefined
          ? opts.timeoutSeconds * 1000
          : Math.min(300_000, maxTimeoutMs);
    const timeoutMs = Math.min(Math.max(requestedMs, 100), maxTimeoutMs);
    const maxBytes = Math.min(Math.max(opts.maxBytes ?? 65_536, 1024), 262_144);
    const jobId = `cmd_${crypto.randomBytes(6).toString("hex")}`;

    const job: CommandJob = {
      jobId,
      command: opts.command,
      args: [...args],
      cwd: prepared.safeCwd,
      status: "running",
      sandboxMode: prepared.sandboxMode,
      exitCode: null,
      startedAt: new Date().toISOString(),
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    };

    this.jobs.set(jobId, job);
    this.pruneJobs();

    const child = spawn(prepared.execBin, prepared.execArgs, {
      cwd: prepared.safeCwd,
      env: prepared.safeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.processes.set(jobId, child);

    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);

    child.stdout?.on("data", (d: Buffer) => {
      const next = appendTail(stdoutBuf, d, maxBytes);
      stdoutBuf = next.buffer;
      if (next.truncated) job.stdoutTruncated = true;
      job.stdout = stdoutBuf.toString("utf8");
    });

    child.stderr?.on("data", (d: Buffer) => {
      const next = appendTail(stderrBuf, d, maxBytes);
      stderrBuf = next.buffer;
      if (next.truncated) job.stderrTruncated = true;
      job.stderr = stderrBuf.toString("utf8");
    });

    const timeoutTimer = setTimeout(() => {
      if (job.status === "running") {
        job.status = "timed_out";
        job.error = `Command exceeded timeout of ${timeoutMs}ms`;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      }
    }, timeoutMs);

    const completion = new Promise<void>((resolve) => {
      child.on("error", (err) => {
        clearTimeout(timeoutTimer);
        this.processes.delete(jobId);
        if (job.status === "running") {
          job.status = "failed";
          job.error = err.message;
        }
        job.finishedAt = new Date().toISOString();
        this.pruneJobs();
        resolve();
      });

      child.on("close", (code) => {
        clearTimeout(timeoutTimer);
        this.processes.delete(jobId);
        job.exitCode = code;
        job.stdout = stdoutBuf.toString("utf8");
        job.stderr = stderrBuf.toString("utf8");
        if (job.status === "running") {
          job.status = code === 0 ? "completed" : "failed";
          if (code !== 0) {
            job.error = `Command exited with code ${code}`;
          }
        }
        job.finishedAt = new Date().toISOString();
        this.pruneJobs();
        resolve();
      });
    });

    this.completionPromises.set(jobId, completion);
    const waitMs = Math.min(Math.max(opts.waitSeconds ?? 0, 0), 45) * 1000;
    if (waitMs > 0) {
      await Promise.race([
        completion,
        new Promise<void>((r) => {
          const t = setTimeout(r, waitMs);
          t.unref();
        }),
      ]);
    }
    return { ...job, args: [...job.args] };
  }

  getJob(jobId: string): CommandJob | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job, args: [...job.args] } : null;
  }

  async cancelJob(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    const proc = this.processes.get(jobId);
    if (!job || !proc) return false;
    job.status = "cancelled";
    job.error = "Cancelled by caller";
    proc.kill("SIGTERM");
    const killTimer = setTimeout(() => proc.kill("SIGKILL"), 3000);
    killTimer.unref();
    await this.completionPromises.get(jobId);
    clearTimeout(killTimer);
    return true;
  }
}

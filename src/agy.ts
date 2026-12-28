import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgyMode, type BridgeConfig, writePrivateFile } from "./config.js";
import { assertAllowedPath } from "./guard.js";

export interface AgyJob {
  jobId: string;
  conversationId?: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  cwd: string;
  prompt: string;
  mode: AgyMode;
  startedAt: string;
  finishedAt?: string;
  outputTail: string[];
  finalText?: string;
  error?: string;
}

export interface SavedConversation {
  id: string;
  size: string;
  modified: string;
  status: string;
  title: string;
}

const MAX_TAIL_LINES = 100;

function parseConversationsOutput(raw: string): SavedConversation[] {
  const rows: SavedConversation[] = [];
  const lineRe =
    /^([0-9a-f]{8}-[0-9a-f-]{27})\s+(\S+\s+\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    rows.push({
      id: m[1],
      size: m[2].trim(),
      modified: m[3].trim(),
      status: m[4].trim(),
      title: m[5].trim() || "(untitled)",
    });
  }
  return rows;
}

function clampMode(requested: string | undefined, maxMode: AgyMode): AgyMode {
  if (requested === "plan") return "plan";
  if (maxMode === "plan") return "plan";
  return "accept-edits";
}

function extractStreamEvent(line: string): { conversationId?: string; text?: string; isFinal?: boolean } {
  const trimmed = line.trim();
  if (!trimmed) return {};
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const conversationId =
      (typeof obj.conversationId === "string" && obj.conversationId) ||
      (typeof obj.conversation_id === "string" && obj.conversation_id) ||
      (typeof obj.session_id === "string" && obj.session_id) ||
      undefined;

    let text: string | undefined;
    let isFinal = false;
    if (typeof obj.result === "string") {
      text = obj.result;
      isFinal = true;
    } else if (typeof obj.text === "string") {
      text = obj.text;
    } else if (typeof obj.content === "string") {
      text = obj.content;
    } else if (typeof obj.message === "string") {
      text = obj.message;
    } else if (obj.delta && typeof obj.delta === "object") {
      const d = obj.delta as Record<string, unknown>;
      if (typeof d.text === "string") text = d.text;
    }
    return { conversationId, text, isFinal };
  } catch {
    return { text: trimmed };
  }
}

export class AgyOrchestrator {
  private readonly config: BridgeConfig;
  private readonly agyBin: string;
  private readonly jobsPath: string;
  private readonly jobs = new Map<string, AgyJob>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly completionPromises = new Map<string, Promise<void>>();

  constructor(config: BridgeConfig, opts?: { agyBin?: string }) {
    this.config = config;
    this.agyBin = opts?.agyBin ?? "agy";
    this.jobsPath = path.join(config.stateDir, "jobs.json");
    this.loadJobs();
  }

  private loadJobs(): void {
    if (!fs.existsSync(this.jobsPath)) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.jobsPath, "utf8")) as AgyJob[];
      for (const job of list) {
        if (job.status === "running") {
          job.status = "failed";
          job.error = "Bridge restarted while job was running";
        }
        this.jobs.set(job.jobId, job);
      }
    } catch {
      // start clean if corrupted
    }
  }

  private saveJobs(): void {
    const all = Array.from(this.jobs.values()).slice(-100);
    writePrivateFile(this.jobsPath, JSON.stringify(all, null, 2) + "\n");
  }

  activeJobCount(): number {
    return this.processes.size;
  }

  private activeJobIds(): string[] {
    return Array.from(this.processes.keys());
  }

  private isBridgeConversation(conversationId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.conversationId === conversationId) return true;
    }
    return false;
  }

  async listSessions(limit = 20): Promise<{ saved: SavedConversation[]; activeJobs: AgyJob[] }> {
    const bounded = Math.min(Math.max(limit, 1), 100);
    const saved = await new Promise<SavedConversation[]>((resolve) => {
      const child = spawn(this.agyBin, ["conversations", "list", "--limit", String(bounded), "--sort", "age"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.on("data", (d: Buffer) => {
        out += d.toString("utf8");
      });
      const timer = setTimeout(() => child.kill("SIGTERM"), 10_000);
      child.on("error", () => {
        clearTimeout(timer);
        resolve([]);
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolve(parseConversationsOutput(out));
      });
    });

    const activeJobs = Array.from(this.jobs.values())
      .filter((j) => j.status === "running")
      .map((j) => ({ ...j }));

    return { saved, activeJobs };
  }

  private async runJob(opts: {
    prompt: string;
    cwd: string;
    conversationId?: string;
    model?: string;
    mode?: string;
    waitSeconds?: number;
  }): Promise<AgyJob | { status: "busy"; activeJobIds: string[] }> {
    if (this.processes.size >= this.config.maxConcurrentAgyJobs) {
      return { status: "busy", activeJobIds: this.activeJobIds() };
    }

    const safeCwd = assertAllowedPath(opts.cwd, this.config.allowedRoots);
    const mode = clampMode(opts.mode, this.config.agyMaxMode);
    const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;

    const args: string[] = [];
    if (opts.conversationId) {
      args.push("--conversation", opts.conversationId);
    }
    args.push("-p", opts.prompt, "--output-format", "stream-json");
    if (this.config.agySandbox) {
      args.push("--sandbox");
    }
    args.push("--mode", mode);
    if (opts.model) {
      args.push("--model", opts.model);
    }

    const job: AgyJob = {
      jobId,
      conversationId: opts.conversationId,
      status: "running",
      cwd: safeCwd,
      prompt: opts.prompt,
      mode,
      startedAt: new Date().toISOString(),
      outputTail: [],
    };
    this.jobs.set(jobId, job);
    this.saveJobs();

    const child = spawn(this.agyBin, args, {
      cwd: safeCwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.processes.set(jobId, child);

    let lineBuf = "";
    let finalCandidate = "";
    let textChunks: string[] = [];

    const pushTail = (line: string): void => {
      if (!line) return;
      job.outputTail.push(line.slice(0, 500));
      if (job.outputTail.length > MAX_TAIL_LINES) {
        job.outputTail.splice(0, job.outputTail.length - MAX_TAIL_LINES);
      }
    };

    const handleLine = (line: string): void => {
      const evt = extractStreamEvent(line);
      if (evt.conversationId && !job.conversationId) {
        job.conversationId = evt.conversationId;
      }
      if (evt.text) {
        if (evt.isFinal) {
          finalCandidate = evt.text;
        } else {
          textChunks.push(evt.text);
        }
        pushTail(evt.text);
      }
    };

    child.stdout?.on("data", (d: Buffer) => {
      lineBuf += d.toString("utf8");
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const l of lines) handleLine(l);
    });

    child.stderr?.on("data", (d: Buffer) => {
      const msg = d.toString("utf8").trim();
      if (msg) pushTail(`[stderr] ${msg}`);
    });

    const timeoutTimer = setTimeout(() => {
      if (job.status === "running") {
        job.status = "timed_out";
        job.error = `Job exceeded timeout of ${this.config.agyTurnTimeoutMs}ms`;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }
    }, this.config.agyTurnTimeoutMs);

    const completion = new Promise<void>((resolve) => {
      child.on("error", (err) => {
        clearTimeout(timeoutTimer);
        this.processes.delete(jobId);
        if (job.status === "running") {
          job.status = "failed";
          job.error = err.message;
        }
        job.finishedAt = new Date().toISOString();
        this.saveJobs();
        resolve();
      });

      child.on("close", (code) => {
        clearTimeout(timeoutTimer);
        this.processes.delete(jobId);
        if (lineBuf.trim()) handleLine(lineBuf);
        if (job.status === "running") {
          if (code === 0) {
            job.status = "completed";
            job.finalText = finalCandidate || textChunks.join("\n").trim();
          } else {
            job.status = "failed";
            job.error = `agy exited with code ${code}`;
          }
        }
        job.finishedAt = new Date().toISOString();
        this.saveJobs();
        resolve();
      });
    });

    this.completionPromises.set(jobId, completion);
    const waitMs = Math.min(Math.max(opts.waitSeconds ?? 20, 0), 45) * 1000;
    if (waitMs > 0) {
      await Promise.race([
        completion,
        new Promise<void>((r) => {
          const t = setTimeout(r, waitMs);
          t.unref();
        }),
      ]);
    }
    return { ...job, outputTail: [...job.outputTail] };
  }

  async startSession(input: {
    prompt: string;
    cwd?: string;
    model?: string;
    mode?: string;
    waitSeconds?: number;
  }): Promise<AgyJob | { status: "busy"; activeJobIds: string[] }> {
    return this.runJob({
      prompt: input.prompt,
      cwd: input.cwd ?? this.config.allowedRoots[0],
      model: input.model,
      mode: input.mode,
      waitSeconds: input.waitSeconds,
    });
  }

  async sendMessage(input: {
    conversationId: string;
    prompt: string;
    mode?: string;
    waitSeconds?: number;
  }): Promise<AgyJob | { status: "busy"; activeJobIds: string[] }> {
    if (
      this.config.sessionScope === "bridge_only" &&
      !this.isBridgeConversation(input.conversationId)
    ) {
      throw new Error(
        `Session "${input.conversationId}" is outside bridge_only sessionScope`,
      );
    }
    const existing = Array.from(this.jobs.values()).find(
      (j) => j.conversationId === input.conversationId,
    );
    const cwd = existing?.cwd ?? this.config.allowedRoots[0];
    return this.runJob({
      conversationId: input.conversationId,
      prompt: input.prompt,
      cwd,
      mode: input.mode,
      waitSeconds: input.waitSeconds,
    });
  }

  getJob(jobId: string): AgyJob | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job, outputTail: [...job.outputTail] } : null;
  }

  async cancelJob(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    const proc = this.processes.get(jobId);
    if (!job || !proc) return false;
    job.status = "cancelled";
    job.error = "Cancelled by caller";
    proc.kill("SIGTERM");
    const killTimer = setTimeout(() => proc.kill("SIGKILL"), 5000);
    killTimer.unref();
    await this.completionPromises.get(jobId);
    clearTimeout(killTimer);
    return true;
  }

  async readSession(
    conversationId: string,
    maxChars = 16_000,
  ): Promise<{ conversationId: string; text: string }> {
    if (
      this.config.sessionScope === "bridge_only" &&
      !this.isBridgeConversation(conversationId)
    ) {
      throw new Error(
        `Session "${conversationId}" is outside bridge_only sessionScope`,
      );
    }

    const parts: string[] = [];
    for (const job of this.jobs.values()) {
      if (job.conversationId !== conversationId) continue;
      parts.push(
        `[${job.startedAt}] (${job.status}) Prompt: ${job.prompt}\n` +
          (job.finalText ?? job.outputTail.join("\n")),
      );
    }

    const brainTranscript = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (parts.length === 0 && /^[0-9a-f-]{36}$/i.test(conversationId) && fs.existsSync(brainTranscript)) {
      const raw = fs.readFileSync(brainTranscript, "utf8");
      parts.push(raw.slice(-maxChars));
    }

    const joined = parts.join("\n\n---\n\n") || "(no transcript or bridge history found)";
    return {
      conversationId,
      text: joined.length > maxChars ? joined.slice(-maxChars) : joined,
    };
  }
}

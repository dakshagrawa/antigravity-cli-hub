import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgyMode, type BridgeConfig, writePrivateFile } from "./config.js";
import { assertAllowedPath } from "./guard.js";

export type SessionSource = "cli" | "desktop";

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

export interface DesktopStartResult {
  status: "desktop_started" | "desktop_handoff";
  source: "desktop";
  conversationId?: string;
  title?: string;
  runState?: string;
  handoffFile?: string;
  openedDesktop?: boolean;
  message?: string;
}

export interface SavedConversation {
  id: string;
  source: SessionSource;
  size: string;
  modified: string;
  status: string;
  title: string;
  preview?: string;
  workspaces?: string[];
}

export interface ListSessionsResult {
  saved: SavedConversation[];
  totalCount: number;
  hasMore: boolean;
  offset: number;
  limit: number;
  activeJobs: AgyJob[];
}

export interface DesktopApiConfig {
  address: string;
  csrfToken: string;
}

interface InternalConversation extends SavedConversation {
  modifiedMs: number;
}

interface DesktopDbRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  step_count: number | null;
  last_modified_time: string | null;
  status: string | null;
  workspace_uris: string | null;
  app_data_dir: string | null;
  source: string | null;
}

const MAX_TAIL_LINES = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseTimestampMs(raw: string): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed.replace(/\s+/, "T") + ":00");
    return Number.isFinite(ms) ? ms : 0;
  }
  const normalized = trimmed.replace(" ", "T").replace(/\.(\d{3})\d+/, ".$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function parseConversationsOutput(raw: string): InternalConversation[] {
  const rows: InternalConversation[] = [];
  const lineRe =
    /^([0-9a-f]{8}-[0-9a-f-]{27})\s+(\S+\s+\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(lineRe);
    if (!m) continue;
    const modified = m[3].trim();
    rows.push({
      id: m[1],
      source: "cli",
      size: m[2].trim(),
      modified,
      modifiedMs: parseTimestampMs(modified),
      status: m[4].trim(),
      title: m[5].trim() || "(untitled)",
    });
  }
  return rows;
}

function normalizeDesktopStatus(raw: string | null): string {
  if (!raw) return "unknown";
  return raw.replace(/^CASCADE_RUN_STATUS_/i, "").toLowerCase();
}

function parseWorkspaceUris(raw: string | null): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const strs = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
      return strs.length > 0 ? strs : undefined;
    }
  } catch {
    // ignore malformed json
  }
  return undefined;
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
  private readonly desktopDbPath: string;
  private readonly brainDir: string;
  private readonly desktopApi: DesktopApiConfig | null;
  private readonly openDesktopFn?: (target: string) => boolean;
  private readonly jobsPath: string;
  private readonly jobs = new Map<string, AgyJob>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly completionPromises = new Map<string, Promise<void>>();

  constructor(
    config: BridgeConfig,
    opts?: {
      agyBin?: string;
      desktopDbPath?: string;
      brainDir?: string;
      desktopApi?: DesktopApiConfig | null;
      openDesktop?: (target: string) => boolean;
    },
  ) {
    this.config = config;
    this.agyBin = opts?.agyBin ?? "agy";
    this.desktopDbPath =
      opts?.desktopDbPath ??
      path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db");
    this.brainDir = opts?.brainDir ?? path.join(os.homedir(), ".gemini", "antigravity", "brain");
    if (opts && "desktopApi" in opts) {
      this.desktopApi = opts.desktopApi ?? null;
    } else if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      this.desktopApi = {
        address: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
      };
    } else {
      this.desktopApi = null;
    }
    this.openDesktopFn = opts?.openDesktop;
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

  private async listDesktopSessions(): Promise<InternalConversation[]> {
    if (!fs.existsSync(this.desktopDbPath)) return [];
    let db: { prepare: (sql: string) => { all: () => unknown[] }; close: () => void } | null = null;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(this.desktopDbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, status, workspace_uris, app_data_dir, source
           FROM conversation_summaries
           WHERE (app_data_dir = 'antigravity' OR (app_data_dir != 'antigravity-cli' AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'))
             AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
           ORDER BY last_modified_time DESC`,
        )
        .all() as DesktopDbRow[];

      return rows
        .filter((r) => Boolean(r.conversation_id))
        .map((r) => {
          const rawTime = r.last_modified_time ?? "";
          const modifiedMs = parseTimestampMs(rawTime);
          const modified = modifiedMs > 0 ? new Date(modifiedMs).toISOString() : rawTime;
          const steps = typeof r.step_count === "number" ? r.step_count : 0;
          const item: InternalConversation = {
            id: r.conversation_id,
            source: "desktop",
            size: `${steps} steps`,
            modified,
            modifiedMs,
            status: normalizeDesktopStatus(r.status),
            title: r.title?.trim() || "(untitled)",
          };
          if (r.preview?.trim()) item.preview = r.preview.trim();
          const workspaces = parseWorkspaceUris(r.workspace_uris);
          if (workspaces) item.workspaces = workspaces;
          return item;
        });
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }
  }

  private async listCliSessions(): Promise<InternalConversation[]> {
    return new Promise<InternalConversation[]>((resolve) => {
      const child = spawn(this.agyBin, ["conversations", "list", "--limit", "0"], {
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
  }

  async listSessions(
    limitOrOpts:
      | number
      | {
          limit?: number;
          offset?: number;
          query?: string;
          source?: "all" | SessionSource;
        } = 20,
  ): Promise<ListSessionsResult> {
    const opts = typeof limitOrOpts === "number" ? { limit: limitOrOpts } : limitOrOpts;
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), 100);
    const offset = Math.max(Math.floor(opts.offset ?? 0), 0);
    const sourceFilter = opts.source ?? "all";
    const query = opts.query?.trim().toLowerCase() ?? "";

    const [cliSessions, desktopSessions] = await Promise.all([
      sourceFilter === "desktop" ? Promise.resolve([]) : this.listCliSessions(),
      sourceFilter === "cli" ? Promise.resolve([]) : this.listDesktopSessions(),
    ]);

    // Deduplicate by ID; CLI takes precedence if an ID appears in both.
    const mergedMap = new Map<string, InternalConversation>();
    for (const s of desktopSessions) {
      mergedMap.set(s.id, s);
    }
    for (const s of cliSessions) {
      mergedMap.set(s.id, s);
    }

    let merged = Array.from(mergedMap.values());
    if (sourceFilter !== "all") {
      merged = merged.filter((s) => s.source === sourceFilter);
    }
    if (query) {
      merged = merged.filter(
        (s) =>
          s.title.toLowerCase().includes(query) ||
          s.id.toLowerCase().includes(query) ||
          (s.preview?.toLowerCase().includes(query) ?? false),
      );
    }

    merged.sort((a, b) => b.modifiedMs - a.modifiedMs);
    const totalCount = merged.length;
    const saved = merged
      .slice(offset, offset + limit)
      .map(({ modifiedMs: _ms, ...rest }) => rest);

    const activeJobs = Array.from(this.jobs.values())
      .filter((j) => j.status === "running")
      .map((j) => ({ ...j }));

    return {
      saved,
      totalCount,
      hasMore: offset + saved.length < totalCount,
      offset,
      limit,
      activeJobs,
    };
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
    const textChunks: string[] = [];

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

  private async startDesktopSession(input: {
    prompt: string;
    cwd: string;
    model?: string;
    title?: string;
    seedFromConversationId?: string;
    openDesktop?: boolean;
  }): Promise<DesktopStartResult> {
    if (this.desktopApi) {
      const url = `http://${this.desktopApi.address}/product.v1.ConversationService/CreateConversation`;
      const body: Record<string, unknown> = {
        prompt: [{ text: input.prompt }],
      };
      if (input.title) body.title = input.title;
      if (input.model) body.model = input.model;

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": this.desktopApi.csrfToken,
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Antigravity Desktop CreateConversation failed (${res.status}): ${errText.slice(0, 300)}`,
        );
      }
      const data = (await res.json()) as {
        conversation?: {
          id?: string;
          annotations?: { title?: string };
          state?: { summary?: string; runState?: string };
        };
      };
      const conv = data.conversation;
      return {
        status: "desktop_started",
        source: "desktop",
        conversationId: conv?.id,
        title: conv?.annotations?.title || conv?.state?.summary || input.title,
        runState: conv?.state?.runState,
      };
    }

    const handoffDir = path.join(this.config.stateDir, "desktop-handoffs");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const id = crypto.randomBytes(4).toString("hex");
    const handoffFile = path.join(handoffDir, `${stamp}-${id}.md`);
    const lines = [
      `# ${input.title || "Desktop Handoff Task"}`,
      "",
      `- Created: ${new Date().toISOString()}`,
      `- Workspace: ${input.cwd}`,
    ];
    if (input.seedFromConversationId) {
      lines.push(`- Seed conversation: ${input.seedFromConversationId}`);
    }
    lines.push("", "## Prompt", "", input.prompt, "");
    writePrivateFile(handoffFile, lines.join("\n"));

    let openedDesktop = false;
    if (input.openDesktop !== false) {
      if (this.openDesktopFn) {
        try {
          openedDesktop = this.openDesktopFn(handoffFile);
        } catch {
          openedDesktop = false;
        }
      } else if (process.env.WAYLAND_DISPLAY || process.env.DISPLAY) {
        try {
          const desktopBin = "/opt/Antigravity/antigravity-app";
          const bin = fs.existsSync(desktopBin) ? desktopBin : "/usr/bin/xdg-open";
          const args = fs.existsSync(desktopBin) ? [] : [handoffFile];
          const child = spawn(bin, args, { detached: true, stdio: "ignore" });
          child.unref();
          openedDesktop = true;
        } catch {
          openedDesktop = false;
        }
      }
    }

    return {
      status: "desktop_handoff",
      source: "desktop",
      title: input.title,
      handoffFile,
      openedDesktop,
      message:
        "Antigravity Desktop does not expose a direct message endpoint to standalone services without ANTIGRAVITY_LS_ADDRESS/ANTIGRAVITY_CSRF_TOKEN. Saved a Desktop handoff packet for user review. Use target='cli' for hands-off background execution.",
    };
  }

  async startSession(input: {
    prompt: string;
    cwd?: string;
    model?: string;
    mode?: string;
    waitSeconds?: number;
    target?: SessionSource;
    title?: string;
    seedFromConversationId?: string;
    openDesktop?: boolean;
  }): Promise<AgyJob | DesktopStartResult | { status: "busy"; activeJobIds: string[] }> {
    let finalPrompt = input.prompt;
    if (input.seedFromConversationId) {
      const seed = await this.readSession(input.seedFromConversationId, 8_000);
      finalPrompt = `Context from previous session (${input.seedFromConversationId}):\n${seed.text}\n\nTask:\n${input.prompt}`;
    }

    const cwd = input.cwd ?? this.config.allowedRoots[0];
    if (input.target === "desktop") {
      return this.startDesktopSession({
        prompt: finalPrompt,
        cwd,
        model: input.model,
        title: input.title,
        seedFromConversationId: input.seedFromConversationId,
        openDesktop: input.openDesktop,
      });
    }

    return this.runJob({
      prompt: finalPrompt,
      cwd,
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
    target?: SessionSource;
  }): Promise<AgyJob | { status: "busy"; activeJobIds: string[] }> {
    if (
      this.config.sessionScope === "bridge_only" &&
      !this.isBridgeConversation(input.conversationId)
    ) {
      throw new Error(
        `Session "${input.conversationId}" is outside bridge_only sessionScope`,
      );
    }

    const desktopSessions = await this.listDesktopSessions();
    const desktopMatch = desktopSessions.find((s) => s.id === input.conversationId);
    const isDesktopOnly = Boolean(desktopMatch && !this.isBridgeConversation(input.conversationId));

    if (input.target === "desktop" || isDesktopOnly) {
      const titleLabel = desktopMatch ? ` ("${desktopMatch.title}")` : "";
      throw new Error(
        `Session "${input.conversationId}"${titleLabel} is an Antigravity Desktop session (source: "desktop") and cannot be messaged directly via agy CLI. Call agy_read_session to inspect its context, then either call agy_start_session with target="cli" and seedFromConversationId="${input.conversationId}" for hands-off background work, or target="desktop" to create a Desktop handoff packet for user oversight.`,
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
  ): Promise<{
    conversationId: string;
    source: SessionSource;
    readBackend: SessionSource;
    text: string;
  }> {
    if (
      this.config.sessionScope === "bridge_only" &&
      !this.isBridgeConversation(conversationId)
    ) {
      throw new Error(
        `Session "${conversationId}" is outside bridge_only sessionScope`,
      );
    }

    // Match listSessions() source precedence without spawning `agy` on
    // Desktop-only reads: Desktop rows stay "desktop" unless the same ID is
    // also listed by `agy conversations list`.
    const desktopSessions = await this.listDesktopSessions();
    const desktopMeta = desktopSessions.find((s) => s.id === conversationId);
    let isDesktop = Boolean(desktopMeta);
    if (desktopMeta && this.isBridgeConversation(conversationId)) {
      const cliSessions = await this.listCliSessions();
      isDesktop = !cliSessions.some((s) => s.id === conversationId);
    }

    const parts: string[] = [];
    if (desktopMeta) {
      const metaLines = [
        `[Desktop Session] Title: ${desktopMeta.title} | Status: ${desktopMeta.status} | Modified: ${desktopMeta.modified}`,
      ];
      if (desktopMeta.workspaces?.length) {
        metaLines.push(`Workspaces: ${desktopMeta.workspaces.join(", ")}`);
      }
      if (desktopMeta.preview) {
        metaLines.push(`Preview: ${desktopMeta.preview}`);
      }
      parts.push(metaLines.join("\n"));
    }

    let hasJobHistory = false;
    for (const job of this.jobs.values()) {
      if (job.conversationId !== conversationId) continue;
      hasJobHistory = true;
      parts.push(
        `[${job.startedAt}] (${job.status}) Prompt: ${job.prompt}\n` +
          (job.finalText ?? job.outputTail.join("\n")),
      );
    }

    let hasBrainTranscript = false;
    if (UUID_RE.test(conversationId)) {
      const brainTranscript = path.join(
        this.brainDir,
        conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      if (fs.existsSync(brainTranscript)) {
        hasBrainTranscript = true;
        const raw = fs.readFileSync(brainTranscript, "utf8");
        parts.push(raw.slice(-maxChars));
      }
    }

    const joined = parts.join("\n\n---\n\n") || "(no transcript or bridge history found)";
    const source: SessionSource = isDesktop ? "desktop" : "cli";
    const readBackend: SessionSource =
      hasBrainTranscript || (desktopMeta && !hasJobHistory) ? "desktop" : "cli";
    return {
      conversationId,
      source,
      readBackend,
      text: joined.length > maxChars ? joined.slice(-maxChars) : joined,
    };
  }
}

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type AgyOrchestrator } from "./agy.js";
import { type AuthIdentity } from "./auth.js";
import { CommandJobManager } from "./command-jobs.js";
import { appendAuditLog, type BridgeConfig } from "./config.js";
import {
  assertAllowedPath,
  listAllowedDirectory,
  probeBwrap,
  runSandboxedCommand,
} from "./guard.js";

const MAX_READ_BYTES = 100 * 1024;

function jsonText(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function errorText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && v.length > 160) {
      out[k] = `${v.slice(0, 160)}...(${v.length} chars)`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createMcpServer(deps: {
  config: BridgeConfig;
  agy: AgyOrchestrator;
  identity: AuthIdentity;
  commandJobs?: CommandJobManager;
}): McpServer {
  const { config, agy, identity } = deps;
  const commandJobs = deps.commandJobs ?? new CommandJobManager(config);
  const server = new McpServer({
    name: "Antigravity-CLI Bridge",
    version: "0.1.0",
  });

  function audited<T extends Record<string, unknown>>(
    tool: string,
    fn: (args: T) => Promise<ReturnType<typeof jsonText> | ReturnType<typeof errorText>>,
  ) {
    return async (args: T) => {
      const start = Date.now();
      let outcome = "ok";
      try {
        const res = await fn(args);
        if ("isError" in res && res.isError) outcome = "error";
        return res;
      } catch (err) {
        outcome = "error";
        return errorText(err);
      } finally {
        appendAuditLog(config.stateDir, {
          authType: identity.authType,
          clientId: identity.clientId,
          tool,
          argsSummary: summarizeArgs(args),
          outcome,
          durationMs: Date.now() - start,
        });
      }
    };
  }

  // --- Antigravity (agy) orchestration tools (6) ---

  server.tool(
    "agy_list_sessions",
    "List Antigravity CLI (source='cli') and Antigravity Desktop (source='desktop') sessions newest-first, plus active bridge jobs. Supports query filtering and pagination.",
    {
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
      query: z.string().optional(),
      source: z.enum(["all", "cli", "desktop"]).optional(),
    },
    audited("agy_list_sessions", async ({ limit, offset, query, source }) => {
      return jsonText(await agy.listSessions({ limit: limit ?? 20, offset, query, source }));
    }),
  );

  server.tool(
    "agy_start_session",
    "Start a new Antigravity session. Routing rule: use target='cli' (default) for background/hands-off tasks that do not need direct user oversight; use target='desktop' for major tasks benefiting from direct user oversight in Antigravity Desktop (starts via LS API if available, else saves a Desktop handoff packet). Pass seedFromConversationId to inherit context from an existing Desktop or CLI session.",
    {
      prompt: z.string().min(1).max(32_000),
      cwd: z.string().optional(),
      model: z.string().optional(),
      mode: z.enum(["plan", "accept-edits", "auto"]).optional(),
      waitSeconds: z.number().min(0).max(45).optional(),
      target: z.enum(["cli", "desktop"]).optional(),
      title: z.string().max(200).optional(),
      seedFromConversationId: z.string().min(1).optional(),
    },
    audited("agy_start_session", async (args) => {
      return jsonText(await agy.startSession(args));
    }),
  );

  server.tool(
    "agy_send_message",
    "Send a follow-up prompt to an existing Antigravity CLI (source='cli') session by conversationId. Desktop-only sessions (source='desktop') cannot be messaged directly via agy CLI and return guidance to use agy_read_session + agy_start_session(seedFromConversationId).",
    {
      conversationId: z.string().min(1),
      prompt: z.string().min(1).max(32_000),
      mode: z.enum(["plan", "accept-edits", "auto"]).optional(),
      waitSeconds: z.number().min(0).max(45).optional(),
      target: z.enum(["cli", "desktop"]).optional(),
    },
    audited("agy_send_message", async (args) => {
      return jsonText(await agy.sendMessage(args));
    }),
  );

  server.tool(
    "agy_get_job",
    "Check status, recent progress lines, and final output of a bridge AGY job.",
    {
      jobId: z.string().min(1),
    },
    audited("agy_get_job", async ({ jobId }) => {
      const job = agy.getJob(jobId);
      if (!job) return errorText(`Unknown jobId: ${jobId}`);
      return jsonText(job);
    }),
  );

  server.tool(
    "agy_cancel_job",
    "Cancel a running bridge AGY job cleanly.",
    {
      jobId: z.string().min(1),
    },
    audited("agy_cancel_job", async ({ jobId }) => {
      const cancelled = await agy.cancelJob(jobId);
      return jsonText({ jobId, cancelled });
    }),
  );

  server.tool(
    "agy_read_session",
    "Read bounded recent output/transcript for an Antigravity session.",
    {
      conversationId: z.string().min(1),
      maxChars: z.number().int().min(500).max(50_000).optional(),
    },
    audited("agy_read_session", async ({ conversationId, maxChars }) => {
      return jsonText(await agy.readSession(conversationId, maxChars ?? 16_000));
    }),
  );

  // --- Lightweight autonomous desktop tools (8) ---

  server.tool(
    "desktop_system_status",
    "Return lightweight host status (CPU load, RAM, uptime, display session, sandbox mode, active AGY and command jobs).",
    {},
    audited("desktop_system_status", async () => {
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      return jsonText({
        hostname: os.hostname(),
        platform: `${os.platform()}/${os.arch()}`,
        uptimeSeconds: Math.round(os.uptime()),
        loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
        memoryMB: {
          total: Math.round(totalMem / 1_048_576),
          free: Math.round(freeMem / 1_048_576),
          used: Math.round((totalMem - freeMem) / 1_048_576),
        },
        display: process.env.WAYLAND_DISPLAY || process.env.DISPLAY || "headless",
        commandSandbox: probeBwrap() ? "bwrap" : "allowlist",
        allowUnsandboxedCommands: config.allowUnsandboxedCommands,
        agySandbox: config.agySandbox,
        allowedRoots: config.allowedRoots,
        activeAgyJobs: agy.activeJobCount(),
        maxConcurrentAgyJobs: config.maxConcurrentAgyJobs,
        activeCommandJobs: commandJobs.activeJobCount(),
        maxConcurrentCommandJobs: config.maxConcurrentCommandJobs,
        maxCommandTimeoutSeconds: config.maxCommandTimeoutSeconds,
      });
    }),
  );

  server.tool(
    "desktop_files_list",
    "List files and directories inside allowedRoots, hiding dotfiles by default and always skipping blocked credential paths. Supports filtering, sorting, and pagination.",
    {
      path: z.string().optional(),
      includeHidden: z.boolean().optional(),
      type: z.enum(["all", "dir", "file"]).optional(),
      query: z.string().optional(),
      sort: z.enum(["name", "modified"]).optional(),
      offset: z.number().int().min(0).optional(),
      maxEntries: z.number().int().min(1).max(200).optional(),
    },
    audited("desktop_files_list", async ({ path: target, includeHidden, type, query, sort, offset, maxEntries }) => {
      return jsonText(
        listAllowedDirectory({
          target,
          allowedRoots: config.allowedRoots,
          includeHidden,
          type,
          query,
          sort,
          offset,
          maxEntries,
        }),
      );
    }),
  );

  server.tool(
    "desktop_file_read",
    "Read a text file (or line range) inside allowedRoots (max 100 KB).",
    {
      path: z.string().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    },
    audited("desktop_file_read", async ({ path: target, startLine, endLine }) => {
      const resolved = assertAllowedPath(target, config.allowedRoots);
      const raw = fs.readFileSync(resolved, "utf8");
      let content = raw;
      if (startLine !== undefined || endLine !== undefined) {
        const lines = raw.split(/\r?\n/);
        const s = (startLine ?? 1) - 1;
        const e = endLine ?? lines.length;
        content = lines.slice(s, e).join("\n");
      }
      const truncated = Buffer.byteLength(content, "utf8") > MAX_READ_BYTES;
      if (truncated) {
        content = Buffer.from(content, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
      }
      return jsonText({ path: resolved, truncated, content });
    }),
  );

  server.tool(
    "desktop_file_write",
    "Create, overwrite, or apply exact find/replace edit to a file inside allowedRoots.",
    {
      path: z.string().min(1),
      content: z.string().optional(),
      find: z.string().optional(),
      replace: z.string().optional(),
      createDirs: z.boolean().optional(),
    },
    audited("desktop_file_write", async ({ path: target, content, find, replace, createDirs }) => {
      const resolved = assertAllowedPath(target, config.allowedRoots, { allowNonExistent: true });
      if (createDirs) {
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
      }
      if (find !== undefined && replace !== undefined) {
        const current = fs.readFileSync(resolved, "utf8");
        if (!current.includes(find)) {
          return errorText("Target string `find` not found in file");
        }
        const updated = current.replace(find, replace);
        fs.writeFileSync(resolved, updated, "utf8");
        return jsonText({ path: resolved, mode: "replace", bytes: Buffer.byteLength(updated, "utf8") });
      }
      if (content === undefined) {
        return errorText("Provide either `content` or both `find` and `replace`");
      }
      fs.writeFileSync(resolved, content, "utf8");
      return jsonText({ path: resolved, mode: "write", bytes: Buffer.byteLength(content, "utf8") });
    }),
  );

  server.tool(
    "desktop_run_command",
    "Run a sandboxed command (bwrap when available, else hardened fail-closed allowlist) inside allowedRoots with stripped env and timeout. Synchronous by default for quick commands; set background=true, waitSeconds, or timeoutSeconds>120 for async job execution returning jobId (poll with desktop_get_command_job).",
    {
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      timeoutSeconds: z.number().min(1).max(3600).optional(),
      waitSeconds: z.number().min(0).max(45).optional(),
      background: z.boolean().optional(),
    },
    audited("desktop_run_command", async ({ command, args, cwd, timeoutSeconds, waitSeconds, background }) => {
      const useAsync =
        background === true ||
        waitSeconds !== undefined ||
        (timeoutSeconds !== undefined && timeoutSeconds > 120);
      if (useAsync) {
        const job = await commandJobs.startJob({
          command,
          args: args ?? [],
          cwd: cwd ?? config.allowedRoots[0],
          timeoutSeconds,
          waitSeconds: waitSeconds ?? (background ? 0 : 20),
        });
        return jsonText(job);
      }

      const result = await runSandboxedCommand({
        command,
        args: args ?? [],
        cwd: cwd ?? config.allowedRoots[0],
        allowedRoots: config.allowedRoots,
        timeoutMs: (timeoutSeconds ?? 30) * 1000,
        maxTimeoutMs: Math.min(120, config.maxCommandTimeoutSeconds) * 1000,
        allowUnsandboxedCommands: config.allowUnsandboxedCommands,
      });
      return jsonText(result);
    }),
  );

  server.tool(
    "desktop_get_command_job",
    "Check status, exit code, and bounded stdout/stderr tail of a background desktop_run_command job.",
    {
      jobId: z.string().min(1),
    },
    audited("desktop_get_command_job", async ({ jobId }) => {
      const job = commandJobs.getJob(jobId);
      if (!job) return errorText(`Unknown command jobId: ${jobId}`);
      return jsonText(job);
    }),
  );

  server.tool(
    "desktop_cancel_command_job",
    "Cancel a running background desktop_run_command job cleanly (SIGTERM then SIGKILL).",
    {
      jobId: z.string().min(1),
    },
    audited("desktop_cancel_command_job", async ({ jobId }) => {
      const cancelled = await commandJobs.cancelJob(jobId);
      return jsonText({ jobId, cancelled });
    }),
  );

  server.tool(
    "desktop_open",
    "Open an http(s) URL or allowed local file path on the desktop using xdg-open.",
    {
      target: z.string().min(1),
    },
    audited("desktop_open", async ({ target }) => {
      let safeTarget: string;
      if (target.startsWith("http://") || target.startsWith("https://")) {
        safeTarget = new URL(target).toString();
      } else {
        safeTarget = assertAllowedPath(target, config.allowedRoots);
      }
      const child = spawn("/usr/bin/xdg-open", [safeTarget], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return jsonText({ opened: safeTarget });
    }),
  );

  return server;
}

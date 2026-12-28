import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type AgyOrchestrator } from "./agy.js";
import { type AuthIdentity } from "./auth.js";
import { appendAuditLog, type BridgeConfig } from "./config.js";
import {
  assertAllowedPath,
  isBlockedCredentialPath,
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
}): McpServer {
  const { config, agy, identity } = deps;
  const server = new McpServer({
    name: "Antigravity CLI Bridge",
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
    "List saved local Antigravity (agy) CLI sessions and active bridge jobs.",
    {
      limit: z.number().int().min(1).max(100).optional(),
    },
    audited("agy_list_sessions", async ({ limit }) => {
      return jsonText(await agy.listSessions(limit ?? 20));
    }),
  );

  server.tool(
    "agy_start_session",
    "Start a new local Antigravity (agy) CLI session. Waits up to waitSeconds, otherwise returns status='running' with jobId.",
    {
      prompt: z.string().min(1).max(32_000),
      cwd: z.string().optional(),
      model: z.string().optional(),
      mode: z.enum(["plan", "accept-edits", "auto"]).optional(),
      waitSeconds: z.number().min(0).max(45).optional(),
    },
    audited("agy_start_session", async (args) => {
      return jsonText(await agy.startSession(args));
    }),
  );

  server.tool(
    "agy_send_message",
    "Send a follow-up prompt to an existing Antigravity (agy) CLI session by conversationId.",
    {
      conversationId: z.string().min(1),
      prompt: z.string().min(1).max(32_000),
      mode: z.enum(["plan", "accept-edits", "auto"]).optional(),
      waitSeconds: z.number().min(0).max(45).optional(),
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

  // --- Lightweight autonomous desktop tools (6) ---

  server.tool(
    "desktop_system_status",
    "Return lightweight host status (CPU load, RAM, uptime, display session, sandbox mode, active AGY jobs).",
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
        agySandbox: config.agySandbox,
        allowedRoots: config.allowedRoots,
        activeAgyJobs: agy.activeJobCount(),
        maxConcurrentAgyJobs: config.maxConcurrentAgyJobs,
      });
    }),
  );

  server.tool(
    "desktop_files_list",
    "List files and directories inside allowedRoots, skipping blocked credential paths.",
    {
      path: z.string().optional(),
      maxEntries: z.number().int().min(1).max(200).optional(),
    },
    audited("desktop_files_list", async ({ path: target, maxEntries }) => {
      const dir = assertAllowedPath(target ?? config.allowedRoots[0], config.allowedRoots);
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const cap = maxEntries ?? 100;
      const items: Array<{ name: string; type: "file" | "dir" | "other"; size?: number }> = [];
      for (const entry of entries) {
        if (items.length >= cap) break;
        const full = path.join(dir, entry.name);
        if (isBlockedCredentialPath(full)) continue;
        if (entry.isDirectory()) {
          items.push({ name: entry.name, type: "dir" });
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          items.push({ name: entry.name, type: "file", size: st.size });
        } else {
          items.push({ name: entry.name, type: "other" });
        }
      }
      return jsonText({ path: dir, count: items.length, items });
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
    "Run a sandboxed command (bwrap when available, else fail-closed argv allowlist) inside allowedRoots with stripped env and timeout.",
    {
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      timeoutSeconds: z.number().min(1).max(120).optional(),
    },
    audited("desktop_run_command", async ({ command, args, cwd, timeoutSeconds }) => {
      const result = await runSandboxedCommand({
        command,
        args: args ?? [],
        cwd: cwd ?? config.allowedRoots[0],
        allowedRoots: config.allowedRoots,
        timeoutMs: (timeoutSeconds ?? 30) * 1000,
      });
      return jsonText(result);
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
